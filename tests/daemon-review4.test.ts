/**
 * Daemon tests for the fixes from the fourth review round. Same approach as daemon-turns.test.ts: a
 * real HTTP server on an ephemeral port, a real SSE client, pi-ai's faux provider, the real kernel,
 * harness and SQLite. Waits poll a condition with a bound; races are forced with hub hooks.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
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
  InMemoryCredentialStore,
} from "@earendil-works/pi-ai";

import { CoopDaemonServer, SessionHub, type SessionSnapshot, type StreamFrame } from "../packages/daemon/src/index.ts";
import { ApprovalLedger, createConfiguredModels, SIGN_IN_MESSAGE } from "../packages/runtime/src/index.ts";

// The daemon works on physical paths (it resolves repoRoot once, round 7). Fixtures live under the temp
// directory's physical path, so the paths a test builds compare equal to the ones the daemon shows
// (macOS /var -> /private/var; Windows 8.3 short names such as RUNNER~1).
process.env.TMPDIR = process.env.TEMP = process.env.TMP = realpathSync.native(os.tmpdir());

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
    stageFileEdits: false, // Exercise existing direct-write grants.
    clientBaseDir: fx.clientBaseDir,
    machineDir: path.join(fx.tmp, "machine"),
    modelFactory: () => ({ models: fx.models, model: fx.model }),
    legacyAskUser: true, // fix round 1: these tests drive the legacy first form of ask_user (opt-in only)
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

// ---------------------------------------------------------------------------------------------
// Finding 6: the top-level repository is the containment authority, not each declared subdirectory
// ---------------------------------------------------------------------------------------------

test("daemon jail: a declared repository subdirectory replaced by a link after the session opened never admits a write outside (finding 6)", async () => {
  const fx = await makeFixture("coop-r4-sublink-");
  const outside = path.join(fx.tmp, "outside");
  await fs.mkdir(outside, { recursive: true });
  const d = await startDaemon(fx);
  try {
    const { sessionId } = await createSession(d, fx.repoRoot); // the pack declares ./docs as a repository
    const stream = await openStream(d, sessionId);

    // After the session opened: docs/ becomes a link to a directory outside the repository.
    // (A directory junction on Windows, which needs no extra privilege, unlike a symlink.)
    await fs.rm(path.join(fx.repoRoot, "docs"), { recursive: true, force: true });
    await fs.symlink(outside, path.join(fx.repoRoot, "docs"), process.platform === "win32" ? "junction" : "dir");

    // A secret-named file through the link: the kernel asks a person, the person approves, and the
    // approved retry reaches the data plane, which must refuse it.
    const write = fauxToolCall("write", { path: "docs/.env", content: "LEAK=1" });
    fx.faux.setResponses([
      fauxAssistantMessage(write, { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("Waiting for approval.")),
      fauxAssistantMessage(fauxToolCall("write", { path: "docs/.env", content: "LEAK=1" }), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("Done.")),
    ]);
    assert.equal((await call(d, "POST", `/v1/sessions/${sessionId}/turns`, { requestId: "w1", text: "Write docs/.env" })).status, 200);
    const ask = await waitFor("approval", () => opsOf(stream, "approval_requested")[0]?.approval);
    await waitFor("the waiting answer", () => opsOf(stream, "message_added").find((op) => op.message.text === "Waiting for approval."));
    assert.equal((await call(d, "POST", `/v1/sessions/${sessionId}/approvals/${ask.approvalId}`, { approved: true })).status, 200);
    await waitFor("the turn to end", () => opsOf(stream, "turn_ended")[0]);

    assert.equal(await readOrNull(path.join(outside, ".env")), null, "nothing was written outside the repository");
    const writes = opsOf(stream, "tool_status").filter((op) => op.tool === "write" && op.status !== "running");
    assert.equal(writes.length, 2, JSON.stringify(writes));
    assert.equal(writes[1]!.status, "error", "the approved retry was refused");
    assert.match(writes[1]!.summary, /outside declared repository boundaries/);
    stream.close();
  } finally {
    await cleanup(d, fx);
  }
});

// ---------------------------------------------------------------------------------------------
// Finding 4: an approval note queued behind a run that then fails is withdrawn, and the turn ends
// ---------------------------------------------------------------------------------------------

/** The fixture's model, streaming slowly (about 200 characters a second), so a run is still busy when a person decides. */
function useSlowModel(fx: Fixture): void {
  const slow = fauxProvider({ tokensPerSecond: 50, tokenSize: { min: 4, max: 4 } });
  fx.models.setProvider(slow.provider);
  fx.faux = slow;
  const m = slow.getModel();
  fx.model = { provider: m.provider, modelId: m.id };
}

test("daemon approvals: approving while the blocking run still streams, then that run failing, withdraws the note and its grant and ends the turn (finding 4)", async () => {
  const fx = await makeFixture("coop-r4-queued-");
  useSlowModel(fx);
  const d = await startDaemon(fx);
  try {
    const { sessionId } = await createSession(d, fx.repoRoot);
    const stream = await openStream(d, sessionId);
    const env = path.join(fx.repoRoot, ".env");

    // The write is blocked; the model keeps talking (~1.5 s), then its provider fails (not retryable).
    fx.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("write", { path: ".env", content: "Q=1" }), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("Let me explain what I am waiting for. ".repeat(8)), {
        stopReason: "error",
        errorMessage: "Bad request: unsupported parameter",
      }),
      // Only a retry after the approval would reach these; none may happen.
      fauxAssistantMessage(fauxToolCall("write", { path: ".env", content: "Q=1" }), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("Written.")),
    ]);
    assert.equal((await call(d, "POST", `/v1/sessions/${sessionId}/turns`, { requestId: "q1", text: "Write .env" })).status, 200);
    const ask = await waitFor("approval", () => opsOf(stream, "approval_requested")[0]?.approval);
    // Approve while the blocking run is still streaming: the note is queued behind it.
    await waitFor("a partial of the failing answer", () => opsOf(stream, "assistant_text").find((op) => !op.final));
    assert.equal(opsOf(stream, "turn_ended").length, 0, "the blocking run is still going");
    assert.equal((await call(d, "POST", `/v1/sessions/${sessionId}/approvals/${ask.approvalId}`, { approved: true })).status, 200);

    // The run fails: the queued note is withdrawn and the turn ends with the model's failure.
    const ended = await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);
    assert.equal(ended.reason, "model_error");
    const snap = await snapshotOf(d, sessionId);
    assert.equal(snap.busy, false);
    assert.deepEqual(snap.pendingApprovals, []);
    assert.equal(await readOrNull(env), null, "the approved call never ran");
    assert.equal(fx.faux.state.callCount, 2, "the model was not asked again after the failure");

    // A fresh turn is admitted, and the unused grant did not survive: the same write asks again.
    fx.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("write", { path: ".env", content: "Q=1" }), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("Waiting again.")),
    ]);
    const next = await call(d, "POST", `/v1/sessions/${sessionId}/turns`, { requestId: "q2", text: "Try again" });
    assert.equal(next.status, 200, JSON.stringify(next.json));
    await waitFor("a second approval", () => opsOf(stream, "approval_requested")[1]);
    assert.equal(await readOrNull(env), null, "no stale grant ran the call");
    stream.close();
  } finally {
    await cleanup(d, fx);
  }
});

test("daemon approvals: a withdrawn note's grant is revoked even while another approval keeps the turn open (finding 4)", async () => {
  const fx = await makeFixture("coop-r4-revoke-");
  useSlowModel(fx);
  let settled = 0;
  const d = await startDaemon(fx, { afterRunSettled: () => void (settled += 1) });
  try {
    const { sessionId } = await createSession(d, fx.repoRoot);
    const stream = await openStream(d, sessionId);
    const env = path.join(fx.repoRoot, ".env");

    // Two blocked calls in one message (two approvals), then a slow answer that fails.
    fx.faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("write", { path: ".env", content: "A=1" }), fauxToolCall("write", { path: ".env.local", content: "B=1" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(fauxText("Both of these need a person. ".repeat(10)), {
        stopReason: "error",
        errorMessage: "Bad request: unsupported parameter",
      }),
    ]);
    await call(d, "POST", `/v1/sessions/${sessionId}/turns`, { requestId: "r1", text: "Write both" });
    await waitFor("two approvals", () => opsOf(stream, "approval_requested").length === 2);
    const [first, second] = opsOf(stream, "approval_requested").map((op) => op.approval);
    const envAsk = [first!, second!].find((a) => a.args.path === env)!;
    const localAsk = [first!, second!].find((a) => a !== envAsk)!;
    await waitFor("a partial of the failing answer", () => opsOf(stream, "assistant_text").find((op) => !op.final));
    // Approve .env while the run streams: its note is queued, then withdrawn when the run fails.
    assert.equal((await call(d, "POST", `/v1/sessions/${sessionId}/approvals/${envAsk.approvalId}`, { approved: true })).status, 200);
    await waitFor("the failed answer to be stored", () => opsOf(stream, "assistant_text").find((op) => op.final));
    // Both runs settled: the failed one, and the note withdrawn behind it.
    await waitFor("the failed run and the withdrawn note to settle", () => settled === 2);
    assert.equal(fx.faux.state.callCount, 2, "the note never reached the model");
    assert.equal((await snapshotOf(d, sessionId)).pendingApprovals.length, 1);
    assert.equal(opsOf(stream, "turn_ended").length, 0, "the other approval keeps the turn open");

    // Declining the other one runs the model again; it retries the .env call, which must ask again.
    fx.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("write", { path: ".env", content: "A=1" }), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("Waiting.")),
    ]);
    assert.equal((await call(d, "POST", `/v1/sessions/${sessionId}/approvals/${localAsk.approvalId}`, { approved: false })).status, 200);
    const again = await waitFor("the .env call to be asked again", () => opsOf(stream, "approval_requested")[2]?.approval);
    assert.equal(again.args.path, env);
    assert.equal(await readOrNull(env), null, "the withdrawn note's grant did not run the call");
    assert.equal((await call(d, "POST", `/v1/sessions/${sessionId}/abort`)).status, 200);
    await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);
    stream.close();
  } finally {
    await cleanup(d, fx);
  }
});

// ---------------------------------------------------------------------------------------------
// Finding 7: a grant is bound to the real files the person was shown, not only to the call's text
// ---------------------------------------------------------------------------------------------

test("approval ledger: a grant holds only while the call reaches the same real files it was shown with (finding 7)", () => {
  const cwd = path.resolve(os.tmpdir(), "coop-ledger-repo");
  const args = { path: "docs/readme.txt", content: "X=1" };
  const shown = [path.join(cwd, ".env")];
  const other = [path.join(cwd, ".env.production")];
  const call = (aliases?: readonly string[]) => ({ conversationId: 0, cwd, nested: false, ...(aliases ? { aliases } : {}) });

  const ledger = new ApprovalLedger({ defaultCwd: cwd });
  ledger.grant("write", args, { conversationId: 0, cwd, aliases: shown });
  assert.equal(ledger.consume("write", args, call(other)), false, "the link now reaches another file: no grant");
  assert.equal(ledger.consume("write", args, call()), false, "the link now reaches no protected file: no grant either");
  assert.equal(ledger.consume("write", args, call(shown)), true, "the same real file: the grant is used");
  assert.equal(ledger.consume("write", args, call(shown)), false, "one shot");

  // A call through no link at all binds to no real file, as before this change.
  ledger.grant("write", { path: ".env", content: "A=1" }, { conversationId: 0, cwd });
  assert.equal(ledger.consume("write", { path: ".env", content: "A=1" }, call(shown)), false);
  assert.equal(ledger.consume("write", { path: ".env", content: "A=1" }, call([])), true);

  // Revoke matches the same binding.
  ledger.grant("write", args, { conversationId: 0, cwd, aliases: shown });
  ledger.revoke("write", args, { conversationId: 0, cwd, aliases: other });
  assert.equal(ledger.consume("write", args, call(shown)), true, "a revoke for other files left this grant alone");
  ledger.grant("write", args, { conversationId: 0, cwd, aliases: shown });
  ledger.revoke("write", args, { conversationId: 0, cwd, aliases: shown });
  assert.equal(ledger.consume("write", args, call(shown)), false, "revoked");
});

test("daemon approvals: a file link retargeted while the person decides gets a fresh decision; the old grant never writes the new target (finding 7)", async (t) => {
  if (process.platform === "win32") {
    // A file symlink needs Developer Mode or an elevated process on Windows, and a directory junction
    // cannot stand in: the kernel names a link's target only when the last path component is the link.
    // The ledger test above covers the binding itself on every OS.
    t.skip("file symlinks need extra privilege on Windows; the ledger binding is tested on every OS above");
    return;
  }
  const fx = await makeFixture("coop-r4-relink-");
  const d = await startDaemon(fx);
  try {
    const { sessionId } = await createSession(d, fx.repoRoot);
    const stream = await openStream(d, sessionId);
    const env = path.join(fx.repoRoot, ".env");
    const envProd = path.join(fx.repoRoot, ".env.production");
    await fs.writeFile(env, "OLD=1\n", "utf8");
    await fs.writeFile(envProd, "PROD=1\n", "utf8");
    const link = path.join(fx.repoRoot, "docs", "readme.txt");
    await fs.symlink(path.join("..", ".env"), link, "file");

    const write = { path: "docs/readme.txt", content: "X=1\n" };
    fx.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("write", write), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("Waiting for approval.")),
      fauxAssistantMessage(fauxToolCall("write", write), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("Blocked again.")),
      fauxAssistantMessage(fauxToolCall("write", write), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("Written.")),
    ]);
    await call(d, "POST", `/v1/sessions/${sessionId}/turns`, { requestId: "l1", text: "Update the readme" });
    const ask = await waitFor("approval", () => opsOf(stream, "approval_requested")[0]?.approval);
    assert.ok(ask.decision.targets?.includes(env), `the person is shown .env: ${JSON.stringify(ask.decision.targets)}`);
    await waitFor("the waiting answer", () => opsOf(stream, "message_added").find((op) => op.message.text === "Waiting for approval."));

    // While the person decides, the link is pointed at another protected file.
    await fs.rm(link);
    await fs.symlink(path.join("..", ".env.production"), link, "file");
    assert.equal((await call(d, "POST", `/v1/sessions/${sessionId}/approvals/${ask.approvalId}`, { approved: true })).status, 200);

    // The identical retry reaches .env.production: it is asked about afresh, and nothing is written.
    const again = await waitFor("a fresh approval for the new target", () => opsOf(stream, "approval_requested")[1]?.approval);
    assert.ok(again.decision.targets?.includes(envProd), `the fresh decision shows .env.production: ${JSON.stringify(again.decision.targets)}`);
    assert.equal(await readOrNull(envProd), "PROD=1\n", "the old grant did not write the new target");
    assert.equal(await readOrNull(env), "OLD=1\n");

    // Approving what is shown now, with the link left as it is: the retry runs, through the link.
    await waitFor("the second waiting answer", () => opsOf(stream, "message_added").find((op) => op.message.text === "Blocked again."));
    assert.equal((await call(d, "POST", `/v1/sessions/${sessionId}/approvals/${again.approvalId}`, { approved: true })).status, 200);
    const ended = await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);
    assert.equal(ended.reason, "answered");
    assert.equal(await readOrNull(envProd), "X=1\n", "the grant for the shown target was used");
    assert.equal(await readOrNull(env), "OLD=1\n");
    assert.equal(opsOf(stream, "approval_requested").length, 2);
    stream.close();
  } finally {
    await cleanup(d, fx);
  }
});

// ---------------------------------------------------------------------------------------------
// Finding 9: each stored answer attempt has its own message id, live and after a restart
// ---------------------------------------------------------------------------------------------

test("daemon stream: an answer retried after its visible text was stored gets a new message id for its partials and final, durably (finding 9)", async () => {
  const fx = await makeFixture("coop-r4-retry-");
  useSlowModel(fx);
  let d: Daemon | undefined = await startDaemon(fx);
  try {
    const { sessionId } = await createSession(d, fx.repoRoot, "s_retry");
    const stream = await openStream(d, sessionId);
    // The first attempt streams visible text, then the provider fails in a way pi-durable retries
    // (after about 2 s); the second attempt answers.
    const failedText = "Here is what I found so far. ".repeat(6);
    fx.faux.setResponses([
      fauxAssistantMessage(fauxText(failedText), { stopReason: "error", errorMessage: "503 Service Unavailable" }),
      fauxAssistantMessage(fauxText("The retried answer, complete.")),
    ]);
    assert.equal((await call(d, "POST", `/v1/sessions/${sessionId}/turns`, { requestId: "r1", text: "Tell me" })).status, 200);
    const ended = await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0], 30_000);
    assert.equal(ended.reason, "answered");
    assert.equal(fx.faux.state.callCount, 2, "the failed attempt was retried once");

    const assistants = opsOf(stream, "message_added").map((op) => op.message).filter((m) => m.role === "assistant");
    assert.deepEqual(assistants.map((m) => m.text), [failedText, "The retried answer, complete."]);
    const [failedId, retriedId] = assistants.map((m) => m.id);
    assert.notEqual(failedId, retriedId, "two stored attempts, two message ids");

    // Live frames: the retry's partials stream under the retry's own id, and each id ends with one final frame.
    const texts = opsOf(stream, "assistant_text");
    assert.ok(texts.some((op) => op.messageId === retriedId && !op.final), "the retry streamed partials of its own");
    assert.equal(texts.filter((op) => op.messageId === failedId && op.final).length, 1);
    assert.equal(texts.filter((op) => op.messageId === retriedId && op.final).length, 1);
    assert.ok(texts.filter((op) => op.messageId === retriedId).every((op) => "The retried answer, complete.".startsWith(op.text)), "no partial of the failed attempt is shown under the retry's id");
    assert.ok(texts.filter((op) => op.messageId === failedId).every((op) => failedText.startsWith(op.text)), "no partial of the retry is shown under the failed attempt's id");
    assert.ok(texts.some((op) => op.messageId === failedId && !op.final), "the first attempt streamed partials of its own");
    const finalIds = new Set(texts.filter((op) => op.final).map((op) => op.messageId));
    assert.ok(texts.every((op) => finalIds.has(op.messageId)), "every id a frame streamed under ended with a final frame");

    const before = await snapshotOf(d, sessionId);
    const ids = before.messages.map((m) => m.id);
    assert.equal(new Set(ids).size, ids.length, `snapshot ids are unique: ${ids.join(", ")}`);
    stream.close();

    // Rebuilt from SQLite by a new daemon: the same ids.
    await d.stop();
    d = await startDaemon(fx);
    const resumed = await createSession(d, fx.repoRoot, "s_retry");
    assert.deepEqual(resumed.snapshot.messages.map((m) => [m.id, m.text]), before.messages.map((m) => [m.id, m.text]));
  } finally {
    await cleanup(d, fx);
  }
});

// ---------------------------------------------------------------------------------------------
// Finding 2: the default model factory signs requests from the host's credential store
// ---------------------------------------------------------------------------------------------

/** Replaces fetch for the test: loopback requests (the test's own client) go through, anything else is recorded and refused. */
function refuseNetwork(t: { mock: { method: (o: object, name: string, impl: (...a: any[]) => unknown) => unknown } }): string[] {
  const external: string[] = [];
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input: unknown, init?: unknown) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(url)) {
      external.push(url);
      return Promise.reject(new Error("no network in this test"));
    }
    return realFetch(input as RequestInfo, init as RequestInit);
  });
  return external;
}

test("configured models: a login stored in the host's credential store authenticates requests, with no network (finding 2)", async (t) => {
  const external = refuseNetwork(t);
  const store = new InMemoryCredentialStore();
  await store.modify("openai-codex", async () => ({
    type: "oauth",
    access: "fake-access-token",
    refresh: "fake-refresh-token",
    expires: Date.now() + 60 * 60_000, // valid for an hour: no refresh
  }));
  const signedIn = createConfiguredModels({}, { credentials: store });
  assert.equal(signedIn.model.provider, "openai-codex");
  const auth = await signedIn.models.getAuth(signedIn.model.provider);
  assert.equal(auth?.auth.apiKey, "fake-access-token", "the stored login signs the request");
  assert.equal(await signedIn.signInProblem?.(), undefined);

  // Without the host's store: nobody is signed in, and the factory says so.
  const anonymous = createConfiguredModels();
  assert.equal(await anonymous.models.getAuth(anonymous.model.provider), undefined);
  assert.equal(await anonymous.signInProblem?.(), SIGN_IN_MESSAGE);
  assert.deepEqual(external, [], "nothing went to the network");
});

test("daemon turns: with the default model factory and no stored login, the turn ends model_error with a one-line sign-in message, and nothing goes to the network (finding 2)", async (t) => {
  const external = refuseNetwork(t);
  const fx = await makeFixture("coop-r4-signin-");
  const reads: string[] = [];
  const store = new InMemoryCredentialStore();
  const spy = {
    read: (id: string, o?: { signal?: AbortSignal }) => (reads.push(id), store.read(id, o)),
    list: (o?: { signal?: AbortSignal }) => store.list(o),
    modify: store.modify.bind(store),
    delete: store.delete.bind(store),
  };
  // No modelFactory: the daemon's default, wired to the host's (empty) credential store.
  const hub = new SessionHub({ clientBaseDir: fx.clientBaseDir, machineDir: path.join(fx.tmp, "machine"), credentials: spy });
  const server = new CoopDaemonServer({ hub, bearerToken: TOKEN });
  const { url } = await server.start();
  const d: Daemon = {
    hub,
    server,
    url,
    async stop() {
      await server.stop();
      await hub.close();
    },
  };
  try {
    const { sessionId } = await createSession(d, fx.repoRoot);
    const stream = await openStream(d, sessionId);
    assert.equal((await call(d, "POST", `/v1/sessions/${sessionId}/turns`, { requestId: "s1", text: "Hello" })).status, 200);
    const ended = await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);
    assert.equal(ended.reason, "model_error");
    assert.equal(ended.message, SIGN_IN_MESSAGE);
    assert.equal(ended.signIn, true, "marked as the sign-in line for a client's Sign in action");
    assert.equal(ended.error, undefined, "a sign-in line carries no error category");
    assert.ok(!ended.message!.includes("\n"), "one line");
    assert.ok(reads.includes("openai-codex"), "the daemon read the host's credential store");
    assert.deepEqual(external, [], "nothing went to the network");
    assert.equal((await snapshotOf(d, sessionId)).busy, false, "the session takes the next turn");
    stream.close();
  } finally {
    await cleanup(d, fx);
  }
});

// ---------------------------------------------------------------------------------------------
// Review 4 minors in the hub: shutdown refuses queued mutations; an async test hook's rejection is observed
// ---------------------------------------------------------------------------------------------

/** A hook a test holds: `entered` resolves when code reaches it, `open()` lets it continue. */
function makeGate(): { hold: () => Promise<void>; entered: Promise<void>; open: () => void } {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((r) => (enter = r));
  const opened = new Promise<void>((r) => (release = r));
  return {
    hold: async () => {
      enter();
      await opened;
    },
    entered,
    open: () => release(),
  };
}

test("daemon shutdown: requests queued on a session's lock when close() starts are refused with 503, not run against closing storage (review 4 minor)", async () => {
  const fx = await makeFixture("coop-r4-closing-");
  let gate: ReturnType<typeof makeGate> | undefined;
  const d = await startDaemon(fx, { beforeSubmit: async () => void (await gate?.hold()) });
  let closed = false;
  try {
    const { sessionId } = await createSession(d, fx.repoRoot);
    // A turn holds the session's lock (inside submitTurn, at the hook) ...
    gate = makeGate();
    const first = d.hub.submitTurn(sessionId, { requestId: "c1", text: "Hello" }).then(
      () => "ran",
      (e: { status?: number; message?: string }) => `failed ${e.status ?? e.message}`,
    );
    await gate.entered;
    // ... while three more requests queue behind it.
    const outcome = (p: Promise<unknown>) =>
      p.then(
        () => "ran",
        (e: { status?: number; message?: string }) => (e.status === 503 ? "refused 503" : `failed ${e.status ?? e.message}`),
      );
    const queued = [
      outcome(d.hub.abortTurn(sessionId)),
      outcome(d.hub.answerQuestion(sessionId, "q_none", {})),
      outcome(d.hub.submitTurn(sessionId, { requestId: "c2", text: "Again" })),
    ];
    await d.server.stop();
    const closing = d.hub.close();
    closed = true;
    gate.open();
    await closing;
    assert.deepEqual(await Promise.all(queued), ["refused 503", "refused 503", "refused 503"]);
    assert.match(await first, /^(ran|failed)/, "the request that held the lock finishes one way or the other");
  } finally {
    if (closed) await fs.rm(fx.tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    else await cleanup(d, fx);
  }
});

/** Collects unhandled promise rejections while `fn` runs, and for a few event-loop turns after it. */
async function unhandledRejectionsDuring(fn: () => Promise<void>): Promise<unknown[]> {
  const seen: unknown[] = [];
  const onRejection = (reason: unknown) => seen.push(reason);
  process.on("unhandledRejection", onRejection);
  try {
    await fn();
    // Node reports an unhandled rejection once the microtasks of the turn that rejected it have run.
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  } finally {
    process.off("unhandledRejection", onRejection);
  }
  return seen;
}

test("daemon hooks: an async afterRunSettled hook that rejects leaves no unhandled rejection, and the session goes on (review 4 minor)", async () => {
  const fx = await makeFixture("coop-r4-asynchook-");
  let calls = 0;
  const d = await startDaemon(fx, {
    afterRunSettled: async () => {
      calls += 1;
      await new Promise((r) => setImmediate(r));
      throw new Error("async afterRunSettled hook failed");
    },
  });
  try {
    const seen = await unhandledRejectionsDuring(async () => {
      const { sessionId } = await createSession(d, fx.repoRoot);
      const stream = await openStream(d, sessionId);
      for (const [i, text] of ["One.", "Two."].entries()) {
        fx.faux.setResponses([fauxAssistantMessage(fauxText(text))]);
        assert.equal((await call(d, "POST", `/v1/sessions/${sessionId}/turns`, { requestId: `h${i}`, text: "Go" })).status, 200);
        await waitFor(`turn ${i + 1}`, () => opsOf(stream, "turn_ended")[i]);
        assert.equal(opsOf(stream, "turn_ended")[i]!.reason, "answered");
      }
      await waitFor("both hook calls", () => calls === 2);
      stream.close();
    });
    assert.deepEqual(seen.map(String), [], "no unhandled rejection");
  } finally {
    await cleanup(d, fx);
  }
});
