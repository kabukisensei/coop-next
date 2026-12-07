/**
 * TUI and headless clients answer charter questions (slice 1d): numbered options with the recommended one
 * marked, answered by number or text over the same answers route.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";

import type { SessionQuestion, SessionSnapshot, StreamFrame } from "../packages/daemon/src/index.ts";
import {
  applyStreamFrame,
  attachQuestionClient,
  createInitialViewState,
  escapeShown,
  formatQuestion,
  parseQuestionAnswer,
  promptCharterQuestion,
} from "../apps/tui/src/index.ts";
import { CHARTER_ASK, TOKEN, call, cleanup, createSession, makeFixture, openStream, opsOf, requestLines, startDaemon, waitFor, type Daemon } from "./daemon-helpers.ts";

const Q: SessionQuestion = {
  questionId: "q_0123456789ab",
  kind: "decision",
  text: "Deploy to Dev first?",
  context: "Two targets.\nProd needs a separate go-ahead.",
  options: [
    { id: "prod", label: "Prod now", detail: "Needs a go-ahead.", recommended: true },
    { id: "dev", label: "Dev first" },
    { id: "skip", label: "Skip" },
  ],
  allowFreeText: false,
  multi: false,
  state: "open",
  createdAt: "2026-12-06T00:00:00.000Z",
  expiresAt: "2026-12-06T00:30:00.000Z",
};

test("tui: a question renders as numbered options, the recommended one marked, never as an approval", () => {
  const text = formatQuestion(Q);
  assert.equal(
    text,
    [
      "--- QUESTION (decision) - not an approval; your answer is given to the agent as information ---",
      "Deploy to Dev first?",
      // Every context line indented (fix round 1): model text never starts a line of its own.
      "Context: Two targets.\n         Prod needs a separate go-ahead.",
      "  1. Prod now  (recommended, Enter)",
      "       Needs a go-ahead.",
      "  2. Dev first",
      "  3. Skip",
      "Answer with a number (1-3), Enter for the recommended option.",
    ].join("\n"),
  );
  assert.doesNotMatch(text, /Approve|\[y\/N\]|PERMIT/);
  assert.match(formatQuestion({ ...Q, multi: true, allowFreeText: true }), /numbers separated by commas \(1-3\), Enter for the recommended option, or type your own answer\.$/);
});

test("tui: question text is untrusted: hidden characters are written out, line breaks only where allowed", () => {
  assert.equal(escapeShown("ok‮evil​"), "ok<U+202E>evil<U+200B>");
  assert.equal(escapeShown("a\nb"), "a<U+000A>b");
  assert.equal(escapeShown("a\nb", true), "a\nb");
  const hostile = formatQuestion({ ...Q, text: "Pick‮1", options: [{ id: "a", label: "A\u0007", recommended: true }, { id: "b", label: "Bㅤ" }] });
  assert.match(hostile, /Pick<U\+202E>1/);
  assert.match(hostile, /1\. A<U\+0007> {2}\(recommended/);
  assert.match(hostile, /2\. B<U\+3164>/);
});

test("tui: answers by number, Enter for the recommended option, or text where allowed", async () => {
  assert.deepEqual(parseQuestionAnswer(Q, ""), { ok: true, answer: { optionIds: ["prod"] } });
  assert.deepEqual(parseQuestionAnswer(Q, " 2 "), { ok: true, answer: { optionIds: ["dev"] } });
  assert.deepEqual(parseQuestionAnswer(Q, "4"), { ok: false, error: "Choose a number from 1 to 3." });
  assert.deepEqual(parseQuestionAnswer(Q, "0"), { ok: false, error: "Choose a number from 1 to 3." });
  assert.deepEqual(parseQuestionAnswer(Q, "1,2"), { ok: false, error: "This question takes one option." });
  assert.deepEqual(parseQuestionAnswer(Q, "dev please"), { ok: false, error: "Answer with a number from 1 to 3." });
  assert.deepEqual(parseQuestionAnswer({ ...Q, multi: true }, "3, 1 3"), { ok: true, answer: { optionIds: ["skip", "prod"] } });
  assert.deepEqual(parseQuestionAnswer({ ...Q, allowFreeText: true }, "  dev, then prod  "), { ok: true, answer: { text: "dev, then prod" } });

  // The prompt asks again until the answer is valid, then builds the request with a fresh requestId.
  const typed = ["9", "2"];
  const printed: string[] = [];
  const body = await promptCharterQuestion(Q, async () => typed.shift()!, (l) => printed.push(l));
  assert.deepEqual({ ...body, requestId: "x" }, { questionId: Q.questionId, requestId: "x", optionIds: ["dev"] });
  assert.match(body.requestId, /^ans_[0-9a-f-]{36}$/);
  assert.deepEqual(printed.slice(1), ["Choose a number from 1 to 3."]);
});

test("tui: the reducer keeps the snapshot's open questions in step with question frames", () => {
  const snapshot: SessionSnapshot = { sessionId: "s", clientId: "acme", seq: 0, workflow: {} as never, messages: [], busy: true, pendingApprovals: [], pendingQuestions: [] };
  let state = applyStreamFrame(createInitialViewState(), { type: "snapshot", snapshot });
  const delta = (seq: number, op: Extract<StreamFrame, { type: "delta" }>["op"]): StreamFrame => ({ type: "delta", seq, op });
  state = applyStreamFrame(state, delta(1, { kind: "question", question: Q }));
  assert.deepEqual(state.snapshot?.questions, [Q]);
  assert.deepEqual(state.snapshot?.pendingApprovals, [], "a question is not an approval card");
  state = applyStreamFrame(state, delta(2, { kind: "question_answered", questionId: Q.questionId, answer: { optionIds: ["dev"], decidedBy: "person" } }));
  assert.deepEqual(state.snapshot?.questions, []);
  state = applyStreamFrame(state, delta(3, { kind: "question", question: Q }));
  state = applyStreamFrame(state, delta(4, { kind: "question_withdrawn", questionId: Q.questionId, reason: "aborted", message: "Stopped." }));
  assert.deepEqual(state.snapshot?.questions, []);
});

test("tui: a headless client attached to the stream answers by number over the same protocol", async () => {
  const fx = await makeFixture("coop-tui-q-");
  let d: Daemon | undefined;
  let client: Awaited<ReturnType<typeof attachQuestionClient>> | undefined;
  try {
    d = await startDaemon(fx);
    const sid = "s_tui_q";
    await createSession(d, fx, sid);
    const printed: string[] = [];
    client = await attachQuestionClient({ daemonUrl: d.url, bearerToken: TOKEN, sessionId: sid, ask: async () => "2", print: (l) => printed.push(l) });
    const stream = await openStream(d, sid);
    const seen: string[][] = [];
    fx.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("ask_user", CHARTER_ASK), { stopReason: "toolUse" }),
      (context) => {
        seen.push(requestLines(context));
        return fauxAssistantMessage(fauxText("Dev first, then."));
      },
    ]);
    assert.equal((await call(d, "POST", `/v1/sessions/${sid}/turns`, { requestId: "t1", text: "Ship it" })).status, 200);
    await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);
    // Shown recommended first, so "2" is the other option: Dev first.
    assert.ok(printed.some((l) => l.includes("  1. Prod now  (recommended, Enter)\n") && l.includes("  2. Dev first")), printed.join("\n"));
    assert.deepEqual(opsOf(stream, "question_answered").map((a) => a.answer), [{ optionIds: ["dev"], decidedBy: "person" }]);
    assert.equal(seen[0]!.at(-1), 'toolResult: {"optionIds":["dev"],"decidedBy":"person"}');
  } finally {
    client?.close();
    await cleanup(d, fx);
  }
});
