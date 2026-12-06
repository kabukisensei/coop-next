/**
 * Where the model picker and A3 (attachments, steer, the dialog gate) meet in the window: the reducer
 * keeps a pending pick and the steer rows through the same snapshot, and the keys give Ctrl/Cmd+M, the
 * menu's keys, Ctrl/Cmd+U and Alt+Enter one meaning each, with a dialog on top blocking all of them.
 */
import test from "node:test";
import assert from "node:assert/strict";

import type { SessionSnapshot, StreamFrame } from "../packages/daemon/src/index.ts";
import { displayText } from "../apps/desktop/src/renderer/display-text.ts";
import { commandForKey, type FocusZone, type KeyContext, type KeyInput } from "../apps/desktop/src/renderer/keys.ts";
import { menuBlocked, modelChipText } from "../apps/desktop/src/renderer/picker.ts";
import { shownRequest } from "../apps/desktop/src/renderer/request.ts";
import { initialViewState, reduce, type ViewState } from "../apps/desktop/src/renderer/state.ts";

const FAUX1 = { provider: "coop-fake", modelId: "faux-1", reasoning: "off" };
const FAUX2_HIGH = { provider: "coop-fake", modelId: "faux-2", reasoning: "high" };

function snapshot(extra: Partial<SessionSnapshot> = {}): StreamFrame {
  return {
    type: "snapshot",
    snapshot: { sessionId: "s_1", clientId: "acme", seq: 3, workflow: {} as never, messages: [], busy: false, pendingApprovals: [], pendingQuestions: [], model: FAUX1, ...extra },
  };
}
const frame = (f: StreamFrame) => ({ type: "frame" as const, frame: f });
const steerQueued = { requestId: "st_1", messageId: "m_st_1", text: "use the 2025 table", acceptedAt: "2026-12-06T00:00:00Z", waiting: "boundary" as const };

test("merge: a pick made while a steer is queued: a reconnect's snapshot keeps both the steer row and the pending pick", () => {
  // A turn runs with an accepted steer; the person picks faux-2 · high for the next message.
  let s: ViewState = reduce(initialViewState(), frame(snapshot({ busy: true, pendingSteers: [steerQueued] })));
  assert.deepEqual(s.steers.map((r) => [r.requestId, r.status]), [["st_1", "accepted"]]);
  s = reduce(s, { type: "model_pending", modelId: "faux-2", reasoning: "high", pickId: "p1" });
  assert.equal(modelChipText(s), "faux-2 · high · pending");

  // The stream reconnects: the snapshot still holds the steer and the old model.
  s = reduce(s, { type: "disconnected" });
  s = reduce(s, frame(snapshot({ seq: 7, busy: true, pendingSteers: [steerQueued] })));
  assert.deepEqual(s.steers.map((r) => [r.requestId, r.status, r.text]), [["st_1", "accepted", "use the 2025 table"]], "the snapshot's steer row is kept");
  assert.equal(modelChipText(s), "faux-2 · high · pending", "the pick is still pending: the snapshot does not report it yet");
  assert.equal(s.pendingModel?.pickId, "p1");

  // The daemon's answer and then a snapshot that reports the pick: confirmed, and the steer row stays.
  s = reduce(s, { type: "model_accepted", pickId: "p1", seq: 9 });
  s = reduce(s, frame(snapshot({ seq: 9, busy: true, pendingSteers: [steerQueued], model: FAUX2_HIGH })));
  assert.equal(modelChipText(s), "faux-2 · high");
  assert.equal("pendingModel" in s, false);
  assert.deepEqual(s.steers.map((r) => [r.requestId, r.status]), [["st_1", "accepted"]]);
  assert.equal(s.items.filter((i) => i.kind === "notice").length, 0, "no 'replaced by a later change' notice for a confirmed pick");

  // A steer placed in the turn leaves the row; the model stays the pick.
  s = reduce(s, frame({ type: "delta", seq: 10, op: { kind: "steer_placed", requestId: "st_1", messageId: "m_st_1" } as never }));
  assert.deepEqual(s.steers.map((r) => [r.requestId, r.status]), [["st_1", "placed"]]);
  assert.deepEqual(s.model, FAUX2_HIGH);
});

const key = (k: string, mods: Partial<KeyInput> = {}): KeyInput => ({ key: k, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, isComposing: false, repeat: false, ...mods });
const ctx = (extra: Partial<KeyContext> = {}): KeyContext => ({ focus: { zone: "page" }, card: null, busy: true, canOpenClient: false, canAttach: true, ...extra });
const menuFocus: FocusZone = { zone: "menu" };
const composer: FocusZone = { zone: "composer" };

test("merge: keys: Ctrl/Cmd+M, the menu's keys, Ctrl/Cmd+U and Alt+Enter each mean one thing, from every focus", () => {
  // Ctrl+M opens or closes the menu from the composer, the menu, a chip and a steer row; Ctrl+U attaches from all of them.
  const zones: FocusZone[] = [composer, menuFocus, { zone: "page" }, { zone: "chip", id: "att_1" }, { zone: "steer", id: "st_1", canResend: true }];
  for (const focus of zones) {
    for (const modelMenu of ["open", "closed"] as const) {
      const c = ctx({ focus, modelMenu });
      assert.deepEqual(commandForKey(key("m", { ctrlKey: true }), c), { type: "model-menu" }, `Ctrl+M ${focus.zone} ${modelMenu}`);
      assert.deepEqual(commandForKey(key("M", { metaKey: true }), c), { type: "model-menu" }, `Cmd+M ${focus.zone} ${modelMenu}`);
      assert.deepEqual(commandForKey(key("u", { ctrlKey: true }), c), { type: "attach" }, `Ctrl+U ${focus.zone} ${modelMenu}`);
    }
  }
  // Enter in the open menu picks there: never a send, a steer or a refused steer's resend.
  assert.deepEqual(commandForKey(key("Enter"), ctx({ focus: menuFocus, modelMenu: "open" })), { type: "menu-key", key: "enter" });
  assert.equal(commandForKey(key("Enter", { altKey: true }), ctx({ focus: menuFocus, modelMenu: "open" })), null, "Alt+Enter in the menu does not steer");
  // Alt+Enter steers only from the composer, with the menu open elsewhere or not.
  assert.deepEqual(commandForKey(key("Enter", { altKey: true }), ctx({ focus: composer, modelMenu: "open" })), { type: "steer" });
  // Esc in the composer leaves it (it does not close the menu or stop the turn); outside, the open menu takes Esc before Stop.
  assert.deepEqual(commandForKey(key("Escape"), ctx({ focus: composer, modelMenu: "open" })), { type: "leave-composer" });
  assert.deepEqual(commandForKey(key("Escape"), ctx({ modelMenu: "open" })), { type: "menu-key", key: "escape" });
  assert.deepEqual(commandForKey(key("Escape"), ctx({ modelMenu: "closed" })), { type: "stop" });
  // A chip's Delete and a steer row's keys are theirs, not the menu's.
  assert.deepEqual(commandForKey(key("Delete"), ctx({ focus: { zone: "chip", id: "att_1" }, modelMenu: "open" })), { type: "remove-chip", id: "att_1" });
  assert.deepEqual(commandForKey(key("Enter"), ctx({ focus: { zone: "steer", id: "st_1", canResend: true }, modelMenu: "open" })), { type: "steer-send", id: "st_1" });
});

test("merge: keys: with the file picker on top, Ctrl/Cmd+M and every menu key do nothing, open menu or not", () => {
  for (const modelMenu of ["open", "closed"] as const) {
    for (const focus of [menuFocus, composer, { zone: "page" } as FocusZone]) {
      const c = ctx({ focus, modelMenu, dialog: true });
      for (const k of [key("m", { ctrlKey: true }), key("M", { metaKey: true }), key("ArrowDown"), key("ArrowUp"), key("Enter"), key("Escape"), key("u", { ctrlKey: true }), key("Enter", { altKey: true })]) {
        assert.equal(commandForKey(k, c), null, `${k.key} ctrl=${k.ctrlKey} meta=${k.metaKey} alt=${k.altKey} ${focus.zone} menu ${modelMenu}`);
      }
    }
  }
  // The picker closed: Ctrl+M works again.
  assert.deepEqual(commandForKey(key("m", { ctrlKey: true }), ctx({ modelMenu: "closed", dialog: false })), { type: "model-menu" });
});

test("merge: the menu stays blocked by a card while a steer waits behind that card", () => {
  let s = reduce(initialViewState(), frame(snapshot({ busy: true, pendingSteers: [{ ...steerQueued, waiting: "approval" }] })));
  s = reduce(
    s,
    frame({
      type: "delta",
      seq: 4,
      op: {
        kind: "approval_requested",
        approval: {
          approvalId: "apr_1",
          sessionId: "s_1",
          turnId: "t_1",
          toolName: "bash",
          args: { command: "node --version" },
          decision: { action: "require_approval", effectiveCapability: "destructive", replay: "unsafe", reason: "test" } as never,
          createdAt: "2026-12-06T00:00:00Z",
        },
      },
    }),
  );
  assert.equal(s.steers[0]?.status, "waiting");
  assert.equal(menuBlocked(s, { settling: false, keysFor: "" }), true, "the card blocks the menu; the waiting steer is not a card and does not unblock it");
  s = reduce(s, frame({ type: "delta", seq: 5, op: { kind: "approval_resolved", approvalId: "apr_1", approved: false } as never }));
  assert.equal(menuBlocked(s, { settling: false, keysFor: "" }), false, "the steer row alone never blocks the menu");
});

test("merge: the picker's hidden characters and the approval card's (shared with attachment names) are one list, for every code point", () => {
  for (let cp = 0; cp <= 0x10ffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    const c = String.fromCodePoint(cp);
    // The card keeps tab and line feed (a request has lines); one line written out keeps neither.
    if (c === "\t" || c === "\n") continue;
    const picker = displayText(`a${c}b`) !== `a${c}b`;
    const card = shownRequest(`a${c}b`).hidden === 1;
    if (picker !== card) assert.fail(`U+${cp.toString(16).toUpperCase()}: the picker ${picker ? "writes it out" : "keeps it"}, the card ${card ? "writes it out" : "keeps it"}`);
  }
  assert.equal(shownRequest("a\ud800b").hidden, 1);
  assert.equal(displayText("a\ud800b"), "a<U+D800>b");
});
