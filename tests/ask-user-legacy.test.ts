/**
 * Fix round 1, finding 1: the legacy first form of `ask_user` (no `kind`). The model is offered the
 * charter form only; a daemon takes the first form only on an explicit opt-in (`legacyAskUser`), and
 * then with every control of the charter form: validation, unattended answers at once, one open
 * question, anti-nag, the idle limit, answer checks and the 16 KiB answer cap, and TUI escaping.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { fauxAssistantMessage, fauxText, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";

import { promptUserQuestion } from "../apps/tui/src/approval-prompt.ts";
import { MAX_ANSWER_BODY_BYTES } from "../packages/daemon/src/index.ts";
import { AskUserValidationError, validateLegacyAskUserArgs } from "../packages/tools-coop/src/index.ts";
import {
  ASK,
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

/** The reviewer's call: first form, an ANSI escape in the question, nobody attached. */
const HOSTILE_LEGACY = {
  question: "Proceed?\u001b[2J",
  context: "Need input",
  options: [
    { id: "a", label: "Yes" },
    { id: "b", label: "No" },
  ],
};

const turn = async (d: Daemon, sid: string, requestId: string) => {
  const res = await call(d, "POST", `/v1/sessions/${sid}/turns`, { requestId, text: "Ship the orders view" });
  assert.equal(res.status, 200, JSON.stringify(res.json));
};

/** A tool as the model is offered it (pi-durable adds tools in a system message's `toolsAdded`). */
function toolOffered(context: TranscriptContext, name: string): { description?: string; parameters: any } {
  const added = context.messages.flatMap((m) => ((m.role as string) === "system" ? ((m as { toolsAdded?: { name: string }[] }).toolsAdded ?? []) : []));
  const tool = [...added, ...(context.tools ?? [])].find((t) => t.name === name);
  assert.ok(tool, `${name} is offered`);
  return tool as never;
}

test("legacy ask_user: a daemon without the opt-in offers the charter schema only and refuses a first-form call at once, unattended (the reviewer's scenario)", async () => {
  const fx = await makeFixture("coop-legacy-off-");
  let d: Daemon | undefined;
  try {
    d = await startDaemon(fx, { hub: { legacyAskUser: false } });
    const sid = "s_legacy_off";
    await createSession(d, fx, sid);
    const seen: string[][] = [];
    let schema: any;
    fx.faux.setResponses([
      (context) => {
        schema = toolOffered(context, "ask_user").parameters;
        return fauxAssistantMessage(fauxToolCall("ask_user", HOSTILE_LEGACY), { stopReason: "toolUse" });
      },
      (context) => {
        seen.push(requestLines(context));
        return fauxAssistantMessage(fauxText("Continuing without asking."));
      },
    ]);
    // No stream attached: the run must not wait for anyone.
    await turn(d, sid, "t1");
    await waitFor("the second model request", () => seen[0]);
    assert.ok(schema.required.includes("kind"), "kind is required in the model-facing schema");
    assert.equal(schema.properties.recommendedOptionId, undefined, "no recommendedOptionId");
    assert.equal(schema.properties.options.items.properties.tradeoff, undefined, "no tradeoff");
    const result = seen[0]!.at(-1) ?? "";
    assert.match(result, /^toolResult: /);
    assert.match(result, /kind/, result);
    assert.doesNotMatch(result, /unavailable/, "refused as invalid, not asked");
    const stream = await openStream(d, sid);
    await waitFor("the turn ends", async () => !(await snapshotOf(d!, sid)).busy || undefined);
    const snap = await snapshotOf(d, sid);
    assert.deepEqual([snap.pendingQuestions, snap.questions], [[], []]);
    assert.equal(opsOf(stream, "question_requested").length, 0);
  } finally {
    await cleanup(d, fx);
  }
});

test("legacy ask_user, opted in: hidden characters are refused, and an unattended run gets 'unavailable' at once", async () => {
  const fx = await makeFixture("coop-legacy-unattended-");
  let d: Daemon | undefined;
  try {
    d = await startDaemon(fx, { hub: { legacyAskUser: true } });
    const sid = "s_legacy_unattended";
    await createSession(d, fx, sid);
    const seen: string[][] = [];
    fx.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("ask_user", HOSTILE_LEGACY)], { stopReason: "toolUse" }),
      (context) => {
        seen.push(requestLines(context));
        return fauxAssistantMessage(fauxToolCall("ask_user", ASK), { stopReason: "toolUse" });
      },
      (context) => {
        seen.push(requestLines(context));
        return fauxAssistantMessage(fauxText("The grain is still open; continuing with the rest."));
      },
    ]);
    await turn(d, sid, "t1");
    await waitFor("the third model request", () => seen[1]);
    assert.match(seen[0]!.at(-1) ?? "", /question holds a line break, control, invisible or direction character/);
    assert.match(seen[1]!.at(-1) ?? "", /"unavailable":true/);
    assert.match(seen[1]!.at(-1) ?? "", /Nobody is attached to this session/);
    const stream = await openStream(d, sid);
    await waitFor("the turn ends", async () => !(await snapshotOf(d!, sid)).busy || undefined);
    assert.equal(opsOf(stream, "question_requested").length, 0);
  } finally {
    await cleanup(d, fx);
  }
});

test("legacy ask_user, opted in: one open question per session (with a charter question too), answers checked and capped, anti-nag", async () => {
  const fx = await makeFixture("coop-legacy-one-");
  let d: Daemon | undefined;
  try {
    d = await startDaemon(fx, { hub: { legacyAskUser: true } });
    const sid = "s_legacy_one";
    await createSession(d, fx, sid);
    const stream = await openStream(d, sid);
    const seen: string[][] = [];
    fx.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("ask_user", ASK), fauxToolCall("ask_user", CHARTER_ASK)], { stopReason: "toolUse" }),
      (context) => {
        seen.push(requestLines(context));
        return fauxAssistantMessage(fauxText("Line grain."));
      },
    ]);
    await turn(d, sid, "t1");
    // The two calls run together: whichever opens first, the other is refused (either way round).
    const opened = await waitFor("a question opened", () => opsOf(stream, "question_requested")[0]?.question ?? opsOf(stream, "question")[0]?.question);
    await waitFor("the second call refused", () => opsOf(stream, "tool_status").find((t) => t.tool === "ask_user" && t.status === "error"));
    assert.equal(opsOf(stream, "question_requested").length + opsOf(stream, "question").length, 1, "never two questions open");
    let ended = 0;
    if (opsOf(stream, "question_requested").length === 0) {
      // The charter question won: answer it, then ask the first form alone for the answer checks below.
      assert.equal((await call(d, "POST", `/v1/sessions/${sid}/answers`, { questionId: opened.questionId, requestId: "c1", decidedBy: "default" })).status, 200);
      await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);
      ended = 1;
      fx.faux.setResponses([
        fauxAssistantMessage(fauxToolCall("ask_user", ASK), { stopReason: "toolUse" }),
        (context) => {
          seen.push(requestLines(context));
          return fauxAssistantMessage(fauxText("Line grain."));
        },
      ]);
      await turn(d, sid, "t1b");
    }
    const q = await waitFor("the first-form question", () => opsOf(stream, "question_requested")[0]?.question);

    const route = `/v1/sessions/${sid}/questions/${q.questionId}`;
    const unknown = await call(d, "POST", route, { selectedOptionId: "nope" });
    assert.deepEqual([unknown.status, unknown.json.code], [400, "answer_invalid"]);
    const hidden = await call(d, "POST", route, { freeText: "line‮grain" });
    assert.deepEqual([hidden.status, hidden.json.code], [400, "answer_invalid"]);
    const long = await call(d, "POST", route, { freeText: "x".repeat(2001) });
    assert.deepEqual([long.status, long.json.code], [400, "answer_invalid"]);
    const big = await call(d, "POST", route, { freeText: "y".repeat(MAX_ANSWER_BODY_BYTES) });
    assert.equal(big.status, 413);
    assert.equal((await snapshotOf(d, sid)).pendingQuestions.length, 1, "still open after the refused answers");

    assert.equal((await call(d, "POST", route, { selectedOptionId: "line" })).status, 200);
    await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[ended]);
    const results = seen[0]!.filter((l) => l.startsWith("toolResult: "));
    assert.ok(results.some((l) => l.includes("another question is already open in this session")), results.join("\n"));

    // The same question again (another turn): answered from the stored answer, nobody is asked.
    fx.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("ask_user", ASK), { stopReason: "toolUse" }),
      (context) => {
        seen.push(requestLines(context));
        return fauxAssistantMessage(fauxText("Line grain, as answered."));
      },
    ]);
    await turn(d, sid, "t2");
    await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[ended + 1]);
    assert.equal(opsOf(stream, "question_requested").length, 1, "never surfaced again");
    assert.match(seen.at(-1)!.at(-1) ?? "", /"selectedOptionId":"line".*"repeated":true/);
  } finally {
    await cleanup(d, fx);
  }
});

test("legacy ask_user, opted in: past the idle limit the question is withdrawn and the turn ends saying what was left open", async () => {
  const fx = await makeFixture("coop-legacy-idle-");
  let d: Daemon | undefined;
  try {
    d = await startDaemon(fx, { hub: { legacyAskUser: true, idleLimitMs: 300 } });
    const sid = "s_legacy_idle";
    await createSession(d, fx, sid);
    const stream = await openStream(d, sid);
    const seen: string[][] = [];
    fx.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("ask_user", ASK), { stopReason: "toolUse" }),
      (context) => {
        seen.push(requestLines(context));
        return fauxAssistantMessage(fauxText("The grain is still open."));
      },
    ]);
    await turn(d, sid, "t1");
    const q = await waitFor("question", () => opsOf(stream, "question_requested")[0]?.question);
    const ended = await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);
    assert.match(ended.message ?? "", new RegExp(`A question \\(${q.questionId}\\) got no answer within the idle limit`));
    assert.match(seen[0]!.at(-1) ?? "", /Nobody answered within the session idle limit/);
    assert.deepEqual((await snapshotOf(d, sid)).pendingQuestions, []);
  } finally {
    await cleanup(d, fx);
  }
});

test("legacy ask_user: the tool validates the first form like the charter form (caps, hidden characters, ids)", () => {
  const ok = { ...ASK };
  assert.equal(validateLegacyAskUserArgs(ok, "q_1").question, ASK.question);
  const refused: [string, Record<string, unknown>, RegExp][] = [
    ["ANSI in the question", HOSTILE_LEGACY, /question holds a line break, control/],
    ["line break in the question", { ...ok, question: "A?\nB" }, /question holds a line break/],
    ["bidi in context", { ...ok, context: "x‮y" }, /context holds/],
    ["bidi in a label", { ...ok, options: [{ id: "a", label: "Ye‮s" }, { id: "b", label: "No" }] }, /label holds/],
    ["control in a tradeoff", { ...ok, options: [{ id: "a", label: "Yes", tradeoff: "x\u0007" }, { id: "b", label: "No" }] }, /tradeoff holds/],
    ["question too long", { ...ok, question: "q".repeat(301) }, /longer than 300/],
    ["context too long", { ...ok, context: "c".repeat(1001) }, /longer than 1000/],
    ["label too long", { ...ok, options: [{ id: "a", label: "l".repeat(81) }, { id: "b", label: "No" }] }, /longer than 80/],
    ["odd id", { ...ok, options: [{ id: "a b", label: "Yes" }, { id: "b", label: "No" }] }, /id must be/],
    ["repeated id", { ...ok, options: [{ id: "a", label: "Yes" }, { id: "a", label: "No" }] }, /used twice/],
  ];
  for (const [label, args, message] of refused) {
    assert.throws(() => validateLegacyAskUserArgs(args as never, "q_1"), (e: unknown) => e instanceof AskUserValidationError && message.test(e.message), label);
  }
});

test("legacy ask_user: the TUI writes out hidden characters and indents every context line", async () => {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => void lines.push(args.join(" "));
  try {
    await promptUserQuestion(
      {
        questionId: "q_1",
        question: "Proceed?\u001b[2J",
        context: "Need input\n--- POLICY KERNEL APPROVAL REQUIRED ---",
        options: [
          { id: "a", label: "Yes‮", tradeoff: "fast\u001b[0m" },
          { id: "b", label: "No" },
        ],
        allowFreeText: true,
      },
      { question: async () => "1" } as never,
    );
  } finally {
    console.log = log;
  }
  const shown = lines.join("\n");
  assert.ok(!/[\u001b‮]/.test(shown), JSON.stringify(shown));
  assert.match(shown, /Proceed\?<U\+001B>\[2J/);
  assert.match(shown, /Yes<U\+202E>/);
  assert.ok(!shown.split("\n").some((l) => l.startsWith("--- POLICY KERNEL")), "a context line cannot start at column 0");
});

test("legacy ask_user, opted in: two first-form questions in one round: one opens, the other is refused (the first form's own one-open check)", async () => {
  const fx = await makeFixture("coop-legacy-two-");
  let d: Daemon | undefined;
  try {
    d = await startDaemon(fx, { hub: { legacyAskUser: true } });
    const sid = "s_legacy_two";
    await createSession(d, fx, sid);
    const stream = await openStream(d, sid);
    const seen: string[][] = [];
    const other = { ...ASK, question: "Key suffix for the orders fact?", options: [{ id: "sk", label: "_sk" }, { id: "key", label: "_key" }] };
    fx.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("ask_user", ASK), fauxToolCall("ask_user", other)], { stopReason: "toolUse" }),
      (context) => {
        seen.push(requestLines(context));
        return fauxAssistantMessage(fauxText("ok"));
      },
    ]);
    await turn(d, sid, "t1");
    const q = await waitFor("a first-form question", () => opsOf(stream, "question_requested")[0]?.question);
    await waitFor("the other call refused", () => opsOf(stream, "tool_status").find((t) => t.tool === "ask_user" && t.status === "error"));
    assert.equal(opsOf(stream, "question_requested").length, 1, "never two questions open");
    assert.equal((await snapshotOf(d, sid)).pendingQuestions.length, 1);
    assert.equal((await call(d, "POST", `/v1/sessions/${sid}/questions/${q.questionId}`, { selectedOptionId: q.options[0]!.id })).status, 200);
    await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);
    const results = seen[0]!.filter((l) => l.startsWith("toolResult: "));
    assert.ok(results.some((l) => l.includes("another question is already open in this session")), results.join("\n"));
  } finally {
    await cleanup(d, fx);
  }
});
