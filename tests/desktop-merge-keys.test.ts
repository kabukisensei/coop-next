import test from "node:test";
import assert from "node:assert/strict";

import type { PendingApproval, StreamFrame } from "../packages/daemon/src/index.ts";
import type { HostStatus } from "../apps/desktop/src/shared/bridge.ts";
import type { KeyInput } from "../apps/desktop/src/renderer/keys.ts";
import { PageKeys } from "../apps/desktop/src/renderer/page-keys.ts";
import { initialViewState, reduce, type ViewState } from "../apps/desktop/src/renderer/state.ts";
import { NO_NONPROD_REFUSAL, PRODUCTION_REFUSAL, refusedStatus } from "../apps/desktop/src/main/pack-gate.ts";

// Paths that exist only since A2's sign-in and first run were merged onto A1's painted-card keys:
// A1's rules (act on the painted card only, ignore repeat and IME, no approval of a request cut short
// until it was shown whole) must hold with A2's sign-in keys (Ctrl+S, Esc to cancel a sign-in) and
// first-run keys (1-5) in play. Driven through `PageKeys`, which the page uses for every key.

type Op = Extract<StreamFrame, { type: "delta" }>["op"];

function snapshot(): StreamFrame {
  return {
    type: "snapshot",
    snapshot: { sessionId: "s_1", clientId: "acme", seq: 0, workflow: {} as never, messages: [], busy: false, pendingApprovals: [], pendingQuestions: [] },
  };
}

function approval(id: string, action: "require_approval" | "require_prod_permit", command: string): PendingApproval {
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

const key = (k: string, mods: Partial<KeyInput> = {}): KeyInput => ({
  key: k,
  ctrlKey: false,
  altKey: false,
  metaKey: false,
  shiftKey: false,
  isComposing: false,
  repeat: false,
  ...mods,
});
const page = { zone: "page" as const };

test("desktop merge keys: a card that arrives while signing in takes no key, not even Esc, until painted; then Esc is the card's", () => {
  const keys = new PageKeys();
  const signingIn = { auth: "signingIn" as const };
  let live = run([]);
  keys.painted(keys.drew(live, true));
  assert.deepEqual(keys.command(key("Escape"), page, live, false, signingIn), { type: "cancel-sign-in" }, "no card: Esc cancels the sign-in");

  // An ordinary approval arrives while the sign-in runs: drawn, not yet painted.
  live = run([{ kind: "approval_requested", approval: approval("apr_a", "require_approval", "node --version") }], live);
  const gen = keys.drew(live, true);
  for (const k of ["y", "n", "Escape"]) {
    assert.equal(keys.command(key(k), page, live, false, signingIn), null, `${k} before the card was on screen a frame`);
  }
  keys.painted(gen);
  assert.deepEqual(keys.command(key("y"), page, live, false, signingIn), { type: "approve", approvalId: "apr_a" });
  // The order is the card's keys, then the busy turn's, then the sign-in's: Esc stops the turn the
  // card belongs to; it does not cancel the sign-in.
  assert.equal(live.busy, true);
  assert.deepEqual(keys.command(key("Escape"), page, live, false, signingIn), { type: "stop" });

  // A production card instead: once painted, Esc dismisses the card; it does not cancel the sign-in.
  const prodKeys = new PageKeys();
  const prod = run([{ kind: "approval_requested", approval: approval("apr_p", "require_prod_permit", "deploy --target Acme-Prod") }]);
  const pg = prodKeys.drew(prod, true);
  assert.equal(prodKeys.command(key("Escape"), page, prod, false, signingIn), null, "settling: Esc does nothing");
  prodKeys.painted(pg);
  assert.deepEqual(prodKeys.command(key("Escape"), page, prod, false, signingIn), { type: "dismiss", approvalId: "apr_p" });
});

test("desktop merge keys: a redraw for a sign-in change neither arms a card early nor disarms one on screen", () => {
  const keys = new PageKeys();
  const live = run([{ kind: "approval_requested", approval: approval("apr_a", "require_approval", "node --version") }]);
  const gen = keys.drew(live, true);
  // The host pushes a new sign-in revision: the page draws again with the same view state.
  const again = keys.drew(live, true);
  assert.equal(again, gen, "the same card: the same generation");
  assert.equal(keys.command(key("y"), page, live, false, { auth: "signedIn" }), null, "not armed by a redraw");
  keys.painted(again);
  assert.equal(keys.keysFor(), "apr_a");
  keys.drew(live, true); // another sign-in push, after the card is on screen
  assert.deepEqual(keys.command(key("y"), page, live, false, { auth: "signedOut" }), { type: "approve", approvalId: "apr_a" });
});

test("desktop merge keys: Ctrl+S signs in, never answers a card; held down or composing, it does nothing", () => {
  const keys = new PageKeys();
  const live = run([{ kind: "approval_requested", approval: approval("apr_a", "require_approval", "node --version") }]);
  keys.painted(keys.drew(live, true));
  const signedOut = { auth: "signedOut" as const };
  assert.deepEqual(keys.command(key("s", { ctrlKey: true }), page, live, false, signedOut), { type: "sign-in" });
  assert.deepEqual(keys.command(key("S", { metaKey: true }), { zone: "composer" }, live, false, signedOut), { type: "sign-in" }, "from any focus");
  assert.equal(keys.command(key("s", { ctrlKey: true, repeat: true }), page, live, false, signedOut), null, "auto-repeat");
  assert.equal(keys.command(key("s", { ctrlKey: true, isComposing: true }), page, live, false, signedOut), null, "IME");
  assert.equal(keys.command(key("s", { ctrlKey: true }), page, live, false, { auth: "signedIn" }), null, "already signed in");
  assert.equal(keys.command(key("y", { ctrlKey: true }), page, live, false, signedOut), null, "Ctrl+Y is not y");
  assert.equal(keys.command(key("y", { repeat: true }), page, live, false, signedOut), null, "a held y answers nothing");
});

test("desktop merge keys: a request cut short stays unapprovable while signing in; Show all, then a frame, then y", () => {
  const keys = new PageKeys();
  const signingIn = { auth: "signingIn" as const };
  let live = run([{ kind: "approval_requested", approval: approval("apr_l", "require_approval", "echo ok" + "\n".repeat(20) + "rm -rf ./sql") }]);
  keys.painted(keys.drew(live, true));
  assert.equal(keys.command(key("y"), page, live, false, signingIn), null);
  assert.equal(keys.mayAnswer({ type: "approve", approvalId: "apr_l" }, live), false, "a click is dropped too");
  assert.deepEqual(keys.command(key("a"), page, live, false, signingIn), { type: "expand", approvalId: "apr_l" });
  live = reduce(live, { type: "expand", approvalId: "apr_l" });
  const shown = keys.drew(live, true);
  assert.equal(keys.command(key("y"), page, live, false, signingIn), null, "shown whole, not yet a frame on screen");
  keys.painted(shown);
  assert.deepEqual(keys.command(key("y"), page, live, false, signingIn), { type: "approve", approvalId: "apr_l" });
  assert.equal(keys.mayAnswer({ type: "approve", approvalId: "apr_l" }, live), true);
});

test("desktop merge keys: on the first-run card, 1-5 open a recent folder once per press; a card left in the state takes no key", () => {
  const keys = new PageKeys();
  // A view state that still holds a pending card, while the gate (not the stream) is drawn.
  const live = run([{ kind: "approval_requested", approval: approval("apr_a", "require_approval", "node --version") }]);
  keys.painted(keys.drew(live, false));
  const firstRun = { recent: 2, auth: "signedOut" as const };
  assert.deepEqual(keys.command(key("2"), page, live, true, firstRun), { type: "open-recent", index: 1 });
  assert.equal(keys.command(key("3"), page, live, true, firstRun), null, "only as many as are offered");
  assert.equal(keys.command(key("1", { repeat: true }), page, live, true, firstRun), null, "a held key opens nothing more");
  assert.equal(keys.command(key("1", { isComposing: true }), page, live, true, firstRun), null);
  assert.equal(keys.command(key("y"), page, live, true, firstRun), null, "no card on the gate");
  assert.deepEqual(keys.command(key("o", { ctrlKey: true }), page, live, true, firstRun), { type: "open-client" });
  assert.equal(keys.command(key("o", { ctrlKey: true, repeat: true }), page, live, true, firstRun), null);
  // Once a client is open, the digits are not shortcuts.
  assert.equal(keys.command(key("1"), page, live, false, { recent: 0, auth: "signedIn" }), null);
});

test("desktop merge gate: a no-nonprod refusal carries its reason, from the host's check or the open's; other refusals do not", () => {
  const envs = [{ name: "dev", tier: "nonprod" as const }];
  const noNonprod: HostStatus = refusedStatus("acme", [], NO_NONPROD_REFUSAL);
  assert.deepEqual(noNonprod, { state: "refused", clientId: "acme", environments: [], message: NO_NONPROD_REFUSAL, reason: "no-nonprod" });
  assert.deepEqual(refusedStatus("acme", envs, PRODUCTION_REFUSAL), { state: "refused", clientId: "acme", environments: envs, message: PRODUCTION_REFUSAL });
  // A nested repository's refusal quotes the text: the window then shows the gate's general headline.
  const nested = `Repository "sql" has its own pack, and it was refused. ${NO_NONPROD_REFUSAL}`;
  assert.equal("reason" in refusedStatus("acme", envs, nested), false);
});
