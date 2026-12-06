/**
 * Fix round 1, finding 6: question state in the clients. The window says a question is open when it
 * (re)connects to a session that has one, shows the "left open" line of a turn that ended on an idle
 * timeout, and says when a question was withdrawn. The TUI reducer and the terminal question client
 * drop a delta at or below the seq they already have (a stale or replayed frame), as the window does.
 */
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";

import type { SessionQuestion, SessionSnapshot, StreamFrame } from "../packages/daemon/src/index.ts";
import { initialViewState, reduce } from "../apps/desktop/src/renderer/state.ts";
import { applyStreamFrame, attachQuestionClient, createInitialViewState } from "../apps/tui/src/index.ts";
import { waitFor } from "./daemon-helpers.ts";

const QUESTION: SessionQuestion = {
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

function snapshot(seq: number, extra: Partial<SessionSnapshot> = {}): StreamFrame {
  return {
    type: "snapshot",
    snapshot: { sessionId: "s_1", clientId: "acme", seq, workflow: {} as never, messages: [], busy: true, pendingApprovals: [], pendingQuestions: [], ...extra },
  };
}

const NOTICE = /The model asked a question\. This version of the app cannot answer questions yet; Stop ends the turn\./;
const notices = (state: ReturnType<typeof initialViewState>) => state.items.filter((i) => i.kind === "notice").map((i) => (i as { text: string }).text);

test("desktop: (re)connecting to a session with an open question shows the 'cannot answer yet; Stop ends the turn' notice", () => {
  const charter = reduce(initialViewState(), { type: "frame", frame: snapshot(7, { questions: [QUESTION] }) });
  assert.ok(notices(charter).some((t) => NOTICE.test(t)), JSON.stringify(charter.items));
  const legacy = reduce(initialViewState(), {
    type: "frame",
    frame: snapshot(7, { pendingQuestions: [{ questionId: "q_old", question: "Grain?", context: "c", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] } as never] }),
  });
  assert.ok(notices(legacy).some((t) => NOTICE.test(t)), JSON.stringify(legacy.items));
  // No question open: no notice.
  assert.deepEqual(notices(reduce(initialViewState(), { type: "frame", frame: snapshot(7) })), []);
});

test("desktop: a turn that ended 'answered' with a left-open line shows it; a withdrawn question is said", () => {
  let state = reduce(initialViewState(), { type: "frame", frame: snapshot(0) });
  state = reduce(state, { type: "frame", frame: { type: "delta", seq: 1, op: { kind: "question", question: QUESTION } } });
  state = reduce(state, {
    type: "frame",
    frame: { type: "delta", seq: 2, op: { kind: "question_withdrawn", questionId: QUESTION.questionId, reason: "timeout", message: "Nobody answered within the session idle limit (30 min); the question was withdrawn." } },
  });
  assert.ok(notices(state).some((t) => /withdrawn/i.test(t) && /idle limit/i.test(t)), JSON.stringify(notices(state)));
  const leftOpen = `A question (${QUESTION.questionId}) got no answer within the idle limit and was withdrawn; it is still open.`;
  state = reduce(state, { type: "frame", frame: { type: "delta", seq: 3, op: { kind: "turn_ended", reason: "answered", message: leftOpen } } });
  assert.ok(notices(state).some((t) => t.includes(leftOpen)), JSON.stringify(notices(state)));
  assert.equal(state.busy, false);
  // A plain answered turn still needs no line.
  const before = notices(state).length;
  state = reduce(state, { type: "frame", frame: { type: "delta", seq: 4, op: { kind: "turn_ended", reason: "answered" } } });
  assert.equal(notices(state).length, before);
});

test("tui reducer: a stale or replayed delta (seq at or below the snapshot's) changes nothing", () => {
  let state = applyStreamFrame(createInitialViewState(), snapshot(10));
  const stale = applyStreamFrame(state, { type: "delta", seq: 8, op: { kind: "question", question: QUESTION } });
  assert.equal(stale.snapshot?.seq, 10, "seq never goes back");
  assert.deepEqual(stale.snapshot?.questions ?? [], [], "an answered question is not re-added");
  state = applyStreamFrame(state, { type: "delta", seq: 11, op: { kind: "question", question: QUESTION } });
  state = applyStreamFrame(state, { type: "delta", seq: 12, op: { kind: "question_answered", questionId: QUESTION.questionId } as never });
  const replayed = applyStreamFrame(state, { type: "delta", seq: 11, op: { kind: "question", question: QUESTION } });
  assert.deepEqual(replayed.snapshot?.questions ?? [], []);
  assert.equal(replayed.snapshot?.seq, 12);
  // A delta the TUI does not draw still moves seq on, so a later replay of it is dropped too.
  state = applyStreamFrame(state, { type: "delta", seq: 13, op: { kind: "assistant_text", messageId: "m1", text: "x", final: true } });
  assert.equal(state.snapshot?.seq, 13);
});

test("tui question client: a stale question delta (seq at or below the snapshot's) is never prompted", async () => {
  // A stand-in daemon stream: snapshot at seq 10 with no question, then a stale delta at seq 8 that
  // carries an already answered question, then a fresh one at seq 11.
  const fresh = { ...QUESTION, questionId: "q_fresh0000000", text: "Which grain?" };
  const frames: StreamFrame[] = [
    { type: "hello", protocolVersion: 1, sessionId: "s_1", serverTime: "2026-12-06T00:00:00.000Z" },
    snapshot(10),
    { type: "delta", seq: 8, op: { kind: "question", question: QUESTION } },
    { type: "delta", seq: 11, op: { kind: "question", question: fresh } },
  ];
  const server = http.createServer((req, res) => {
    if (req.url?.endsWith("/stream")) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const f of frames) res.write(`data: ${JSON.stringify(f)}\n\n`);
      return; // held open, like the daemon's stream
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ accepted: true, duplicate: false }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const prompted: string[] = [];
  const printed: string[] = [];
  const client = await attachQuestionClient({
    daemonUrl: url,
    bearerToken: "t",
    sessionId: "s_1",
    print: (line) => void printed.push(line),
    ask: () => {
      prompted.push(printed.at(-1) ?? "");
      return Promise.resolve("1");
    },
  });
  try {
    await waitFor("the fresh question prompted", () => prompted.some((p) => p.includes("Which grain?")) || undefined);
    assert.ok(!printed.some((p) => p.includes("Deploy to Dev first?")), "the stale question was never shown");
    assert.equal(prompted.length, 1);
  } finally {
    client.close();
    await client.done.catch(() => undefined);
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});
