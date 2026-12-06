/**
 * Slice 1c fix round 1, Neon's minor findings on steers: a held steer is not sent after the decision's
 * note already failed; a snapshot never lists a steer the daemon has not accepted yet; and a steer
 * queued in a working run while an approval is pending is reported as queued, not as waiting for the
 * person. Real daemon, harness, SQLite and pi-ai's faux model.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";

import type { SessionSnapshot } from "../packages/daemon/src/index.ts";
import {
  call,
  cleanup,
  createSession,
  makeFixture,
  openStream,
  ops,
  opsOf,
  snapshotOf,
  startDaemon,
  waitFor,
  type Daemon,
} from "./daemon-helpers.ts";

const turnRoute = (sessionId: string) => `/v1/sessions/${sessionId}/turns`;

test("steer and approvals: a steer held behind an approval is withdrawn (run_failed), not sent, when the decision's note run has already failed", async () => {
  const fx = await makeFixture("coop-fix1-held-fail-", 4000);
  let settled = 0;
  let steerSubmits = 0;
  // The held steer's submission waits until the note's run has settled (the run it would follow).
  const d = await startDaemon(fx, {
    hub: {
      afterRunSettled: () => {
        settled += 1;
      },
      beforeSubmit: async (_id, kind) => {
        if (kind === "steer" && ++steerSubmits === 2) await waitFor("the note's run settled", () => settled >= 2);
      },
    },
  });
  try {
    const sessionId = "s_fix1_held_fail";
    await createSession(d, fx, sessionId);
    const stream = await openStream(d, sessionId);
    fx.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("write", { path: ".env", content: "A=1" }), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("I need a person's approval to write .env.")),
      fauxAssistantMessage(fauxText(""), { stopReason: "error", errorMessage: "Bad request: unsupported parameter" }),
      fauxAssistantMessage(fauxText("Should never be asked.")),
    ]);
    await call(d, "POST", turnRoute(sessionId), { requestId: "t1", text: "Set A=1 in .env" });
    const approval = await waitFor("approval_requested", () => opsOf(stream, "approval_requested")[0]?.approval);
    await waitFor("the first run settled", () => settled >= 1);
    const steer = await call(d, "POST", turnRoute(sessionId), { requestId: "s1", text: "Then add B=2.", mode: "steer" });
    assert.equal(steer.json.steer, "waiting_for_approval", JSON.stringify(steer.json));
    const callsBefore = fx.faux.state.callCount;

    const approved = await call(d, "POST", `/v1/sessions/${sessionId}/approvals/${approval.approvalId}`, { approved: true });
    assert.equal(approved.status, 200, JSON.stringify(approved.json));
    const ended = await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(fx.faux.state.callCount, callsBefore + 1, "the note's failing call only: the held steer started no run of its own");
    assert.deepEqual(opsOf(stream, "steer_withdrawn").map((op) => [op.requestId, op.reason]), [["s1", "run_failed"]]);
    assert.equal(opsOf(stream, "steer_placed").length, 0);
    assert.notEqual(ended.reason, "answered");
    const kinds = ops(stream).map((op) => op.kind);
    assert.ok(kinds.indexOf("steer_withdrawn") < kinds.indexOf("turn_ended"), kinds.join(","));
    const snap = await snapshotOf(d, sessionId);
    assert.deepEqual([snap.busy, snap.pendingSteers], [false, []]);
    assert.equal(snap.messages.some((m) => m.steer), false);
    stream.close();
  } finally {
    await cleanup(d, fx);
  }
});

test("steer snapshot: a steer still being submitted (not accepted yet) is not in the snapshot, so a refused one never shows as pending", async () => {
  const fx = await makeFixture("coop-fix1-snapshot-");
  let d: Daemon | undefined;
  let stream: Awaited<ReturnType<typeof openStream>> | undefined;
  const during: SessionSnapshot[] = [];
  d = await startDaemon(fx, {
    hub: {
      beforeSubmit: async (id, kind) => {
        if (kind !== "steer") return;
        during.push(d!.hub.getSnapshot(id)!); // what a client that fetches the snapshot now is shown
        await waitFor("turn_ended while the steer is held", () => stream && opsOf(stream, "turn_ended")[0]);
      },
    },
  });
  try {
    const sessionId = "s_fix1_snapshot";
    await createSession(d, fx, sessionId);
    stream = await openStream(d, sessionId);
    fx.faux.setResponses([fauxAssistantMessage(fauxText("A short answer. ".repeat(10)))]);
    await call(d, "POST", turnRoute(sessionId), { requestId: "t1", text: "Describe orders" });
    const late = await call(d, "POST", turnRoute(sessionId), { requestId: "s1", text: "Too late", mode: "steer" });
    assert.deepEqual([late.status, late.json.code], [409, "steer_turn_ended"]);
    assert.equal(during.length, 1);
    assert.deepEqual(during[0]!.pendingSteers, [], "not listed while it is only being submitted");
    assert.deepEqual(opsOf(stream, "steer_refused").map((op) => op.requestId), ["s1"]);
    assert.equal(opsOf(stream, "steer_accepted").length, 0);
    assert.deepEqual((await snapshotOf(d, sessionId)).pendingSteers, []);
    stream.close();
  } finally {
    await cleanup(d, fx);
  }
});
