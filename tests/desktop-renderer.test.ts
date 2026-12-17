import test from "node:test";
import assert from "node:assert/strict";

import type { PendingApproval, StreamFrame } from "../packages/daemon/src/index.ts";
import { ALLOWED_TAGS, h, mount, type VNode } from "../apps/desktop/src/renderer/dom.ts";
import { commandForKey, ShownCard, type KeyContext, type KeyInput } from "../apps/desktop/src/renderer/keys.ts";
import { parseMarkdownLite } from "../apps/desktop/src/renderer/markup.ts";
import { Outbox } from "../apps/desktop/src/renderer/queue.ts";
import { activeCard, answerable, initialViewState, reduce, type ViewState } from "../apps/desktop/src/renderer/state.ts";
import { renderQueue, renderStream, requestText, shownRequest, TOOL_LINE_MAX } from "../apps/desktop/src/renderer/view.ts";
import { shownWhole } from "../apps/desktop/src/renderer/state.ts";
import { PageKeys } from "../apps/desktop/src/renderer/page-keys.ts";
import { reviewDecisionBody } from "../apps/desktop/src/renderer/change-set-card.ts";

import { ArtifactsView } from "../apps/desktop/src/renderer/artifacts.ts";
import { formatArtifactTime, renderMain, renderArtifacts } from "../apps/desktop/src/renderer/view.ts";
import type { ArtifactRow, ArtifactsPage, CoopBridge, DaemonResponse, HostStatus } from "../apps/desktop/src/shared/bridge.ts";
// ---------------------------------------------------------------- helpers

type Op = Extract<StreamFrame, { type: "delta" }>["op"];

function snapshot(extra: Partial<Extract<StreamFrame, { type: "snapshot" }>["snapshot"]> = {}): StreamFrame {
  return {
    type: "snapshot",
    snapshot: {
      sessionId: "s_1",
      clientId: "acme",
      seq: 0,
      workflow: {} as never,
      messages: [],
      busy: false,
      pendingApprovals: [],
      pendingQuestions: [],
      ...extra,
    },
  };
}

function approval(id: string, callId: string, action: "require_approval" | "require_prod_permit", command: string): PendingApproval {
  return {
    approvalId: id,
    sessionId: "s_1",
    turnId: callId,
    toolName: "bash",
    args: { command },
    decision: { action, effectiveCapability: action === "require_prod_permit" ? "prod_mutation" : "destructive", replay: "unsafe", reason: "test" } as never,
    createdAt: "2026-12-06T00:00:00Z",
  };
}

/** Feeds a snapshot, then each op as the next delta. */
function run(ops: Op[], start: ViewState = reduce(initialViewState(), { type: "frame", frame: snapshot() })): ViewState {
  let state = start;
  for (const op of ops) state = reduce(state, { type: "frame", frame: { type: "delta", seq: state.seq + 1, op } });
  return state;
}

/** A recording stand-in for `document`: elements keep their tag, attributes and children. */
interface FakeEl {
  tag: string;
  attrs: Map<string, string>;
  children: (FakeEl | { text: string })[];
}
const fakeDoc = {
  createElement(tag: string) {
    const el: FakeEl & { setAttribute(n: string, v: string): void; appendChild(c: FakeEl): FakeEl } = {
      tag,
      attrs: new Map(),
      children: [],
      setAttribute(n, v) {
        this.attrs.set(n, v);
      },
      appendChild(c) {
        this.children.push(c);
        return c;
      },
    };
    return el;
  },
  createTextNode(text: string) {
    return { text };
  },
};
function mountAll(nodes: VNode[]): FakeEl {
  const root: FakeEl = { tag: "root", attrs: new Map(), children: [] };
  for (const n of nodes) root.children.push(mount(fakeDoc as never, n) as never);
  return root;
}
function elements(node: FakeEl | { text: string }, out: FakeEl[] = []): FakeEl[] {
  if ("tag" in node) {
    out.push(node);
    for (const c of node.children) elements(c, out);
  }
  return out;
}
function textOf(node: FakeEl | { text: string }): string {
  return "text" in node ? node.text : node.children.map(textOf).join("");
}
function texts(node: FakeEl | { text: string }, out: string[] = []): string[] {
  if ("text" in node) out.push(node.text);
  else for (const c of node.children) texts(c, out);
  return out;
}

// ---------------------------------------------------------------- reducer

test("desktop reducer: a snapshot replaces the view; deltas build the chat in order", () => {
  const pending = approval("apr_1", "call_1", "require_approval", "node --version");
  let state = reduce(initialViewState(), {
    type: "frame",
    frame: snapshot({
      seq: 4,
      busy: true,
      messages: [{ id: "m1", ts: "t", role: "user", text: "hi" }],
      pendingApprovals: [pending],
    }),
  });
  assert.equal(state.ready, true);
  assert.equal(state.busy, true);
  assert.deepEqual(
    state.items.map((i) => i.kind),
    ["message", "approval"],
  );
  assert.deepEqual(activeCard(state), { kind: "approval", approvalId: "apr_1" });

  // A repeated or older delta changes nothing; a newer one applies.
  const stale = reduce(state, { type: "frame", frame: { type: "delta", seq: 4, op: { kind: "turn_ended", reason: "answered" } } });
  assert.equal(stale, state);
  state = reduce(state, { type: "frame", frame: { type: "delta", seq: 5, op: { kind: "approval_resolved", approvalId: "apr_1", approved: true } } });
  assert.equal(state.items[1]!.kind === "approval" && state.items[1]!.outcome, "approved");
  assert.equal(activeCard(state), null);

  // A later snapshot (reconnect) starts again from what it says.
  state = reduce(state, { type: "frame", frame: snapshot({ seq: 9 }) });
  assert.deepEqual(state.items, []);
  assert.equal(state.busy, false);
});

test("desktop reducer: deltas before the first snapshot are ignored", () => {
  const state = reduce(initialViewState(), {
    type: "frame",
    frame: { type: "delta", seq: 1, op: { kind: "message_added", message: { id: "m", ts: "t", role: "user", text: "x" } } },
  });
  assert.deepEqual(state.items, []);
});

test("desktop reducer: streamed text replaces (never appends), and the final message completes the same item", () => {
  const state = run([
    { kind: "message_added", message: { id: "u1", ts: "t", role: "user", text: "q" } },
    { kind: "assistant_text", messageId: "a1", text: "Hel", final: false },
    { kind: "assistant_text", messageId: "a1", text: "Hello wor", final: false },
  ]);
  assert.equal(state.busy, true);
  const streaming = state.items[1]!;
  assert.ok(streaming.kind === "message" && streaming.text === "Hello wor" && streaming.streaming);
  const done = run(
    [
      { kind: "assistant_text", messageId: "a1", text: "Hello world", final: true },
      { kind: "message_added", message: { id: "a1", ts: "t", role: "assistant", text: "Hello world" } },
      { kind: "turn_ended", reason: "answered" },
    ],
    state,
  );
  assert.equal(done.items.length, 2, "the final message_added does not add a second copy");
  const answer = done.items[1]!;
  assert.ok(answer.kind === "message" && answer.text === "Hello world" && !answer.streaming);
  assert.equal(done.busy, false);
  assert.ok(!done.items.some((i) => i.kind === "notice"), "an answered turn needs no notice");
});

test("desktop reducer: a blocked call's tool line stays above its card, and its status updates in place", () => {
  const state = run([
    { kind: "approval_requested", approval: approval("apr_p", "call_p", "require_prod_permit", "sqlsc deploy --target prod") },
    { kind: "tool_status", callId: "call_p", tool: "bash", status: "error", summary: "require_prod_permit: blocked" },
    { kind: "tool_status", callId: "call_2", tool: "bash", status: "running", summary: "node --version" },
    { kind: "approval_requested", approval: approval("apr_o", "call_2", "require_approval", "node --version") },
  ]);
  assert.deepEqual(
    state.items.map((i) => (i.kind === "tool" ? `tool:${i.callId}:${i.status}` : i.kind === "approval" ? `card:${i.approval.approvalId}` : i.kind)),
    ["tool:call_p:error", "card:apr_p", "tool:call_2:running", "card:apr_o"],
  );
  assert.deepEqual(activeCard(state), { kind: "prod", approvalId: "apr_p" }, "the oldest pending card is active");
  const dismissed = reduce(state, { type: "dismiss", approvalId: "apr_p" });
  assert.deepEqual(activeCard(dismissed), { kind: "approval", approvalId: "apr_o" }, "dismissing passes the keys to the next card");
});

test("desktop reducer: a turn that ends badly says why, with the daemon's sign-in line", () => {
  const signIn = 'No ChatGPT Business ("openai-codex") sign-in is stored for the daemon: sign in, then submit again.';
  const failed = run([{ kind: "turn_ended", reason: "model_error", message: signIn }], reduce(run([]), { type: "turn_started" }));
  assert.equal(failed.busy, false);
  const line = failed.items.at(-1)!;
  assert.ok(line.kind === "notice" && line.tone === "error");
  assert.equal(line.text, `The turn ended: model_error. ${signIn}`);

  const stopped = run([{ kind: "turn_ended", reason: "aborted" }]).items.at(-1)!;
  assert.ok(stopped.kind === "notice" && stopped.tone === "info" && stopped.text.startsWith("Stopped"));
});

test("desktop reducer: ops it does not know are skipped, and the stream goes on", () => {
  const state = run([
    { kind: "some_future_op", detail: 1 } as unknown as Op,
    { kind: "message_added", message: { id: "m", ts: "t", role: "user", text: "after" } },
  ]);
  assert.equal(state.seq, 2);
  assert.equal(state.items.length, 1);
});

// ---------------------------------------------------------------- queue

interface Sent {
  requestId: string;
  text: string;
  answer(status: number, body?: unknown): void;
  fail(error: Error): void;
}

function harness() {
  const sent: Sent[] = [];
  let n = 0;
  let started = 0;
  const outbox = new Outbox({
    send: (requestId, text) =>
      new Promise((resolve, reject) => {
        sent.push({ requestId, text, answer: (status, body = {}) => resolve({ status, body }), fail: reject });
      }),
    newId: () => `id${++n}`,
    onChange: () => undefined,
    onStarted: () => started++,
  });
  return { outbox, sent, started: () => started };
}

/** Lets the outbox's awaited send settle. */
const settle = () => new Promise((r) => setImmediate(r));

test("desktop queue: while a turn runs, Enter queues; turn_ended sends the next, one at a time, oldest first", async () => {
  const { outbox, sent, started } = harness();
  outbox.submit("first");
  assert.equal(sent.length, 1, "idle: sent at once");
  sent[0]!.answer(200);
  await settle();
  assert.equal(started(), 1);
  assert.deepEqual(outbox.items, []);

  outbox.submit("second");
  outbox.submit("third");
  assert.equal(sent.length, 1, "busy: nothing more is sent");
  assert.deepEqual(outbox.items.map((m) => m.text), ["second", "third"]);

  outbox.turnEnded();
  assert.equal(sent.length, 2);
  assert.equal(sent[1]!.text, "second");
  sent[1]!.answer(200);
  await settle();
  assert.equal(sent.length, 2, "the third waits for the second's turn to end");
  outbox.turnEnded();
  assert.equal(sent[2]!.text, "third");
  sent[2]!.answer(200);
  await settle();
  assert.deepEqual(outbox.items, []);
});

test("desktop queue: a 409 keeps the message queued, unmarked, and the same requestId goes out after turn_ended", async () => {
  const { outbox, sent } = harness();
  outbox.submit("hello");
  sent[0]!.answer(409, { error: "Session is busy" });
  await settle();
  assert.equal(outbox.items.length, 1);
  assert.equal(outbox.items[0]!.error, undefined, "busy is not an error");
  await settle();
  assert.equal(sent.length, 1, "no retry until the turn ends");
  outbox.turnEnded();
  assert.equal(sent.length, 2);
  assert.equal(sent[1]!.requestId, sent[0]!.requestId, "the retry is idempotent");
  sent[1]!.answer(200);
  await settle();
  assert.deepEqual(outbox.items, []);
});

test("desktop queue: a turn that ends while the request is out leaves the session free for the next message", async () => {
  const { outbox, sent, started } = harness();
  outbox.submit("quick");
  outbox.submit("next");
  outbox.turnEnded(); // the fast turn's turn_ended overtakes the 200
  sent[0]!.answer(200);
  await settle();
  assert.equal(started(), 0, "the turn already ended");
  assert.equal(sent.length, 2, "the next message went out at once");
  assert.equal(sent[1]!.text, "next");
});

test("desktop queue: nothing is lost on error; it stays, marked, until a retry or the next turn_ended", async () => {
  const { outbox, sent } = harness();
  outbox.submit("keep me");
  sent[0]!.answer(503, { error: "The daemon is shutting down" });
  await settle();
  assert.equal(outbox.items.length, 1);
  assert.match(outbox.items[0]!.error!, /503.*shutting down/);
  outbox.submit("and me");
  assert.equal(sent.length, 1, "paused after a failure");
  outbox.retry();
  assert.equal(sent.length, 2);
  assert.equal(sent[1]!.text, "keep me");
  sent[1]!.fail(new Error("IPC closed"));
  await settle();
  assert.deepEqual(outbox.items.map((m) => m.text), ["keep me", "and me"]);
  assert.match(outbox.items[0]!.error!, /no answer.*IPC closed/);
  outbox.turnEnded();
  assert.equal(sent.length, 3, "turn_ended retries too");
});

test("desktop queue: queued messages can be edited (new requestId) and removed, but not while sending", async () => {
  const { outbox, sent } = harness();
  outbox.sync(true); // a snapshot said busy
  outbox.submit("one");
  outbox.submit("two");
  outbox.submit("three");
  assert.equal(sent.length, 0);
  const [one, two, three] = outbox.items;
  const oldRequest = two!.requestId;
  outbox.edit(two!.id, "two, edited");
  assert.equal(outbox.items[1]!.text, "two, edited");
  assert.notEqual(outbox.items[1]!.requestId, oldRequest);
  outbox.edit(two!.id, "   ");
  assert.equal(outbox.items[1]!.text, "two, edited", "an empty edit is ignored");
  outbox.remove(three!.id);
  assert.deepEqual(outbox.items.map((m) => m.text), ["one", "two, edited"]);

  outbox.sync(false);
  assert.equal(sent.length, 1);
  outbox.edit(one!.id, "changed while sending");
  outbox.remove(one!.id);
  assert.equal(outbox.items[0]!.text, "one", "a message being sent is left alone");
  sent[0]!.answer(200);
  await settle();
  assert.deepEqual(outbox.items.map((m) => m.text), ["two, edited"]);
});

test("desktop queue: Enter sends what the box holds when the page handles it; two Enters cannot send one message twice", async () => {
  // The smoke's flake: a second message's text reached the box before the first Enter was handled, so
  // that Enter took both texts as one message and the second Enter found an empty box. That is the
  // page acting on what it was given; here the order is the page's own, and nothing is lost or doubled.
  const { outbox, sent } = harness();
  outbox.sync(true); // a turn runs: Enter queues
  outbox.submit("after the demo, say hello");
  outbox.retry(); // a second Enter on an empty box
  outbox.submit("remove me");
  outbox.retry();
  assert.deepEqual(outbox.items.map((m) => m.text), ["after the demo, say hello", "remove me"]);
  assert.equal(sent.length, 0, "Enter on an empty box sends nothing while busy");

  outbox.turnEnded();
  outbox.retry(); // Enter again while the head is out
  outbox.retry();
  assert.equal(sent.length, 1, "the head goes out once");
  sent[0]!.answer(200);
  await settle();
  outbox.turnEnded();
  outbox.retry();
  assert.deepEqual(sent.map((s) => s.text), ["after the demo, say hello", "remove me"]);
});

test("desktop queue: a 409 whose turn ended while the request was out goes out again at once, same requestId, once", async () => {
  const { outbox, sent } = harness();
  outbox.submit("hello");
  outbox.submit("then this");
  outbox.turnEnded(); // the turn that refused it ends before the 409 is back
  sent[0]!.answer(409, { error: "Session is busy" });
  await settle();
  assert.equal(sent.length, 2, "no turn_ended is left to wait for");
  assert.equal(sent[1]!.requestId, sent[0]!.requestId);
  assert.equal(sent[1]!.text, "hello");
  sent[1]!.answer(200);
  await settle();
  assert.equal(sent.length, 2, "the next waits for this turn");
  assert.deepEqual(outbox.items.map((m) => m.text), ["then this"]);
});

test("desktop queue: a retry the daemon already took (duplicate) does not wait for a turn_ended that came before it", async () => {
  // The first answer was lost after the daemon admitted the turn; the turn ran and ended while the
  // message sat marked; turn_ended sends it again with the same requestId and the daemon says duplicate.
  const { outbox, sent, started } = harness();
  outbox.submit("first");
  outbox.submit("second");
  sent[0]!.answer(0, { error: "The daemon could not be reached." });
  await settle();
  assert.match(outbox.items[0]!.error!, /no answer/);
  outbox.turnEnded(); // the turn "first" started is over
  assert.equal(sent.length, 2);
  assert.equal(sent[1]!.requestId, sent[0]!.requestId);
  sent[1]!.answer(200, { accepted: true, duplicate: true });
  await settle();
  assert.equal(started(), 0, "no new turn started");
  assert.equal(sent.length, 3, "the queue goes on: nothing else will end");
  assert.equal(sent[2]!.text, "second");
  sent[2]!.answer(200, { accepted: true, duplicate: false });
  await settle();
  assert.equal(started(), 1);
  assert.deepEqual(outbox.items, []);
});

test("desktop queue: Stop with a queue: the aborted turn's turn_ended sends the head once; the rest wait their turn", async () => {
  const { outbox, sent } = harness();
  outbox.sync(true);
  outbox.submit("one");
  outbox.submit("two");
  outbox.turnEnded(); // reason "aborted": the session is free all the same
  assert.deepEqual(sent.map((s) => s.text), ["one"]);
  sent[0]!.answer(200);
  await settle();
  assert.deepEqual(outbox.items.map((m) => m.text), ["two"]);
  assert.equal(sent.length, 1);
});

// ---------------------------------------------------------------- keys

const key = (k: string, mods: Partial<KeyInput> = {}): KeyInput => ({
  key: k,
  ctrlKey: false,
  altKey: false,
  metaKey: false,
  shiftKey: false,
  isComposing: false,
  ...mods,
});
const ctx = (extra: Partial<KeyContext> = {}): KeyContext => ({ focus: { zone: "page" }, card: null, busy: false, canOpenClient: false, ...extra });
const ordinary = { kind: "approval" as const, approvalId: "apr_o" };
const prod = { kind: "prod" as const, approvalId: "apr_p" };

test("desktop keys: card keys never fire while typing in the composer", () => {
  const c = ctx({ focus: { zone: "composer" }, card: ordinary, busy: true });
  for (const k of ["y", "n", "c", "e", "o", "Delete"]) assert.equal(commandForKey(key(k), c), null, k);
  assert.deepEqual(commandForKey(key("Enter"), c), { type: "send" });
  assert.equal(commandForKey(key("Enter", { shiftKey: true }), c), null, "Shift+Enter is a new line");
  assert.deepEqual(commandForKey(key("Escape"), c), { type: "leave-composer" });
  assert.equal(commandForKey(key("Enter", { isComposing: true }), c), null, "an IME composition keeps its Enter");
});

test("desktop keys: y/n act only on an ordinary approval that is the active card; there is no edit key", () => {
  assert.deepEqual(commandForKey(key("y"), ctx({ card: ordinary })), { type: "approve", approvalId: "apr_o" });
  assert.deepEqual(commandForKey(key("n"), ctx({ card: ordinary })), { type: "deny", approvalId: "apr_o" });
  assert.equal(commandForKey(key("e"), ctx({ card: ordinary })), null);
  assert.equal(commandForKey(key("c"), ctx({ card: ordinary })), null);
  assert.equal(commandForKey(key("y"), ctx()), null, "no card, no approval");
  for (const mod of ["ctrlKey", "altKey", "metaKey"] as const) {
    assert.equal(commandForKey(key("y", { [mod]: true }), ctx({ card: ordinary })), null, mod);
  }
});

test("desktop keys: the production card takes c, n and Esc, and nothing approves it", () => {
  const c = ctx({ card: prod, busy: true });
  assert.equal(commandForKey(key("y"), c), null);
  assert.deepEqual(commandForKey(key("c"), c), { type: "copy", approvalId: "apr_p" });
  assert.deepEqual(commandForKey(key("n"), c), { type: "decline", approvalId: "apr_p" });
  assert.deepEqual(commandForKey(key("Escape"), c), { type: "dismiss", approvalId: "apr_p" }, "Esc dismisses before it stops");
});

test("desktop keys: Esc stops a busy turn; queued rows take e and Delete; o opens a client only when none is open", () => {
  assert.deepEqual(commandForKey(key("Escape"), ctx({ busy: true })), { type: "stop" });
  assert.deepEqual(commandForKey(key("Escape"), ctx({ busy: true, card: ordinary })), { type: "stop" });
  assert.equal(commandForKey(key("Escape"), ctx()), null);
  const row = ctx({ focus: { zone: "queued", id: "q1" }, card: ordinary });
  assert.deepEqual(commandForKey(key("e"), row), { type: "edit-queued", id: "q1" });
  assert.deepEqual(commandForKey(key("Delete"), row), { type: "remove-queued", id: "q1" });
  assert.equal(commandForKey(key("y"), row), null, "a focused queued row is not the approval's context");
  const editing = ctx({ focus: { zone: "queue-edit", id: "q1" } });
  assert.deepEqual(commandForKey(key("Enter"), editing), { type: "save-queued", id: "q1" });
  assert.deepEqual(commandForKey(key("Escape"), editing), { type: "cancel-edit", id: "q1" });
  assert.equal(commandForKey(key("e"), editing), null);
  assert.deepEqual(commandForKey(key("o"), ctx({ canOpenClient: true })), { type: "open-client" });
  assert.equal(commandForKey(key("o"), ctx()), null);
});

test("desktop keys: with two cards waiting, the keys reach only the oldest until it is answered", () => {
  let state = run([
    { kind: "approval_requested", approval: approval("apr_a", "c1", "require_approval", "node --version") },
    { kind: "approval_requested", approval: approval("apr_b", "c2", "require_approval", "node -v") },
  ]);
  assert.deepEqual(commandForKey(key("y"), ctx({ card: activeCard(state) })), { type: "approve", approvalId: "apr_a" });
  state = run([{ kind: "approval_resolved", approvalId: "apr_a", approved: true }], state);
  assert.deepEqual(commandForKey(key("y"), ctx({ card: activeCard(state) })), { type: "approve", approvalId: "apr_b" });
});

// ---------------------------------------------------------------- escaping

const HOSTILE = [
  `<img src=x onerror="alert(1)">`,
  `<script>alert(document.cookie)</script>`,
  `[click](javascript:alert(1)) <a href="javascript:alert(2)">x</a>`,
  "```html\n<iframe src=\"https://example.invalid\"></iframe>\n```",
  "`<b onclick=alert(3)>`",
  "&lt;already-escaped&gt; ‮ reversed",
].join("\n");

function assertInert(root: FakeEl): void {
  for (const el of elements(root)) {
    if (el.tag === "root") continue;
    assert.ok(ALLOWED_TAGS.has(el.tag), `tag ${el.tag}`);
    assert.ok(!["a", "img", "script", "iframe", "object", "embed", "svg", "math", "style", "link"].includes(el.tag), `tag ${el.tag}`);
    for (const [name, value] of el.attrs) {
      assert.ok(!/^on|^href$|^src$|^style$|^srcdoc$|^action$/i.test(name), `attribute ${name}`);
      assert.ok(!/javascript:/i.test(value), `attribute ${name}=${value}`);
    }
  }
}

test("desktop escaping: hostile model text renders as text only: no tags, links, handlers or URLs", () => {
  const state = run([
    { kind: "message_added", message: { id: "u", ts: "t", role: "user", text: HOSTILE } },
    { kind: "assistant_text", messageId: "a", text: HOSTILE, final: true },
    { kind: "tool_status", callId: "c", tool: "<img src=x>", status: "done", summary: HOSTILE },
    { kind: "approval_requested", approval: approval("apr_<x>", "c2", "require_approval", HOSTILE) },
    { kind: "approval_requested", approval: approval("apr_p", "c3", "require_prod_permit", HOSTILE) },
    { kind: "turn_ended", reason: "<b>model_error</b>", message: HOSTILE },
  ]);
  const root = mountAll(renderStream(state));
  assertInert(root);
  const [user, assistant] = root.children as FakeEl[];
  assert.deepEqual(texts(user!), [HOSTILE], "the user's text is one text node, verbatim");
  for (const fragment of [`<img src=x onerror="alert(1)">`, `[click](javascript:alert(1))`, `<a href="javascript:alert(2)">x</a>`, "<b onclick=alert(3)>", "&lt;already-escaped&gt;"]) {
    assert.ok(textOf(assistant!).includes(fragment), fragment);
  }
  const all = textOf(root);
  assert.ok(all.includes(`<script>alert(document.cookie)</script>`));
  assert.ok(all.includes(`<iframe src="https://example.invalid"></iframe>`));
});

test("desktop escaping: markdown-lite knows code spans and fences only; everything else stays literal", () => {
  assert.deepEqual(parseMarkdownLite("run `ls -la` then **bold** [x](javascript:y)"), [
    {
      kind: "text",
      spans: [
        { code: false, text: "run " },
        { code: true, text: "ls -la" },
        { code: false, text: " then **bold** [x](javascript:y)" },
      ],
    },
  ]);
  assert.deepEqual(parseMarkdownLite("a\n```sql\" onload=x\nselect 1\n```\nb"), [
    { kind: "text", spans: [{ code: false, text: "a" }] },
    { kind: "fence", lang: "sqlonloadx", code: "select 1" },
    { kind: "text", spans: [{ code: false, text: "b" }] },
  ]);
  assert.deepEqual(parseMarkdownLite("```\nstill streaming <b>"), [{ kind: "fence", lang: "", code: "still streaming <b>" }]);
});

test("desktop escaping: a giant line is one text node, rendered in bounded time; tool lines are cut, requests never are", () => {
  const giant = "x".repeat(1_000_000) + "<img src=x>";
  const started = Date.now();
  const state = run([
    { kind: "assistant_text", messageId: "a", text: giant, final: true },
    { kind: "tool_status", callId: "c", tool: "bash", status: "done", summary: giant },
    { kind: "approval_requested", approval: approval("apr_1", "c9", "require_approval", giant) },
  ]);
  const root = mountAll(renderStream(state));
  assert.ok(Date.now() - started < 5_000, "rendering a 1 MB line took too long");
  const [answer, tool] = root.children as FakeEl[];
  assert.deepEqual(texts(answer!), [giant]);
  assert.ok(textOf(tool!).length < TOOL_LINE_MAX + 40, "the one-line tool summary is cut");
  const command = elements(root).find((e) => e.attrs.get("class") === "command")!;
  assert.equal(textOf(command), giant, "the approval shows the request whole");
});

test("desktop escaping: mount refuses tags and attributes outside its allowlist", () => {
  assert.throws(() => mount(fakeDoc as never, h("img", { src: "x" })), /Tag not allowed: img/);
  assert.throws(() => mount(fakeDoc as never, h("a", {}, "x")), /Tag not allowed: a/);
  assert.throws(() => mount(fakeDoc as never, h("div", { onclick: "x" })), /Attribute not allowed: onclick/);
  assert.throws(() => mount(fakeDoc as never, h("div", { style: "x" })), /Attribute not allowed: style/);
  assert.throws(() => mount(fakeDoc as never, h("span", { href: "javascript:x" })), /Attribute not allowed: href/);
  const ok = mount(fakeDoc as never, h("button", { type: "button", "data-action": "approve", "aria-label": "x" }, "<b>")) as unknown as FakeEl;
  assert.deepEqual(texts(ok), ["<b>"]);
});

test("desktop escaping: queued text is shown as text", () => {
  const root = mountAll(renderQueue([{ id: "q1", requestId: "r", text: "<img src=x onerror=alert(1)>", sending: false, error: "<script>x</script>" }], null));
  assertInert(root);
  assert.ok(textOf(root).includes("<img src=x onerror=alert(1)>"));
});

// ---------------------------------------------------------------- fix round 1: keys act on what was painted

test("desktop keys: an auto-repeated key does nothing anywhere; composing and modified keys neither", () => {
  const card = ordinary;
  assert.equal(commandForKey(key("y", { repeat: true }), ctx({ card })), null, "held y");
  assert.equal(commandForKey(key("n", { repeat: true }), ctx({ card: prod })), null, "held n on the production card");
  assert.equal(commandForKey(key("Escape", { repeat: true }), ctx({ busy: true })), null, "held Esc");
  assert.equal(commandForKey(key("Enter", { repeat: true }), ctx({ focus: { zone: "composer" } })), null, "held Enter in the composer");
  assert.equal(commandForKey(key("y", { isComposing: true }), ctx({ card })), null, "composing on the page");
  assert.equal(commandForKey(key("y", { shiftKey: false, altKey: true }), ctx({ card })), null);
  assert.deepEqual(commandForKey(key("y", { repeat: false }), ctx({ card })), { type: "approve", approvalId: "apr_o" }, "a fresh press still acts");
});

test("desktop keys: Enter during an IME composition neither sends nor saves: it belongs to the composition", () => {
  assert.equal(commandForKey(key("Enter", { isComposing: true }), ctx({ focus: { zone: "composer" }, busy: true })), null, "composer");
  assert.equal(commandForKey(key("Enter", { isComposing: true }), ctx({ focus: { zone: "queue-edit", id: "q1" } })), null, "queued edit");
  assert.deepEqual(commandForKey(key("Enter"), ctx({ focus: { zone: "composer" } })), { type: "send" }, "after the composition, Enter sends");
});

/** The page's loop, by hand: a frame draws the state; the frame after it marks that draw painted. */
function page(initial: ViewState) {
  const shownCard = new ShownCard();
  let live = initial;
  let drawn: ViewState | null = null;
  let generation = 0;
  return {
    set(next: ViewState) {
      live = next;
    },
    get live() {
      return live;
    },
    get drawn() {
      return drawn;
    },
    draw() {
      drawn = live;
      generation = shownCard.drawn(activeCard(drawn));
      return generation;
    },
    paint(gen = generation) {
      shownCard.painted(gen);
    },
    press(k: string, mods: Partial<KeyInput> = {}) {
      const cmd = commandForKey(key(k, mods), ctx({ card: shownCard.current(), settling: shownCard.settling, busy: live.busy }));
      // What the page then sends: only an approval that is drawn and still waiting.
      if (cmd && "approvalId" in cmd && ["approve", "deny", "decline"].includes(cmd.type)) return answerable(drawn, live, cmd.approvalId) ? cmd : { blocked: cmd };
      return cmd;
    },
  };
}

test("desktop keys: two cards waiting: a key reaches a card only once it has been painted as the active one", () => {
  const a = approval("apr_a", "c1", "require_approval", "node --version");
  const b = approval("apr_b", "c2", "require_approval", "rm -rf ./build");
  const p = page(run([{ kind: "approval_requested", approval: a }]));

  assert.equal(p.press("y"), null, "the card exists in the state, nothing is drawn yet");
  p.draw();
  assert.equal(p.press("y"), null, "drawn, but that frame is not painted yet");
  assert.equal(p.press("Escape"), null, "no page key while a card settles");
  p.paint();
  assert.deepEqual(p.press("y"), { type: "approve", approvalId: "apr_a" });

  // B arrives behind A: A stays the active card, and stays answerable.
  p.set(run([{ kind: "approval_requested", approval: b }], p.live));
  p.draw();
  assert.deepEqual(p.press("y"), { type: "approve", approvalId: "apr_a" }, "the active card did not change, so it stays armed");

  // A is answered; the live state promotes B, but the window still shows A as active.
  p.set(run([{ kind: "approval_resolved", approvalId: "apr_a", approved: true }], p.live));
  assert.equal(activeCard(p.live)?.approvalId, "apr_b", "live state has moved on");
  assert.equal(p.press("y", { repeat: true }), null, "the auto-repeat of the y that answered A");
  assert.deepEqual(p.press("y"), { blocked: { type: "approve", approvalId: "apr_a" } }, "a key between the change and the paint never reaches B, and A is not sent twice");
  const promoted = p.draw();
  assert.equal(p.press("y"), null, "B is drawn as active, but not painted for a frame yet");
  p.paint(promoted - 1);
  assert.equal(p.press("y"), null, "a stale frame does not arm B");
  p.paint(promoted);
  assert.equal(p.press("y", { repeat: true }), null, "a held key still does nothing");
  assert.equal(p.press("y", { isComposing: true }), null, "composing input does nothing");
  assert.deepEqual(p.press("n"), { type: "deny", approvalId: "apr_b" }, "B is answered by a fresh press, after it was on screen");
});

test("desktop clicks: an approval is sent only for a card that is drawn and still waiting", () => {
  const a = approval("apr_a", "c1", "require_approval", "node --version");
  const c = approval("apr_c", "c3", "require_approval", "node -v");
  const drawn = run([{ kind: "approval_requested", approval: a }]);
  assert.equal(answerable(drawn, drawn, "apr_a"), true);
  assert.equal(answerable(null, drawn, "apr_a"), false, "nothing drawn");
  const live = run([{ kind: "approval_requested", approval: c }], drawn);
  assert.equal(answerable(drawn, live, "apr_c"), false, "a card not drawn yet");
  assert.equal(answerable(drawn, live, "apr_x"), false, "an id no card has");
  const resolved = run([{ kind: "approval_resolved", approvalId: "apr_a", approved: false }], live);
  assert.equal(answerable(drawn, resolved, "apr_a"), false, "already answered");
});

test("desktop keys: ShownCard offers a card only after the frame that drew it was painted", () => {
  const shownCard = new ShownCard();
  assert.equal(shownCard.current(), null);
  assert.equal(shownCard.settling, false);
  const first = shownCard.drawn({ kind: "approval", approvalId: "apr_a" });
  assert.equal(shownCard.current(), null, "drawn, not painted");
  assert.equal(shownCard.settling, true);
  shownCard.painted(first);
  assert.deepEqual(shownCard.current(), { kind: "approval", approvalId: "apr_a" });
  assert.equal(shownCard.drawn({ kind: "approval", approvalId: "apr_a" }), first, "the same card drawn again keeps its generation and its arming");
  assert.deepEqual(shownCard.current(), { kind: "approval", approvalId: "apr_a" });
  const second = shownCard.drawn({ kind: "prod", approvalId: "apr_b" });
  assert.equal(shownCard.current(), null, "a new card starts over");
  shownCard.painted(first);
  assert.equal(shownCard.current(), null, "the old card's frame does not arm it");
  shownCard.painted(second);
  assert.deepEqual(shownCard.current(), { kind: "prod", approvalId: "apr_b" });
  shownCard.drawn(null);
  assert.equal(shownCard.current(), null);
  assert.equal(shownCard.settling, false, "no card, nothing settles");
});

// ---------------------------------------------------------------- fix round 1: minor #8, what is shown is what runs

test("desktop approvals: a request shows all its arguments, not only a string command", () => {
  const base = approval("apr_a", "c1", "require_approval", "node --version");
  assert.equal(requestText(base), "node --version", "a lone command is shown as the command");
  const withTarget = { ...base, args: { command: "sqlsc deploy", target: "Acme-Live", env: { A: "1" } } };
  const text = requestText(withTarget);
  assert.match(text, /"command": "sqlsc deploy"/);
  assert.match(text, /"target": "Acme-Live"/, "the sibling argument is shown");
  assert.match(text, /"A": "1"/);
  assert.equal(requestText({ ...base, args: { command: 5 } }), JSON.stringify({ command: 5 }, null, 2));
  const card = mountAll(renderStream(run([{ kind: "approval_requested", approval: withTarget }])));
  const pre = elements(card).find((e) => e.attrs.get("class") === "command")!;
  assert.match(textOf(pre), /Acme-Live/, "the card shows it");
});

test("desktop approvals: hidden and direction-changing characters are written out on the card, and flagged", () => {
  const ch = (cp: number) => String.fromCodePoint(cp);
  const command = `rm -rf ./build${ch(0x202e)}gnp.x ${ch(0x200b)}&& echo ok${ch(0x2066)}${ch(0xe0041)}${ch(0x1b)}[2K${ch(0xfeff)}`;
  const shown = shownRequest(command);
  assert.equal(shown.hidden, 6);
  assert.equal(shown.text, "rm -rf ./build<U+202E>gnp.x <U+200B>&& echo ok<U+2066><U+E0041><U+001B>[2K<U+FEFF>");
  assert.deepEqual(shownRequest("a\tb\nc"), { text: "a\tb\nc", hidden: 0 }, "tab and line feed stay as they are");

  for (const action of ["require_approval", "require_prod_permit"] as const) {
    const state = run([{ kind: "approval_requested", approval: approval("apr_h", "c1", action, command) }]);
    const root = mountAll(renderStream(state));
    const all = texts(root).join("");
    for (const cp of [0x202e, 0x200b, 0x2066, 0xe0041, 0x1b, 0xfeff]) assert.ok(!all.includes(ch(cp)), `U+${cp.toString(16)} is not rendered raw (${action})`);
    const pre = elements(root).find((e) => e.attrs.get("class") === "command")!;
    assert.equal(textOf(pre), shown.text, action);
    const badge = elements(root).find((e) => e.attrs.has("data-hidden-chars"));
    assert.ok(badge, `the card flags it (${action})`);
    assert.equal(badge.attrs.get("data-hidden-chars"), "6");
    assert.match(textOf(badge), /6 hidden or direction-changing characters/);
  }
  const clean = mountAll(renderStream(run([{ kind: "approval_requested", approval: approval("apr_c", "c1", "require_approval", "node --version") }])));
  assert.equal(elements(clean).filter((e) => e.attrs.has("data-hidden-chars")).length, 0, "no flag on a clean request");
});

// ---------------------------------------------------------------- fix round 2: finding 4, nothing of a request is hidden

/** The approval card of `state` for `id`, mounted: its command box, buttons, and the long-request notice. */
function cardParts(state: ViewState, id: string) {
  const root = mountAll(renderStream(state));
  const card = elements(root).find((e) => e.attrs.get("data-item") === "approval" && e.attrs.get("data-id") === id)!;
  const all = elements(card);
  return {
    card,
    pre: all.find((e) => e.attrs.get("class") === "command")!,
    button: (action: string) => all.find((e) => e.tag === "button" && e.attrs.get("data-action") === action),
    notice: all.find((e) => e.attrs.has("data-long")),
    markers: all.filter((e) => e.attrs.has("data-blank-run")).map((e) => Number(e.attrs.get("data-blank-run"))),
  };
}

test("desktop approvals: a command padded with blank lines is cut short, says so, and cannot be approved until all of it is shown", () => {
  const command = "echo ok" + "\n".repeat(20) + "rm -rf ./sql";
  const a = approval("apr_long", "c1", "require_approval", command);
  const p = page(run([{ kind: "approval_requested", approval: a }]));

  const before = cardParts(p.live, "apr_long");
  assert.equal(textOf(before.pre), command, "the box holds the whole request; nothing is collapsed");
  assert.equal(before.pre.attrs.get("data-clipped"), "1", "cut short on screen");
  assert.ok(before.notice, "a notice says how long it is");
  assert.equal(before.notice.attrs.get("data-long"), "21:39");
  assert.match(textOf(before.notice), /^⚠ 21 lines, 39 characters: only the start is shown\. Show all of it and read it before approving\./);
  assert.ok(before.button("expand"), "a Show all control");
  assert.equal(before.button("approve")!.attrs.has("disabled"), true, "Approve is disabled");
  assert.equal(before.button("deny")!.attrs.has("disabled"), false, "Deny never waits");
  assert.deepEqual(before.markers, [19], "the run of blank lines is marked where it is");

  // Keys: the card is drawn and painted, but y does nothing while the request is cut short.
  p.draw();
  p.paint();
  assert.equal(p.press("y"), null, "y cannot approve a card cut short");
  assert.deepEqual(p.press("n"), { type: "deny", approvalId: "apr_long" }, "n still denies");
  assert.deepEqual(p.press("a"), { type: "expand", approvalId: "apr_long" }, "a shows all of it");
  assert.equal(shownWhole(p.drawn, "apr_long"), false, "a click on Approve is dropped too");

  // Shown all: in the live state first; nothing approves until that picture was drawn and painted.
  p.set(reduce(p.live, { type: "expand", approvalId: "apr_long" }));
  assert.equal(p.press("y"), null, "expanded in the state, not drawn yet");
  assert.equal(shownWhole(p.drawn, "apr_long"), false, "not drawn yet, so a click is still dropped");
  p.draw();
  assert.equal(p.press("y"), null, "drawn whole, not painted yet");
  p.paint();
  assert.deepEqual(p.press("y"), { type: "approve", approvalId: "apr_long" }, "approvable once shown whole on screen");
  assert.equal(shownWhole(p.drawn, "apr_long"), true);

  const after = cardParts(p.live, "apr_long");
  assert.equal(after.pre.attrs.has("data-clipped"), false);
  assert.equal(after.button("expand"), undefined);
  assert.equal(after.button("approve")!.attrs.has("disabled"), false);
  assert.match(textOf(after.notice!), /^⚠ 21 lines, 39 characters: scroll to read all of it before approving\.$/, "the notice stays");
  assert.deepEqual(after.markers, [19]);
});

test("desktop approvals: short requests show whole with no notice; long ones get a notice; only very long ones are cut short", () => {
  const cases: [string, string, { notice: boolean; clipped: boolean }][] = [
    ["one line", "node --version", { notice: false, clipped: false }],
    ["12 lines", Array.from({ length: 12 }, (_, i) => `echo ${i}`).join("\n"), { notice: false, clipped: false }],
    ["13 lines", Array.from({ length: 13 }, (_, i) => `echo ${i}`).join("\n"), { notice: true, clipped: false }],
    ["20 lines", Array.from({ length: 20 }, (_, i) => `echo ${i}`).join("\n"), { notice: true, clipped: false }],
    ["21 lines", Array.from({ length: 21 }, (_, i) => `echo ${i}`).join("\n"), { notice: true, clipped: true }],
    ["800 characters", "x".repeat(800), { notice: false, clipped: false }],
    ["801 characters", "x".repeat(801), { notice: true, clipped: false }],
    ["a long first argument", `cat ${"a".repeat(2_000)} && rm -rf ./sql`, { notice: true, clipped: true }],
  ];
  for (const [what, command, want] of cases) {
    const state = run([{ kind: "approval_requested", approval: approval("apr_s", "c1", "require_approval", command) }]);
    const parts = cardParts(state, "apr_s");
    assert.equal(textOf(parts.pre), command, `${what}: the whole request is in the box`);
    assert.equal(Boolean(parts.notice), want.notice, `${what}: notice`);
    assert.equal(parts.pre.attrs.has("data-clipped"), want.clipped, `${what}: cut short`);
    assert.equal(parts.button("approve")!.attrs.has("disabled"), want.clipped, `${what}: Approve disabled`);
    assert.equal(Boolean(parts.button("expand")), want.clipped, `${what}: Show all`);
    assert.equal(activeCard(state)?.clipped, want.clipped ? true : undefined, `${what}: the keys know`);
  }
  // A production card is cut short the same way; Show all (a) works there too, and nothing approves it.
  const prodState = run([{ kind: "approval_requested", approval: approval("apr_pl", "c1", "require_prod_permit", "x\n".repeat(30)) }]);
  const prodCard = mountAll(renderStream(prodState));
  assert.ok(elements(prodCard).some((e) => e.attrs.get("data-action") === "expand"));
  assert.deepEqual(commandForKey(key("a"), ctx({ card: activeCard(prodState) })), { type: "expand", approvalId: "apr_pl" });
});

test("desktop approvals: a no-break space in place of a space is written out as <U+00A0>", () => {
  const nbsp = String.fromCodePoint(0xa0);
  const command = `rm${nbsp}-rf ./build`;
  assert.deepEqual(shownRequest(command), { text: "rm<U+00A0>-rf ./build", hidden: 1 });
  const parts = cardParts(run([{ kind: "approval_requested", approval: approval("apr_n", "c1", "require_approval", command) }]), "apr_n");
  assert.equal(textOf(parts.pre), "rm<U+00A0>-rf ./build");
  assert.ok(!texts(parts.card).join("").includes(nbsp), "never rendered raw");
});

test("desktop approvals: every invisible or look-alike character class is written out; tab, line feed, space and letters are not", () => {
  const hidden = [
    0x00, 0x07, 0x0d, 0x1b, 0x7f, 0x85, 0x9b, // Cc (not tab or line feed)
    0xad, 0x600, 0x61c, 0x180e, 0x200b, 0x200c, 0x200d, 0x200e, 0x202a, 0x202e, 0x2060, 0x2066, 0x2069, 0xfeff, 0xfff9, 0x110bd, 0x1bca0, 0x1bca3, 0x1d173, 0xe0001, 0xe0041, // Cf
    0x2028, 0x2029, // Zl, Zp
    0xd800, 0xdfff, // Cs (lone surrogates)
    0xa0, 0x1680, 0x2000, 0x2007, 0x200a, 0x202f, 0x205f, 0x3000, // Zs other than the ASCII space
    0x2800, 0x115f, 0x1160, 0x3164, 0xffa0, // Braille blank, Hangul fillers
    0xfe00, 0xfe0f, 0x180b, 0xe0100, 0xe01ef, 0x34f, 0x17b4, // variation selectors, other default-ignorables
  ];
  for (const cp of hidden) {
    const c = String.fromCodePoint(cp);
    const out = shownRequest(`a${c}b`);
    assert.equal(out.hidden, 1, `U+${cp.toString(16)}`);
    assert.equal(out.text, `a<U+${cp.toString(16).toUpperCase().padStart(4, "0")}>b`);
  }
  assert.deepEqual(shownRequest("a\tb\nc d é 日本 Ω -_./"), { text: "a\tb\nc d é 日本 Ω -_./", hidden: 0 });
});

test("desktop approvals: runs of three or more blank lines are marked where they are; nothing is collapsed", () => {
  const cases: [string, number[]][] = [
    ["a\n\nb", []],
    ["a\n\n\nb", []],
    ["a\n\n\n\nb", [3]],
    ["a\n \n\t\n\nb", [3]],
    ["\n\n\n\nb", [4]],
    ["a\n\n\n\nb\n\n\n\n\nc", [3, 4]],
    ["a\n\n\n", []],
  ];
  for (const [command, runs] of cases) {
    const parts = cardParts(run([{ kind: "approval_requested", approval: approval("apr_b", "c1", "require_approval", command) }]), "apr_b");
    assert.deepEqual(parts.markers, runs, JSON.stringify(command));
    assert.equal(textOf(parts.pre), command, `${JSON.stringify(command)}: the text is whole`);
  }
});

// ---------------------------------------------------------------- fix round 2: finding 5, the page's own key glue (S4b)

test("desktop page keys: a key pressed after the active card was answered, before the next is painted, never reaches the next (S4b)", () => {
  const keys = new PageKeys();
  const page = { zone: "page" as const };
  const a = approval("apr_a", "c1", "require_approval", "node --version");
  const b = approval("apr_b", "c2", "require_approval", "rm -rf ./build");
  let live = run([{ kind: "approval_requested", approval: a }, { kind: "approval_requested", approval: b }]);

  const first = keys.drew(live, true);
  assert.equal(keys.command(key("y"), page, live, false), null, "drawn, not painted");
  keys.painted(first);
  assert.equal(keys.keysFor(), "apr_a");
  const yA = keys.command(key("y"), page, live, false)!;
  assert.deepEqual(yA, { type: "approve", approvalId: "apr_a" });
  assert.equal(keys.mayAnswer(yA, live), true);

  // A is answered in the live state; B was drawn behind it (so it is in the drawn state too), but the
  // window has not drawn B as the active card yet.
  live = run([{ kind: "approval_resolved", approvalId: "apr_a", approved: true }], live);
  const early = keys.command(key("y"), page, live, false);
  assert.notEqual(early && "approvalId" in early ? early.approvalId : undefined, "apr_b", "the key goes to the card painted as active, not the live state's");
  assert.equal(early === null || !keys.mayAnswer(early, live), true, "and nothing is sent: A is no longer waiting");

  const promoted = keys.drew(live, true);
  assert.equal(keys.command(key("y"), page, live, false), null, "B drawn as active, not painted yet");
  keys.painted(promoted);
  const yB = keys.command(key("y"), page, live, false)!;
  assert.deepEqual(yB, { type: "approve", approvalId: "apr_b" });
  assert.equal(keys.mayAnswer(yB, live), true);
  assert.equal(keys.command(key("y"), { zone: "composer" }, live, false), null, "a y typed in the composer is text");
});

test("desktop page keys: an approval of a card cut short is never sent, by key or by click; deny always is", () => {
  const keys = new PageKeys();
  const long = approval("apr_l", "c1", "require_approval", "echo ok" + "\n".repeat(20) + "rm -rf ./sql");
  let live = run([{ kind: "approval_requested", approval: long }]);
  keys.painted(keys.drew(live, true));
  assert.equal(keys.command(key("y"), { zone: "page" }, live, false), null);
  const click = { type: "approve", approvalId: "apr_l" } as const; // what a click on Approve would run
  assert.equal(keys.mayAnswer(click, live), false, "a click is dropped while the card is cut short");
  assert.equal(keys.mayAnswer({ type: "deny", approvalId: "apr_l" }, live), true);
  live = reduce(live, { type: "expand", approvalId: "apr_l" });
  assert.equal(keys.mayAnswer(click, live), false, "shown all in the state, not drawn yet");
  keys.painted(keys.drew(live, true));
  assert.equal(keys.mayAnswer(click, live), true);
  assert.deepEqual(keys.command(key("y"), { zone: "page" }, live, false), click);
  // Nothing open: the gate is drawn, so no card takes keys.
  const closed = new PageKeys();
  closed.painted(closed.drew(live, false));
  assert.equal(closed.keysFor(), "");
});

test("a staged review replaces the command card, except for production", () => {
  const changeSet = {
    hash: "preview", complete: false, omittedLines: 1, parts: [],
    hops: [{ id: "hop", path: "file.txt", kind: "modify" as const, added: 1, removed: 1,
      approximate: false, omitted: 0, formatChange: [] }],
  };
  const review = { ...approval("review", "review-turn", "require_approval", "command"), changeSet };
  const prod = { ...approval("prod", "prod-turn", "require_prod_permit", "command"), changeSet };
  const state = run([review, prod].map((approval) => ({ kind: "approval_requested", approval })));
  const cards = elements(mountAll(renderStream(state))).filter((el) => el.attrs.get("data-item") === "approval");
  assert.deepEqual(cards.map((el) => el.attrs.get("data-kind")), ["change-set", "prod"]);
  assert.match(textOf(cards[0]!), /full change set is unavailable/);
  assert.deepEqual(elements(cards[0]!).filter((el) => el.tag === "button").map(textOf), ["Reject this file", "Reject all n"]);
  assert.deepEqual(elements(cards[1]!).filter((el) => el.tag === "button").map(textOf), ["Copy request c", "Decline n", "Dismiss esc"]);
});

test("review keys are scoped to the painted, complete, still-pending change-set card", () => {
  const changeSet = {
    hash: "preview", complete: true, omittedLines: 0, parts: [],
    hops: [{ id: "hop", path: "file.txt", kind: "modify" as const, added: 62, removed: 1, approximate: false, omitted: 0, formatChange: [] }],
  };
  const review = { ...approval("review", "review-turn", "require_approval", "command"), changeSet };
  const normal = approval("normal", "normal-turn", "require_approval", "node --version");
  const live = run([review, normal].map((approval) => ({ kind: "approval_requested", approval })));
  const keys = new PageKeys();
  const action = { type: "review-all", approvalId: "review" } as const;
  const page = { zone: "page" } as const;
  const generation = keys.drew(live, true);
  assert.equal(keys.command(key("y"), page, live, false), null);
  keys.painted(generation);
  assert.deepEqual(keys.command(key("y"), page, live, false), action);
  assert.deepEqual(keys.command(key("n"), page, live, false), { type: "review-reject", approvalId: "review" });
  assert.equal(keys.command(key("y"), { zone: "review-comment" }, live, false), null);
  assert.equal(keys.mayAnswer(action, live), true, "a folded hop stays approvable");
  const pendingButtons = elements(mountAll(renderStream(live))).filter((el) => el.tag === "button");
  assert.ok(pendingButtons.some((el) => el.attrs.get("data-action") === "review-approve" && !el.attrs.has("disabled")));
  assert.ok(pendingButtons.some((el) => textOf(el) === "Show 63 lines"));
  assert.equal(keys.mayAnswer({ type: "approve", approvalId: "review" }, live), false);
  assert.equal(keys.mayAnswer({ type: "review-all", approvalId: "normal" }, live), false);
  assert.equal(keys.mayAnswer({ type: "decline", approvalId: "review" }, live), false);
  assert.equal(keys.mayAnswer(action, reduce(live, { type: "dismiss", approvalId: "review" })), false);

  const changed = reduce(live, { type: "review-toggle", approvalId: "review", hopId: "hop" });
  assert.equal(keys.mayAnswer({ type: "review-approve", approvalId: "review" }, changed), false, "the new selection has not been drawn");
  assert.equal(keys.mayAnswer(action, changed), false, "y cannot approve after a file was toggled between paint and keypress");
  const resolved = run([{ kind: "approval_resolved", approvalId: "review", approved: true, changeSetResult: { hash: changeSet.hash, outcome: "applied" } }], changed);
  assert.equal(keys.mayAnswer(action, resolved), false);
  const cards = elements(mountAll(renderStream(resolved)));
  assert.equal(textOf(cards.find((el) => el.attrs.get("data-outcome") === "applied")!), "applied 1 file");
  const resultFile = cards.find((el) => el.attrs.get("data-hop") === "hop")!;
  assert.doesNotMatch(textOf(resultFile), /rejected/, "y applied every file regardless of an unsent selection");
  const rejected = run([{ kind: "approval_resolved", approvalId: "review", approved: false,
    changeSetResult: { hash: changeSet.hash, outcome: "rejected", rejectedHopIds: ["hop"] } }], live);
  const rejectedFile = elements(mountAll(renderStream(rejected))).find((el) => el.attrs.get("data-hop") === "hop")!;
  assert.match(textOf(rejectedFile), /rejected/, "the resolved card uses the daemon's hop decision");
  keys.painted(keys.drew(resolved, true));
  assert.deepEqual(keys.command(key("y"), page, resolved, false), { type: "approve", approvalId: "normal" });
  keys.painted(keys.drew(live, false));
  assert.equal(keys.mayAnswer(action, live), false, "the gate has no drawn cards");
});

test("a folded hop can be opened and line gaps keep their real positions and kinds", () => {
  const changeSet = {
    hash: "preview", complete: false, omittedLines: 20,
    hops: [{ id: "hop", path: "data/file.txt", kind: "modify" as const, added: 55, removed: 25, approximate: true, omitted: 20,
      formatChange: [{ text: "BOM added" }] }],
    parts: [{ hopIds: ["hop"], hunks: [{
      hopId: "hop", oldStart: 9, oldLines: 22, newStart: 9, newLines: 2,
      lines: [
        { op: "ctx" as const, oldNo: 9, newNo: 9, text: "before" },
        { op: "del" as const, oldNo: 30, text: "after" },
        { op: "add" as const, newNo: 10, text: "\t<U+202E>" },
      ],
      omitted: [{ at: 1, op: "del" as const, count: 20 }],
    }] }],
  };
  const review = { ...approval("review", "review-turn", "require_approval", "command"), changeSet };
  const pending = run([{ kind: "approval_requested", approval: review }]);
  const folded = mountAll(renderStream(pending));
  assert.match(textOf(folded), /review · 1 file, \+55 −25/);
  assert.match(textOf(folded), /approximate diffBOM added/);
  assert.match(textOf(folded), /Show 80 lines/);
  assert.doesNotMatch(textOf(folded), /20 deleted lines/);
  const expanded = reduce(pending, { type: "review-expand", approvalId: "review", hopId: "hop" });
  const drawn = mountAll(renderStream(expanded));
  assert.match(textOf(drawn), /8 unchanged lines not shown@@ -9,22 \+9,2 @@99 before20 deleted lines not shown30-after10\+\t<U\+202E>/);
});

test("review shortcuts send approve-all only with no file toggled and always allow reject-all", () => {
  const hopIds = ["one", "two", "three"];
  const changeSet = {
    hash: "preview", complete: true, omittedLines: 0, parts: [],
    hops: hopIds.map((id) => ({
      id, path: `${id}.txt`, kind: "modify" as const, added: 1, removed: 0, approximate: false, omitted: 0, formatChange: [],
    })),
  };
  const approvalId = "review";
  const review = { ...approval(approvalId, "review-turn", "require_approval", "command"), changeSet };
  const initial = run([{ kind: "approval_requested", approval: review }]);
  const toggle = (state: ViewState, hopId: string) => reduce(state, { type: "review-toggle", approvalId, hopId });
  const keys = new PageKeys();
  const page = { zone: "page" } as const;
  const approveAll = { type: "review-all", approvalId } as const;
  const bodyFor = (letter: string, state: ViewState, rejected: string[]) => {
    const command = keys.command(key(letter), page, state, false);
    if (command && keys.mayAnswer(command, state) && (command.type === "review-all" || command.type === "review-reject")) {
      return reviewDecisionBody(changeSet, command.type, rejected, "");
    }
  };

  for (const selected of [[], hopIds.slice(0, 1), hopIds]) {
    const state = selected.reduce(toggle, initial);
    keys.painted(keys.drew(state, true));
    assert.deepEqual(keys.command(key("y"), page, state, false), selected.length ? null : approveAll);
    assert.deepEqual(bodyFor("y", state, selected), selected.length ? undefined : { approved: true, changeSetHash: changeSet.hash });
    assert.deepEqual(bodyFor("n", state, selected), { approved: false, changeSetHash: changeSet.hash });
    if (selected.length) {
      assert.equal(keys.mayAnswer(approveAll, initial), false, "a selection still on screen blocks approve-all");
    }
  }
  keys.painted(keys.drew(initial, true));
  const beforePaint = toggle(initial, hopIds[0]!);
  assert.deepEqual(keys.command(key("y"), page, beforePaint, false), approveAll);
  assert.equal(bodyFor("y", beforePaint, [hopIds[0]!]), undefined, "a live selection blocks the command from the previous paint");
});

test("a resolved change-set review leaves no synthetic running tool after the turn ends", () => {
  const changeSet = { hash: "preview", complete: true, omittedLines: 0, parts: [], hops: [] };
  const review = {
    ...approval("review", "review-turn", "require_approval", "command"),
    toolName: "apply_change_set", changeSet,
  };
  const state = run([
    { kind: "approval_requested", approval: review },
    { kind: "approval_resolved", approvalId: review.approvalId, approved: true, changeSetResult: { hash: changeSet.hash, outcome: "applied" } },
    { kind: "turn_ended", reason: "answered" },
  ]);
  assert.ok(state.items.some((item) => item.kind === "approval" && item.outcome === "approved"));
  assert.equal(state.items.some((item) => item.kind === "tool" && item.status === "running"), false);
});

test("desktop mounts staged check findings as text for every severity", () => {
  const message = "<img src=x onerror=alert(1)>";
  const review: PendingApproval = {
    ...approval("review", "review-turn", "require_approval", "command"),
    changeSet: {
      hash: "preview", complete: true, omittedLines: 0, parts: [],
      hops: [{ id: "hop", path: "view.sql", kind: "create", added: 1, removed: 0,
        approximate: false, omitted: 0, formatChange: [] }],
      checks: [{
        id: "sql_catalog", label: "SQL names and joins", status: "fail", summary: { text: "Findings" },
        findings: (["error", "warning", "info"] as const).map((severity, index) => ({
          severity, path: { text: "view.sql" }, line: index + 1, message: { text: message },
        })),
      }],
    },
  };
  const root = mountAll(renderStream(run([{ kind: "approval_requested", approval: review }])));
  assertInert(root);
  assert.deepEqual(elements(root).filter((el) => el.tag === "li").map((el) => [
    el.attrs.get("data-severity"), textOf(el), texts(el).includes(message),
  ]), [["error", "view.sql:1 " + message, true], ["warning", "view.sql:2 " + message, true], ["info", "view.sql:3 " + message, true]]);
});

test("desktop renderer literal DOM tags are all allowed by mount", async () => {
  const fs = await import("node:fs/promises");
  const renderer = new URL("../apps/desktop/src/renderer/", import.meta.url);
  const invalid: string[] = [];
  let tags = 0;
  for (const file of await fs.readdir(renderer)) {
    if (!file.endsWith(".ts")) continue;
    const source = await fs.readFile(new URL(file, renderer), "utf8");
    for (const match of source.matchAll(/\bh\s*\(\s*(["'])([^"']+)\1/g)) {
      tags++;
      if (!ALLOWED_TAGS.has(match[2]!)) invalid.push(`${file}: ${match[2]}`);
    }
  }
  assert.ok(tags > 0);
  assert.deepEqual(invalid, []);
});

test("desktop review statuses mount with their label and stylesheet color", async () => {
  const fs = await import("node:fs/promises");
  const css = await fs.readFile(new URL("../apps/desktop/static/app.css", import.meta.url), "utf8");
  const cases = [
    ["pass", "passed", "green"], ["warn", "warnings", "yellow"], ["fail", "failed", "red"],
    ["skipped", "not run", "fg"], ["error", "could not run", "yellow"],
  ] as const;
  const review: PendingApproval = {
    ...approval("review", "review-turn", "require_approval", "command"),
    changeSet: {
      hash: "preview", complete: true, omittedLines: 0, hops: [], parts: [],
      checks: cases.map(([status]) => ({ id: status, label: "Check", status, summary: { text: "Result" }, findings: [] })),
    },
  };
  const root = mountAll(renderStream(run([{ kind: "approval_requested", approval: review }])));
  const colors = new Map<string, string>();
  for (const [, selectors, rule] of css.matchAll(/([^{}]+)\{([^{}]+)\}/g)) {
    const color = rule!.match(/(?:^|;)\s*color:\s*var\(--([\w-]+)\)/)?.[1];
    if (color) for (const selector of selectors!.split(",")) colors.set(selector.trim(), color);
  }
  for (const [status, label, color] of cases) {
    const row = elements(root).find((el) => el.attrs.get("data-check") === status)!;
    assert.equal(row.attrs.get("data-status"), status);
    assert.equal(textOf(elements(row).find((el) => el.tag === "b")!), "Check: " + label);
    assert.equal(colors.get(`.review-check[data-status="${status}"] b`) ?? colors.get(".review-check b"), color);
  }
});

// ---------------------------------------------------------------- artifacts

const artifactSession = "s_1";
const otherArtifactSession = "s_contoso-demo";
const artifactList = `/v1/sessions/${artifactSession}/artifacts`;
const artifactCursor = "x".repeat(43);
const artifactDate = new Date(2026, 11, 16, 9, 5);
const artifactRow = (path: string, status: ArtifactRow["status"] = "applied", sessionId = artifactSession): ArtifactRow => ({
  sessionId, path, status, kind: "create", delivery: "staged",
  at: artifactDate.toISOString(), firstAt: artifactDate.toISOString(), hash: `sha256:${"0".repeat(64)}`, size: 10,
});
const artifactResponse = (body: ArtifactsPage): DaemonResponse => ({ status: 200, body });

async function untilArtifacts(check: () => boolean): Promise<void> {
  const end = Date.now() + 2000;
  while (!check()) {
    assert.ok(Date.now() < end, "the artifacts view should reach the expected state");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function artifactHarness(request: CoopBridge["request"]) {
  const calls: string[] = [];
  const copied: string[] = [];
  const revealed: string[] = [];
  const status: HostStatus = { state: "open", clientId: "acme", environments: [], model: "fake model", sessionId: artifactSession };
  let chat = reduce(initialViewState(), { type: "frame", frame: snapshot({ messages: [{ id: "m1", ts: "t", role: "user", text: "first chat message" }] }) });
  const composerSection = { hidden: false };
  const seenPaths = new Set<string>();
  const root = {
    ...mountAll([]),
    replaceChildren(...nodes: FakeEl["children"]) {
      this.children = nodes;
      for (const node of elements(this)) {
        if (node.attrs.get("class") === "artifact-path") seenPaths.add(textOf(node));
      }
    },
  };
  let chatDirty = true;
  let showedArtifacts = false;
  const paint = () => {
    if (view.draw(fakeDoc as never, root as never, composerSection as never)) {
      showedArtifacts = true;
      return;
    }
    if (chatDirty || showedArtifacts) {
      root.replaceChildren(...mountAll(renderMain(status, chat, { state: "signedOut" })).children);
      chatDirty = false;
      showedArtifacts = false;
    }
  };
  const view = new ArtifactsView({
    request: (req) => { calls.push(req.path); assert.equal(req.method, "GET"); return request(req); },
    copy: async (path) => { copied.push(path); },
    reveal: async (path) => {
      revealed.push(path);
      return path === "docs/gone.sql" ? { ok: false, message: "The file is gone." } : { ok: true };
    },
  }, (rest, sessionId) => `/v1/sessions/${sessionId}${rest}`, paint);
  view.setSession(artifactSession);
  paint();
  const buttons = () => elements(root).filter((node) => node.tag === "button");
  const click = (label: string) => {
    const btn = buttons().find((node) => textOf(node) === label || node.attrs.get("aria-label") === label);
    assert.ok(btn, label);
    return view.act(btn.attrs.get("data-action") ?? "", btn.attrs.get("data-id") ?? "");
  };
  return {
    calls, copied, revealed, composerSection, root, view, click, buttons, seenPaths,
    frame: (op: Op) => { chat = run([op], chat); chatDirty = true; paint(); },
    rows: () => elements(root).filter((node) => node.attrs.get("class") === "artifact-row"),
  };
}

test("desktop artifacts show session groups, repo paths, accessible actions, status and local times", async () => {
  const path = "docs/<acme>.sql";
  const rows = [artifactRow("docs/gone.sql", "discarded", otherArtifactSession), artifactRow(path, "proposed"),
    artifactRow("docs/applied.sql", "applied", otherArtifactSession)];
  const page = { artifacts: rows, total: 3 };
  const nodes = mountAll(renderArtifacts({ ...page, lastLoaded: 1, loading: false }, artifactSession, new Date(2026, 11, 17)));
  const groups = elements(nodes).filter((node) => node.tag === "h2");
  assert.deepEqual(groups.map((node) => [textOf(node), node.attrs.get("title")]), [
    ["session s_contos", otherArtifactSession], ["this session", artifactSession],
  ]);
  const paths = elements(nodes).filter((node) => node.tag === "code");
  assert.deepEqual(paths.map((node) => [textOf(node), node.attrs.get("title")]), [
    ["docs/gone.sql", "docs/gone.sql"], ["docs/applied.sql", "docs/applied.sql"], [path, path],
  ]);
  assert.deepEqual(elements(nodes).flatMap((node) => node.attrs.get("data-status") ?? []), ["discarded", "applied", "proposed"]);
  assert.deepEqual(elements(nodes).filter((node) => node.tag === "time").map(textOf), Array(3).fill("2026-12-16 09:05"));
  assert.equal(formatArtifactTime(artifactDate.toISOString(), new Date(2026, 11, 16, 23, 59)), "09:05");

  const ui = artifactHarness(async () => artifactResponse(page));
  ui.view.select("artifacts");
  await untilArtifacts(() => ui.rows().length === 3);
  assert.match(textOf(ui.root), /Artifacts — 3 files coop wrote in this project/);
  assert.equal(ui.buttons().filter((node) => textOf(node) === "Copy path").length, 3);
  assert.equal(ui.buttons().filter((node) => textOf(node) === "Show in folder").length, 3);
  await ui.click(`Copy path for ${path}`);
  await ui.click(`Show ${path} in folder`);
  await ui.click("Show docs/gone.sql in folder");
  assert.deepEqual(ui.copied, [path]);
  assert.deepEqual(ui.revealed, [path, "docs/gone.sql"]);
  assert.equal(elements(ui.rows()[0]!).find((node) => node.attrs.get("role") === "status")?.children.map(textOf).join(""), "The file is gone.");
});

test("desktop artifacts report loading and daemon errors, retry the failed page, and refresh from the first page", async () => {
  let count = 0;
  const ui = artifactHarness(async () => {
    count++;
    if (count === 1 || count === 3) return { status: 503, body: { error: "Artifacts are temporarily unavailable." } };
    if (count === 2) return artifactResponse({ artifacts: [artifactRow("one.sql")], total: 2, nextCursor: artifactCursor });
    if (count === 4) return artifactResponse({ artifacts: [artifactRow("two.sql")], total: 2 });
    return artifactResponse({ artifacts: [], total: 0 });
  });
  ui.view.select("artifacts");
  assert.match(textOf(ui.root), /Loading…/);
  await untilArtifacts(() => textOf(ui.root).includes("Artifacts are temporarily unavailable."));
  await ui.click("Retry");
  assert.equal(ui.rows().length, 1);
  await ui.click("Load more");
  assert.match(textOf(ui.root), /Artifacts are temporarily unavailable/);
  await ui.click("Retry");
  assert.equal(ui.rows().length, 2);
  assert.deepEqual(ui.rows().map((node) => textOf(node.children[0]!)), ["one.sql", "two.sql"]);
  assert.ok(!ui.buttons().some((node) => textOf(node) === "Load more"));
  await ui.click("Refresh");
  assert.equal(ui.rows().length, 0);
  assert.match(textOf(ui.root), /No files yet\. coop hasn't written anything in this project\./);
  assert.deepEqual(ui.calls, [artifactList, artifactList, `${artifactList}/${artifactCursor}`, `${artifactList}/${artifactCursor}`, artifactList]);
});

test("desktop artifacts mount one 200-row page of a 5,000-file project and preserve chat across tab switches", async () => {
  const rows = Array.from({ length: 5000 }, (_, i) => artifactRow(`docs/acme-${i}.sql`));
  const ui = artifactHarness(async () => artifactResponse({ artifacts: rows.slice(0, 200), total: rows.length, nextCursor: artifactCursor }));
  assert.equal(ui.composerSection.hidden, false);
  assert.match(textOf(ui.root), /first chat message/);
  assert.deepEqual(ui.calls, []);
  ui.view.select("artifacts");
  assert.equal(ui.composerSection.hidden, true);
  await untilArtifacts(() => ui.rows().length === 200);
  assert.deepEqual(ui.calls, [artifactList]);
  assert.match(textOf(ui.root), /5000 files/);
  assert.ok(elements(ui.root).length + texts(ui.root).length < 3000);
  const [panel] = ui.root.children;
  ui.frame({ kind: "message_added", message: { id: "m2", ts: "t", role: "assistant", text: "chat received while browsing" } });
  assert.equal(ui.root.children[0], panel, "a chat frame leaves the artifacts DOM in place");
  ui.view.select("chat");
  assert.equal(ui.composerSection.hidden, false);
  assert.match(textOf(ui.root), /first chat message.*chat received while browsing/);
});

test("desktop artifacts reset on session change and ignore the previous session's pending response", async () => {
  let finishFirst!: (response: DaemonResponse) => void;
  const ui = artifactHarness(async (req) => {
    if (req.path === artifactList) return new Promise((resolve) => { finishFirst = resolve; });
    return artifactResponse({ artifacts: [artifactRow("new.sql", "applied", otherArtifactSession)], total: 1 });
  });
  ui.view.select("artifacts");
  ui.view.setSession(otherArtifactSession);
  await untilArtifacts(() => textOf(ui.root).includes("new.sql"));
  finishFirst(artifactResponse({ artifacts: [artifactRow("old.sql")], total: 1 }));
  await ui.click("Refresh");
  assert.equal(ui.rows().length, 1);
  assert.match(textOf(ui.root), /new.sql/);
  assert.equal(ui.seenPaths.has("old.sql"), false);
  const newList = `/v1/sessions/${otherArtifactSession}/artifacts`;
  assert.deepEqual(ui.calls, [artifactList, newList, newList]);
  ui.view.select("chat");
  ui.view.setSession("s_acme-next");
  assert.deepEqual(ui.calls, [artifactList, newList, newList]);
});

test("desktop artifacts ignore a malformed next cursor", async () => {
  const ui = artifactHarness(async () => artifactResponse({
    artifacts: [artifactRow("one.sql")], total: 2, nextCursor: "../snapshot",
  }));
  ui.view.select("artifacts");
  await untilArtifacts(() => ui.rows().length === 1);
  await ui.view.act("artifacts-more", "");
  assert.deepEqual(ui.calls, [artifactList]);
  assert.ok(!ui.buttons().some((node) => textOf(node) === "Load more"));
});

test("desktop artifacts merge a backdated update by session and path", async () => {
  const row = artifactRow("shared.sql", "proposed");
  const updated = { ...row, status: "discarded", at: "2026-12-15T00:00:00.000Z" } as const;
  const otherSession = artifactRow(row.path, "applied", otherArtifactSession);
  const ui = artifactHarness(async (req) => artifactResponse(req.path === artifactList
    ? { artifacts: [row], total: 2, nextCursor: artifactCursor }
    : { artifacts: [updated, otherSession], total: 2 }));
  ui.view.select("artifacts");
  await untilArtifacts(() => ui.rows().length === 1);
  await ui.click("Load more");
  assert.equal(ui.rows().length, 2);
  assert.deepEqual(elements(ui.root).flatMap((node) => node.attrs.get("data-status") ?? []), ["discarded", "applied"]);
});

test("desktop artifacts display a placeholder for an invalid timestamp", () => {
  assert.equal(formatArtifactTime("not-a-date"), "unknown time");
});
