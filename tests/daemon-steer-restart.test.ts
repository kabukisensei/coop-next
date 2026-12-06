/**
 * Slice 1c fix round 1: a requestId stays used across a daemon restart, whatever became of it. A
 * steer still queued in the durable inbox, and one withdrawn before the restart (Stop, a failed run),
 * are answered as duplicates with what became of them; nothing is stored, tracked or run again, and
 * the live turn's other steers are untouched. Real daemon, harness, SQLite and pi-ai's faux model.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";

import {
  ASK,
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
  type Fixture,
} from "./daemon-helpers.ts";

const turnRoute = (sessionId: string) => `/v1/sessions/${sessionId}/turns`;

/** A turn whose steer `s1` was withdrawn by Stop, then a daemon restart: the reopened daemon. */
async function withdrawnSteerThenRestart(fx: Fixture, sessionId: string): Promise<{ d: Daemon; steerMessageId: string }> {
  const d = await startDaemon(fx);
  await createSession(d, fx, sessionId);
  const stream = await openStream(d, sessionId);
  fx.faux.setResponses([fauxAssistantMessage(fauxToolCall("ask_user", ASK), { stopReason: "toolUse" })]);
  assert.equal((await call(d, "POST", turnRoute(sessionId), { requestId: "t1", text: "Model the orders fact" })).status, 200);
  await waitFor("ask_user is running", () => opsOf(stream, "question_requested")[0]);
  const steer = await call(d, "POST", turnRoute(sessionId), { requestId: "s1", text: "Use the header grain.", mode: "steer" });
  assert.equal(steer.status, 200, JSON.stringify(steer.json));
  await call(d, "POST", `/v1/sessions/${sessionId}/abort`);
  await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);
  assert.deepEqual(opsOf(stream, "steer_withdrawn").map((op) => [op.requestId, op.reason]), [["s1", "aborted"]]);
  stream.close();
  await d.stop();
  const reopened = await startDaemon(fx);
  const snap = await createSession(reopened, fx, sessionId);
  assert.equal(snap.busy, false, "nothing was left unfinished");
  return { d: reopened, steerMessageId: steer.json.messageId };
}

test("restart idempotency: a retry of a steer still queued after a restart is a duplicate with its original messageId, tracked once", async () => {
  const fx = await makeFixture("coop-fix1-queued-");
  let d: Daemon | undefined = await startDaemon(fx);
  try {
    const sessionId = "s_fix1_queued";
    await createSession(d, fx, sessionId);
    let stream = await openStream(d, sessionId);
    fx.faux.setResponses([fauxAssistantMessage(fauxText("A long answer that is still streaming. ".repeat(12)))]);
    await call(d, "POST", turnRoute(sessionId), { requestId: "t1", text: "Describe orders" });
    await waitFor("the answer streaming", () => opsOf(stream, "assistant_text")[0]);
    const steer = await call(d, "POST", turnRoute(sessionId), { requestId: "s1", text: "Shorter, please.", mode: "steer" });
    assert.equal(steer.status, 200, JSON.stringify(steer.json));
    stream.close();
    await d.stop(); // mid-answer: the generation is retried on reopen, the steer still queued

    // The retried generation waits until the retry below was answered, so the steer stays queued meanwhile.
    let release = false;
    const seen: string[][] = [];
    fx.faux.setResponses([
      async () => {
        await waitFor("the retry answered", () => release);
        return fauxAssistantMessage(fauxText("Resumed answer."));
      },
      (context) => {
        seen.push(requestLines(context));
        return fauxAssistantMessage(fauxText("Shorter answer."));
      },
    ]);
    d = await startDaemon(fx);
    const reopened = await createSession(d, fx, sessionId);
    assert.deepEqual(reopened.pendingSteers?.map((p) => [p.requestId, p.messageId]), [["s1", steer.json.messageId]]);
    stream = await openStream(d, sessionId);

    const retry = await call(d, "POST", turnRoute(sessionId), { requestId: "s1", text: "Shorter, please.", mode: "steer" });
    assert.equal(retry.status, 200, JSON.stringify(retry.json));
    assert.deepEqual([retry.json.duplicate, retry.json.messageId], [true, steer.json.messageId], "the original messageId");
    assert.deepEqual(retry.json.prior, { status: "pending" });
    assert.equal(opsOf(stream, "steer_accepted").length, 0, "no second steer_accepted");
    const during = await snapshotOf(d, sessionId);
    assert.deepEqual(during.pendingSteers?.map((p) => [p.requestId, p.messageId]), [["s1", steer.json.messageId]], "tracked once, under its own id");

    release = true;
    await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);
    assert.equal(opsOf(stream, "turn_ended")[0]!.reason, "answered");
    assert.deepEqual(opsOf(stream, "steer_placed").map((op) => [op.requestId, op.messageId]), [["s1", steer.json.messageId]]);
    assert.equal(opsOf(stream, "steer_withdrawn").length, 0);
    assert.equal(seen.length, 1, "the steer was answered once");
    assert.equal(seen[0]!.filter((line) => line === "user: Shorter, please.").length, 1, "and is in the model's request once");
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(opsOf(stream, "turn_ended").length, 1, "one turn_ended: the turn ended once");
    const after = await snapshotOf(d, sessionId);
    assert.deepEqual([after.busy, after.pendingSteers], [false, []]);
    stream.close();
  } finally {
    await cleanup(d, fx);
  }
});

test("restart idempotency: a turn reusing a steer's requestId that Stop withdrew before the restart is a duplicate (withdrawn), never a silent drop or a spurious turn_ended", async () => {
  const fx = await makeFixture("coop-fix1-turn-");
  let d: Daemon | undefined;
  try {
    const sessionId = "s_fix1_turn";
    ({ d } = await withdrawnSteerThenRestart(fx, sessionId));
    const stream = await openStream(d, sessionId);
    const callsBefore = fx.faux.state.callCount;
    fx.faux.setResponses([fauxAssistantMessage(fauxText("Should not run."))]);

    const reused = await call(d, "POST", turnRoute(sessionId), { requestId: "s1", text: "Do X" });
    assert.equal(reused.status, 200, JSON.stringify(reused.json));
    assert.equal(reused.json.duplicate, true, "the requestId was used before the restart");
    assert.deepEqual(reused.json.prior, { status: "withdrawn", reason: "aborted" }, "with what became of it");
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(opsOf(stream, "turn_ended").length, 0, "no spurious turn_ended");
    assert.equal(fx.faux.state.callCount, callsBefore, "nothing ran");
    const snap = await snapshotOf(d, sessionId);
    assert.equal(snap.busy, false);
    assert.ok(!snap.messages.some((m) => m.text === "Do X"), "nothing was stored");

    // A new requestId is a new turn, as always.
    fx.faux.setResponses([fauxAssistantMessage(fauxText("Done X."))]);
    const fresh = await call(d, "POST", turnRoute(sessionId), { requestId: "t2", text: "Do X" });
    assert.deepEqual([fresh.status, fresh.json.duplicate], [200, false]);
    await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);
    assert.equal(opsOf(stream, "turn_ended")[0]!.reason, "answered");
    stream.close();
  } finally {
    await cleanup(d, fx);
  }
});

test("restart idempotency: a steer reusing a withdrawn requestId during a live turn is a duplicate, and the turn's other steers survive", async () => {
  const fx = await makeFixture("coop-fix1-live-");
  let d: Daemon | undefined;
  try {
    const sessionId = "s_fix1_live";
    ({ d } = await withdrawnSteerThenRestart(fx, sessionId));
    const stream = await openStream(d, sessionId);
    const seen: string[][] = [];
    fx.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("ask_user", ASK), { stopReason: "toolUse" }),
      (context) => {
        seen.push(requestLines(context));
        return fauxAssistantMessage(fauxText("Both noted."));
      },
    ]);
    assert.equal((await call(d, "POST", turnRoute(sessionId), { requestId: "t2", text: "Model the returns fact" })).status, 200);
    const question = await waitFor("ask_user is running", () => opsOf(stream, "question_requested")[0]?.question);
    const s2 = await call(d, "POST", turnRoute(sessionId), { requestId: "s2", text: "Keep returns.", mode: "steer" });
    const s3 = await call(d, "POST", turnRoute(sessionId), { requestId: "s3", text: "And refunds.", mode: "steer" });
    assert.deepEqual([s2.status, s3.status], [200, 200]);

    const reused = await call(d, "POST", turnRoute(sessionId), { requestId: "s1", text: "Old words.", mode: "steer" });
    assert.equal(reused.status, 200, JSON.stringify(reused.json));
    assert.equal(reused.json.duplicate, true);
    assert.deepEqual(reused.json.prior, { status: "withdrawn", reason: "aborted" });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(opsOf(stream, "steer_withdrawn").length, 0, "nothing withdrawn: not the old steer again, not the live ones");
    assert.deepEqual(opsOf(stream, "steer_accepted").map((op) => op.steer.requestId), ["s2", "s3"]);
    assert.deepEqual((await snapshotOf(d, sessionId)).pendingSteers?.map((p) => p.requestId), ["s2", "s3"]);
    assert.equal(opsOf(stream, "turn_ended").length, 0);

    await call(d, "POST", `/v1/sessions/${sessionId}/questions/${question.questionId}`, { selectedOptionId: "line" });
    await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);
    assert.equal(opsOf(stream, "turn_ended")[0]!.reason, "answered");
    assert.deepEqual(opsOf(stream, "steer_placed").map((op) => op.requestId), ["s2", "s3"]);
    assert.deepEqual(seen[0]!.slice(-2), ["user: Keep returns.", "user: And refunds."]);
    assert.ok(!seen[0]!.some((line) => line.includes("Old words.")), "the reused requestId sent nothing");
    stream.close();
  } finally {
    await cleanup(d, fx);
  }
});
