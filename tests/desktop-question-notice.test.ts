/**
 * Until the window's question card (slice A4), a charter question (slice 1d `question` frame) gets the
 * same notice as a first-form question: the window says a question was asked and Stop ends the turn,
 * instead of waiting silently until the idle limit.
 */
import test from "node:test";
import assert from "node:assert/strict";

import type { SessionQuestion, StreamFrame } from "../packages/daemon/src/index.ts";
import { initialViewState, reduce } from "../apps/desktop/src/renderer/state.ts";

test("desktop: a charter question frame shows the 'cannot answer yet; Stop ends the turn' notice and no approval card", () => {
  const snapshot: StreamFrame = {
    type: "snapshot",
    snapshot: { sessionId: "s_1", clientId: "acme", seq: 0, workflow: {} as never, messages: [], busy: true, pendingApprovals: [], pendingQuestions: [] },
  };
  const question: SessionQuestion = {
    questionId: "q_0123456789ab",
    kind: "decision",
    text: "Deploy to Dev first?",
    options: [{ id: "dev", label: "Dev first", recommended: true }, { id: "prod", label: "Prod now" }],
    allowFreeText: false,
    multi: false,
    state: "open",
    createdAt: "2026-12-06T00:00:00.000Z",
    expiresAt: "2026-12-06T00:30:00.000Z",
  };
  let state = reduce(initialViewState(), { type: "frame", frame: snapshot });
  state = reduce(state, { type: "frame", frame: { type: "delta", seq: 1, op: { kind: "question", question } } });
  assert.equal(state.busy, true);
  const texts = JSON.stringify(state.items);
  assert.match(texts, /The model asked a question\. This version of the app cannot answer questions yet; Stop ends the turn\./);
  assert.equal(state.items.some((i) => i.kind === "approval"), false, "a question is never drawn as an approval card");
});
