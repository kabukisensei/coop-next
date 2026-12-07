/**
 * Where the charter slice (ask_user questions), A3 (steers) and the model picker meet, after the merge
 * of feat/charter-ask with main:
 * - the desktop's one reconnect path settles a pending pick, drops a steer the daemon no longer holds,
 *   and still says a question is open, all from the same snapshot;
 * - the terminal client: a line typed while a charter question's card waits is that card's answer and
 *   never a /model command; /model works when no card waits; the daemon refuses a pick while a question
 *   holds the turn.
 */
import test from "node:test";
import assert from "node:assert/strict";
import readline from "node:readline/promises";
import { PassThrough } from "node:stream";

import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";

import type { SessionQuestion, SessionSnapshot, StreamFrame } from "../packages/daemon/src/index.ts";
import { initialViewState, reduce } from "../apps/desktop/src/renderer/state.ts";
import { runTuiClient } from "../apps/tui/src/index.ts";
import { CHARTER_ASK, TOKEN, call, cleanup, createSession, makeFixture, openStream, opsOf, snapshotOf, startDaemon, waitFor, type Daemon } from "./daemon-helpers.ts";

const QUESTION_NOTICE = "The model asked a question. This version of the app cannot answer questions yet; Stop ends the turn.";
const SOL = { provider: "openai-codex", modelId: "gpt-6.2-sol", reasoning: "medium" };
const PICK = { provider: "openai-codex", modelId: "gpt-6.1-sol", reasoning: "high" };

function snapshot(extra: Partial<SessionSnapshot> = {}): StreamFrame {
  return {
    type: "snapshot",
    snapshot: { sessionId: "s_meet", clientId: "acme", seq: 0, workflow: {} as never, messages: [], busy: false, pendingApprovals: [], pendingQuestions: [], model: SOL, ...extra },
  };
}
const frame = (f: StreamFrame) => ({ type: "frame" as const, frame: f });

const OPEN_QUESTION: SessionQuestion = {
  questionId: "q_000000000001",
  kind: "decision",
  text: "Dev first or Prod?",
  options: [
    { id: "dev", label: "Dev first", recommended: true },
    { id: "prod", label: "Prod now" },
  ],
  allowFreeText: true,
  multi: false,
  state: "open",
  createdAt: "2026-12-07T00:00:00Z",
  expiresAt: "2026-12-07T00:10:00Z",
};

/** A window holding an accepted steer and a pick waiting for its model_changed, then the stream drops. */
function beforeReconnect() {
  let s = reduce(initialViewState(), frame(snapshot({ seq: 1, busy: true })));
  s = reduce(s, frame({ type: "delta", seq: 2, op: { kind: "steer_accepted", steer: { requestId: "r1", messageId: "m1", text: "use the dev copy", acceptedAt: "t", waiting: "boundary" } } }));
  s = reduce(s, { type: "model_pending", modelId: PICK.modelId, reasoning: PICK.reasoning, pickId: "p1" });
  s = reduce(s, { type: "model_accepted", pickId: "p1", seq: 5 });
  assert.equal(s.steers.length, 1);
  assert.equal(s.pendingModel?.modelId, PICK.modelId, "the pick is pending: its model_changed has not arrived");
  return reduce(s, { type: "disconnected" });
}

test("desktop reconnect: one snapshot settles the pending pick, drops the steer it no longer holds, and says a question is open", () => {
  const s = reduce(beforeReconnect(), frame(snapshot({ seq: 7, busy: true, model: PICK, pendingSteers: [], questions: [OPEN_QUESTION] })));
  assert.equal(s.ready, true);
  assert.equal("pendingModel" in s, false, "the pick is confirmed by the snapshot's model");
  assert.deepEqual(s.model, PICK);
  assert.deepEqual(s.steers, [], "A3: an accepted steer the snapshot does not hold is gone");
  const notices = s.items.filter((i) => i.kind === "notice").map((i) => (i as { text: string }).text);
  assert.deepEqual(notices, [QUESTION_NOTICE], "the charter: (re)connected while a question is open, said once");
  // A delta from before the snapshot is stale: nothing moves.
  assert.equal(reduce(s, frame({ type: "delta", seq: 6, op: { kind: "model_changed", model: SOL } })), s);
});

test("desktop reconnect: a pick replaced by another client's change is said, and the open question's notice comes after it", () => {
  const other = { ...SOL, modelId: "gpt-6-luna", reasoning: "off" };
  const s = reduce(beforeReconnect(), frame(snapshot({ seq: 7, busy: true, model: other, pendingSteers: [], questions: [OPEN_QUESTION] })));
  assert.equal("pendingModel" in s, false);
  const notices = s.items.filter((i) => i.kind === "notice").map((i) => (i as { text: string }).text);
  assert.equal(notices.length, 2, notices.join("\n"));
  assert.match(notices[0]!, /^Your pick gpt-6\.1-sol · high was replaced by a later change from another window or client: the next turn uses gpt-6-luna · off\.$/);
  assert.equal(notices[1], QUESTION_NOTICE, "the question line is the newest");
});

/** A real readline interface over in-memory streams; `shown` is what it wrote (its prompts). */
function realTerminal(): { terminal: readline.Interface; type(line: string): void; shown(): string } {
  const input = new PassThrough();
  const output = new PassThrough();
  let shown = "";
  output.on("data", (chunk: Buffer) => void (shown += chunk.toString("utf8")));
  return { terminal: readline.createInterface({ input, output }), type: (line) => void input.write(`${line}\n`), shown: () => shown };
}

function captureLog(): { lines: string[]; restore(): void } {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
  return { lines, restore: () => (console.log = log) };
}

test("tui: a line typed at a charter question's card answers the card, never /model; /model works once no card waits", async () => {
  const fx = await makeFixture("coop-merge-tui-");
  const faux = fauxProvider({ models: [{ id: "faux-a", reasoning: true, contextWindow: 64_000 }, { id: "faux-b", reasoning: false }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const provider = faux.provider.id;
  let d: Daemon | undefined;
  const log = captureLog();
  const sid = "s_merge_tui";
  const t = realTerminal();
  let client: Promise<void> | undefined;
  try {
    d = await startDaemon(fx, { hub: { modelFactory: () => ({ models, model: { provider, modelId: "faux-a" }, reasoning: "medium" }) } });
    await createSession(d, fx, sid);
    const stream = await openStream(d, sid);
    client = runTuiClient({ daemonUrl: d.url, bearerToken: TOKEN, sessionId: sid, terminal: t.terminal });
    await waitFor("the client attached", () => log.lines.some((l) => l.includes("Cooptimize")) || undefined);

    // No card waits: the line is a command.
    t.type("/model");
    await waitFor("the model list", () => log.lines.some((l) => l.includes("Model in use: faux-a · medium")) || undefined);

    // A charter question opens: its card owns the terminal.
    faux.setResponses([fauxAssistantMessage(fauxToolCall("ask_user", CHARTER_ASK), { stopReason: "toolUse" }), fauxAssistantMessage(fauxText("Dev first, then."))]);
    assert.equal((await call(d, "POST", `/v1/sessions/${sid}/turns`, { requestId: "t1", text: "Ship it" })).status, 200);
    await waitFor("the question card's prompt", () => (opsOf(stream, "question").length === 1 && t.shown().endsWith("> ")) || undefined);

    // The daemon refuses a pick while the question holds the turn: nothing is queued behind it.
    const busy = await call(d, "POST", `/v1/sessions/${sid}/model`, { modelId: "faux-b", reasoning: "off" });
    assert.equal(busy.status, 409);
    assert.equal(busy.json.code, "model_change_busy");

    // A slash command typed at the card is the card's free-text answer, not a model pick.
    t.type("/model faux-b off");
    const answered = await waitFor("question answered", () => opsOf(stream, "question_answered")[0]);
    assert.equal(answered.answer.text, "/model faux-b off");
    await waitFor("the turn to end", () => opsOf(stream, "turn_ended")[0]);
    assert.deepEqual(opsOf(stream, "model_changed"), [], "the card's line changed no model");
    assert.equal((await snapshotOf(d, sid)).model?.modelId, "faux-a");

    // No card waits again: the same line is a command now.
    t.type("/model faux-b off");
    const changed = await waitFor("model_changed", () => opsOf(stream, "model_changed")[0]);
    assert.equal(changed.model.modelId, "faux-b");
    await waitFor("the pick's line", () => log.lines.some((l) => l.includes("Model for your next message: faux-b · off.")) || undefined);

    // /exit ends the client.
    t.type("/exit");
    let timer: NodeJS.Timeout | undefined;
    const ended = await Promise.race([client.then(() => "ended"), new Promise((r) => (timer = setTimeout(() => r("hung"), 5_000)))]);
    clearTimeout(timer);
    assert.equal(ended, "ended");
  } finally {
    log.restore();
    t.terminal.close();
    await client?.catch(() => undefined);
    await d?.hub.abortTurn(sid).catch(() => undefined);
    await cleanup(d, fx);
  }
});
