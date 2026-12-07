/**
 * Fix round 2, finding 1: the terminal gives each prompt an exclusive turn. The whole of an approval
 * prompt, a first-form question prompt and a charter question prompt (the card, its option lines, every
 * retry of an invalid answer, and the post) runs inside one turn, so at most one card is on screen and
 * waiting at any time. A second card prints only after the first is answered, withdrawn or aborted.
 * Driven with a real `readline/promises` interface over in-memory streams, against a real daemon.
 */
import test from "node:test";
import assert from "node:assert/strict";
import readline from "node:readline/promises";
import { PassThrough } from "node:stream";

import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";

import { attachQuestionClient, createPromptQueue, promptApproval, runTuiClient } from "../apps/tui/src/index.ts";
import {
  CHARTER_ASK,
  TOKEN,
  call,
  cleanup,
  createSession,
  makeFixture,
  openStream,
  opsOf,
  snapshotOf,
  startDaemon,
  waitFor,
  waitForAsync,
  type Daemon,
} from "./daemon-helpers.ts";

const APPROVAL_CARD = "--- POLICY KERNEL APPROVAL REQUIRED ---";
const QUESTION_CARD = "--- QUESTION (decision)";
const APPROVE_PROMPT = "Approve this action? [y/N]: ";

/** Captures console.log while the test runs (the client prints its cards there); `onLine` sees each line as printed. */
function captureLog(onLine?: (line: string) => void): { lines: string[]; restore(): void } {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => {
    const line = args.map(String).join(" ");
    lines.push(line);
    onLine?.(line);
  };
  return { lines, restore: () => (console.log = log) };
}

/** Which cards were printed, in order. */
function cardsIn(lines: string[]): ("approval" | "question")[] {
  return lines.flatMap((l) => (l.includes(APPROVAL_CARD) ? ["approval" as const] : l.includes(QUESTION_CARD) ? ["question" as const] : []));
}

/** A real readline interface over in-memory streams; `shown` is what it wrote (its prompts). */
function realTerminal(): { terminal: readline.Interface; type(line: string): void; shown(): string } {
  const input = new PassThrough();
  const output = new PassThrough();
  let shown = "";
  output.on("data", (chunk: Buffer) => void (shown += chunk.toString("utf8")));
  return { terminal: readline.createInterface({ input, output }), type: (line) => void input.write(`${line}\n`), shown: () => shown };
}

/** Polls `check` for `ms`; fails the moment it is false (a bounded watch, not a single tick). */
async function holdsFor(label: string, check: () => boolean, ms = 750): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    assert.ok(check(), label);
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(check(), label);
}

/** How many times `needle` occurs in `text`. */
const count = (text: string, needle: string) => text.split(needle).length - 1;

test("tui exclusive turn: an approval and a charter question open together; one card is on screen, and 'yes' answers only that card (real readline)", async () => {
  const fx = await makeFixture("coop-tui-turn-");
  let d: Daemon | undefined;
  const sid = "s_tui_turn";
  // What the daemon held open at the moment each card was printed: the post is part of the turn, so
  // the second card prints only once the first card's answer was taken.
  const atCard: { card: string; approvalsOpen: number; questionsOpen: number }[] = [];
  const log = captureLog((line) => {
    const card = cardsIn([line])[0];
    const snap = card && d?.hub.getSnapshot(sid);
    if (card && snap) atCard.push({ card, approvalsOpen: snap.pendingApprovals.length, questionsOpen: snap.questions?.length ?? 0 });
  });
  try {
    d = await startDaemon(fx);
    await createSession(d, fx, sid);
    const stream = await openStream(d, sid);
    fx.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("write", { path: ".env", content: "A=1" }), fauxToolCall("ask_user", CHARTER_ASK)], { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("Done.")),
    ]);
    assert.equal((await call(d, "POST", `/v1/sessions/${sid}/turns`, { requestId: "t1", text: "Ship it" })).status, 200);
    await waitForAsync("approval and question both open", async () => {
      const snap = await snapshotOf(d!, sid);
      return (snap.pendingApprovals.length === 1 && snap.questions?.length === 1) || undefined;
    });

    const t = realTerminal();
    const client = runTuiClient({ daemonUrl: d.url, bearerToken: TOKEN, sessionId: sid, terminal: t.terminal });
    await waitFor("the first card's prompt", () => (t.shown().includes(APPROVE_PROMPT) || t.shown().includes("> ")) || undefined);
    // The question client holds the stream's snapshot within milliseconds; its card must not join the first.
    await holdsFor("exactly one card is on screen", () => cardsIn(log.lines).length === 1);
    const first = cardsIn(log.lines)[0]!;

    t.type("yes");
    if (first === "approval") {
      const resolved = await waitFor("approval resolved", () => opsOf(stream, "approval_resolved")[0]);
      assert.equal(resolved.approved, true, "'yes' was typed at the approval card, the only one shown");
      assert.deepEqual(opsOf(stream, "question_answered"), [], "the line typed for the approval never answered the question");
      await waitFor("the question card, after the approval", () => (cardsIn(log.lines).length === 2 && count(t.shown(), "> ") === 1) || undefined);
      assert.deepEqual(cardsIn(log.lines), ["approval", "question"]);
      assert.deepEqual(atCard[1], { card: "question", approvalsOpen: 0, questionsOpen: 1 }, "the question card waited for the approval's post");
      t.type("2");
      const answered = await waitFor("question answered", () => opsOf(stream, "question_answered")[0]);
      assert.deepEqual(answered.answer.optionIds, ["dev"]);
    } else {
      const answered = await waitFor("question answered", () => opsOf(stream, "question_answered")[0]);
      assert.equal(answered.answer.text, "yes");
      assert.deepEqual(opsOf(stream, "approval_resolved"), [], "the line typed for the question never approved anything");
      assert.equal((await snapshotOf(d, sid)).pendingApprovals.length, 1);
      await waitFor("the approval card, after the question", () => (cardsIn(log.lines).length === 2 && t.shown().includes(APPROVE_PROMPT)) || undefined);
      assert.deepEqual(atCard[1], { card: "approval", approvalsOpen: 1, questionsOpen: 0 }, "the approval card waited for the answer's post");
      t.type("n");
      const resolved = await waitFor("approval resolved", () => opsOf(stream, "approval_resolved")[0]);
      assert.equal(resolved.approved, false);
    }
    assert.equal(opsOf(stream, "approval_resolved").length, 1);
    assert.equal(opsOf(stream, "question_answered").length, 1);
    t.terminal.close();
    await client;
  } finally {
    log.restore();
    await d?.hub.abortTurn(sid).catch(() => undefined);
    await cleanup(d, fx);
  }
});

test("tui exclusive turn: invalid answers to a question on screen never let a waiting approval cut in between retries (real readline)", async () => {
  const fx = await makeFixture("coop-tui-retry-");
  let d: Daemon | undefined;
  let client: Awaited<ReturnType<typeof attachQuestionClient>> | undefined;
  const sid = "s_tui_retry";
  // Questions the daemon held open when the approval card was printed (the answer's post is in the turn).
  let questionsOpenAtApprovalCard: number | undefined;
  const log = captureLog((line) => {
    if (line.includes(APPROVAL_CARD)) questionsOpenAtApprovalCard = d?.hub.getSnapshot(sid)?.questions?.length;
  });
  const t = realTerminal();
  const prompts = createPromptQueue(t.terminal);
  try {
    d = await startDaemon(fx);
    await createSession(d, fx, sid);
    const stream = await openStream(d, sid);
    // Numbers only: "yes" is not a valid answer to this question.
    const ask = { ...CHARTER_ASK, allowFreeText: false };
    fx.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("ask_user", ask), fauxToolCall("write", { path: ".env", content: "A=1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("Done.")),
    ]);
    // The question is on screen first: the client is attached before the turn starts.
    client = await attachQuestionClient({ daemonUrl: d.url, bearerToken: TOKEN, sessionId: sid, ask: prompts.ask, turn: prompts.exclusive });
    assert.equal((await call(d, "POST", `/v1/sessions/${sid}/turns`, { requestId: "t1", text: "Ship it" })).status, 200);
    await waitFor("the question card and its prompt", () => (cardsIn(log.lines).length === 1 && count(t.shown(), "> ") === 1) || undefined);
    const approval = await waitForAsync("the approval open", async () => (await snapshotOf(d!, sid)).pendingApprovals[0]);
    // The approval asks for its turn the way runTuiClient does: through the same queue.
    let approvalBody: { approved: boolean } | undefined;
    const approving = promptApproval(approval, prompts).then((body) => (approvalBody = body));
    approving.catch(() => undefined); // awaited below; aborted by the cleanup if the test fails first

    await holdsFor("the approval waits for its turn", () => cardsIn(log.lines).length === 1);
    t.type("9");
    await waitFor("asked again after an invalid number", () => (count(t.shown(), "> ") === 2 && log.lines.includes("Choose a number from 1 to 2.")) || undefined);
    await holdsFor("no approval between retries", () => cardsIn(log.lines).length === 1 && approvalBody === undefined);
    t.type("yes");
    await waitFor("asked again after free text", () => (count(t.shown(), "> ") === 3 && log.lines.includes("Answer with a number from 1 to 2.")) || undefined);
    await holdsFor("'yes' typed for the question approved nothing", () => cardsIn(log.lines).length === 1 && approvalBody === undefined && !t.shown().includes(APPROVE_PROMPT));
    t.type("2");
    const answered = await waitFor("question answered", () => opsOf(stream, "question_answered")[0]);
    assert.deepEqual(answered.answer.optionIds, ["dev"]);

    await waitFor("the approval card, now", () => (cardsIn(log.lines).length === 2 && t.shown().includes(APPROVE_PROMPT)) || undefined);
    assert.deepEqual(cardsIn(log.lines), ["question", "approval"]);
    assert.equal(questionsOpenAtApprovalCard, 0, "the approval card waited for the answer's post");
    assert.equal(approvalBody, undefined);
    t.type("yes");
    await approving;
    assert.deepEqual(approvalBody, { approved: true });
  } finally {
    log.restore();
    client?.close();
    prompts.close();
    t.terminal.close();
    await client?.done.catch(() => undefined);
    await d?.hub.abortTurn(sid).catch(() => undefined);
    await cleanup(d, fx);
  }
});

test("tui exclusive turn: aborting a turn (withdrawal) hands the terminal to the next; closing the queue (Ctrl+D) ends every turn (real readline)", async () => {
  const t = realTerminal();
  const prompts = createPromptQueue(t.terminal);
  const printed: string[] = [];
  const withdraw = new AbortController();
  const settled: string[] = [];
  // Turn A: a card and a prompt; withdrawn while it waits.
  const a = prompts
    .exclusive(async (ask) => {
      printed.push("card A");
      return ask("A> ");
    }, withdraw.signal)
    .then(
      () => settled.push("A answered"),
      (error: Error) => settled.push(`A ${error.name}`),
    );
  // Turn B and C wait behind it; neither prints anything before its turn.
  const b = prompts
    .exclusive(async (ask) => {
      printed.push("card B");
      return ask("B> ");
    })
    .then(
      () => settled.push("B answered"),
      (error: Error) => settled.push(`B ${error.name}`),
    );
  const c = prompts
    .exclusive(async () => {
      printed.push("card C");
    })
    .then(
      () => settled.push("C ran"),
      (error: Error) => settled.push(`C ${error.name}`),
    );
  await waitFor("A's prompt", () => t.shown().includes("A> ") || undefined);
  await holdsFor("only A's card", () => printed.join() === "card A");
  withdraw.abort();
  await waitFor("B's prompt, after A was withdrawn", () => t.shown().includes("B> ") || undefined);
  assert.deepEqual(settled, ["A AbortError"]);
  assert.deepEqual(printed, ["card A", "card B"]);
  // Ctrl+D: readline/promises leaves a shown question pending on close (Node 22); the queue ends it.
  t.terminal.close();
  prompts.close();
  await waitFor("every turn settled", () => settled.length === 3 || undefined, 5_000);
  await Promise.all([a, b, c]);
  assert.deepEqual(settled, ["A AbortError", "B AbortError", "C AbortError"]);
  assert.deepEqual(printed, ["card A", "card B"], "a turn queued behind a closed terminal never prints");
});
