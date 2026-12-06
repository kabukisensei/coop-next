/**
 * Fix round 1, finding 2: secrets in questions and answers. A free-text answer that looks like it holds
 * a secret is refused (422 `answer_secret_content`, the kind of secret only) and is never stored, cached
 * by requestId, broadcast or given to the model. A question whose text, context, option label or detail
 * holds one fails the tool call before any question frame. The attachment scan's linear-time rules.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";

import { questionSecret } from "../packages/daemon/src/index.ts";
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

// Fakes built from parts, so no scanner of this public repository mistakes them for real ones.
const join = (...parts: string[]) => parts.join("");
const PASSWORD = join("NotA", "RealPassw0rd", "!x");
const CONNECTION = join("Server=tcp:acme-dev.database.windows.net,1433;Database=dw;User ID=etl;", "Password=", PASSWORD, ";");
const SK_KEY = join("sk-", "proj-", "FAKEfake0000FAKEfake0000");

const answers = (sid: string) => `/v1/sessions/${sid}/answers`;

/** Every frame a stream saw, as one string: nothing may carry the secret. */
const allFrames = (stream: { frames: unknown[] }) => JSON.stringify(stream.frames);

test("secrets: a free-text answer holding a pasted connection string or sk- key is refused (422, label only), never stored, cached or sent", async () => {
  const fx = await makeFixture("coop-q-secret-answer-");
  let d: Daemon | undefined;
  try {
    d = await startDaemon(fx);
    const sid = "s_q_secret_answer";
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

    for (const [secret, label] of [
      [CONNECTION, /a connection string with a password/],
      [`Use this key: ${SK_KEY}`, /an API secret key/],
    ] as const) {
      const res = await call(d, "POST", answers(sid), { questionId: q.questionId, requestId: "a1", text: `Dev first.\n${secret}` });
      assert.deepEqual([res.status, res.json.code], [422, "answer_secret_content"], JSON.stringify(res.json));
      assert.match(res.json.error, label);
      assert.ok(!JSON.stringify(res.json).includes(PASSWORD) && !JSON.stringify(res.json).includes(SK_KEY), "the reply never echoes the secret");
    }
    // Not taken: the question is still open, nothing was broadcast, and the requestId was not cached.
    assert.equal((await snapshotOf(d, sid)).questions?.length, 1);
    assert.equal(opsOf(stream, "question_answered").length, 0);
    const clean = await call(d, "POST", answers(sid), { questionId: q.questionId, requestId: "a1", text: "Dev first; the password is in the vault." });
    assert.deepEqual([clean.status, clean.json.duplicate], [200, false]);
    await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);
    const frames = allFrames(stream as never);
    assert.ok(!frames.includes(PASSWORD) && !frames.includes(SK_KEY), "no frame carries the secret");
    assert.ok(!seen.flat().some((l) => l.includes(PASSWORD) || l.includes(SK_KEY)), "the model never got the secret");
  } finally {
    await cleanup(d, fx);
  }
});

test("secrets: a first-form (legacy, opted-in) free-text answer holding a secret is refused the same way", async () => {
  const fx = await makeFixture("coop-q-secret-legacy-");
  let d: Daemon | undefined;
  try {
    d = await startDaemon(fx, { hub: { legacyAskUser: true } });
    const sid = "s_q_secret_legacy";
    await createSession(d, fx, sid);
    const stream = await openStream(d, sid);
    fx.faux.setResponses([fauxAssistantMessage(fauxToolCall("ask_user", ASK), { stopReason: "toolUse" }), fauxAssistantMessage(fauxText("ok"))]);
    assert.equal((await call(d, "POST", `/v1/sessions/${sid}/turns`, { requestId: "t1", text: "Model it" })).status, 200);
    const q = await waitFor("question", () => opsOf(stream, "question_requested")[0]?.question);
    const res = await call(d, "POST", `/v1/sessions/${sid}/questions/${q.questionId}`, { freeText: CONNECTION });
    assert.deepEqual([res.status, res.json.code], [422, "answer_secret_content"]);
    assert.ok(!JSON.stringify(res.json).includes(PASSWORD));
    assert.equal((await snapshotOf(d, sid)).pendingQuestions.length, 1);
    assert.equal((await call(d, "POST", `/v1/sessions/${sid}/questions/${q.questionId}`, { selectedOptionId: "line" })).status, 200);
    await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);
  } finally {
    await cleanup(d, fx);
  }
});

test("secrets: a question whose context, detail, label or text holds a secret fails the call before any question frame", async () => {
  const fx = await makeFixture("coop-q-secret-question-");
  let d: Daemon | undefined;
  try {
    d = await startDaemon(fx);
    const sid = "s_q_secret_question";
    await createSession(d, fx, sid);
    const stream = await openStream(d, sid);
    const seen: string[][] = [];
    const leaky = [
      { ...CHARTER_ASK, context: `Found in appsettings.json: ${CONNECTION}` },
      { ...CHARTER_ASK, options: [{ ...CHARTER_ASK.options[0]!, detail: `Uses ${SK_KEY}` }, CHARTER_ASK.options[1]!] },
    ];
    fx.faux.setResponses([
      fauxAssistantMessage(leaky.map((args) => fauxToolCall("ask_user", args)), { stopReason: "toolUse" }),
      (context) => {
        seen.push(requestLines(context));
        return fauxAssistantMessage(fauxText("I will not show the key."));
      },
    ]);
    assert.equal((await call(d, "POST", `/v1/sessions/${sid}/turns`, { requestId: "t1", text: "Ship it" })).status, 200);
    await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);
    assert.equal(opsOf(stream, "question").length, 0, "no question frame");
    assert.deepEqual((await snapshotOf(d, sid)).questions, []);
    const results = seen[0]!.filter((l) => l.startsWith("toolResult: "));
    assert.equal(results.length, 2);
    assert.match(results[0]!, /context looks like it holds a connection string with a password/);
    assert.match(results[1]!, /the detail of option "dev" looks like it holds an API secret key/);
    for (const r of results) assert.ok(!r.includes(PASSWORD) && !r.includes(SK_KEY), r);
  } finally {
    await cleanup(d, fx);
  }
});

test("secrets: questionSecret names the field and kind for every model-authored field, and passes ordinary text", () => {
  const base = { question: "Which grain for the orders fact?", context: "Header and line rows.", options: [{ label: "Line", detail: "One row per line." }, { label: "Header" }] };
  assert.equal(questionSecret(base), undefined);
  assert.equal(questionSecret({ ...base, context: "The connection string names Server=db;Database=dw without a password." }), undefined);
  assert.deepEqual(questionSecret({ ...base, question: `Rotate ${SK_KEY}?` }), { field: "question", label: "an API secret key (sk-...)" });
  assert.equal(questionSecret({ ...base, options: [{ id: "line", label: SK_KEY }, { label: "Header" }] })?.field, 'the label of option "line"');
  assert.equal(questionSecret({ ...base, options: [{ label: "Line" }, { label: "Header", tradeoff: CONNECTION }] })?.field, "the tradeoff of options[1]");
});

// Fix round 2, finding 3: an option's id is model text too (sent in question frames, snapshots and
// answer deltas), and an id may hold a whole key. Built from parts, like the fakes above.
const AWS_KEY = join("AKIA", "FAKE0000", "FAKE0000");

test("secrets: questionSecret scans every option id first, and never echoes an id that holds a secret", () => {
  const base = { question: "Which key do we rotate first?", options: [{ id: "a", label: "Key A", recommended: true }, { id: "b", label: "Key B" }] };
  assert.equal(questionSecret(base), undefined);
  const aws = questionSecret({ ...base, options: [{ id: AWS_KEY, label: "Use key A" }, { id: "b", label: "Key B" }] });
  assert.deepEqual(aws, { field: "the id of options[0]", label: "an AWS access key" });
  const sk = questionSecret({ ...base, options: [{ id: "a", label: "Key A" }, { id: SK_KEY, label: "Key B", detail: "Ordinary detail." }] });
  assert.deepEqual(sk, { field: "the id of options[1]", label: "an API secret key (sk-...)" });
  // A leaky label next to a leaky id: the id is found first, so the message never names it.
  const both = questionSecret({ ...base, options: [{ id: AWS_KEY, label: `Use ${SK_KEY}` }, { id: "b", label: "Key B" }] });
  assert.equal(both?.field, "the id of options[0]");
  for (const found of [aws, sk, both]) assert.ok(!found!.field.includes(AWS_KEY) && !found!.field.includes(SK_KEY), found!.field);
});

test("secrets: an ask_user call whose option id holds a key fails before any question frame; the key is never sent", async () => {
  const fx = await makeFixture("coop-q-secret-id-");
  let d: Daemon | undefined;
  try {
    d = await startDaemon(fx);
    const sid = "s_q_secret_id";
    await createSession(d, fx, sid);
    const stream = await openStream(d, sid);
    const seen: string[][] = [];
    fx.faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall("ask_user", { ...CHARTER_ASK, options: [{ id: AWS_KEY, label: "Use key A", recommended: true }, { id: "other", label: "Use key B" }] }),
        { stopReason: "toolUse" },
      ),
      (context) => {
        seen.push(requestLines(context));
        return fauxAssistantMessage(fauxText("I will name the keys by where they are kept."));
      },
    ]);
    assert.equal((await call(d, "POST", `/v1/sessions/${sid}/turns`, { requestId: "t1", text: "Rotate the keys" })).status, 200);
    await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);
    assert.equal(opsOf(stream, "question").length, 0, "no question frame");
    assert.deepEqual((await snapshotOf(d, sid)).questions, []);
    const results = seen[0]!.filter((l) => l.startsWith("toolResult: "));
    assert.equal(results.length, 1);
    assert.match(results[0]!, /the id of options\[0\] looks like it holds an AWS access key/);
    assert.ok(!results[0]!.includes(AWS_KEY), results[0]!);
    assert.ok(!allFrames(stream).includes(AWS_KEY), "no frame carries the key");
  } finally {
    await cleanup(d, fx);
  }
});
