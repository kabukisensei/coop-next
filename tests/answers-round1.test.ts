/**
 * Fix round 1, finding 9: a free-text answer may not be (or hold) an invisible filler (Hangul fillers,
 * the combining grapheme joiner, variation selectors, the Braille blank) while a no-break space pasted
 * from an office document is still taken. Plus the daemon tests the review found missing: a `multi`
 * question answered with several options, and a question id that belongs to another session.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";

import {
  CHARTER_ASK,
  call,
  cleanup,
  createSession,
  makeFixture,
  openStream,
  opsOf,
  requestLines,
  snapshotOf,
  startDaemon,
  waitFor,
  type Daemon,
} from "./daemon-helpers.ts";

const answers = (sid: string) => `/v1/sessions/${sid}/answers`;

test("answers: free text that is or holds an invisible filler is refused; a no-break space is taken", async () => {
  const fx = await makeFixture("coop-q-fillers-");
  let d: Daemon | undefined;
  try {
    d = await startDaemon(fx);
    const sid = "s_q_fillers";
    await createSession(d, fx, sid);
    const stream = await openStream(d, sid);
    const seen: string[][] = [];
    fx.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("ask_user", CHARTER_ASK), { stopReason: "toolUse" }),
      (context) => {
        seen.push(requestLines(context));
        return fauxAssistantMessage(fauxText("Dev first."));
      },
    ]);
    assert.equal((await call(d, "POST", `/v1/sessions/${sid}/turns`, { requestId: "t1", text: "Ship it" })).status, 200);
    const q = await waitFor("question", () => opsOf(stream, "question")[0]?.question);
    for (const [i, text] of ["ㅤ", "ᅟᅠ", "ﾠ", "⠀", "Dev͏first", "Dev first︀", "Dev first\u{E0100}"].entries()) {
      const res = await call(d, "POST", answers(sid), { questionId: q.questionId, requestId: `bad${i}`, text });
      assert.deepEqual([res.status, res.json.code], [400, "answer_invalid"], `${JSON.stringify(text)}: ${JSON.stringify(res.json)}`);
    }
    assert.equal((await snapshotOf(d, sid)).questions?.length, 1, "still open");
    const ok = await call(d, "POST", answers(sid), { questionId: q.questionId, requestId: "a1", text: "Dev first" });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);
  } finally {
    await cleanup(d, fx);
  }
});

test("answers: a multi question takes several options, and the model gets them all", async () => {
  const fx = await makeFixture("coop-q-multi-");
  let d: Daemon | undefined;
  try {
    d = await startDaemon(fx);
    const sid = "s_q_multi";
    await createSession(d, fx, sid);
    const stream = await openStream(d, sid);
    const seen: string[][] = [];
    const multi = {
      kind: "decision",
      question: "Which environments get the orders view this week?",
      multi: true,
      options: [
        { id: "dev", label: "Dev", detail: "Safe.", recommended: true },
        { id: "test", label: "Test", detail: "Shared with QA." },
        { id: "uat", label: "UAT", detail: "Client testers see it." },
      ],
    };
    fx.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("ask_user", multi), { stopReason: "toolUse" }),
      (context) => {
        seen.push(requestLines(context));
        return fauxAssistantMessage(fauxText("Dev and UAT."));
      },
    ]);
    assert.equal((await call(d, "POST", `/v1/sessions/${sid}/turns`, { requestId: "t1", text: "Plan the rollout" })).status, 200);
    const q = await waitFor("question", () => opsOf(stream, "question")[0]?.question);
    assert.equal(q.multi, true);
    const unknown = await call(d, "POST", answers(sid), { questionId: q.questionId, requestId: "a0", optionIds: ["dev", "prod"] });
    assert.deepEqual([unknown.status, unknown.json.code], [400, "answer_invalid"]);
    const res = await call(d, "POST", answers(sid), { questionId: q.questionId, requestId: "a1", optionIds: ["dev", "uat"] });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const answered = await waitFor("question_answered", () => opsOf(stream, "question_answered")[0]);
    assert.deepEqual(answered.answer.optionIds, ["dev", "uat"]);
    await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);
    assert.equal(seen[0]!.at(-1), 'toolResult: {"optionIds":["dev","uat"],"decidedBy":"person"}');
  } finally {
    await cleanup(d, fx);
  }
});

test("answers: a question id from another session is unknown there (404), and the question stays open in its own", async () => {
  const fx = await makeFixture("coop-q-cross-");
  let d: Daemon | undefined;
  try {
    d = await startDaemon(fx);
    const [a, b] = ["s_q_cross_a", "s_q_cross_b"];
    await createSession(d, fx, a);
    await createSession(d, fx, b);
    const streamA = await openStream(d, a);
    await openStream(d, b);
    fx.faux.setResponses([fauxAssistantMessage(fauxToolCall("ask_user", CHARTER_ASK), { stopReason: "toolUse" }), fauxAssistantMessage(fauxText("Dev first."))]);
    assert.equal((await call(d, "POST", `/v1/sessions/${a}/turns`, { requestId: "t1", text: "Ship it" })).status, 200);
    const q = await waitFor("question in A", () => opsOf(streamA, "question")[0]?.question);
    const cross = await call(d, "POST", answers(b), { questionId: q.questionId, requestId: "x1", optionIds: ["dev"] });
    assert.deepEqual([cross.status, cross.json.code], [404, "question_unknown"]);
    assert.equal((await snapshotOf(d, a)).questions?.length, 1, "A's question is untouched");
    assert.equal(opsOf(streamA, "question_answered").length, 0);
    // The same requestId is free in A: B's refusal cached nothing.
    const own = await call(d, "POST", answers(a), { questionId: q.questionId, requestId: "x1", optionIds: ["dev"] });
    assert.deepEqual([own.status, own.json.duplicate], [200, false]);
    await waitFor("turn_ended in A", () => opsOf(streamA, "turn_ended")[0]);
  } finally {
    await d?.hub.abortTurn("s_q_cross_b").catch(() => undefined);
    await cleanup(d, fx);
  }
});
