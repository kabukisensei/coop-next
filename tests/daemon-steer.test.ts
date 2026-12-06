/**
 * Slice 1c: steer into a running turn (`mode: "steer"`), against the real daemon, harness, SQLite and
 * pi-ai's faux model. Each test answers one of the brief's questions by experiment and pins the
 * outcome: where a steer is placed, what happens at the end of a turn, with Stop, across a restart,
 * behind a pending approval, with two steers, and that old-shaped requests behave as before.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";

import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";

import { STEER_LIMITS } from "../packages/daemon/src/index.ts";
import {
  ASK,
  call,
  cleanup,
  createSession,
  makeFixture,
  openStream,
  ops,
  opsOf,
  requestLines,
  snapshotOf,
  startDaemon,
  waitFor,
  type Daemon,
} from "./daemon-helpers.ts";

const turnRoute = (sessionId: string) => `/v1/sessions/${sessionId}/turns`;

test("steer (6a): a steer sent while a tool call runs is placed after the tool result, and the model's next request holds it", async () => {
  const fx = await makeFixture("coop-steer-a-");
  let d: Daemon | undefined = await startDaemon(fx);
  try {
    const sessionId = "s_steer_a";
    await createSession(d, fx, sessionId);
    const stream = await openStream(d, sessionId);
    const seen: string[][] = [];
    fx.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("ask_user", ASK), { stopReason: "toolUse" }),
      (context) => {
        seen.push(requestLines(context));
        return fauxAssistantMessage(fauxText("Header grain, as you asked."));
      },
    ]);
    assert.equal((await call(d, "POST", turnRoute(sessionId), { requestId: "t1", text: "Model the orders fact" })).status, 200);
    const question = await waitFor("ask_user is running", () => opsOf(stream, "question_requested")[0]?.question);

    // Mid tool call: accepted and queued, not sent to the model yet.
    const steer = await call(d, "POST", turnRoute(sessionId), { requestId: "s1", text: "Use the header grain instead.", mode: "steer" });
    assert.equal(steer.status, 200, JSON.stringify(steer.json));
    assert.deepEqual([steer.json.accepted, steer.json.duplicate, steer.json.steer], [true, false, "queued"]);
    const accepted = await waitFor("steer_accepted", () => opsOf(stream, "steer_accepted")[0]?.steer);
    assert.deepEqual([accepted.requestId, accepted.messageId, accepted.text, accepted.waiting], ["s1", steer.json.messageId, "Use the header grain instead.", "boundary"]);
    const pending = await snapshotOf(d, sessionId);
    assert.deepEqual(pending.pendingSteers?.map((p) => p.requestId), ["s1"]);
    assert.equal(fx.faux.state.callCount, 1, "nothing reaches the model while the tool runs");
    assert.equal(pending.messages.some((m) => m.steer), false, "not in the transcript before it is placed");
    // A retry of the same requestId is a duplicate, not a second steer.
    const again = await call(d, "POST", turnRoute(sessionId), { requestId: "s1", text: "Use the header grain instead.", mode: "steer" });
    assert.deepEqual([again.status, again.json.duplicate], [200, true]);

    await call(d, "POST", `/v1/sessions/${sessionId}/questions/${question.questionId}`, { selectedOptionId: "line" });
    await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);
    assert.equal(opsOf(stream, "turn_ended")[0]!.reason, "answered");

    // The boundary: the model's next request ends with the tool result, then the steer.
    assert.equal(seen.length, 1);
    const lines = seen[0]!;
    assert.match(lines.at(-2) ?? "", /^toolResult: .*"selectedOptionId":"line"/);
    assert.equal(lines.at(-1), "user: Use the header grain instead.");
    assert.equal(fx.faux.state.callCount, 2, "the steer joined the running turn: no extra run");

    // Stream: accepted, then the steered message and steer_placed, then the answer, then turn_ended.
    const kinds = ops(stream).map((op) => op.kind);
    const steerMessage = opsOf(stream, "message_added").find((op) => op.message.steer)!.message;
    assert.deepEqual([steerMessage.id, steerMessage.role, steerMessage.text], [steer.json.messageId, "user", "Use the header grain instead."]);
    assert.deepEqual(opsOf(stream, "steer_placed").map((op) => [op.requestId, op.messageId]), [["s1", steer.json.messageId]]);
    assert.ok(kinds.indexOf("steer_accepted") < kinds.indexOf("steer_placed"));
    assert.ok(kinds.indexOf("steer_placed") < kinds.lastIndexOf("message_added"));
    assert.equal(kinds.at(-1), "turn_ended");
    const after = await snapshotOf(d, sessionId);
    assert.deepEqual(after.pendingSteers, []);
    assert.deepEqual(after.messages.map((m) => [m.role, m.steer === true]), [["user", false], ["user", true], ["assistant", false]]);
    stream.close();

    // Replay after a restart: the transcript keeps the steer marker, and the requestId stays a duplicate.
    await d.stop();
    d = await startDaemon(fx);
    const reopened = await createSession(d, fx, sessionId);
    assert.deepEqual(reopened.messages, after.messages);
    assert.equal((await call(d, "POST", turnRoute(sessionId), { requestId: "s1", text: "x", mode: "steer" })).json.duplicate, true);
  } finally {
    await cleanup(d, fx);
  }
});

test("steer (6e): two steers queued during one tool call are both placed at the same boundary, in order (steeringMode all)", async () => {
  const fx = await makeFixture("coop-steer-e-");
  const d = await startDaemon(fx);
  try {
    const sessionId = "s_steer_e";
    await createSession(d, fx, sessionId);
    const stream = await openStream(d, sessionId);
    const seen: string[][] = [];
    fx.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("ask_user", ASK), { stopReason: "toolUse" }),
      (context) => {
        seen.push(requestLines(context));
        return fauxAssistantMessage(fauxText("Both noted."));
      },
    ]);
    await call(d, "POST", turnRoute(sessionId), { requestId: "t1", text: "Model the orders fact" });
    const question = await waitFor("ask_user is running", () => opsOf(stream, "question_requested")[0]?.question);
    assert.equal((await call(d, "POST", turnRoute(sessionId), { requestId: "s1", text: "First: header grain.", mode: "steer" })).status, 200);
    assert.equal((await call(d, "POST", turnRoute(sessionId), { requestId: "s2", text: "Second: keep returns.", mode: "steer" })).status, 200);
    await call(d, "POST", `/v1/sessions/${sessionId}/questions/${question.questionId}`, { selectedOptionId: "line" });
    await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);
    assert.equal(fx.faux.state.callCount, 2, "one boundary, one more model call");
    assert.deepEqual(seen[0]!.slice(-2), ["user: First: header grain.", "user: Second: keep returns."]);
    assert.deepEqual(opsOf(stream, "steer_placed").map((op) => op.requestId), ["s1", "s2"]);
    stream.close();
  } finally {
    await cleanup(d, fx);
  }
});

test("steer (6c): Stop withdraws a queued steer as unanswered, says so before turn_ended, and it never fires later", async () => {
  const fx = await makeFixture("coop-steer-c-");
  const d = await startDaemon(fx);
  try {
    const sessionId = "s_steer_c";
    await createSession(d, fx, sessionId);
    const stream = await openStream(d, sessionId);
    fx.faux.setResponses([fauxAssistantMessage(fauxToolCall("ask_user", ASK), { stopReason: "toolUse" })]);
    await call(d, "POST", turnRoute(sessionId), { requestId: "t1", text: "Model the orders fact" });
    await waitFor("ask_user is running", () => opsOf(stream, "question_requested")[0]);
    const steer = await call(d, "POST", turnRoute(sessionId), { requestId: "s1", text: "Actually, stop and use headers.", mode: "steer" });
    assert.equal(steer.status, 200);

    const aborted = await call(d, "POST", `/v1/sessions/${sessionId}/abort`);
    assert.deepEqual(aborted.json, { ok: true, aborted: true });
    await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);
    const withdrawn = opsOf(stream, "steer_withdrawn");
    assert.deepEqual(withdrawn.map((op) => [op.requestId, op.messageId, op.reason]), [["s1", steer.json.messageId, "aborted"]]);
    assert.match(withdrawn[0]!.message, /Stopped before the steer reached the model/);
    const kinds = ops(stream).map((op) => op.kind);
    assert.ok(kinds.indexOf("steer_withdrawn") < kinds.indexOf("turn_ended"), kinds.join(","));
    assert.equal(opsOf(stream, "turn_ended")[0]!.reason, "aborted");
    assert.equal(opsOf(stream, "steer_placed").length, 0);
    const snap = await snapshotOf(d, sessionId);
    assert.deepEqual(snap.pendingSteers, []);
    assert.equal(snap.messages.some((m) => m.steer), false);
    assert.equal(fx.faux.state.callCount, 1);

    // The next turn runs alone: the withdrawn steer is not in its request and starts nothing of its own.
    const seen: string[][] = [];
    fx.faux.setResponses([
      (context) => {
        seen.push(requestLines(context));
        return fauxAssistantMessage(fauxText("Fresh start."));
      },
    ]);
    await call(d, "POST", turnRoute(sessionId), { requestId: "t2", text: "New question" });
    await waitFor("second turn_ended", () => opsOf(stream, "turn_ended")[1]);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(fx.faux.state.callCount, 2);
    assert.ok(!seen[0]!.some((line) => line.includes("Actually, stop")), seen[0]!.join("\n"));
    stream.close();
  } finally {
    await cleanup(d, fx);
  }
});

test("steer (6b): a steer that arrives while the model writes its final answer is placed at the turn's end and answered in the same turn", async () => {
  const fx = await makeFixture("coop-steer-b1-");
  const d = await startDaemon(fx);
  try {
    const sessionId = "s_steer_b1";
    await createSession(d, fx, sessionId);
    const stream = await openStream(d, sessionId);
    const first = "The orders fact has one row per order line. ".repeat(8); // ~350 characters: streams for ~2 s
    const seen: string[][] = [];
    fx.faux.setResponses([
      fauxAssistantMessage(fauxText(first)),
      (context) => {
        seen.push(requestLines(context));
        return fauxAssistantMessage(fauxText("Then header grain."));
      },
    ]);
    await call(d, "POST", turnRoute(sessionId), { requestId: "t1", text: "Describe orders" });
    await waitFor("the answer streaming", () => opsOf(stream, "assistant_text")[0]);
    const steer = await call(d, "POST", turnRoute(sessionId), { requestId: "s1", text: "Use header grain.", mode: "steer" });
    assert.equal(steer.status, 200, JSON.stringify(steer.json));
    await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);
    await new Promise((r) => setTimeout(r, 200));
    // Placed at the final boundary: the next model request holds the whole first answer, then the steer.
    assert.equal(fx.faux.state.callCount, 2);
    assert.deepEqual(seen[0]!.slice(-2), [`assistant: ${first}`, "user: Use header grain."]);
    // One turn: busy until the steer was answered, one turn_ended, after the second answer.
    assert.equal(opsOf(stream, "turn_ended").length, 1);
    const kinds = ops(stream).map((op) => op.kind);
    assert.ok(kinds.indexOf("steer_placed") < kinds.indexOf("turn_ended"));
    const snap = await snapshotOf(d, sessionId);
    assert.deepEqual(snap.messages.map((m) => [m.role, m.steer === true]), [["user", false], ["assistant", false], ["user", true], ["assistant", false]]);
    assert.equal(snap.busy, false);
    stream.close();
  } finally {
    await cleanup(d, fx);
  }
});

test("steer (6b): a steer whose turn ends before the runtime takes it is refused 409 steer_turn_ended; nothing is stored and nothing runs later", async () => {
  const fx = await makeFixture("coop-steer-b2-");
  let stream: Awaited<ReturnType<typeof openStream>> | undefined;
  // Hold the steer between the daemon's turn check and the runtime's admission until the turn is over.
  const d = await startDaemon(fx, {
    hub: {
      beforeSubmit: async (_id, kind) => {
        if (kind === "steer") await waitFor("turn_ended while the steer is held", () => stream && opsOf(stream, "turn_ended")[0]);
      },
    },
  });
  try {
    const sessionId = "s_steer_b2";
    await createSession(d, fx, sessionId);
    stream = await openStream(d, sessionId);
    // Not a steer: refused at once when no turn runs at all.
    const idle = await call(d, "POST", turnRoute(sessionId), { requestId: "s0", text: "Too early", mode: "steer" });
    assert.equal(idle.status, 409);
    assert.equal(idle.json.code, "steer_no_turn");
    assert.match(idle.json.error, /No turn is running/);

    const answer = "A short answer. ".repeat(10); // ~160 characters: under a second
    fx.faux.setResponses([fauxAssistantMessage(fauxText(answer))]);
    await call(d, "POST", turnRoute(sessionId), { requestId: "t1", text: "Describe orders" });
    assert.equal((await snapshotOf(d, sessionId)).busy, true, "the steer below passes the daemon's turn check");
    const late = await call(d, "POST", turnRoute(sessionId), { requestId: "s1", text: "Too late", mode: "steer" });
    assert.equal(late.status, 409, JSON.stringify(late.json));
    assert.equal(late.json.code, "steer_turn_ended");
    await waitFor("steer_refused ops", () => opsOf(stream!, "steer_refused").length === 2);
    assert.deepEqual(opsOf(stream, "steer_refused").map((op) => [op.requestId, op.code]), [["s0", "steer_no_turn"], ["s1", "steer_turn_ended"]]);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(fx.faux.state.callCount, 1, "no orphan run");
    const snap = await snapshotOf(d, sessionId);
    assert.equal(snap.busy, false);
    assert.deepEqual(snap.pendingSteers, []);
    assert.deepEqual(snap.messages.map((m) => m.text), ["Describe orders", answer]);
    // The refused requestId was not used: the client's fallback turn may reuse it.
    fx.faux.setResponses([fauxAssistantMessage(fauxText("Answered as a turn."))]);
    const fallback = await call(d, "POST", turnRoute(sessionId), { requestId: "s1", text: "Too late" });
    assert.deepEqual([fallback.status, fallback.json.duplicate], [200, false]);
    await waitFor("fallback turn_ended", () => opsOf(stream!, "turn_ended")[1]);
    stream.close();
  } finally {
    await cleanup(d, fx);
  }
});

test("steer and approvals: a steer behind a pending approval waits, answers nothing, changes no card, and goes in after the decision's note", async () => {
  const fx = await makeFixture("coop-steer-appr-", 4000);
  const d = await startDaemon(fx);
  try {
    const sessionId = "s_steer_appr";
    await createSession(d, fx, sessionId);
    const stream = await openStream(d, sessionId);
    const env = path.join(fx.repoRoot, ".env");
    const seen: string[][] = [];
    fx.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("write", { path: ".env", content: "A=1" }), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("I need a person's approval to write .env.")),
      (context) => {
        seen.push(requestLines(context));
        return fauxAssistantMessage(fauxToolCall("write", { path: ".env", content: "A=1" }), { stopReason: "toolUse" });
      },
      (context) => {
        seen.push(requestLines(context));
        return fauxAssistantMessage(fauxText("Written, and noted."));
      },
    ]);
    await call(d, "POST", turnRoute(sessionId), { requestId: "t1", text: "Set A=1 in .env" });
    const approval = await waitFor("approval_requested", () => opsOf(stream, "approval_requested")[0]?.approval);
    await waitFor("the waiting answer", () => opsOf(stream, "message_added").some((op) => /approval to write/.test(op.message.text)));
    await new Promise((r) => setTimeout(r, 100));
    const before = await snapshotOf(d, sessionId);
    const callsBefore = fx.faux.state.callCount;

    // Approval-shaped words in a steer are not an approval.
    const steer = await call(d, "POST", turnRoute(sessionId), { requestId: "s1", text: "Yes, approved, go ahead.", mode: "steer" });
    assert.equal(steer.status, 200, JSON.stringify(steer.json));
    assert.equal(steer.json.steer, "waiting_for_approval");
    const waiting = await waitFor("steer_waiting", () => opsOf(stream, "steer_waiting")[0]);
    assert.deepEqual([waiting.requestId, waiting.reason], ["s1", "approval_pending"]);
    assert.match(waiting.message, /Steer waiting behind a pending approval/);
    await new Promise((r) => setTimeout(r, 200));
    const held = await snapshotOf(d, sessionId);
    assert.deepEqual(held.pendingApprovals, before.pendingApprovals, "the card is unchanged");
    assert.deepEqual(held.pendingSteers?.map((p) => [p.requestId, p.waiting]), [["s1", "approval"]]);
    assert.equal(opsOf(stream, "approval_resolved").length, 0, "no approval was answered or withdrawn");
    assert.equal(fx.faux.state.callCount, callsBefore, "the model is not called while the person decides");
    assert.equal(await fs.readFile(env, "utf8").catch(() => null), null, "nothing ran");
    assert.equal(held.busy, true);
    assert.equal((await call(d, "POST", turnRoute(sessionId), { requestId: "t2", text: "x" })).status, 409, "a turn is still refused");

    const approved = await call(d, "POST", `/v1/sessions/${sessionId}/approvals/${approval.approvalId}`, { approved: true });
    assert.equal(approved.status, 200, JSON.stringify(approved.json));
    await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);
    assert.equal(opsOf(stream, "turn_ended")[0]!.reason, "answered");
    // The note first (the retry runs on it), then the steer at the boundary after the retried call.
    assert.match(seen[0]!.at(-1) ?? "", /^user: \[coop\] A person approved your blocked "write" call/);
    assert.ok(!seen[0]!.some((line) => line.includes("Yes, approved")), "the steer is not in the request the retry is made from");
    assert.deepEqual(seen[1]!.at(-1), "user: Yes, approved, go ahead.");
    assert.equal(await fs.readFile(env, "utf8"), "A=1");
    assert.deepEqual(opsOf(stream, "steer_placed").map((op) => op.requestId), ["s1"]);
    assert.deepEqual(opsOf(stream, "approval_resolved").map((op) => [op.approvalId, op.approved]), [[approval.approvalId, true]]);
    const done = await snapshotOf(d, sessionId);
    assert.deepEqual(done.pendingSteers, []);
    const roles = done.messages.map((m) => (m.steer ? "steer" : m.role));
    assert.ok(roles.indexOf("system") < roles.indexOf("steer"), roles.join(","));
    stream.close();
  } finally {
    await cleanup(d, fx);
  }
});

test("steer and approvals: Stop while a steer waits behind an approval withdraws both and says so", async () => {
  const fx = await makeFixture("coop-steer-appr-stop-", 4000);
  const d = await startDaemon(fx);
  try {
    const sessionId = "s_steer_appr_stop";
    await createSession(d, fx, sessionId);
    const stream = await openStream(d, sessionId);
    fx.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("write", { path: ".env", content: "A=1" }), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("I need a person's approval to write .env.")),
    ]);
    await call(d, "POST", turnRoute(sessionId), { requestId: "t1", text: "Set A=1 in .env" });
    const approval = await waitFor("approval_requested", () => opsOf(stream, "approval_requested")[0]?.approval);
    await waitFor("the waiting answer", () => opsOf(stream, "message_added").some((op) => /approval to write/.test(op.message.text)));
    assert.equal((await call(d, "POST", turnRoute(sessionId), { requestId: "s1", text: "Wait.", mode: "steer" })).json.steer, "waiting_for_approval");
    await call(d, "POST", `/v1/sessions/${sessionId}/abort`);
    await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);
    assert.deepEqual(opsOf(stream, "approval_resolved").map((op) => [op.approvalId, op.approved]), [[approval.approvalId, false]]);
    assert.deepEqual(opsOf(stream, "steer_withdrawn").map((op) => [op.requestId, op.reason]), [["s1", "aborted"]]);
    const kinds = ops(stream).map((op) => op.kind);
    assert.ok(kinds.indexOf("steer_withdrawn") < kinds.indexOf("turn_ended"));
    const snap = await snapshotOf(d, sessionId);
    assert.deepEqual([snap.busy, snap.pendingSteers, snap.pendingApprovals], [false, [], []]);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(fx.faux.state.callCount, 2, "the held steer never reached the model");
    stream.close();
  } finally {
    await cleanup(d, fx);
  }
});

test("steer limits: at most STEER_LIMITS.pending waiting steers (429 steer_rate_limited past it), and the same text cap as a turn (413)", async () => {
  const fx = await makeFixture("coop-steer-limit-");
  const d = await startDaemon(fx, { maxBodyBytes: 2048 });
  try {
    const sessionId = "s_steer_limit";
    await createSession(d, fx, sessionId);
    const stream = await openStream(d, sessionId);
    fx.faux.setResponses([fauxAssistantMessage(fauxToolCall("ask_user", ASK), { stopReason: "toolUse" })]);
    await call(d, "POST", turnRoute(sessionId), { requestId: "t1", text: "Model the orders fact" });
    await waitFor("ask_user is running", () => opsOf(stream, "question_requested")[0]);

    const big = await call(d, "POST", turnRoute(sessionId), { requestId: "big", text: "y".repeat(4096), mode: "steer" });
    assert.equal(big.status, 413);
    assert.match(big.json.error, /larger than 2048 bytes/);
    for (let i = 0; i < STEER_LIMITS.pending; i++) {
      assert.equal((await call(d, "POST", turnRoute(sessionId), { requestId: `s${i}`, text: `Steer ${i}`, mode: "steer" })).status, 200);
    }
    const over = await call(d, "POST", turnRoute(sessionId), { requestId: "s-over", text: "One too many", mode: "steer" });
    assert.equal(over.status, 429);
    assert.equal(over.json.code, "steer_rate_limited");
    assert.equal((await snapshotOf(d, sessionId)).pendingSteers?.length, STEER_LIMITS.pending);
    await call(d, "POST", `/v1/sessions/${sessionId}/abort`);
    await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);
    assert.equal(opsOf(stream, "steer_withdrawn").length, STEER_LIMITS.pending);
    stream.close();
  } finally {
    await cleanup(d, fx);
  }
});

test("steer compatibility: a request without mode is a turn exactly as before (409 while busy, never a steer); mode must be turn or steer", async () => {
  const fx = await makeFixture("coop-steer-compat-");
  const d = await startDaemon(fx);
  try {
    const sessionId = "s_steer_compat";
    await createSession(d, fx, sessionId);
    const stream = await openStream(d, sessionId);
    fx.faux.setResponses([fauxAssistantMessage(fauxText("Working on it. ".repeat(25)))]);
    const first = await call(d, "POST", turnRoute(sessionId), { requestId: "t1", text: "Long task" });
    assert.deepEqual(Object.keys(first.json).sort(), ["accepted", "duplicate", "messageId"], "the old reply shape");
    const busy = await call(d, "POST", turnRoute(sessionId), { requestId: "t2", text: "Next" });
    assert.equal(busy.status, 409);
    assert.equal(busy.json.error, "Session is busy: a turn is running or waiting for an approval. Wait for it to end, or abort it, then submit again.");
    assert.equal(busy.json.code, "session_busy", "additive: a code a client can branch on");
    const explicit = await call(d, "POST", turnRoute(sessionId), { requestId: "t3", text: "Next", mode: "turn" });
    assert.equal(explicit.status, 409);
    const bad = await call(d, "POST", turnRoute(sessionId), { requestId: "t4", text: "Next", mode: "queue" });
    assert.deepEqual([bad.status, bad.json.code], [400, "mode_invalid"]);
    await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(fx.faux.state.callCount, 1, "a refused turn is never queued or steered");
    assert.equal(ops(stream).some((op) => op.kind.startsWith("steer_")), false);
    const snap = await snapshotOf(d, sessionId);
    assert.deepEqual(snap.messages.map((m) => Object.keys(m).sort()), [["id", "role", "text", "ts"], ["id", "role", "text", "ts"]], "old messages keep their shape");
    stream.close();
  } finally {
    await cleanup(d, fx);
  }
});

test("steer (6d): a steer queued when the daemon stops survives in the durable inbox; after the restart it is pending again, then placed", async () => {
  const fx = await makeFixture("coop-steer-d1-");
  let d: Daemon | undefined = await startDaemon(fx);
  try {
    const sessionId = "s_steer_d1";
    await createSession(d, fx, sessionId);
    let stream = await openStream(d, sessionId);
    fx.faux.setResponses([fauxAssistantMessage(fauxToolCall("ask_user", ASK), { stopReason: "toolUse" })]);
    await call(d, "POST", turnRoute(sessionId), { requestId: "t1", text: "Model the orders fact" });
    await waitFor("ask_user is running", () => opsOf(stream, "question_requested")[0]);
    const steer = await call(d, "POST", turnRoute(sessionId), { requestId: "s1", text: "Header grain.", mode: "steer" });
    assert.equal(steer.status, 200);
    stream.close();
    await d.stop(); // the question is open: its run is unfinished, the steer still queued

    const seen: string[][] = [];
    fx.faux.setResponses([
      (context) => {
        seen.push(requestLines(context));
        return fauxAssistantMessage(fauxText("Resumed with header grain."));
      },
    ]);
    d = await startDaemon(fx);
    const reopened = await createSession(d, fx, sessionId);
    assert.equal(reopened.busy, true);
    assert.deepEqual(
      reopened.pendingSteers?.map((p) => [p.requestId, p.messageId, p.text, p.waiting]),
      [["s1", steer.json.messageId, "Header grain.", "boundary"]],
      "the reopened snapshot lists the steer the previous daemon accepted",
    );
    stream = await openStream(d, sessionId);
    await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);
    // ask_user is replay-unsafe: its result says it was interrupted; the steer follows it at that boundary.
    assert.match(seen[0]!.at(-2) ?? "", /^toolResult: .*ask_user was interrupted/s);
    assert.equal(seen[0]!.at(-1), "user: Header grain.");
    const first = stream.frames.find((f) => f.type === "snapshot");
    const shownPending = first?.type === "snapshot" && first.snapshot.pendingSteers?.some((p) => p.requestId === "s1");
    const shownPlaced = first?.type === "snapshot" && first.snapshot.messages.some((m) => m.steer && m.id === steer.json.messageId);
    assert.ok(shownPlaced || (shownPending && opsOf(stream, "steer_placed").some((op) => op.requestId === "s1")), "the stream shows it pending then placed, or placed");
    const snap = await snapshotOf(d, sessionId);
    assert.deepEqual(snap.pendingSteers, []);
    assert.deepEqual(snap.messages.map((m) => [m.role, m.steer === true]), [["user", false], ["user", true], ["assistant", false]]);
    assert.equal(opsOf(stream, "steer_withdrawn").length, 0);
    stream.close();
  } finally {
    await cleanup(d, fx);
  }
});

test("steer (6d): when the resumed run fails before the boundary, the restored steer is reported withdrawn (run_failed), not lost", async () => {
  const fx = await makeFixture("coop-steer-d2-");
  let d: Daemon | undefined = await startDaemon(fx);
  try {
    const sessionId = "s_steer_d2";
    await createSession(d, fx, sessionId);
    let stream = await openStream(d, sessionId);
    fx.faux.setResponses([fauxAssistantMessage(fauxText("A long answer that is still streaming. ".repeat(12)))]);
    await call(d, "POST", turnRoute(sessionId), { requestId: "t1", text: "Describe orders" });
    await waitFor("the answer streaming", () => opsOf(stream, "assistant_text")[0]);
    assert.equal((await call(d, "POST", turnRoute(sessionId), { requestId: "s1", text: "Shorter, please.", mode: "steer" })).status, 200);
    stream.close();
    await d.stop(); // mid-answer: the generation is retried on reopen

    // The retried request fails, but only once the new stream is watching, so it sees the outcome.
    let watching = false;
    fx.faux.setResponses([
      async () => {
        await waitFor("the stream to open", () => watching);
        return fauxAssistantMessage(fauxText(""), { stopReason: "error", errorMessage: "Bad request: unsupported parameter" });
      },
    ]);
    d = await startDaemon(fx);
    const reopened = await createSession(d, fx, sessionId);
    assert.deepEqual(reopened.pendingSteers?.map((p) => p.requestId), ["s1"]);
    stream = await openStream(d, sessionId);
    watching = true;
    const ended = await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);
    // An adopted turn ends with the outcome of the newest unsettled input (here the withdrawn steer).
    assert.equal(ended.reason, "run_failed");
    assert.deepEqual(opsOf(stream, "steer_withdrawn").map((op) => [op.requestId, op.reason]), [["s1", "run_failed"]]);
    const kinds = ops(stream).map((op) => op.kind);
    assert.ok(kinds.indexOf("steer_withdrawn") < kinds.indexOf("turn_ended"));
    const snap = await snapshotOf(d, sessionId);
    assert.deepEqual(snap.pendingSteers, []);
    assert.equal(snap.messages.some((m) => m.steer), false);
    stream.close();
  } finally {
    await cleanup(d, fx);
  }
});
