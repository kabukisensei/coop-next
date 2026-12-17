import test from "node:test";
import assert from "node:assert/strict";

import type { PendingApproval, StreamFrame } from "../packages/daemon/src/index.ts";
import type { AttachmentView, DaemonResponse } from "../apps/desktop/src/shared/bridge.ts";
import { Draft, sendPath, SteerBook, steerKeyLabel } from "../apps/desktop/src/renderer/composer.ts";
import { ALLOWED_TAGS, h, mount, thumbnail, type VNode } from "../apps/desktop/src/renderer/dom.ts";
import { commandForKey, type KeyContext, type KeyInput } from "../apps/desktop/src/renderer/keys.ts";
import { PageKeys } from "../apps/desktop/src/renderer/page-keys.ts";
import { Outbox } from "../apps/desktop/src/renderer/queue.ts";
import { activeCard, initialViewState, reduce, type ViewState } from "../apps/desktop/src/renderer/state.ts";
import { queuedEditRows, renderDraft, renderQueue, renderSteers, renderStream, sizeText } from "../apps/desktop/src/renderer/view.ts";

// A3: the composer's attachments and Steer, and the rules A1/A2 set for keys and cards, which must hold
// with the new controls in play.

type Op = Extract<StreamFrame, { type: "delta" }>["op"];
type Snapshot = Extract<StreamFrame, { type: "snapshot" }>["snapshot"];

function snapshot(extra: Partial<Snapshot> = {}): StreamFrame {
  return {
    type: "snapshot",
    snapshot: { sessionId: "s_1", clientId: "acme", seq: 0, workflow: {} as never, messages: [], busy: false, pendingApprovals: [], pendingQuestions: [], ...extra },
  };
}

function approval(id: string, action: "require_approval" | "require_prod_permit" = "require_approval", command = "node --version"): PendingApproval {
  return {
    approvalId: id,
    sessionId: "s_1",
    turnId: `t_${id}`,
    toolName: "bash",
    args: { command },
    decision: { action, effectiveCapability: action === "require_prod_permit" ? "prod_mutation" : "destructive", replay: "unsafe", reason: "test" } as never,
    createdAt: "2026-12-06T00:00:00Z",
  };
}

function run(ops: Op[], start: ViewState = reduce(initialViewState(), { type: "frame", frame: snapshot() })): ViewState {
  let state = start;
  for (const op of ops) state = reduce(state, { type: "frame", frame: { type: "delta", seq: state.seq + 1, op } });
  return state;
}

const key = (k: string, mods: Partial<KeyInput> = {}): KeyInput => ({ key: k, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, isComposing: false, repeat: false, ...mods });
const ctx = (extra: Partial<KeyContext> = {}): KeyContext => ({ focus: { zone: "page" }, card: null, busy: false, canOpenClient: false, ...extra });
const composer = { zone: "composer" as const };

const chip = (id: string, extra: Partial<AttachmentView> = {}): AttachmentView => ({ id, name: `${id}.png`, kind: "image", size: 100, ...extra });

/** A recording stand-in for `document`, as in desktop-renderer.test.ts. */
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
const attrsOf = (root: FakeEl, name: string) => elements(root).flatMap((e) => (e.attrs.has(name) ? [e.attrs.get(name)!] : []));

// ---------------------------------------------------------------- send paths

test("desktop composer: Enter sends a turn when idle and queues while a turn runs; Steer only while a turn runs, never with a dialog on top", () => {
  const s = { open: true, ready: true, busy: false, queueing: false, dialog: false };
  assert.equal(sendPath("send", s), "turn");
  assert.equal(sendPath("send", { ...s, queueing: true }), "queue");
  assert.equal(sendPath("send", { ...s, busy: true }), "queue", "while a turn runs, Enter queues: never a steer");
  assert.equal(sendPath("steer", s), "none", "no turn: no steer");
  assert.equal(sendPath("steer", { ...s, queueing: true }), "none", "a queue alone is no running turn");
  assert.equal(sendPath("steer", { ...s, busy: true }), "steer");
  assert.equal(sendPath("steer", { ...s, busy: true, ready: false }), "none", "not while reconnecting");
  assert.equal(sendPath("steer", { ...s, busy: true, dialog: true }), "none");
  assert.equal(sendPath("send", { ...s, dialog: true }), "none");
  assert.equal(sendPath("steer", { ...s, busy: true, open: false }), "none");
});

test("desktop composer: the Steer button's key reads ⌥↵ on macOS and Alt+↵ elsewhere", () => {
  assert.equal(steerKeyLabel("MacIntel"), "⌥↵");
  assert.equal(steerKeyLabel("Win32"), "Alt+↵");
  assert.equal(steerKeyLabel("Linux x86_64"), "Alt+↵");
});

test("desktop composer: a draft sends its accepted chips and drops the refused ones, which are never sent", () => {
  const draft = new Draft();
  draft.add([chip("att_a"), chip("att_b", { refused: { code: "attachment_secret_name", message: "x" } }), chip("att_c", { kind: "text" })]);
  draft.add([chip("att_a")]);
  assert.deepEqual(draft.ids(), ["att_a", "att_c"], "the host counts only what it holds");
  assert.equal(draft.remove("att_c")?.id, "att_c");
  assert.deepEqual(draft.take().map((c) => c.id), ["att_a"]);
  assert.deepEqual(draft.chips, []);
});

// ---------------------------------------------------------------- the outbox carries attachments

function outbox(sent: Array<{ requestId: string; text: string; attachments: string[] }>, released: string[][], answer: () => DaemonResponse = () => ({ status: 200, body: {} })) {
  let n = 0;
  return new Outbox({
    send: async (requestId, text, attachments) => (sent.push({ requestId, text, attachments }), answer()),
    release: (ids) => released.push(ids),
    newId: () => `id${++n}`,
    onChange: () => undefined,
    onStarted: () => undefined,
  });
}

test("desktop queue: attachments travel with a queued message, through an edit (new requestId), and are released when it is removed", async () => {
  const sent: Array<{ requestId: string; text: string; attachments: string[] }> = [];
  const released: string[][] = [];
  const box = outbox(sent, released);
  box.sync(true); // a turn runs: everything queues
  box.submit("first", [chip("att_1"), chip("att_2")]);
  box.submit("second", [chip("att_3")]);
  box.submit("plain");
  const [first, second] = box.items;
  const oldRequest = first!.requestId;
  box.edit(first!.id, "first, edited");
  assert.notEqual(box.items[0]!.requestId, oldRequest);
  assert.deepEqual(box.items[0]!.attachments?.map((a) => a.id), ["att_1", "att_2"], "an edit keeps the attachments");
  box.remove(second!.id);
  assert.deepEqual(released, [["att_3"]], "a removed message's attachments are released");
  box.turnEnded();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual({ text: sent[0]!.text, attachments: sent[0]!.attachments }, { text: "first, edited", attachments: ["att_1", "att_2"] });
  assert.notEqual(sent[0]!.requestId, oldRequest, "it went out under the edited message's new requestId");
  assert.equal(released.length, 1, "a sent message's attachments are the host's to forget, not released twice");
});

test("desktop queue: a refused steer sent again keeps its requestId, and Send as a new message goes before the rest of the queue", async () => {
  const sent: Array<{ requestId: string; text: string; attachments: string[] }> = [];
  const box = outbox(sent, []);
  box.sync(true);
  box.submit("queued earlier");
  box.submit("steer words", [chip("att_9")], { requestId: "r-steer", front: true });
  box.submit("queue it", [], { requestId: "r-q" });
  assert.deepEqual(box.items.map((m) => m.text), ["steer words", "queued earlier", "queue it"]);
  assert.equal(box.items[0]!.requestId, "r-steer");
  box.turnEnded();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(sent[0], { requestId: "r-steer", text: "steer words", attachments: ["att_9"] });
});

// ---------------------------------------------------------------- the daemon's steer states

test("desktop reducer: steer states come from the stream: accepted, waiting behind an approval (the stream's words), placed, withdrawn by Stop, refused", () => {
  const waitingLine = "Steer waiting behind a pending approval. It does not answer the approval; it reaches the model right after the person decides.";
  let state = run([
    { kind: "approval_requested", approval: approval("apr_1") },
    { kind: "steer_accepted", steer: { requestId: "r1", messageId: "m1", text: "use the dev copy", acceptedAt: "t", waiting: "approval" } },
    { kind: "steer_waiting", requestId: "r1", messageId: "m1", reason: "approval_pending", message: waitingLine },
    { kind: "steer_accepted", steer: { requestId: "r2", messageId: "m2", text: "also skip v2", acceptedAt: "t", waiting: "boundary" } },
  ]);
  assert.deepEqual(state.steers.map((s) => [s.requestId, s.status, s.message]), [
    ["r1", "waiting", waitingLine],
    ["r2", "accepted", undefined],
  ]);
  // A steer is never an approval: the card is still the one waiting, unanswered.
  assert.equal(activeCard(state)?.approvalId, "apr_1");
  assert.equal(state.items.filter((i) => i.kind === "approval" && i.outcome === "pending").length, 1);
  state = run(
    [
      { kind: "steer_placed", requestId: "r2", messageId: "m2" },
      { kind: "message_added", message: { id: "m2", ts: "t", role: "user", text: "also skip v2", steer: true } },
      { kind: "steer_withdrawn", requestId: "r1", messageId: "m1", reason: "aborted", message: "Stopped before the steer reached the model; it was not sent." },
      { kind: "steer_refused", requestId: "r3", code: "steer_turn_ended", message: "The turn ended before the steer could be placed; nothing was sent. Send it as a new turn instead." },
    ],
    state,
  );
  assert.deepEqual(state.steers.map((s) => [s.requestId, s.status, s.code]), [
    ["r1", "withdrawn", "aborted"],
    ["r2", "placed", undefined],
    ["r3", "refused", "steer_turn_ended"],
  ]);
  const placed = state.items.find((i) => i.kind === "message" && i.id === "m2");
  assert.ok(placed?.kind === "message" && placed.steer === true);
  state = run([{ kind: "turn_ended", reason: "aborted" }], state);
  assert.deepEqual(state.steers.map((s) => s.requestId), ["r1", "r3"], "after the turn: placed ones are in the transcript; withdrawn and refused stay until put away");
  state = reduce(state, { type: "forget_steer", requestId: "r1" });
  assert.deepEqual(state.steers.map((s) => s.requestId), ["r3"]);
});

test("desktop reducer: after a reconnect or restart the snapshot is the truth: pending steers, steered messages and attachment chips", () => {
  const stale = run([{ kind: "steer_accepted", steer: { requestId: "gone", messageId: "m0", text: "old", acceptedAt: "t", waiting: "boundary" } }]);
  const state = reduce(stale, {
    type: "frame",
    frame: snapshot({
      seq: 40,
      busy: true,
      messages: [
        { id: "u1", ts: "t", role: "user", text: "what is in these?", attachments: [{ name: "chart.png", mediaType: "image/png", size: 2048, kind: "image" }, { name: "notes.md", mediaType: "text/plain", size: 90, kind: "text" }] },
        { id: "u2", ts: "t", role: "user", text: "skip v2", steer: true },
      ],
      pendingSteers: [{ requestId: "r9", messageId: "m9", text: "and the log", acceptedAt: "t", waiting: "approval", attachments: [{ name: "x.md", mediaType: "text/plain", size: 3, kind: "text" }] }],
    }),
  });
  assert.deepEqual(state.steers.map((s) => [s.requestId, s.status, s.attachments?.length]), [["r9", "waiting", 1]], "the stale row is replaced");
  const root = mountAll(renderStream(state));
  const sent = elements(root).filter((e) => e.attrs.has("data-sent-chip"));
  assert.deepEqual(sent.map((e) => e.attrs.get("data-sent-chip")), ["image", "text"]);
  assert.ok(textOf(root).includes("chart.png") && textOf(root).includes("2 KB"));
  assert.deepEqual(attrsOf(root, "data-steer"), ["placed"]);
  // An older daemon without pendingSteers: no rows, no crash.
  assert.deepEqual(reduce(stale, { type: "frame", frame: snapshot({ seq: 41 }) }).steers, []);
});

// ---------------------------------------------------------------- the steer book: reply and stream, in either order

const reply = (status: number, body: unknown = {}): DaemonResponse => ({ status, body });

test("desktop steer book: a 409 steer_no_turn or steer_turn_ended is a refused row with both choices; nothing is sent by itself", () => {
  for (const code of ["steer_no_turn", "steer_turn_ended"]) {
    const book = new SteerBook();
    book.start("r1", "too late", [chip("att_1")]);
    assert.deepEqual(book.rows(initialViewState()).map((r) => r.status), ["sending"]);
    book.reply("r1", reply(409, { error: "No turn is running to take this steer; nothing was sent.", code }), true);
    const [row] = book.rows(initialViewState());
    assert.equal(row!.status, "refused");
    assert.equal(row!.code, code);
    assert.equal(row!.canResend, true);
    assert.deepEqual(row!.attachments.map((a) => a.name), ["att_1.png"]);
    // The stream's steer_refused (it may come before or after the reply) makes the same single row.
    const withDelta = run([{ kind: "steer_refused", requestId: "r1", code, message: "nothing was sent" }]);
    assert.equal(book.rows(withDelta).length, 1);
    assert.equal(book.rows(withDelta)[0]!.canResend, true);
    const taken = book.take("r1");
    assert.deepEqual(taken?.attachments.map((a) => a.id), ["att_1"], "the words and attachments go to the choice the person makes");
    assert.equal(book.rows(initialViewState()).length, 0);
  }
});

test("desktop steer book: the stream's refusal arriving before the reply already shows refused; resend waits for this window's words", () => {
  const book = new SteerBook();
  book.start("r1", "too late", []);
  const refusedFirst = run([{ kind: "steer_refused", requestId: "r1", code: "steer_turn_ended", message: "The turn ended before the steer could be placed" }]);
  const [row] = book.rows(refusedFirst);
  assert.equal(row!.status, "refused");
  assert.equal(row!.text, "too late");
  assert.equal(row!.canResend, true);
  // A refusal for a steer this window does not know (another window, a restart) shows, but offers nothing to send.
  const stranger = book.rows(run([{ kind: "steer_refused", requestId: "zz", code: "steer_no_turn", message: "m" }]));
  assert.equal(stranger.find((r) => r.requestId === "zz")?.canResend, false);
});

test("desktop steer book: accepted: the daemon's states win over the reply; a reply after the turn is over leaves nothing behind", () => {
  const book = new SteerBook();
  book.start("r1", "skip v2", []);
  book.reply("r1", reply(200, { accepted: true, steer: "queued" }), true);
  assert.deepEqual(book.rows(initialViewState()).map((r) => r.status), ["accepted"], "200 before the stream's frame");
  let state = run([{ kind: "steer_accepted", steer: { requestId: "r1", messageId: "m1", text: "skip v2", acceptedAt: "t", waiting: "boundary" } }]);
  state = run([{ kind: "steer_placed", requestId: "r1", messageId: "m1" }], state);
  assert.deepEqual(book.rows(state).map((r) => [r.status, r.canResend]), [["placed", false]]);
  state = run([{ kind: "turn_ended", reason: "answered" }], state);
  book.turnEnded();
  assert.deepEqual(book.rows(state), [], "placed: in the transcript now");

  const late = new SteerBook();
  late.start("r2", "fast", []);
  late.reply("r2", reply(200, { accepted: true }), false);
  assert.deepEqual(late.rows(initialViewState()), [], "a 200 after the turn ended: the stream already told it all");
});

// ---------------------------------------------------------------- keys

test("desktop keys: Alt+Enter in the composer steers only while a turn runs; Enter alone never steers", () => {
  assert.deepEqual(commandForKey(key("Enter", { altKey: true }), ctx({ focus: composer, busy: true })), { type: "steer" });
  assert.equal(commandForKey(key("Enter", { altKey: true }), ctx({ focus: composer, busy: false })), null, "no turn running: nothing");
  assert.deepEqual(commandForKey(key("Enter"), ctx({ focus: composer, busy: true })), { type: "send" }, "Enter while busy is Queue");
  for (const mods of [{ altKey: true, shiftKey: true }, { altKey: true, ctrlKey: true }, { altKey: true, metaKey: true }]) {
    assert.equal(commandForKey(key("Enter", mods), ctx({ focus: composer, busy: true })), null, JSON.stringify(mods));
  }
  assert.equal(commandForKey(key("Enter", { altKey: true }), ctx({ focus: { zone: "page" }, busy: true })), null, "only from the composer");
  assert.equal(commandForKey(key("Enter", { altKey: true, repeat: true }), ctx({ focus: composer, busy: true })), null, "a held key does not steer again");
  assert.equal(commandForKey(key("Enter", { altKey: true, isComposing: true }), ctx({ focus: composer, busy: true })), null, "an IME's Enter is the IME's");
});

test("desktop keys: a dialog on top of the window blocks every page key: card keys, Steer, Ctrl+U, Ctrl+O, Ctrl+S, Esc", () => {
  const card = { kind: "approval" as const, approvalId: "apr_1" };
  const base = { dialog: true, card, busy: true, canOpenClient: true, canAttach: true, auth: "signedOut" as const };
  for (const [k, focus] of [
    [key("y"), { zone: "page" }],
    [key("n"), { zone: "page" }],
    [key("Escape"), { zone: "page" }],
    [key("Enter", { altKey: true }), composer],
    [key("Enter"), composer],
    [key("u", { ctrlKey: true }), composer],
    [key("o", { ctrlKey: true }), { zone: "page" }],
    [key("s", { ctrlKey: true }), { zone: "page" }],
  ] as const) {
    assert.equal(commandForKey(k, ctx({ ...base, focus: focus as never })), null, `${k.key} ${JSON.stringify(focus)}`);
  }
  assert.deepEqual(commandForKey(key("y"), ctx({ ...base, dialog: false })), { type: "approve", approvalId: "apr_1" }, "without the dialog the card takes y again");
});

test("desktop keys: Ctrl+U (Cmd+U) attaches from any focus while a session is open; never as an approval", () => {
  assert.deepEqual(commandForKey(key("u", { ctrlKey: true }), ctx({ focus: composer, canAttach: true })), { type: "attach" });
  assert.deepEqual(commandForKey(key("U", { metaKey: true }), ctx({ canAttach: true })), { type: "attach" });
  assert.equal(commandForKey(key("u", { ctrlKey: true }), ctx({ canAttach: false })), null);
  assert.equal(commandForKey(key("u", { ctrlKey: true, repeat: true }), ctx({ canAttach: true })), null);
  assert.equal(commandForKey(key("u"), ctx({ canAttach: true })), null, "u alone is typing, or nothing");
});

test("desktop keys: a focused chip takes Delete only, and a refused steer's row Enter/q/Delete only: y, n, a and Esc stay away from cards there", () => {
  const card = { kind: "approval" as const, approvalId: "apr_1", clipped: true as const };
  const chipZone = { zone: "chip" as const, id: "att_1" };
  assert.deepEqual(commandForKey(key("Delete"), ctx({ focus: chipZone, card })), { type: "remove-chip", id: "att_1" });
  const steerZone = { zone: "steer" as const, id: "r1", canResend: true };
  assert.deepEqual(commandForKey(key("Enter"), ctx({ focus: steerZone, card })), { type: "steer-send", id: "r1" });
  assert.deepEqual(commandForKey(key("q"), ctx({ focus: steerZone, card })), { type: "steer-queue", id: "r1" });
  assert.deepEqual(commandForKey(key("Delete"), ctx({ focus: steerZone, card })), { type: "steer-dismiss", id: "r1" });
  assert.equal(commandForKey(key("Enter"), ctx({ focus: { ...steerZone, canResend: false }, card })), null, "a withdrawn row offers no resend");
  for (const focus of [chipZone, steerZone]) {
    for (const k of ["y", "n", "a", "Escape", "c"]) {
      const cmd = commandForKey(key(k), ctx({ focus, card, busy: true }));
      assert.equal(cmd, null, `${k} on a ${focus.zone}`);
    }
  }
  // On the page (the + and Steer buttons are plain buttons there), the card keys are unchanged.
  assert.deepEqual(commandForKey(key("a"), ctx({ card })), { type: "expand", approvalId: "apr_1" });
  assert.equal(commandForKey(key("y"), ctx({ card })), null, "a request cut short is still not approved by y");
});

test("desktop page keys: with Steer and attachments in play, the painted-card rule holds: a steer answers no card, and no card key fires before the card is painted", () => {
  const keys = new PageKeys();
  let live = run([]);
  keys.painted(keys.drew(live, true));
  live = run([{ kind: "approval_requested", approval: approval("apr_1") }, { kind: "steer_accepted", steer: { requestId: "r1", messageId: "m1", text: "y", acceptedAt: "t", waiting: "approval" } }], live);
  const generation = keys.drew(live, true);
  const more = { canAttach: true };
  assert.equal(keys.command(key("y"), { zone: "page" }, live, false, more), null, "not painted yet");
  assert.deepEqual(keys.command(key("Enter", { altKey: true }), composer, live, false, more), { type: "steer" }, "steering does not wait for the card");
  keys.painted(generation);
  assert.deepEqual(keys.command(key("y"), { zone: "page" }, live, false, more), { type: "approve", approvalId: "apr_1" });
  assert.equal(keys.command(key("y"), { zone: "page" }, live, false, { ...more, dialog: true }), null, "a dialog on top blocks it");
  assert.equal(keys.mayAnswer({ type: "steer" }, live), true);
  assert.ok(!["approve", "deny", "decline"].includes(String(keys.command(key("Enter", { altKey: true }), composer, live, false, more)?.type)));
  assert.equal(keys.keysFor(), "apr_1", "the steer did not become the card the keys answer");
});

// ---------------------------------------------------------------- views

test("desktop views: draft chips: name as text (hidden characters written out), kind, size, preview only from a PNG data: URL, and a remove button with its key", () => {
  const nodes = renderDraft([
    chip("att_a", { name: "chart‮gnp.png", thumbnail: "data:image/png;base64,AAAA" }),
    chip("att_b", { name: "<img src=x onerror=alert(1)>.md", kind: "text", size: 5000 }),
    chip("att_c", { name: "evil.png", thumbnail: "javascript:alert(1)" }),
    chip("att_d", { name: ".env", kind: "text", size: undefined, refused: { code: "attachment_secret_name", message: "This file was refused: its name looks like an environment file." } }),
  ]);
  const root = mountAll(nodes);
  const tags = elements(root).map((e) => e.tag);
  assert.equal(tags.filter((t) => t === "img").length, 1, "one preview: the valid one");
  assert.equal(elements(root).find((e) => e.tag === "img")!.attrs.get("src"), "data:image/png;base64,AAAA");
  assert.ok(textOf(root).includes("chart<U+202E>gnp.png"));
  assert.ok(textOf(root).includes("<img src=x onerror=alert(1)>.md"), "markup stays text");
  assert.ok(!tags.includes("script") && !tags.includes("a"));
  assert.ok(textOf(root).includes("4.9 KB"));
  assert.deepEqual(attrsOf(root, "data-refused"), ["attachment_secret_name"]);
  assert.ok(textOf(root).includes("not sent: This file was refused"));
  const removes = elements(root).filter((e) => e.attrs.get("data-action") === "remove-chip");
  assert.deepEqual(removes.map((e) => e.attrs.get("data-id")), ["att_a", "att_b", "att_c", "att_d"]);
  assert.ok(removes.every((e) => textOf(e).includes("del")), "the remove button shows its key");
  assert.ok(attrsOf(root, "tabindex").every((t) => t === "0"), "every chip is keyboard reachable");
  assert.equal(sizeText(3 * 1024 * 1024), "3 MB");
});

test("desktop views: a thumbnail node becomes an img only for a short PNG data: URL; a plain img is still refused", () => {
  assert.equal(thumbnail("data:image/svg+xml;base64,PHN2Zz4="), null);
  assert.equal(thumbnail(`data:image/png;base64,${"A".repeat(30_000)}`), null);
  assert.throws(() => mount(fakeDoc as never, h("img", { src: "data:image/png;base64,AAAA" })), /Tag not allowed: img/);
  assert.throws(() => mount(fakeDoc as never, h("coop-thumbnail", { src: "https://example.invalid/x.png" })), /Thumbnail not allowed/);
  assert.throws(() => mount(fakeDoc as never, h("coop-thumbnail", { src: "data:image/png;base64,AAAA", onerror: "x" })), /Thumbnail not allowed/);
  assert.ok(!ALLOWED_TAGS.has("img"));
  const img = mount(fakeDoc as never, thumbnail("data:image/png;base64,AAAA")!) as unknown as FakeEl;
  assert.deepEqual([...img.attrs.keys()].sort(), ["alt", "class", "src"]);
});

test("desktop views: steer rows are never cards: the waiting row shows the stream's words; a refused row offers the two choices as buttons with keys", () => {
  const waitingLine = "Steer waiting behind a pending approval. It does not answer the approval; it reaches the model right after the person decides.";
  const book = new SteerBook();
  book.start("r3", "too late <b>", [chip("att_1")]);
  book.reply("r3", reply(409, { error: "No turn is running to take this steer; nothing was sent. Send it as a new turn instead.", code: "steer_no_turn" }), false);
  const state = run([
    { kind: "approval_requested", approval: approval("apr_1") },
    { kind: "steer_accepted", steer: { requestId: "r1", messageId: "m1", text: "approve it", acceptedAt: "t", waiting: "approval" } },
    { kind: "steer_waiting", requestId: "r1", messageId: "m1", reason: "approval_pending", message: waitingLine },
    { kind: "steer_accepted", steer: { requestId: "r2", messageId: "m2", text: "skip v2", acceptedAt: "t", waiting: "boundary" } },
  ]);
  const root = mountAll(renderSteers(book.rows(state)));
  assert.deepEqual(attrsOf(root, "data-steer-status"), ["waiting", "accepted", "refused"]);
  assert.ok(textOf(root).includes(waitingLine), "the waiting row says what the stream said");
  assert.ok(textOf(root).includes("too late <b>"), "text stays text");
  const actions = elements(root).filter((e) => e.attrs.has("data-action")).map((e) => `${e.attrs.get("data-action")}:${textOf(e)}`);
  assert.deepEqual(actions, ["steer-send:Send as a new message ↵", "steer-queue:Queue it q", "steer-dismiss:✕ del"]);
  assert.equal(attrsOf(root, "data-item").length, 0, "no row is an item of the chat, let alone a card");
  assert.ok(!attrsOf(root, "data-action").some((a) => ["approve", "deny", "decline", "copy", "dismiss"].includes(a)));
  assert.ok(!attrsOf(root, "data-id").includes("apr_1"), "no row names the approval");
  assert.deepEqual(attrsOf(root, "data-can-resend"), ["1"]);
});

test("desktop views: a withdrawn steer says it was withdrawn by Stop, and offers only to put it away", () => {
  const state = run([
    { kind: "steer_accepted", steer: { requestId: "r1", messageId: "m1", text: "x", acceptedAt: "t", waiting: "boundary" } },
    { kind: "steer_withdrawn", requestId: "r1", messageId: "m1", reason: "aborted", message: "Stopped before the steer reached the model; it was not sent." },
  ]);
  const root = mountAll(renderSteers(new SteerBook().rows(state)));
  assert.ok(textOf(root).includes("withdrawn by Stop · Stopped before the steer reached the model; it was not sent."));
  assert.deepEqual(attrsOf(root, "data-action"), ["steer-dismiss"]);
});

test("desktop views: the queued-message editor is a textarea that keeps every line of the message", () => {
  const text = "after the demo\nsay hi\n<b>not markup</b>";
  const root = mountAll(renderQueue([{ id: "q1", requestId: "r", text, sending: false }], "q1"));
  const editors = elements(root).filter((e) => e.attrs.get("class") === "qe");
  assert.equal(editors.length, 1);
  const editor = editors[0]!;
  assert.equal(editor.tag, "textarea");
  assert.equal(textOf(editor), text, "the whole text, line breaks included, is the editor's starting value");
  assert.equal(editor.attrs.has("value"), false, "a textarea takes its value from its text, not a value attribute");
  assert.equal(editor.attrs.get("rows"), "3");
  assert.equal(editor.children.filter((c) => "tag" in c).length, 0, "markup in the message stays text");
  assert.equal(queuedEditRows("one line"), 1);
  assert.equal(queuedEditRows(""), 1);
  assert.equal(queuedEditRows("a\nb\nc\nd\ne\nf\ng\nh"), 6, "the editor opens at most six rows tall");
});

test("desktop views: a queued row says how many attachments travel with it", () => {
  const root = mountAll(renderQueue([{ id: "q1", requestId: "r", text: "look", sending: false, attachments: [chip("att_1"), chip("att_2")] }], null));
  assert.deepEqual(attrsOf(root, "data-queued-attachments"), ["2"]);
  assert.ok(textOf(root).includes("+2 attached"));
  const plain = mountAll(renderQueue([{ id: "q2", requestId: "r", text: "look", sending: false, attachments: [] }], null));
  assert.deepEqual(attrsOf(plain, "data-queued-attachments"), []);
});
