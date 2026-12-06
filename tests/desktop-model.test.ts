import test from "node:test";
import assert from "node:assert/strict";

import type { SessionSnapshot, StreamFrame } from "../packages/daemon/src/index.ts";
import { initialViewState, reduce, type ViewState } from "../apps/desktop/src/renderer/state.ts";
import { modelLabel } from "../apps/desktop/src/renderer/view.ts";

function snapshot(extra: Partial<SessionSnapshot> = {}): StreamFrame {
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

const frame = (f: StreamFrame) => ({ type: "frame" as const, frame: f });
const SOL = { provider: "openai-codex", modelId: "gpt-6.2-sol", reasoning: "medium" };

test("top bar: the window shows the snapshot's model and reasoning as plain text, 'gpt-6.2-sol · medium'", () => {
  const state = reduce(initialViewState(), frame(snapshot({ model: SOL })));
  assert.deepEqual(state.model, SOL);
  assert.equal(modelLabel(state), "gpt-6.2-sol · medium");

  // Deltas keep it; a later snapshot (a reconnect) replaces it, like everything else.
  const after = reduce(state, frame({ type: "delta", seq: 1, op: { kind: "turn_ended", reason: "answered" } }));
  assert.equal(modelLabel(after), "gpt-6.2-sol · medium");
  const fallback = reduce(after, frame(snapshot({ seq: 1, model: { ...SOL, modelId: "gpt-6.1-sol", reasoning: "low" } })));
  assert.equal(modelLabel(fallback), "gpt-6.1-sol · low");
  assert.equal(modelLabel(reduce(fallback, { type: "disconnected" })), "gpt-6.1-sol · low", "a dropped stream keeps the last line");
});

test("top bar: a snapshot without the field (an older daemon) draws nothing and leaves the window's state as before", () => {
  const old = reduce(initialViewState(), frame(snapshot()));
  assert.equal("model" in old, false);
  assert.equal(modelLabel(old), "");
  const expected: ViewState = { ready: true, sessionId: "s_1", seq: 0, busy: false, items: [], notices: 0, steers: [] };
  assert.deepEqual(old, expected);

  // Reconnecting to an older daemon drops a line an earlier snapshot drew.
  const withModel = reduce(initialViewState(), frame(snapshot({ model: SOL })));
  assert.equal(modelLabel(reduce(withModel, frame(snapshot()))), "");
});
