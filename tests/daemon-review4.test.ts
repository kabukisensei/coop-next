/**
 * Daemon tests for the fixes from the fourth review round. Same approach as daemon-turns.test.ts: a
 * real HTTP server on an ephemeral port, a real SSE client, pi-ai's faux provider, the real kernel,
 * harness and SQLite. Waits poll a condition with a bound; races are forced with hub hooks.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type FauxProviderHandle,
} from "@earendil-works/pi-ai";

import { CoopDaemonServer, SessionHub, type SessionSnapshot, type StreamFrame } from "../packages/daemon/src/index.ts";

const TOKEN = "review4-test-token";

const PACK = [
  "schema_version: 1",
  'client_id: "acme"',
  "repositories:",
  "  - name: docs",
  '    path: "./docs"',
  "    role: docs",
  "fabric:",
  "  environments:",
  "    prod: { workspace: Acme-Prod, tier: production }",
  "",
].join("\n");

interface Fixture {
  tmp: string;
  repoRoot: string;
  clientBaseDir: string;
  faux: FauxProviderHandle;
  models: ReturnType<typeof createModels>;
  model: { provider: string; modelId: string };
}

interface Daemon {
  hub: SessionHub;
  server: CoopDaemonServer;
  url: string;
  stop(): Promise<void>;
}

/** A checkout of the client's repository: `.coop/project.yml` and a docs folder. */
async function makeCheckout(dir: string, pack = PACK): Promise<string> {
  await fs.mkdir(path.join(dir, ".coop"), { recursive: true });
  await fs.mkdir(path.join(dir, "docs"), { recursive: true });
  await fs.writeFile(path.join(dir, ".coop", "project.yml"), pack, "utf8");
  return dir;
}

/** A fast faux model: 8-character pieces at 4000 tokens/s. */
async function makeFixture(prefix: string): Promise<Fixture> {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const repoRoot = await makeCheckout(path.join(tmp, "acme-repo"));
  const faux = fauxProvider({ tokensPerSecond: 4000, tokenSize: { min: 8, max: 8 } });
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  return { tmp, repoRoot, clientBaseDir: path.join(tmp, "clients"), faux, models, model: { provider: m.provider, modelId: m.id } };
}

type HubOptions = NonNullable<ConstructorParameters<typeof SessionHub>[0]>;

async function startDaemon(fx: Fixture, options: Partial<HubOptions> = {}): Promise<Daemon> {
  const hub = new SessionHub({
    clientBaseDir: fx.clientBaseDir,
    machineDir: path.join(fx.tmp, "machine"),
    modelFactory: () => ({ models: fx.models, model: fx.model }),
    ...options,
  });
  const server = new CoopDaemonServer({ hub, bearerToken: TOKEN });
  const { url } = await server.start();
  return {
    hub,
    server,
    url,
    async stop() {
      await server.stop();
      await hub.close();
    },
  };
}

async function call(d: Daemon, method: string, route: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`${d.url}${route}`, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : undefined };
}

/** Polls `check` until it returns a value (not undefined/false), or fails after `ms`. */
async function waitFor<T>(label: string, check: () => T | undefined | false, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function waitForAsync<T>(label: string, check: () => Promise<T | undefined | false>, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function snapshotOf(d: Daemon, sessionId: string): Promise<SessionSnapshot> {
  const res = await call(d, "GET", `/v1/sessions/${sessionId}/snapshot`);
  assert.equal(res.status, 200, JSON.stringify(res.json));
  return res.json;
}

interface Stream {
  frames: StreamFrame[];
  close(): void;
}

async function openStream(d: Daemon, sessionId: string): Promise<Stream> {
  const controller = new AbortController();
  const res = await fetch(`${d.url}/v1/sessions/${sessionId}/stream`, {
    headers: { authorization: `Bearer ${TOKEN}` },
    signal: controller.signal,
  });
  assert.equal(res.status, 200);
  const frames: StreamFrame[] = [];
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        buffer += decoder.decode(value, { stream: true });
        let cut: number;
        while ((cut = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, cut);
          buffer = buffer.slice(cut + 2);
          for (const line of block.split("\n")) {
            if (line.startsWith("data: ")) frames.push(JSON.parse(line.slice(6)) as StreamFrame);
          }
        }
      }
    } catch {
      // aborted by close()
    }
  })();
  await waitFor("snapshot frame", () => frames.some((f) => f.type === "snapshot"));
  return { frames, close: () => controller.abort() };
}

type DeltaOp = Extract<StreamFrame, { type: "delta" }>["op"];

function opsOf<K extends DeltaOp["kind"]>(stream: Stream, kind: K): Extract<DeltaOp, { kind: K }>[] {
  return stream.frames.flatMap((f) => (f.type === "delta" && f.op.kind === kind ? [f.op as Extract<DeltaOp, { kind: K }>] : []));
}

async function createSession(d: Daemon, repoRoot: string, sessionId?: string): Promise<{ sessionId: string; resumed: boolean; snapshot: SessionSnapshot }> {
  const res = await call(d, "POST", "/v1/sessions", { repoRoot, ...(sessionId ? { sessionId } : {}) });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  return res.json;
}

async function cleanup(d: Daemon | undefined, fx: Fixture): Promise<void> {
  await d?.stop();
  // Windows may still hold a just-closed SQLite/WAL file for a moment: retry instead of failing.
  await fs.rm(fx.tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

async function readOrNull(file: string): Promise<string | null> {
  return fs.readFile(file, "utf8").catch(() => null);
}

// ---------------------------------------------------------------------------------------------
// Finding 3: a stored session stays bound to the repository that created it
// ---------------------------------------------------------------------------------------------

test("daemon restart: a stored session opened from another checkout of the same client is 409 before anything is read or adopted (finding 3)", async () => {
  const fx = await makeFixture("coop-r4-bind-");
  const repoA = fx.repoRoot;
  const repoB = await makeCheckout(path.join(fx.tmp, "second-checkout"));
  const sessionsDir = path.join(fx.clientBaseDir, "acme", "sessions");
  let d: Daemon | undefined = await startDaemon(fx);
  try {
    // In checkout A: one answered turn, and a second session left with unfinished work (an open question).
    await createSession(d, repoA, "s_bind");
    const streamA = await openStream(d, "s_bind");
    fx.faux.setResponses([fauxAssistantMessage(fauxText("Answer from A."))]);
    assert.equal((await call(d, "POST", "/v1/sessions/s_bind/turns", { requestId: "a1", text: "Work in A" })).status, 200);
    await waitFor("A's turn to end", () => opsOf(streamA, "turn_ended")[0]);
    streamA.close();
    await createSession(d, repoA, "s_unfinished");
    const streamU = await openStream(d, "s_unfinished");
    const question = { question: "Which grain?", context: "Two candidates.", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] };
    fx.faux.setResponses([fauxAssistantMessage(fauxToolCall("ask_user", question), { stopReason: "toolUse" })]);
    await call(d, "POST", "/v1/sessions/s_unfinished/turns", { requestId: "u1", text: "Model it" });
    await waitFor("the open question", () => opsOf(streamU, "question_requested")[0]);
    streamU.close();
    await d.stop();

    // A restarted daemon: checkout B names the same client and the same session ids.
    let factoryCalls = 0;
    d = await startDaemon(fx, {
      modelFactory: () => {
        factoryCalls += 1;
        return { models: fx.models, model: fx.model };
      },
    });
    const calls = fx.faux.state.callCount;
    for (const sessionId of ["s_bind", "s_unfinished"]) {
      const fromB = await call(d, "POST", "/v1/sessions", { repoRoot: repoB, sessionId });
      assert.equal(fromB.status, 409, `${sessionId}: ${JSON.stringify(fromB.json)}`);
      assert.match(fromB.json.error, /belongs to another repository/);
      assert.equal(JSON.stringify(fromB.json).includes("Answer from A."), false, "no transcript of A is returned");
      assert.equal((await call(d, "GET", `/v1/sessions/${sessionId}/snapshot`)).status, 404, "nothing was attached");
    }
    assert.equal(factoryCalls, 0, "refused before any model was chosen or storage opened");
    assert.equal(fx.faux.state.callCount, calls, "the unfinished run was not adopted under B");

    // Checkout A still owns both: its transcript is intact, and its unfinished work is still unfinished.
    const own = await createSession(d, repoA, "s_bind");
    assert.equal(own.resumed, true);
    assert.deepEqual(own.snapshot.messages.map((m) => m.text), ["Work in A", "Answer from A."]);
    fx.faux.setResponses([fauxAssistantMessage(fauxText("Carrying on in A."))]);
    const unfinished = await createSession(d, repoA, "s_unfinished");
    assert.equal(unfinished.snapshot.busy, true, "A adopts its own unfinished run");
    await waitForAsync("A's resumed run to end", async () => !(await snapshotOf(d!, "s_unfinished")).busy);
    assert.equal((await snapshotOf(d, "s_unfinished")).messages.at(-1)?.text, "Carrying on in A.");
    await d.stop();

    // A session stored before its binding file existed (or one whose file was lost): the root
    // conversation's stored working directory decides, and the binding is written again.
    const binding = path.join(sessionsDir, "s_bind.repo.json");
    assert.notEqual(await readOrNull(binding), null, "the binding is stored next to the session");
    await fs.rm(binding);
    d = await startDaemon(fx);
    const lostFromB = await call(d, "POST", "/v1/sessions", { repoRoot: repoB, sessionId: "s_bind" });
    assert.equal(lostFromB.status, 409, JSON.stringify(lostFromB.json));
    assert.equal((await call(d, "GET", "/v1/sessions/s_bind/snapshot")).status, 404);
    const lostFromA = await createSession(d, repoA, "s_bind");
    assert.equal(lostFromA.resumed, true);
    assert.deepEqual(lostFromA.snapshot.messages.map((m) => m.text), ["Work in A", "Answer from A."]);
    assert.notEqual(await readOrNull(binding), null, "the binding was written again");
    await d.stop();
    d = await startDaemon(fx);
    assert.equal((await call(d, "POST", "/v1/sessions", { repoRoot: repoB, sessionId: "s_bind" })).status, 409);

    // A new session id from B is B's own.
    assert.equal((await createSession(d, repoB, "s_b_own")).resumed, false);
  } finally {
    await cleanup(d, fx);
  }
});
