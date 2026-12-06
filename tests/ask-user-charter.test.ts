/**
 * `ask_user`, charter form (slice 1d): strict validation of everything a person is shown, the answer
 * returned as data, `{ unavailable: true }` when nobody can be asked, and the first form unchanged.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";

import { resolveScope } from "../packages/config/src/index.ts";
import type { ExecutionEnv } from "../packages/policy/src/types.ts";
import { ASK_KINDS as CHARTER_ASK_KINDS } from "../packages/runtime/src/charter.ts";
import {
  ASK_KINDS,
  ASK_LIMITS,
  ASK_USER_DESCRIPTION,
  AskUserValidationError,
  createAskUserTool,
  validateAskUserCharterArgs,
  type AskQuestion,
  type ToolExecContext,
} from "../packages/tools-coop/src/index.ts";
import { call, cleanup, createSession, makeFixture, openStream, opsOf, startDaemon, waitFor, type Daemon } from "./daemon-helpers.ts";

const scope = resolveScope({
  repoRoot: "/tmp/acme-repo",
  clientBaseDir: "/tmp/coop-clients",
  project: { schema_version: 1, client_id: "acme", repositories: [] },
});
const env: ExecutionEnv = {
  readFile: async () => "",
  writeFile: async () => {},
  exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
};
const ctx = (extra: Partial<ToolExecContext> = {}): ToolExecContext => ({ scope, env, cwd: "/tmp/acme-repo", ...extra });

const CHARTER_ASK = {
  kind: "decision",
  question: "Deploy the orders view to Acme-Prod or Acme-Dev first?",
  options: [
    { id: "dev", label: "Dev first", detail: "Safe; one more day before prod." },
    { id: "prod", label: "Prod now", detail: "Needs a separate go-ahead outside this session.", recommended: true },
  ],
};

test("ask_user charter form: a valid call reaches the person with the recommended option first; the answer comes back as data", async () => {
  const tool = createAskUserTool();
  assert.equal(tool.description, ASK_USER_DESCRIPTION);
  assert.match(ASK_USER_DESCRIPTION, /'conflict'.*'ambiguity'.*'decision'/s);
  assert.match(ASK_USER_DESCRIPTION, /Never for permission/);
  let asked: AskQuestion | undefined;
  const result = await tool.execute(CHARTER_ASK as never, ctx({
    askPerson: async (q) => {
      asked = q;
      return { optionIds: ["dev"], decidedBy: "person" };
    },
    requestUserDecision: async () => assert.fail("the charter form never uses the first form's handler"),
  }));
  assert.deepEqual(result, { optionIds: ["dev"], decidedBy: "person" });
  assert.deepEqual(asked, {
    kind: "decision",
    question: CHARTER_ASK.question,
    options: [
      { id: "prod", label: "Prod now", detail: "Needs a separate go-ahead outside this session.", recommended: true },
      { id: "dev", label: "Dev first", detail: "Safe; one more day before prod." },
    ],
    allowFreeText: false,
    multi: false,
  });
  assert.deepEqual([...ASK_KINDS], [...CHARTER_ASK_KINDS], "the tool and the charter name the same kinds");
});

test("ask_user charter form: with nobody to ask it answers { unavailable: true } at once and never blocks", async () => {
  const result = await createAskUserTool().execute(CHARTER_ASK as never, ctx());
  assert.equal((result as { unavailable?: boolean }).unavailable, true);
  assert.match((result as { message: string }).message, /Do not wait or ask again.*final report/);
});

test("ask_user charter form: strict validation (kind required, caps, exactly one recommended, no hidden characters)", () => {
  const ok = (patch: Record<string, unknown>) => ({ ...CHARTER_ASK, ...patch });
  const opt = (id: string, extra: Record<string, unknown> = {}) => ({ id, label: `Option ${id}`, ...extra });
  const refused: [string, unknown, RegExp][] = [
    ["kind missing", { question: "Which?", options: [opt("a", { recommended: true }), opt("b")] }, /kind is required/],
    ["kind unknown", ok({ kind: "permission" }), /kind must be one of conflict, ambiguity, decision/],
    ["no options", ok({ options: [] }), /1-4 options/],
    ["five options", ok({ options: [opt("a", { recommended: true }), opt("b"), opt("c"), opt("d"), opt("e")] }), /1-4 options/],
    ["none recommended", ok({ options: [opt("a"), opt("b")] }), /exactly one option must be recommended/],
    ["two recommended", ok({ options: [opt("a", { recommended: true }), opt("b", { recommended: true })] }), /exactly one/],
    ["duplicate id", ok({ options: [opt("a", { recommended: true }), { id: "a", label: "Other" }] }), /used twice/],
    ["bad id", ok({ options: [opt("a b", { recommended: true }), opt("c")] }), /id must be 1-32/],
    ["same label", ok({ options: [opt("a", { recommended: true }), { id: "b", label: "option  A" }] }), /repeats another option's label/],
    ["lone option, no free text", ok({ options: [opt("a", { recommended: true })] }), /single option needs allowFreeText/],
    ["question too long", ok({ question: "x".repeat(ASK_LIMITS.question + 1) }), /longer than 300/],
    ["empty question", ok({ question: "   " }), /must not be empty/],
    ["question line break", ok({ question: "Which one?\nReally?" }), /line break, control/],
    ["bidi in question", ok({ question: "Deploy ‮odd‬?" }), /direction character/],
    ["zero-width in label", ok({ options: [opt("a", { recommended: true, label: "Dev​" }), opt("b")] }), /label holds/],
    ["NBSP in label", ok({ options: [opt("a", { recommended: true, label: "Dev first" }), opt("b")] }), /label holds/],
    ["Hangul filler", ok({ options: [opt("a", { recommended: true, label: "ㅤ" }), opt("b")] }), /label holds/],
    ["control in context", ok({ context: "line one\u0007" }), /context holds/],
    ["bidi in detail", ok({ options: [opt("a", { recommended: true, detail: "ok⁦x" }), opt("b")] }), /detail holds/],
    ["detail too long", ok({ options: [opt("a", { recommended: true, detail: "d".repeat(ASK_LIMITS.detail + 1) }), opt("b")] }), /longer than 300/],
    ["context too long", ok({ context: "c".repeat(ASK_LIMITS.context + 1) }), /longer than 1000/],
    ["label too long", ok({ options: [opt("a", { recommended: true, label: "l".repeat(ASK_LIMITS.label + 1) }), opt("b")] }), /longer than 80/],
    ["first form's tradeoff", ok({ options: [opt("a", { recommended: true, tradeoff: "x" }), opt("b")] }), /detail, not tradeoff/],
    ["first form's recommendedOptionId", ok({ recommendedOptionId: "dev" }), /recommended: true, not recommendedOptionId/],
    ["multi not boolean", ok({ multi: "yes" }), /multi must be true or false/],
    ["not an object", "Which?", /must be an object/],
  ];
  for (const [label, args, message] of refused) {
    assert.throws(() => validateAskUserCharterArgs(args), (e: unknown) => e instanceof AskUserValidationError && message.test(e.message), label);
  }
  // Allowed: a line feed in context and detail, a lone option with free text, multi-select.
  const q = validateAskUserCharterArgs(ok({
    context: "Two standards disagree:\nA says X; B says Y.",
    multi: true,
    options: [opt("a", { recommended: true, detail: "First line.\nSecond line." }), opt("b")],
  }));
  assert.equal(q.multi, true);
  assert.equal(q.context, "Two standards disagree:\nA says X; B says Y.");
  assert.doesNotThrow(() => validateAskUserCharterArgs(ok({ allowFreeText: true, options: [opt("a", { recommended: true })] })));
});

test("ask_user charter form: an invalid call is refused before anyone is asked", async () => {
  let asked = 0;
  await assert.rejects(
    () => createAskUserTool().execute({ ...CHARTER_ASK, kind: undefined } as never, ctx({ askPerson: async () => (asked++, { decidedBy: "person" }) })),
    /kind is required/,
  );
  assert.equal(asked, 0);
});

test("ask_user first form (no kind, with context) keeps its old behaviour through requestUserDecision", async () => {
  const reply = await createAskUserTool().execute(
    { question: "Which grain?", context: "Header and line rows.", options: [{ id: "line", label: "Line" }, { id: "header", label: "Header" }] },
    ctx({
      askPerson: async () => assert.fail("the first form never uses askPerson"),
      requestUserDecision: async (req) => ({ questionId: req.questionId, selectedOptionId: "line", answeredAt: "2026-12-06T00:00:00Z" }),
    }),
  );
  assert.equal((reply as { selectedOptionId?: string }).selectedOptionId, "line");
});

test("ask_user through the durable harness: the charter description and schema reach the model; unattended gets unavailable as data", async () => {
  const fx = await makeFixture("coop-ask-charter-");
  let d: Daemon | undefined;
  try {
    d = await startDaemon(fx);
    await createSession(d, fx, "s_ask_unattended");
    const seen: string[] = [];
    fx.faux.setResponses([
      (context) => {
        seen.push(JSON.stringify(context.messages.filter((m) => (m.role as string) === "system")));
        return fauxAssistantMessage(fauxToolCall("ask_user", CHARTER_ASK), { stopReason: "toolUse" });
      },
      (context) => {
        const last = context.messages.at(-1) as { role: string; content: { text?: string }[] };
        seen.push(`${last.role}: ${last.content.map((c) => c.text ?? "").join("")}`);
        return fauxAssistantMessage(fauxText("Open question: deploy order. Continuing with the rest."));
      },
    ]);
    // No stream is attached: nobody is there to answer.
    assert.equal((await call(d, "POST", "/v1/sessions/s_ask_unattended/turns", { requestId: "t1", text: "Ship the view" })).status, 200);
    await waitFor("second request", () => seen.length === 2 || undefined);
    const stream = await openStream(d, "s_ask_unattended");
    assert.ok(seen[0]!.includes("Never for permission"), "the tool's charter description is offered to the model");
    assert.ok(seen[0]!.includes("Required: conflict, ambiguity or decision."), "the schema describes kind");
    assert.match(seen[1]!, /^toolResult: \{"unavailable":true,"message":"Nobody is attached to this session/);
    assert.equal(opsOf(stream, "question_requested").length, 0, "nothing was surfaced as a first-form question");
  } finally {
    await cleanup(d, fx);
  }
});
