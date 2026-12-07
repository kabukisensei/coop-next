/**
 * Fix round 1, finding 7: anti-nag. A question is a repeat only if its context matches too, and no
 * option shared by both says something different in its detail. Labels that differ only in
 * punctuation are refused (one normaliser for the uniqueness check and the anti-nag key), so a replay
 * can never pick the wrong option. After the idle limit withdraws a question, every further ask_user
 * in that turn gets `{ withdrawn, reason: "timeout" }` at once: a turn cannot wait out the limit twice.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";

import { AskUserValidationError, validateAskUserCharterArgs, validateLegacyAskUserArgs } from "../packages/tools-coop/src/index.ts";
import {
  CHARTER_ASK,
  call,
  cleanup,
  createSession,
  makeFixture,
  openStream,
  opsOf,
  requestLines,
  startDaemon,
  waitFor,
  type Daemon,
} from "./daemon-helpers.ts";

const answers = (sid: string) => `/v1/sessions/${sid}/answers`;

async function startTurn(d: Daemon, sid: string, requestId: string, text = "Go on"): Promise<void> {
  const res = await call(d, "POST", `/v1/sessions/${sid}/turns`, { requestId, text });
  assert.equal(res.status, 200, JSON.stringify(res.json));
}

const GRAIN = (table: string, detail = "One row per order line.") => ({
  kind: "ambiguity",
  question: "Which grain?",
  context: `The table is ${table}.`,
  options: [
    { id: "line", label: "Line", detail, recommended: true },
    { id: "header", label: "Header", detail: "One row per order." },
  ],
});

test("anti-nag: the same question about another table (context) or with another meaning (detail) is asked, not replayed", async () => {
  const fx = await makeFixture("coop-q-nag-context-");
  let d: Daemon | undefined;
  try {
    d = await startDaemon(fx);
    const sid = "s_q_nag_context";
    await createSession(d, fx, sid);
    const stream = await openStream(d, sid);
    const seen: string[][] = [];
    fx.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("ask_user", GRAIN("gold.fact_orders")), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("Line grain for orders.")),
      fauxAssistantMessage(fauxToolCall("ask_user", GRAIN("gold.fact_returns")), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("Header grain for returns.")),
      fauxAssistantMessage(fauxToolCall("ask_user", GRAIN("gold.fact_orders", "One row per shipment line.")), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("Line grain again.")),
      // The true repeat (same context; details dropped, other case): answered from the store.
      fauxAssistantMessage(
        fauxToolCall("ask_user", { ...GRAIN("gold.fact_orders"), question: "which GRAIN", options: [{ id: "l", label: "line", recommended: true }, { id: "h", label: "header" }] }),
        { stopReason: "toolUse" },
      ),
      (context) => {
        seen.push(requestLines(context));
        return fauxAssistantMessage(fauxText("done"));
      },
    ]);
    await startTurn(d, sid, "t1");
    const q1 = await waitFor("question 1", () => opsOf(stream, "question")[0]?.question);
    await call(d, "POST", answers(sid), { questionId: q1.questionId, requestId: "a1", optionIds: ["line"] });
    await waitFor("turn 1 ended", () => opsOf(stream, "turn_ended")[0]);

    await startTurn(d, sid, "t2");
    const q2 = await waitFor("question 2 (another table)", () => opsOf(stream, "question")[1]?.question);
    assert.equal(q2.context, "The table is gold.fact_returns.");
    await call(d, "POST", answers(sid), { questionId: q2.questionId, requestId: "a2", optionIds: ["header"] });
    await waitFor("turn 2 ended", () => opsOf(stream, "turn_ended")[1]);

    await startTurn(d, sid, "t3");
    const q3 = await waitFor("question 3 (another detail)", () => opsOf(stream, "question")[2]?.question);
    assert.ok(q3.options.some((o) => o.detail === "One row per shipment line."));
    await call(d, "POST", answers(sid), { questionId: q3.questionId, requestId: "a3", optionIds: ["line"] });
    await waitFor("turn 3 ended", () => opsOf(stream, "turn_ended")[2]);

    await startTurn(d, sid, "t4");
    await waitFor("turn 4 ended", () => opsOf(stream, "turn_ended")[3]);
    assert.equal(opsOf(stream, "question").length, 3, "the true repeat was not surfaced");
    assert.equal(seen[0]!.at(-1), 'toolResult: {"optionIds":["l"],"decidedBy":"person","repeated":true}');
  } finally {
    await cleanup(d, fx);
  }
});

test("anti-nag: labels that differ only in punctuation are refused (they would be one option to the anti-nag store)", () => {
  const offset = (a: string, b: string) => ({
    kind: "decision",
    question: "Offset?",
    options: [
      { id: "plus", label: a, detail: "Later.", recommended: true },
      { id: "minus", label: b, detail: "Earlier." },
    ],
  });
  for (const [a, b] of [["+1 day", "-1 day"], ["Dev, first", "Dev first!"], ["C#", "C++"]]) {
    assert.throws(() => validateAskUserCharterArgs(offset(a!, b!)), (e: unknown) => e instanceof AskUserValidationError && /repeats another option's label/.test(e.message), `${a} / ${b}`);
    assert.throws(
      () => validateLegacyAskUserArgs({ question: "Offset?", context: "c", options: [{ id: "plus", label: a! }, { id: "minus", label: b! }] } as never, "q_1"),
      AskUserValidationError,
      `legacy ${a} / ${b}`,
    );
  }
  assert.doesNotThrow(() => validateAskUserCharterArgs(offset("Plus one day", "Minus one day")));
});

test("idle limit: after a timeout withdrawal, a further ask_user in the same turn gets { withdrawn, reason: timeout } at once; the next turn may ask", async () => {
  const fx = await makeFixture("coop-q-timeout-reask-");
  let d: Daemon | undefined;
  try {
    d = await startDaemon(fx, { hub: { idleLimitMs: 300 } });
    const sid = "s_q_timeout_reask";
    await createSession(d, fx, sid);
    const stream = await openStream(d, sid);
    const seen: string[][] = [];
    const other = { ...CHARTER_ASK, question: "Which schema for the orders view?", options: [{ id: "gold", label: "gold", recommended: true }, { id: "silver", label: "silver" }] };
    fx.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("ask_user", CHARTER_ASK), { stopReason: "toolUse" }),
      // The model ignores the withdrawal and asks again (another question, then the same one).
      fauxAssistantMessage(fauxToolCall("ask_user", other), { stopReason: "toolUse" }),
      (context) => {
        seen.push(requestLines(context));
        return fauxAssistantMessage(fauxToolCall("ask_user", CHARTER_ASK), { stopReason: "toolUse" });
      },
      (context) => {
        seen.push(requestLines(context));
        return fauxAssistantMessage(fauxText("Stopped: the deploy order is still open."));
      },
      fauxAssistantMessage(fauxToolCall("ask_user", other), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("gold")),
    ]);
    await startTurn(d, sid, "t1");
    const ended = await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);
    assert.equal(opsOf(stream, "question").length, 1, "only the first question was ever opened");
    assert.equal(ended.reason, "answered");
    for (const lines of seen) assert.match(lines.at(-1) ?? "", /^toolResult: \{"withdrawn":true,"reason":"timeout"/);

    // A new turn starts clean.
    await startTurn(d, sid, "t2");
    const q = await waitFor("the next turn's question", () => opsOf(stream, "question")[1]?.question);
    assert.equal(q.text, other.question);
    await call(d, "POST", answers(sid), { questionId: q.questionId, requestId: "a1", decidedBy: "default" });
    await waitFor("turn 2 ended", () => opsOf(stream, "turn_ended")[1]);
  } finally {
    await cleanup(d, fx);
  }
});
