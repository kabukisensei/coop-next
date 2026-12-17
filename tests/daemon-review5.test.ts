/**
 * Tests for the fixes from the fifth review round (Codex re-review of 757593c). Same approach as
 * daemon-review4.test.ts: a real HTTP server on an ephemeral port, a real SSE client, pi-ai's faux
 * provider, the real kernel, harness and SQLite. Waits poll a condition with a bound; races are forced
 * with hub hooks, never with sleeps.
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
} from "@earendil-works/pi-ai";

import { loadProjectConfig, resolveScope, verifyRepositoryRoot } from "../packages/config/src/index.ts";
import { containmentRoots, GuardedEnv } from "../packages/policy/src/index.ts";
import { createSqlscMutateTool, dirWithinRoots } from "../packages/tools-coop/src/index.ts";
import { CoopDaemonServer, SessionHub, type SessionSnapshot, type StreamFrame } from "../packages/daemon/src/index.ts";
import { ApprovalLedger, openCoopHarness, realPathTargets } from "../packages/runtime/src/index.ts";

// The daemon works on physical paths (it resolves repoRoot once). Fixtures live under the temp
// directory's physical path, so the paths a test builds compare equal to the ones the daemon shows
// (macOS /var -> /private/var; Windows 8.3 short names such as RUNNER~1).
process.env.TMPDIR = process.env.TEMP = process.env.TMP = realpathSync.native(os.tmpdir());

const TOKEN = "review5-test-token";

const PACK = [
  "schema_version: 1",
  'client_id: "acme"',
  "repositories:",
  "  - name: docs",
  '    path: "./docs"',
  "    role: docs",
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

async function makeCheckout(dir: string, pack = PACK): Promise<string> {
  await fs.mkdir(path.join(dir, ".coop"), { recursive: true });
  await fs.mkdir(path.join(dir, "docs"), { recursive: true });
  await fs.writeFile(path.join(dir, ".coop", "project.yml"), pack, "utf8");
  return dir;
}

/** A fast faux model by default; `slow` streams about 200 characters a second, so a run is still busy when a person decides. */
async function makeFixture(prefix: string, slow = false): Promise<Fixture> {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const repoRoot = await makeCheckout(path.join(tmp, "acme-repo"));
  const faux = slow
    ? fauxProvider({ tokensPerSecond: 50, tokenSize: { min: 4, max: 4 } })
    : fauxProvider({ tokensPerSecond: 4000, tokenSize: { min: 8, max: 8 } });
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

/**
 * An answer that streams `text`, then makes pi-durable's scheduler fault the generation task: its final
 * message carries a value JSON cannot store (a BigInt on the text block, which the streamed partials do
 * not copy). pi-durable then converts the committed partial itself, in a commit with no task scope.
 */
function faultingAnswer(text: string) {
  return () => {
    const message = fauxAssistantMessage(fauxText(text));
    (message.content[0] as unknown as Record<string, unknown>).unstorable = 10n;
    return message;
  };
}

// ---------------------------------------------------------------------------------------------
// Finding 4: a scheduler fault or an orphaned run never strands a queued approval note
// ---------------------------------------------------------------------------------------------

test("daemon approvals: a note queued behind a run the scheduler faults is withdrawn, its grant revoked, and the turn ends (finding 4)", async () => {
  const fx = await makeFixture("coop-r5-fault-", true);
  const d = await startDaemon(fx);
  try {
    const { sessionId } = await createSession(d, fx.repoRoot);
    const stream = await openStream(d, sessionId);
    const env = path.join(fx.repoRoot, ".env");

    // The write is blocked; the model keeps talking (about 1.5 s), then the scheduler faults its task.
    fx.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("write", { path: ".env", content: "F=1" }), { stopReason: "toolUse" }),
      faultingAnswer("Let me explain what I am waiting for. ".repeat(8)),
      // Only a retry after the approval would reach these; none may happen.
      fauxAssistantMessage(fauxToolCall("write", { path: ".env", content: "F=1" }), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("Written.")),
    ]);
    assert.equal((await call(d, "POST", `/v1/sessions/${sessionId}/turns`, { requestId: "f1", text: "Write .env" })).status, 200);
    const ask = await waitFor("approval", () => opsOf(stream, "approval_requested")[0]?.approval);
    // Approve while the faulting answer still streams: the note is queued behind that run.
    await waitFor("a partial of the faulting answer", () => opsOf(stream, "assistant_text").find((op) => !op.final));
    assert.equal((await call(d, "POST", `/v1/sessions/${sessionId}/approvals/${ask.approvalId}`, { approved: true })).status, 200);

    const ended = await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);
    assert.equal(ended.reason, "faulted");
    const snap = await snapshotOf(d, sessionId);
    assert.equal(snap.busy, false);
    assert.deepEqual(snap.pendingApprovals, []);
    assert.equal(await readOrNull(env), null, "the approved call never ran");
    assert.equal(fx.faux.state.callCount, 2, "the note never reached the model");

    // The session takes the next turn, and the withdrawn note's grant is gone: the same write asks again.
    fx.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("write", { path: ".env", content: "F=1" }), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("Waiting again.")),
    ]);
    const next = await call(d, "POST", `/v1/sessions/${sessionId}/turns`, { requestId: "f2", text: "Try again" });
    assert.equal(next.status, 200, JSON.stringify(next.json));
    await waitFor("a second approval", () => opsOf(stream, "approval_requested")[1]);
    assert.equal(await readOrNull(env), null, "no stale grant ran the call");
    stream.close();
  } finally {
    await cleanup(d, fx);
  }
});

test("daemon restart: a stored session holding a note queued behind a run that already failed is adopted, the note withdrawn, and the session freed (finding 4)", async () => {
  const fx = await makeFixture("coop-r5-oldnote-", true);
  let d: Daemon | undefined;
  try {
    // An older database: a run the scheduler faulted, with a note still queued behind it. Written
    // through the adapter as the daemon writes a session (same file, same working directory).
    const scope = resolveScope({ repoRoot: fx.repoRoot, project: await loadProjectConfig(fx.repoRoot), clientBaseDir: fx.clientBaseDir, machineDir: path.join(fx.tmp, "machine") });
    const sqlitePath = path.join(scope.paths.clientDir, "sessions", "s_old.sqlite");
    await fs.mkdir(path.dirname(sqlitePath), { recursive: true });
    const coop = await openCoopHarness({ sessionId: "s_old", scope, cwd: fx.repoRoot, models: fx.models, model: fx.model, sqlitePath, afterFailedRun: "withdraw" });
    fx.faux.setResponses([faultingAnswer("Working on it. ".repeat(6))]);
    const first = await coop.submit("Hello", { display: { role: "user", messageId: "msg_old1" } });
    const note = await coop.submit("[coop] A person approved your blocked call.", { display: { role: "system", messageId: "note_old1", text: "Approved: write" } });
    assert.deepEqual(await first.settled, { status: "unanswered", reason: "faulted" });
    const left = await coop.harness.inspect(coop.context);
    assert.deepEqual(left.submissions.map((s) => s.status), ["queued"], "the note is still queued behind the faulted run");
    void note.settled.catch(() => undefined); // rejected when the harness closes
    await coop.close();

    // A daemon opens it: the queued note is the session's unfinished work, and no run can place it.
    d = await startDaemon(fx);
    const opened = await createSession(d, fx.repoRoot, "s_old");
    assert.equal(opened.resumed, true);
    assert.equal(opened.snapshot.busy, true, "the queued note is unfinished work: busy from the first snapshot");
    const stream = await openStream(d, "s_old");
    await waitForAsync("the adopted work to end", async () => !(await snapshotOf(d!, "s_old")).busy);
    assert.deepEqual((await snapshotOf(d, "s_old")).pendingApprovals, []);
    assert.equal(fx.faux.state.callCount, 1, "the withdrawn note never reached the model");

    fx.faux.setResponses([fauxAssistantMessage(fauxText("Fresh answer."))]);
    const next = await call(d, "POST", "/v1/sessions/s_old/turns", { requestId: "o2", text: "Again" });
    assert.equal(next.status, 200, JSON.stringify(next.json));
    await waitFor("the fresh turn", () => opsOf(stream, "turn_ended").find((op) => op.reason === "answered"));
    stream.close();
  } finally {
    await cleanup(d, fx);
  }
});

test("daemon approvals: two identical calls approved separately keep separate grants; a note that fails admission revokes only its own (finding 4)", async () => {
  const fx = await makeFixture("coop-r5-twogrants-", true);
  let failNextNote = false;
  const d = await startDaemon(fx, {
    beforeSubmit: (_id, kind) => {
      if (kind === "note" && failNextNote) {
        failNextNote = false;
        throw new Error("note admission failed");
      }
    },
  });
  try {
    const { sessionId } = await createSession(d, fx.repoRoot);
    const stream = await openStream(d, sessionId);
    const env = path.join(fx.repoRoot, ".env");

    // The same call twice in one message: two approvals for one identical call, then a slow answer.
    const same = { path: ".env", content: "S=1" };
    fx.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("write", same), fauxToolCall("write", same)], { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("Both writes wait for a person. ".repeat(8))),
      fauxAssistantMessage(fauxToolCall("write", same), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("Written once.")),
    ]);
    await call(d, "POST", `/v1/sessions/${sessionId}/turns`, { requestId: "t1", text: "Write it" });
    await waitFor("two approvals", () => opsOf(stream, "approval_requested").length === 2);
    const [one, two] = opsOf(stream, "approval_requested").map((op) => op.approval);
    await waitFor("a partial of the answer", () => opsOf(stream, "assistant_text").find((op) => !op.final));

    // The second is approved first: its note waits behind the streaming answer. Then the first one's
    // note fails admission (HTTP 500), which must revoke the first grant only.
    assert.equal((await call(d, "POST", `/v1/sessions/${sessionId}/approvals/${two!.approvalId}`, { approved: true })).status, 200);
    failNextNote = true;
    assert.equal((await call(d, "POST", `/v1/sessions/${sessionId}/approvals/${one!.approvalId}`, { approved: true })).status, 500);

    // The queued note reaches the model, which retries the call once: the surviving grant runs it.
    await waitFor("the retry to run or to be asked about again", () => opsOf(stream, "turn_ended")[0] ?? opsOf(stream, "approval_requested")[2]);
    assert.equal(opsOf(stream, "approval_requested").length, 2, "the retry was not asked about again: its grant survived");
    const ended = await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);
    assert.equal(ended.reason, "answered");
    assert.equal(await readOrNull(env), "S=1", "the other person-approved retry still ran");
    stream.close();
  } finally {
    await cleanup(d, fx);
  }
});

// ---------------------------------------------------------------------------------------------
// Finding 9: live partials and stored answers share one durable attempt identity
// ---------------------------------------------------------------------------------------------

test("daemon stream: an answer the scheduler stores itself after a fault keeps the id its partials streamed under; no live copy is left beside it (finding 9)", async () => {
  const fx = await makeFixture("coop-r5-faultid-", true);
  let d: Daemon | undefined = await startDaemon(fx);
  try {
    const { sessionId } = await createSession(d, fx.repoRoot, "s_faultid");
    const stream = await openStream(d, sessionId);
    const text = "Visible words before the fault. ".repeat(6);
    fx.faux.setResponses([faultingAnswer(text)]);
    assert.equal((await call(d, "POST", `/v1/sessions/${sessionId}/turns`, { requestId: "v1", text: "Tell me" })).status, 200);
    const ended = await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);
    assert.equal(ended.reason, "faulted");

    const texts = opsOf(stream, "assistant_text");
    const partialIds = new Set(texts.filter((op) => !op.final).map((op) => op.messageId));
    assert.ok(partialIds.size > 0, "the answer streamed visible text before the fault");
    const assistants = (await snapshotOf(d, sessionId)).messages.filter((m) => m.role === "assistant");
    assert.equal(assistants.length, 1, `one stored answer: ${JSON.stringify(assistants)}`);
    const stored = assistants[0]!;
    assert.deepEqual([...partialIds], [stored.id], "the partials streamed under the stored answer's id");
    const finals = texts.filter((op) => op.final);
    assert.deepEqual(finals.map((op) => op.messageId), [stored.id], "one final frame, under that same id");
    assert.ok(texts.every((op) => stored.text.startsWith(op.text)), "every frame shows a prefix of the stored text");
    stream.close();

    // Rebuilt from SQLite by a new daemon: the same id.
    await d.stop();
    d = await startDaemon(fx);
    const resumed = await createSession(d, fx.repoRoot, "s_faultid");
    assert.deepEqual(resumed.snapshot.messages.filter((m) => m.role === "assistant").map((m) => m.id), [stored.id]);
  } finally {
    await cleanup(d, fx);
  }
});

/** A stored entry as pi-durable records it: the parts the follower reads. */
function entry(id: number, kind: string, text: string, extra: Record<string, unknown> = {}): any {
  const role = kind === "pi.assistant" ? "assistant" : "user";
  return { id, conversationId: 1, kind, model: [{ role, content: [{ type: "text", text }], timestamp: 1_700_000_000_000 + id }], ...extra };
}

test("follower: a view older than a flush never labels its partial with a later attempt's id (finding 9)", async () => {
  // A conversation stand-in: storage is an array the test appends to, and views arrive when the test sends them.
  const storage: any[] = [entry(1, "coop.user", "Hi", { data: { messageId: "msg_1" } }), entry(2, "pi.system", "", { byTaskId: 9 })];
  let deliver: ((call: { kind: "value"; value: unknown }) => Promise<void> | void) | undefined;
  const conversation = {
    watch: async () => ({
      start: (cb: typeof deliver) => void (deliver = cb),
      stop: async () => undefined,
    }),
    entries: async (query: { minEntryId?: number }) => ({ items: storage.filter((e) => query.minEntryId === undefined || e.id >= query.minEntryId), next: undefined }),
  };
  const view = (head: number, partial: string | undefined) => ({
    entries: [],
    before: head,
    docs: { "pi.live": { run: { taskId: 9, inputs: [], turns: 0 }, ...(partial ? { generation: { attempt: 0, message: { role: "assistant", content: [{ type: "text", text: partial }] } } } : {}) } },
  });
  const events: { kind: string; messageId?: string; id?: string; text?: string }[] = [];
  const { followConversation } = await import("../packages/runtime/src/index.ts");
  const follower = await followConversation(conversation as never, {} as never, (event) =>
    events.push(event.kind === "message" ? { kind: "message", id: event.message.id, text: event.message.text } : event.kind === "assistant_partial" ? { kind: "partial", messageId: event.messageId, text: event.text } : { kind: event.kind }),
  );

  // The first attempt streams, then its (failed) answer is stored and a flush reads it.
  await deliver!({ kind: "value", value: view(2, "Hel") });
  storage.push(entry(3, "pi.assistant", "Hello", { byTaskId: 9 }));
  const flushed = follower.flush();
  // A view the watch produced before entry 3 was stored, handled after the flush: it shows that attempt's older partial.
  await deliver!({ kind: "value", value: view(2, "Hell") });
  await flushed;
  // The retry streams and is stored; its view arrives as usual.
  await deliver!({ kind: "value", value: view(3, "Ret") });
  storage.push(entry(4, "pi.assistant", "Retry done", { byTaskId: 9 }));
  await deliver!({ kind: "value", value: { entries: [storage[3]], before: 3, docs: { "pi.live": {} } } });

  const stored = events.filter((e) => e.kind === "message" && e.id?.startsWith("a"));
  assert.deepEqual(stored.map((e) => e.text), ["Hello", "Retry done"]);
  const storedIds = new Set(stored.map((e) => e.id));
  assert.equal(storedIds.size, 2, "two attempts, two ids");
  for (const p of events.filter((e) => e.kind === "partial")) {
    assert.ok(storedIds.has(p.messageId), `partial "${p.text}" streamed under ${p.messageId}, an id no stored answer has`);
    const owner = stored.find((e) => e.id === p.messageId)!;
    assert.ok(owner.text!.startsWith(p.text!), `partial "${p.text}" belongs to "${owner.text}"`);
  }
  assert.deepEqual(events.filter((e) => e.kind === "partial").map((e) => e.text), ["Hel", "Ret"], "the stale view showed nothing");
  await follower.stop();
});

// ---------------------------------------------------------------------------------------------
// Finding 3: one verified physical directory for scope, pack and harness cwd; the stored cwd must match it
// ---------------------------------------------------------------------------------------------

/** Points `link` (a directory symlink; a junction on Windows, which needs no privilege) at `target`, replacing it. */
async function relink(link: string, target: string): Promise<void> {
  await fs.rm(link, { force: true }).catch(() => fs.rmdir(link));
  await fs.symlink(target, link, process.platform === "win32" ? "junction" : "dir");
}

/** Scripts a turn that reads `where.txt` (relative to the session's working directory) and records what the tool returned. */
function scriptRead(fx: Fixture, seen: string[]): void {
  fx.faux.setResponses([
    fauxAssistantMessage(fauxToolCall("read", { path: "where.txt" }), { stopReason: "toolUse" }),
    (context) => {
      const result = context.messages.filter((m) => m.role === "toolResult").at(-1);
      seen.push(JSON.stringify(result?.content ?? null));
      return fauxAssistantMessage(fauxText("Read it."));
    },
  ]);
}

test("daemon sessions: a session opened through a directory link works in the physical directory, so moving the link later changes nothing (finding 3)", async () => {
  const fx = await makeFixture("coop-r5-movinglink-");
  const repoA = fx.repoRoot;
  const repoB = await makeCheckout(path.join(fx.tmp, "second-checkout"));
  await fs.writeFile(path.join(repoA, "where.txt"), "checkout-A\n", "utf8");
  await fs.writeFile(path.join(repoB, "where.txt"), "checkout-B\n", "utf8");
  const link = path.join(fx.tmp, "current");
  await relink(link, repoA);
  let d: Daemon | undefined = await startDaemon(fx);
  try {
    const seen: string[] = [];
    await createSession(d, link, "s_link");
    let stream = await openStream(d, "s_link");
    scriptRead(fx, seen);
    assert.equal((await call(d, "POST", "/v1/sessions/s_link/turns", { requestId: "l1", text: "Where am I?" })).status, 200);
    await waitFor("the first turn", () => opsOf(stream, "turn_ended")[0]);
    assert.match(seen[0]!, /checkout-A/);
    stream.close();
    await d.stop();

    // The link now leads to the other checkout. Reopened through A's own path, the session still works in A.
    await relink(link, repoB);
    d = await startDaemon(fx);
    const reopened = await createSession(d, repoA, "s_link");
    assert.equal(reopened.resumed, true);
    stream = await openStream(d, "s_link");
    scriptRead(fx, seen);
    assert.equal((await call(d, "POST", "/v1/sessions/s_link/turns", { requestId: "l2", text: "And now?" })).status, 200);
    await waitFor("the second turn", () => opsOf(stream, "turn_ended")[0]);
    assert.match(seen[1]!, /checkout-A/, "the tools run in the physical directory the session was opened in");
    assert.doesNotMatch(seen[1]!, /checkout-B/);
    stream.close();
    await d.stop();

    // Through the link, which now leads to B, the session is another repository's.
    d = await startDaemon(fx);
    const viaLink = await call(d, "POST", "/v1/sessions", { repoRoot: link, sessionId: "s_link" });
    assert.equal(viaLink.status, 409, JSON.stringify(viaLink.json));
  } finally {
    await cleanup(d, fx);
  }
});

test("daemon sessions: a stored session whose working directory was stored as a link spelling is refused rather than re-resolved, with or without a binding file (finding 3)", async () => {
  const fx = await makeFixture("coop-r5-legacylink-");
  const repoA = fx.repoRoot;
  const repoB = await makeCheckout(path.join(fx.tmp, "second-checkout"));
  const link = path.join(fx.tmp, "current");
  await relink(link, repoA);
  let d: Daemon | undefined;
  try {
    // As older daemons stored a session opened through the link: the root conversation's cwd is the
    // link's spelling. Round 6 also wrote a binding file holding the resolved path; earlier ones none.
    const scope = resolveScope({ repoRoot: link, project: await loadProjectConfig(link), clientBaseDir: fx.clientBaseDir, machineDir: path.join(fx.tmp, "machine") });
    const sessionsDir = path.join(scope.paths.clientDir, "sessions");
    await fs.mkdir(sessionsDir, { recursive: true });
    for (const sessionId of ["s_legacy", "s_bound"]) {
      const coop = await openCoopHarness({ sessionId, scope, cwd: link, models: fx.models, model: fx.model, sqlitePath: path.join(sessionsDir, `${sessionId}.sqlite`) });
      fx.faux.setResponses([fauxAssistantMessage(fauxText("Stored long ago."))]);
      const first = await coop.submit("Hello", { display: { role: "user", messageId: `msg_${sessionId}` } });
      assert.equal((await first.settled).status, "done");
      assert.equal(await coop.rootCwd(), link);
      await coop.close();
    }
    await fs.writeFile(path.join(sessionsDir, "s_bound.repo.json"), JSON.stringify({ repoKey: repoA }), "utf8");

    // The link has moved to B since. The harness would run tools wherever the stored spelling leads
    // today, so neither checkout may take these sessions: every spelling is refused.
    await relink(link, repoB);
    d = await startDaemon(fx);
    for (const sessionId of ["s_legacy", "s_bound"]) {
      for (const repoRoot of [repoB, repoA, link]) {
        const res = await call(d, "POST", "/v1/sessions", { repoRoot, sessionId });
        assert.equal(res.status, 409, `${sessionId} from ${path.basename(repoRoot)}: ${JSON.stringify(res.json)}`);
        assert.equal(JSON.stringify(res.json).includes("Stored long ago."), false, "no transcript is returned");
      }
    }
    assert.equal(await readOrNull(path.join(sessionsDir, "s_legacy.repo.json")), null, "no binding was written for a guess");
  } finally {
    await cleanup(d, fx);
  }
});

test("daemon sessions: a repoRoot that cannot be resolved to a directory is refused, never opened under the spelling given (finding 3)", async () => {
  const fx = await makeFixture("coop-r5-unresolved-");
  const d = await startDaemon(fx);
  try {
    const dangling = path.join(fx.tmp, "dangling");
    await fs.mkdir(path.join(fx.tmp, "nowhere"));
    await fs.symlink(path.join(fx.tmp, "nowhere"), dangling, process.platform === "win32" ? "junction" : "dir");
    await fs.rm(path.join(fx.tmp, "nowhere"), { recursive: true });
    const notADir = path.join(fx.repoRoot, "where.txt");
    await fs.writeFile(notADir, "x", "utf8");
    // Nothing there: no pack either. Something there that is no directory: it cannot be the repository.
    const expected: [string, RegExp][] = [
      [path.join(fx.tmp, "missing"), /^No client pack: \.coop\/project\.yml does not exist\.$/],
      [dangling, /^No client pack: \.coop\/project\.yml does not exist\.$/],
      [notADir, /^repoRoot cannot be resolved to an existing directory \(ENOTDIR\)\.$/],
    ];
    for (const [repoRoot, message] of expected) {
      const res = await call(d, "POST", "/v1/sessions", { repoRoot, sessionId: "s_none" });
      assert.equal(res.status, 422, `${path.basename(repoRoot)}: ${JSON.stringify(res.json)}`);
      assert.match(res.json.error, message, path.basename(repoRoot));
    }
    assert.equal((await call(d, "GET", "/v1/sessions/s_none/snapshot")).status, 404);
    assert.equal(await readOrNull(path.join(fx.clientBaseDir, "acme", "sessions", "s_none.sqlite")), null);
  } finally {
    await cleanup(d, fx);
  }
});

test("daemon sessions: two directory names differing only in case are one repository only where the file system ignores case (finding 3)", async () => {
  const fx = await makeFixture("coop-r5-case-");
  const d = await startDaemon(fx);
  try {
    const upper = await makeCheckout(path.join(fx.tmp, "CaseRepo"));
    const lower = path.join(fx.tmp, "caserepo");
    const caseSensitive = await fs.mkdir(lower).then(
      () => true,
      () => false, // EEXIST: the same directory under another spelling
    );
    if (caseSensitive) await makeCheckout(lower);
    await createSession(d, upper, "s_case");
    const other = await call(d, "POST", "/v1/sessions", { repoRoot: lower, sessionId: "s_case" });
    if (caseSensitive) {
      assert.equal(other.status, 409, `two directories, two repositories: ${JSON.stringify(other.json)}`);
    } else {
      assert.equal(other.status, 200, `one directory, one repository: ${JSON.stringify(other.json)}`);
      assert.equal(other.json.resumed, true);
    }
  } finally {
    await cleanup(d, fx);
  }
});

// ---------------------------------------------------------------------------------------------
// Finding 6: one verified top-level directory is the write authority, checked unchanged on each write
// ---------------------------------------------------------------------------------------------

/** Opens a session, then replaces the repository directory itself (`replace`), then has an approved write of `.env` attempted. */
async function writeAfterRootReplaced(prefix: string, replace: (fx: Fixture, outside: string) => Promise<void>): Promise<{ fx: Fixture; outside: string; writes: { status: string; summary: string }[] }> {
  const fx = await makeFixture(prefix);
  const outside = path.join(fx.tmp, "outside");
  await fs.mkdir(outside, { recursive: true });
  const d = await startDaemon(fx);
  try {
    const { sessionId } = await createSession(d, fx.repoRoot);
    const stream = await openStream(d, sessionId);
    await replace(fx, outside);
    const write = fauxToolCall("write", { path: ".env", content: "LEAK=1" });
    fx.faux.setResponses([
      fauxAssistantMessage(write, { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("Waiting for approval.")),
      fauxAssistantMessage(fauxToolCall("write", { path: ".env", content: "LEAK=1" }), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("Done.")),
    ]);
    assert.equal((await call(d, "POST", `/v1/sessions/${sessionId}/turns`, { requestId: "w1", text: "Write .env" })).status, 200);
    const ask = await waitFor("approval", () => opsOf(stream, "approval_requested")[0]?.approval);
    await waitFor("the waiting answer", () => opsOf(stream, "message_added").find((op) => op.message.text === "Waiting for approval."));
    assert.equal((await call(d, "POST", `/v1/sessions/${sessionId}/approvals/${ask.approvalId}`, { approved: true })).status, 200);
    await waitFor("the turn to end", () => opsOf(stream, "turn_ended")[0]);
    stream.close();
    const writes = opsOf(stream, "tool_status").filter((op) => op.tool === "write" && op.status !== "running");
    return { fx, outside, writes };
  } finally {
    await d.stop();
  }
}

test("daemon jail: the repository directory moved away and replaced by a link after the session opened admits no write through the link (finding 6)", async () => {
  const { fx, outside, writes } = await writeAfterRootReplaced("coop-r5-rootlink-", async (fx, outside) => {
    await fs.rename(fx.repoRoot, `${fx.repoRoot}-moved`);
    await fs.symlink(outside, fx.repoRoot, process.platform === "win32" ? "junction" : "dir");
  });
  try {
    assert.equal(await readOrNull(path.join(outside, ".env")), null, "nothing was written outside the repository");
    assert.equal(await readOrNull(path.join(`${fx.repoRoot}-moved`, ".env")), null);
    assert.equal(writes.length, 2, JSON.stringify(writes));
    assert.equal(writes[1]!.status, "error", "the approved retry was refused");
    assert.match(writes[1]!.summary, /repository root changed since the session opened/);
  } finally {
    await fs.rm(fx.tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("daemon jail: the repository directory replaced by another directory of the same name admits no write; its identity is checked (finding 6)", async () => {
  const { fx, writes } = await writeAfterRootReplaced("coop-r5-rootswap-", async (fx) => {
    await fs.rename(fx.repoRoot, `${fx.repoRoot}-old`);
    await fs.mkdir(fx.repoRoot);
  });
  try {
    assert.equal(await readOrNull(path.join(fx.repoRoot, ".env")), null, "nothing was written into the replacement");
    assert.equal(writes[1]?.status, "error", JSON.stringify(writes));
    assert.match(writes[1]!.summary, /repository root changed since the session opened/);
  } finally {
    await fs.rm(fx.tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("dirWithinRoots: an output directory is judged against the root verified when the scope was resolved, not against where a link leads now (finding 6)", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "coop-r5-clidir-"));
  try {
    const repo = path.join(tmp, "repo");
    const outside = path.join(tmp, "outside");
    await fs.mkdir(path.join(repo, "docs"), { recursive: true });
    await fs.mkdir(path.join(outside, "docs"), { recursive: true });
    const link = path.join(tmp, "current");
    await relink(link, repo);
    const authority = await verifyRepositoryRoot(link);
    assert.equal(authority.path, repo);
    const roots = [link, path.join(link, "docs")];
    assert.equal(await dirWithinRoots("docs", link, roots, "outputDir", authority), path.join(link, "docs"), "inside while the link leads to the repository");
    await relink(link, outside);
    await assert.rejects(dirWithinRoots("docs", link, roots, "outputDir", authority), /outputDir/);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("containment roots: two spellings of one Windows directory keep one root, not none (finding 6)", () => {
  assert.deepEqual(containmentRoots(["C:\\work\\Repo", "C:\\work\\repo", "C:\\work\\Repo\\docs"], path.win32), ["C:\\work\\Repo"]);
  assert.deepEqual(containmentRoots(["C:\\work\\repo\\docs", "C:\\work\\REPO"], path.win32), ["C:\\work\\REPO"]);
  assert.deepEqual(containmentRoots(["/srv/a", "/srv/b", "/srv/a/x"], path.posix), ["/srv/a", "/srv/b"]);
});

test("GuardedEnv on Windows: a scope listing its root in two case spellings still admits writes inside it (finding 6)", async (t) => {
  if (process.platform !== "win32") {
    t.skip("two spellings of one directory exist only where names ignore case; the rule is covered with path.win32 on every OS above");
    return;
  }
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "coop-r5-wincase-"));
  try {
    const repoRoot = await makeCheckout(path.join(tmp, "Repo"));
    const scope = resolveScope({ repoRoot, project: await loadProjectConfig(repoRoot), clientBaseDir: path.join(tmp, "clients"), machineDir: path.join(tmp, "machine") });
    const env = new GuardedEnv({ readFile: async () => "", writeFile: async () => undefined, exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }) }, {
      ...scope,
      allowedWriteRoots: [repoRoot, repoRoot.toUpperCase()],
    });
    assert.equal(await env.assertWithinAllowedRoots(path.join(repoRoot, "docs", "a.md")), path.join(repoRoot, "docs", "a.md"));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// ---------------------------------------------------------------------------------------------
// Finding 7: the grant binds the full real path of each path argument, parent directories included
// ---------------------------------------------------------------------------------------------

test("daemon approvals: a parent directory junction moved between two directories of the repository while the person decides asks again; the old grant never writes the new file (finding 7)", async () => {
  const fx = await makeFixture("coop-r5-parentlink-");
  const d = await startDaemon(fx);
  try {
    const { sessionId } = await createSession(d, fx.repoRoot);
    const stream = await openStream(d, sessionId);
    const d1 = path.join(fx.repoRoot, "d1");
    const d2 = path.join(fx.repoRoot, "d2");
    await fs.mkdir(d1);
    await fs.mkdir(d2);
    await fs.writeFile(path.join(d1, ".env"), "ONE=1\n", "utf8");
    await fs.writeFile(path.join(d2, ".env"), "TWO=2\n", "utf8");
    const current = path.join(fx.repoRoot, "current");
    await relink(current, d1); // a directory junction on Windows: no privilege needed

    const write = { path: "current/.env", content: "X=1\n" };
    fx.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("write", write), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("Waiting for approval.")),
      fauxAssistantMessage(fauxToolCall("write", write), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("Blocked again.")),
      fauxAssistantMessage(fauxToolCall("write", write), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("Written.")),
    ]);
    await call(d, "POST", `/v1/sessions/${sessionId}/turns`, { requestId: "p1", text: "Update the current env" });
    const ask = await waitFor("approval", () => opsOf(stream, "approval_requested")[0]?.approval);
    assert.ok(ask.decision.targets?.includes(path.join(d1, ".env")), `the person is shown the real file: ${JSON.stringify(ask.decision.targets)}`);
    await waitFor("the waiting answer", () => opsOf(stream, "message_added").find((op) => op.message.text === "Waiting for approval."));

    // While the person decides, the junction is moved to the other directory.
    await relink(current, d2);
    assert.equal((await call(d, "POST", `/v1/sessions/${sessionId}/approvals/${ask.approvalId}`, { approved: true })).status, 200);

    const again = await waitFor("a fresh approval for the new file", () => opsOf(stream, "approval_requested")[1]?.approval);
    assert.ok(again.decision.targets?.includes(path.join(d2, ".env")), `the fresh decision shows d2: ${JSON.stringify(again.decision.targets)}`);
    assert.equal(await readOrNull(path.join(d2, ".env")), "TWO=2\n", "the old grant did not write the new file");
    assert.equal(await readOrNull(path.join(d1, ".env")), "ONE=1\n");

    // Approving what is shown now, with the junction left as it is: the retry runs.
    await waitFor("the second waiting answer", () => opsOf(stream, "message_added").find((op) => op.message.text === "Blocked again."));
    assert.equal((await call(d, "POST", `/v1/sessions/${sessionId}/approvals/${again.approvalId}`, { approved: true })).status, 200);
    const ended = await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);
    assert.equal(ended.reason, "answered");
    assert.equal(await readOrNull(path.join(d2, ".env")), "X=1\n", "the grant for the shown file was used");
    assert.equal(await readOrNull(path.join(d1, ".env")), "ONE=1\n");
    stream.close();
  } finally {
    await cleanup(d, fx);
  }
});

test("approval ledger: a grant holds only while each path argument reaches the real path it was shown with, argument by argument (finding 7)", () => {
  const cwd = path.resolve(os.tmpdir(), "coop-ledger5-repo");
  const args = { path: "current/.env", content: "X=1" };
  const one = { path: path.join(cwd, "d1", ".env") };
  const two = { path: path.join(cwd, "d2", ".env") };
  const call = (realPaths?: Record<string, string>) => ({ conversationId: 0, cwd, nested: false, ...(realPaths ? { realPaths } : {}) });

  const ledger = new ApprovalLedger({ defaultCwd: cwd });
  ledger.grant("write", args, { conversationId: 0, cwd, realPaths: one });
  assert.equal(ledger.consume("write", args, call(two)), false, "the junction now leads to d2: no grant");
  assert.equal(ledger.consume("write", args, call()), false, "no link at all now: no grant either");
  assert.equal(ledger.consume("write", args, call({ file_path: one.path })), false, "the same real path under another argument is another binding");
  assert.equal(ledger.consume("write", args, call(one)), true, "the same real path: the grant is used");
  assert.equal(ledger.consume("write", args, call(one)), false, "one shot");

  // A call through no link binds to no real path, as before.
  ledger.grant("write", { path: ".env", content: "A=1" }, { conversationId: 0, cwd });
  assert.equal(ledger.consume("write", { path: ".env", content: "A=1" }, call({})), true);
});

test("realPathTargets: a link inside the repository binds its full real path; a spelling differing only in case binds nothing where the directory ignores case (finding 7)", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "coop-r5-targets-"));
  try {
    const repo = path.join(tmp, "repo");
    await fs.mkdir(path.join(repo, "Docs"), { recursive: true });
    await fs.mkdir(path.join(repo, "d1"));
    await relink(path.join(repo, "current"), path.join(repo, "d1"));

    // A parent link inside the repository: bound, for that argument.
    const viaLink = await realPathTargets({ path: path.join(repo, "current", ".env") }, repo);
    assert.deepEqual(viaLink.realPaths, { path: path.join(repo, "d1", ".env") });
    assert.deepEqual(viaLink.aliases, [path.join(repo, "d1", ".env")]);
    // No link: nothing bound, so grants made from the raw call still match.
    assert.deepEqual(await realPathTargets({ path: path.join(repo, "Docs", "a.md") }, repo), { aliases: [], realPaths: {} });

    // DOCS next to Docs: on a case-sensitive file system it can only be a link (here: to Docs), which is bound;
    // where names ignore case it is the same directory under another spelling, which binds nothing.
    const caseSensitive = await fs.symlink(path.join(repo, "Docs"), path.join(repo, "DOCS"), process.platform === "win32" ? "junction" : "dir").then(
      () => true,
      () => false, // EEXIST: DOCS already names Docs
    );
    const spelled = await realPathTargets({ path: path.join(repo, "DOCS", "a.md") }, repo);
    if (caseSensitive) assert.deepEqual(spelled.realPaths, { path: path.join(repo, "Docs", "a.md") });
    else assert.deepEqual(spelled, { aliases: [], realPaths: {} });
  } finally {
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// ---------------------------------------------------------------------------------------------
// Finding 8: an explicitly non-production destination with a neutral name, paired with production, is refused
// ---------------------------------------------------------------------------------------------

test("sqlsc deploy: a workspace the pack marks nonprod, neutral in name, paired with a production target is refused as ambiguous (finding 8)", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "coop-r5-nonprod-"));
  try {
    const pack = [
      "schema_version: 1",
      'client_id: "acme"',
      "repositories: []",
      "fabric:",
      "  environments:",
      "    prod: { workspace: Acme-Prod, tier: production }",
      "    analytics: { workspace: Acme-Analytics, tier: nonprod }",
      "",
    ].join("\n");
    const repoRoot = await makeCheckout(path.join(tmp, "repo"), pack);
    const scope = resolveScope({ repoRoot, project: await loadProjectConfig(repoRoot), clientBaseDir: path.join(tmp, "clients"), machineDir: path.join(tmp, "machine") });
    assert.deepEqual(scope.guardrails.nonproductionTargets, ["analytics", "Acme-Analytics"]);
    const classify = createSqlscMutateTool().contract.classifyArgs!;
    for (const [environment, target] of [
      ["Acme-Analytics", "Acme-Prod"],
      ["Acme-Prod", "Acme-Analytics"],
      ["analytics", "prod"],
    ] as const) {
      const res = classify({ subcommand: "deploy", environment, target }, scope);
      assert.equal(res.action, "deny", `${environment} + ${target}: ${JSON.stringify(res)}`);
      assert.equal(res.effectiveCapability, "prod_mutation");
    }
    // An undeclared, neutral destination with production is no evidence of non-production: it still needs a typed permit.
    const undeclared = classify({ subcommand: "deploy", environment: "Acme-Other", target: "Acme-Prod" }, scope);
    assert.equal(undeclared.action, undefined);
    assert.equal(undeclared.effectiveCapability, "prod_mutation");
    // The declared non-production workspace on its own is an ordinary non-production deploy.
    const alone = classify({ subcommand: "deploy", environment: "Acme-Analytics" }, scope);
    assert.equal(alone.effectiveCapability, "write_external");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// ---------------------------------------------------------------------------------------------
// Review 5 minors that are one-liners: listen errors, the bound loopback Host, a throwing sign-in
// lookup, and control characters in pack values echoed in a message
// ---------------------------------------------------------------------------------------------

test("daemon server: a listen error rejects start() instead of escaping as an unhandled error; a 127.0.0.x bind answers the URL it returns (review 5 minor)", async (t) => {
  const hub = new SessionHub();
  const first = new CoopDaemonServer({ hub, bearerToken: TOKEN });
  const { port } = await first.start();
  try {
    const second = new CoopDaemonServer({ hub, bearerToken: TOKEN, port });
    await assert.rejects(second.start(), /EADDRINUSE/);
  } finally {
    await first.stop();
  }

  const other = new CoopDaemonServer({ hub, bearerToken: TOKEN, host: "127.0.0.2" });
  const started = await other.start().catch((error: NodeJS.ErrnoException) => error);
  if (started instanceof Error) {
    // macOS configures only 127.0.0.1 on its loopback interface by default.
    assert.equal(started.code, "EADDRNOTAVAIL", String(started));
    t.diagnostic("127.0.0.2 is not configured on this machine; the bound-Host part was not exercised");
    return;
  }
  try {
    const res = await fetch(`${started.url}/v1/health`, { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(res.status, 200, `the URL start() returned is answered: ${started.url}`);
  } finally {
    await other.stop();
  }
});

test("daemon turns: a sign-in lookup that throws before returning a promise still ends the turn, with no unhandled rejection (review 5 minor)", async () => {
  const fx = await makeFixture("coop-r5-signinthrow-");
  const seen: unknown[] = [];
  const onRejection = (reason: unknown) => seen.push(reason);
  process.on("unhandledRejection", onRejection);
  let lookups = 0;
  const d = await startDaemon(fx, {
    modelFactory: () => ({
      models: fx.models,
      model: fx.model,
      signInProblem: () => {
        lookups += 1;
        throw new Error("credential lookup failed synchronously");
      },
    }),
  });
  try {
    const { sessionId } = await createSession(d, fx.repoRoot);
    const stream = await openStream(d, sessionId);
    fx.faux.setResponses([fauxAssistantMessage(fauxText(""), { stopReason: "error", errorMessage: "Bad request: unsupported parameter" })]);
    assert.equal((await call(d, "POST", `/v1/sessions/${sessionId}/turns`, { requestId: "e1", text: "Hello" })).status, 200);
    const ended = await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);
    assert.equal(ended.reason, "model_error");
    // No sign-in message could be found, so the line names the kind of error, never the provider's text.
    assert.equal(ended.message, "The model service rejected the request.");
    assert.deepEqual(ended.error, { category: "bad_request" });
    assert.equal(ended.signIn, undefined, "not a sign-in line");
    assert.equal(lookups, 1, "the sign-in lookup was made (and threw) once");
    assert.equal((await snapshotOf(d, sessionId)).busy, false);
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    assert.deepEqual(seen.map(String), [], "no unhandled rejection");
    stream.close();
  } finally {
    process.off("unhandledRejection", onRejection);
    await cleanup(d, fx);
  }
});

// Built from a string so the source holds no raw separator characters.
const CONTROL_CHARACTERS = new RegExp("[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]");

test("client pack: DEL, C1 controls and line separators in an echoed pack value are escaped (review 5 minor)", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "coop-r5-del-"));
  try {
    const raw = "x\u007fy\u0085z\u2028w";
    const cases: [string, string][] = [
      ["committable rule", `schema_version: 1\nclient_id: acme\nrepositories: []\nguardrails:\n  committable_doc_paths: [${JSON.stringify(raw + "/")}]\n`],
      ["repository path", `schema_version: 1\nclient_id: acme\nrepositories: [{ name: x, path: ${JSON.stringify("../" + raw)}, role: other }]\n`],
    ];
    const hub = new SessionHub({ clientBaseDir: path.join(tmp, "clients"), machineDir: path.join(tmp, "machine") });
    for (const [label, pack] of cases) {
      const repoRoot = await makeCheckout(path.join(tmp, label.replace(/\W+/g, "-")), pack);
      await assert.rejects(hub.openSession({ repoRoot }), (error: { status?: number; message: string }) => {
        assert.equal(error.status, 422, `${label}: ${error.message}`);
        assert.ok(!CONTROL_CHARACTERS.test(error.message), `${label}: ${JSON.stringify(error.message)}`);
        assert.match(error.message, /x\\u007fy\\u0085z\\u2028w/, label);
        return true;
      });
    }
    await hub.close();
  } finally {
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("daemon turns: a model error with no sign-in problem ends the turn with its category and status, not the provider's text", async () => {
  const fx = await makeFixture("coop-r5-modelerr-");
  const d = await startDaemon(fx);
  try {
    const { sessionId } = await createSession(d, fx.repoRoot);
    const stream = await openStream(d, sessionId);
    fx.faux.setResponses([fauxAssistantMessage(fauxText(""), { stopReason: "error", errorMessage: "Bad request: context length exceeded\u001b[2J: 412000 tokens " + "x".repeat(400) })]);
    assert.equal((await call(d, "POST", `/v1/sessions/${sessionId}/turns`, { requestId: "e1", text: "Hello" })).status, 200);
    const ended = await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);
    assert.equal(ended.reason, "model_error");
    assert.equal(ended.message, "The conversation is too long for this model. Start a new session, or pick a model with a larger context.");
    assert.deepEqual(ended.error, { category: "context_too_long" });
    assert.doesNotMatch(JSON.stringify(ended), /412000|Bad request|xxxx/, "none of the provider's text is sent");
    stream.close();
  } finally {
    await cleanup(d, fx);
  }
});

test("daemon turns: a provider error that echoes a key or a credential path sends none of it", async () => {
  const fx = await makeFixture("coop-r5-modelerr-echo-");
  const d = await startDaemon(fx);
  try {
    const { sessionId } = await createSession(d, fx.repoRoot);
    const stream = await openStream(d, sessionId);
    const fakeKey = "sk-ant-api03-" + "Z".repeat(40);
    fx.faux.setResponses([fauxAssistantMessage(fauxText(""), {
      stopReason: "error",
      errorMessage: `401 {"error":{"message":"invalid x-api-key","request":"https://api.example.test/v1/messages?key=${fakeKey}","api_key":"${fakeKey}","file":"/home/acme/.config/acme/credentials.json"}}`,
    })]);
    assert.equal((await call(d, "POST", `/v1/sessions/${sessionId}/turns`, { requestId: "e1", text: "Hello" })).status, 200);
    const ended = await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);
    assert.deepEqual(ended.error, { category: "auth", status: 401 });
    assert.equal(ended.message, "The model service refused the credentials for this provider. (HTTP 401)");
    const sent = JSON.stringify(opsOf(stream, "turn_ended"));
    for (const leak of ["sk-ant", "ZZZZ", "credentials.json", "/home/acme", "api.example.test", "x-api-key"]) {
      assert.ok(!sent.includes(leak), `${leak} is not sent`);
    }
    stream.close();
  } finally {
    await cleanup(d, fx);
  }
});
