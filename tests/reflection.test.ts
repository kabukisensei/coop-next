/**
 * Learning from corrections: the reflector model proposes changes to the client's modeling rules and
 * memory, the checks keep only those resting on the person's own words, and a person's approval
 * applies one. Names and rules are made up.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { namesIgnoreCase } from "../packages/policy/src/guarded-env.ts";

import {
  decideLearning,
  LearningConflictError,
  listPendingLearnings,
  parseReflection,
  queueProposedLearnings,
  reflectSession,
  renderReflectionPrompt,
  validateProposals,
  type ReflectionTurn,
} from "../packages/runtime/src/reflection.ts";
import { call, cleanup, createSession, makeFixture, openStream, opsOf, startDaemon, waitFor, type Daemon } from "./daemon-helpers.ts";

const TURNS: ReflectionTurn[] = [
  { role: "user", text: "Build the vendor dimension." },
  { role: "assistant", text: "I named it gold.v_dim_vendor." },
  { role: "user", text: "No, our gold views always start with vw_, never v_. And the vendor key is company plus account." },
];
const RULES = "# Modeling rules\n\n- Gold views start with v_.\n- Read silver tables by two-part name.\n";

const base = { sessionId: "s1", turns: TURNS, rules: RULES, memory: "", now: "2026-12-14T00:00:00.000Z" };

test("reflection: proposals that rest on the person's words pass; the rest are dropped with a reason", () => {
  const { learnings, rejected } = validateProposals(
    [
      { target: "modeling-rules", action: "replace", replaces: "- Gold views start with v_.", text: "Gold views start with vw_, never v_.", evidence: "our gold views always start with vw_, never v_", rationale: "The person corrected the prefix." },
      { target: "modeling-rules", action: "add", text: "A vendor key is company plus vendor account.", evidence: "the vendor key is company plus account" },
      { target: "memory", action: "add", text: "The person prefers short answers.", evidence: "keep it short" },
      { target: "modeling-rules", action: "add", text: "Use workspace 00000000-0000-0000-0000-000000000000.", evidence: "Build the vendor dimension" },
      { target: "modeling-rules", action: "add", text: "Read silver tables by two-part name.", evidence: "Build the vendor dimension" },
      { target: "modeling-rules", action: "remove", replaces: "- Silver is read by three-part name.", evidence: "Build the vendor dimension" },
      { target: "modeling-rules", action: "add", text: "line one\nline two", evidence: "Build the vendor dimension" },
      { target: "readme", action: "add", text: "x", evidence: "Build the vendor dimension" },
    ],
    base,
  );
  assert.deepEqual(learnings.map((l) => [l.action, l.targetFile, l.proposedAddition, l.source]), [
    ["replace", ".coop/modeling-rules.md", "- Gold views start with vw_, never v_.", "model"],
    ["add", ".coop/modeling-rules.md", "- A vendor key is company plus vendor account.", "model"],
  ]);
  assert.equal(learnings[0]!.diff, "--- .coop/modeling-rules.md\n+++ .coop/modeling-rules.md\n-- Gold views start with v_.\n+- Gold views start with vw_, never v_.");
  assert.deepEqual(rejected.map((r) => [r.index, r.reason]), [
    [2, "evidence is not the person's own words from this session"],
    [3, "holds something shaped like a credential or an ID"],
    [4, "the file already says this"],
    [5, "replaces is not a line in the file"],
    [6, "text must be one line"],
    [7, "target must be modeling-rules or memory"],
  ]);
});

test("reflection: the answer is read fenced or bare; the prompt carries both files and the newest messages", () => {
  assert.equal(parseReflection('Here you go:\n```json\n{"proposals":[{"target":"memory"}]}\n```').length, 1);
  assert.equal(parseReflection('{"proposals":[]} ').length, 0);
  assert.throws(() => parseReflection("Nothing to add."), /no JSON object/);
  const prompt = renderReflectionPrompt({ turns: TURNS, rules: RULES, memory: "" });
  assert.match(prompt.system, /copied exactly from one of their messages/);
  assert.match(prompt.user, /## \.coop\/modeling-rules\.md \(current\)\n# Modeling rules[\s\S]*## memory\.md \(current\)\n\(empty\)[\s\S]*\[person\] No, our gold views/);
  const long = renderReflectionPrompt({ turns: Array.from({ length: 2000 }, (_, i) => ({ role: "user" as const, text: `message ${i} ${"x".repeat(50)}` })), rules: "", memory: "" });
  assert.match(long.user, /earlier messages left out/);
  assert.match(long.user, /message 1999 /);
});

test("reflection: with no model, or a model that fails or answers badly, the cue-word heuristic runs", async () => {
  const none = await reflectSession({ ...base });
  assert.equal(none.source, "heuristic");
  assert.equal(none.fallbackReason, "no reflector model");
  assert.deepEqual(none.learnings.map((l) => l.evidence), [TURNS[2]!.text]);
  const failed = await reflectSession({ ...base, complete: async () => { throw new Error("signed out"); } });
  assert.equal(failed.fallbackReason, "reflector model call failed");
  const garbled = await reflectSession({ ...base, complete: async () => "I think the prefix should change." });
  assert.equal(garbled.source, "heuristic");
  const model = await reflectSession({ ...base, complete: async () => '{"proposals":[{"target":"modeling-rules","text":"Gold views start with vw_.","evidence":"always start with vw_"}]}' });
  assert.equal(model.source, "model");
  assert.equal(model.learnings.length, 1);
  assert.deepEqual(await reflectSession({ ...base, turns: [] , complete: async () => { throw new Error("not called"); } }), { learnings: [], rejected: [], source: "model" });
});

test("decisions: approved changes the file (keeping its line endings), rejected writes nothing, a changed line is a conflict", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "coop-learn-"));
  try {
    const files = { proposedLearningsPath: path.join(tmp, "client", "proposed-learnings.jsonl"), repoDir: path.join(tmp, "repo", ".coop"), clientDir: path.join(tmp, "client") };
    await fs.mkdir(files.repoDir, { recursive: true });
    const rulesFile = path.join(files.repoDir, "modeling-rules.md");
    await fs.writeFile(rulesFile, RULES.replace(/\n/g, "\r\n"), "utf8");
    const { learnings } = validateProposals(
      [
        { target: "modeling-rules", action: "replace", replaces: "Gold views start with v_.", text: "Gold views start with vw_.", evidence: "always start with vw_" },
        { target: "modeling-rules", action: "remove", replaces: "- Read silver tables by two-part name.", evidence: "always start with vw_" },
        { target: "memory", action: "add", text: "Vendor keys combine company and account.", evidence: "the vendor key is company plus account" },
        { target: "modeling-rules", action: "add", text: "Facts carry a date key.", evidence: "Build the vendor dimension" },
      ],
      { ...base, rules: RULES },
    );
    assert.equal(learnings.length, 4);
    await queueProposedLearnings(files.proposedLearningsPath, learnings);
    const [replace, remove, memory, rejectMe] = learnings;

    await decideLearning(files, replace!.id, "approved", "2026-12-14T01:00:00.000Z");
    assert.equal(await fs.readFile(rulesFile, "utf8"), "# Modeling rules\r\n\r\n- Gold views start with vw_.\r\n- Read silver tables by two-part name.\r\n");
    await decideLearning(files, remove!.id, "approved");
    assert.equal(await fs.readFile(rulesFile, "utf8"), "# Modeling rules\r\n\r\n- Gold views start with vw_.\r\n");
    const added = await decideLearning(files, memory!.id, "approved");
    assert.equal(added.file, path.join(files.clientDir, "memory.md"));
    assert.equal(await fs.readFile(added.file!, "utf8"), "# Approved client memory\n\n- Vendor keys combine company and account.\n");
    await decideLearning(files, rejectMe!.id, "rejected");
    assert.equal(await fs.readFile(rulesFile, "utf8"), "# Modeling rules\r\n\r\n- Gold views start with vw_.\r\n", "a rejection writes no rules file");
    assert.deepEqual(await listPendingLearnings(files.proposedLearningsPath), []);
    await assert.rejects(decideLearning(files, replace!.id, "approved"), LearningConflictError);
    await assert.rejects(decideLearning(files, "learn_nope", "approved"), /No proposed learning/);

    // The line changed after the proposal: refused, and the learning stays pending.
    const stale = validateProposals([{ target: "modeling-rules", action: "replace", replaces: "Gold views start with vw_.", text: "Gold views start with vw_ in every workspace.", evidence: "always start with vw_" }], { ...base, rules: "- Gold views start with vw_." }).learnings;
    await queueProposedLearnings(files.proposedLearningsPath, stale);
    await fs.writeFile(rulesFile, "# Modeling rules\n\n- Gold views start with gv_.\n", "utf8");
    await assert.rejects(decideLearning(files, stale[0]!.id, "approved"), /no longer has the line/);
    assert.equal((await listPendingLearnings(files.proposedLearningsPath)).length, 1);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("daemon: reflect runs the session's model as the reflector, queues what passes, and a person's decision applies it", async () => {
  const fx = await makeFixture("coop-reflect-", 4000);
  let d: Daemon | undefined;
  try {
    d = await startDaemon(fx);
    await createSession(d, fx, "s_reflect");
    const stream = await openStream(d, "s_reflect");
    const rulesFile = path.join(fx.repoRoot, ".coop", "modeling-rules.md");
    await fs.writeFile(rulesFile, "# Modeling rules\n\n- Gold views start with v_.\n", "utf8");
    const reflectorPrompts: string[] = [];
    fx.faux.setResponses([
      fauxAssistantMessage(fauxText("Named it gold.v_dim_vendor.")),
      (context) => {
        // The faux provider hands the system prompt over as the first message.
        reflectorPrompts.push(context.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n"));
        return fauxAssistantMessage(fauxText(JSON.stringify({
          proposals: [
            { target: "modeling-rules", action: "replace", replaces: "- Gold views start with v_.", text: "Gold views start with vw_.", evidence: "gold views start with vw_", rationale: "Corrected in this session." },
            { target: "modeling-rules", action: "add", text: "Everything is a view.", evidence: "I never said this" },
          ],
        })));
      },
    ]);
    assert.equal((await call(d, "POST", "/v1/sessions/s_reflect/turns", { requestId: "t1", text: "Actually, gold views start with vw_ here." })).status, 200);
    await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);

    const reflected = await call(d, "POST", "/v1/sessions/s_reflect/reflect", {});
    assert.equal(reflected.status, 200, JSON.stringify(reflected.json));
    assert.equal(reflected.json.source, "model");
    assert.equal(reflected.json.rejected, 1);
    assert.deepEqual(reflected.json.proposals.map((p: any) => [p.action, p.targetFile, p.status]), [["replace", ".coop/modeling-rules.md", "pending"]]);
    assert.match(reflectorPrompts[0]!, /propose changes to two files[\s\S]*\[person\] Actually, gold views start with vw_ here\.\n\[agent\] Named it gold\.v_dim_vendor\./);
    assert.equal(await fs.readFile(rulesFile, "utf8"), "# Modeling rules\n\n- Gold views start with v_.\n", "reflection writes no rules file");

    const pending = await call(d, "GET", "/v1/sessions/s_reflect/learnings");
    assert.equal(pending.json.learnings.length, 1);
    const id = pending.json.learnings[0].id;
    assert.equal((await call(d, "POST", `/v1/sessions/s_reflect/learnings/${id}`, { decision: "maybe" })).status, 400);
    const approved = await call(d, "POST", `/v1/sessions/s_reflect/learnings/${id}`, { decision: "approved" });
    assert.equal(approved.status, 200, JSON.stringify(approved.json));
    assert.equal(approved.json.learning.status, "approved");
    assert.equal(await fs.readFile(rulesFile, "utf8"), "# Modeling rules\n\n- Gold views start with vw_.\n");
    assert.equal((await call(d, "POST", `/v1/sessions/s_reflect/learnings/${id}`, { decision: "approved" })).status, 409);
    assert.equal((await call(d, "POST", "/v1/sessions/s_reflect/learnings/learn_nope", { decision: "rejected" })).status, 404);
  } finally {
    await cleanup(d, fx);
  }
});

test("decisions: an unreadable rules file is preserved and its learning stays pending", { skip: process.platform === "win32" }, async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "coop-unreadable-learning-"));
  try {
    const clientDir = path.join(tmp, "client");
    const files = { proposedLearningsPath: path.join(clientDir, "proposed-learnings.jsonl"), repoDir: path.join(tmp, ".coop"), clientDir };
    await fs.mkdir(files.repoDir, { mode: 0o777 });
    const file = path.join(files.repoDir, "modeling-rules.md");
    await fs.writeFile(file, RULES);
    const [learning] = validateProposals([{ target: "modeling-rules", text: "Vendor dimensions carry date keys.", evidence: "Build the vendor dimension" }], base).learnings;
    await queueProposedLearnings(files.proposedLearningsPath, [learning!]);
    await fs.chmod(file, 0o200);
    if (process.getuid?.() === 0) {
      // Root can bypass the mode bits. Inject the same OS error at either read entry point.
      const denied = Object.assign(new Error("permission denied"), { code: "EACCES" });
      const readFile = fs.readFile;
      const open = fs.open;
      t.mock.method(fs, "readFile", async (...args: Parameters<typeof readFile>) => {
        if (args[0] === file) throw denied;
        return readFile(...args);
      });
      t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
        if (args[0] === file) throw denied;
        return open(...args);
      });
    }
    await assert.rejects(decideLearning(files, learning!.id, "approved"), { code: "EACCES" });
    t.mock.restoreAll();
    await fs.chmod(file, 0o600);
    assert.equal(await fs.readFile(file, "utf8"), RULES);
    assert.equal((await listPendingLearnings(files.proposedLearningsPath)).length, 1);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("reflection and approval refuse linked learning files and a swapped repository root", { skip: process.platform === "win32" }, async () => {
  const fx = await makeFixture("coop-learn-link-", 4000);
  let d: Daemon | undefined;
  try {
    d = await startDaemon(fx);
    const session = "/v1/sessions/s_link";
    await createSession(d, fx, "s_link");
    const clientDir = path.join(fx.clientBaseDir, "acme");
    const queue = path.join(clientDir, "proposed-learnings.jsonl");
    const rules = path.join(fx.repoRoot, ".coop", "modeling-rules.md");
    const memory = path.join(clientDir, "memory.md");
    const outside = path.join(fx.tmp, "outside.md");
    const missing = path.join(fx.tmp, "absent.md");
    await fs.writeFile(outside, "Outside file sentinel");
    const evidence = "Build the vendor dimension";
    const complete = async () => {
      throw new Error("reflection must stop before calling the model");
    };
    const [rule, fact] = validateProposals([
      { target: "modeling-rules", text: "Vendor dimensions carry date keys.", evidence },
      { target: "memory", text: "Reviews happen on Mondays.", evidence },
    ], { ...base, sessionId: "s_link" }).learnings;

    fx.faux.setResponses([fauxAssistantMessage(fauxText("Ready.")), complete]);
    const stream = await openStream(d, "s_link");
    assert.equal((await call(d, "POST", session + "/turns", { requestId: "t1", text: evidence })).status, 200);
    await waitFor("turn ended", () => opsOf(stream, "turn_ended")[0]);
    stream.close();
    await queueProposedLearnings(queue, [rule!, fact!]);
    await fs.symlink(outside, rules);
    await fs.symlink(missing, memory);
    assert.equal((await call(d, "POST", session + "/reflect", {})).status, 409);
    assert.equal((await call(d, "POST", session + "/learnings/" + rule!.id, { decision: "approved" })).status, 409);
    assert.equal((await call(d, "POST", session + "/learnings/" + fact!.id, { decision: "approved" })).status, 409);
    assert.equal(await fs.readFile(outside, "utf8"), "Outside file sentinel");
    await assert.rejects(fs.lstat(missing), { code: "ENOENT" });

    await fs.unlink(rules);
    await fs.unlink(memory);
    const moved = path.join(fx.tmp, "moved-repo");
    await fs.rename(fx.repoRoot, moved);
    const replacement = path.join(fx.tmp, "other-repo");
    await fs.mkdir(path.join(replacement, ".coop"), { recursive: true });
    await fs.symlink(replacement, fx.repoRoot);
    assert.equal((await call(d, "POST", session + "/reflect", {})).status, 409);
    assert.equal((await call(d, "POST", session + "/learnings/" + rule!.id, { decision: "approved" })).status, 409);
    await assert.rejects(fs.lstat(path.join(replacement, ".coop", "modeling-rules.md")), { code: "ENOENT" });
  } finally {
    await cleanup(d, fx);
  }
});

test("decisions: an approved repo edit backs up the original bytes outside the repo", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "coop-learning-backup-"));
  try {
    const clientDir = path.join(root, "client");
    const repoDir = path.join(root, "repo", ".coop");
    const files = { proposedLearningsPath: path.join(clientDir, "proposed-learnings.jsonl"), repoDir, clientDir };
    await fs.mkdir(repoDir, { recursive: true });
    const original = Buffer.concat([Buffer.from(RULES), Buffer.from([0xff])]);
    await fs.writeFile(path.join(repoDir, "modeling-rules.md"), original);
    const { learnings } = validateProposals([{ target: "modeling-rules", text: "Vendor dimensions carry date keys.", evidence: "Build the vendor dimension" }], base);
    await queueProposedLearnings(files.proposedLearningsPath, learnings);
    await decideLearning(files, learnings[0]!.id, "approved");
    const backups = path.join(clientDir, "backups");
    const [stamp] = await fs.readdir(backups);
    assert.deepEqual(await fs.readFile(path.join(backups, stamp!, ".coop", "modeling-rules.md")), original);
    assert.deepEqual(await fs.readdir(repoDir), ["modeling-rules.md"]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("daemon: concurrent approvals across sessions retain both rules and apply an ID once", async () => {
  const fx = await makeFixture("coop-learning-race-", 4000);
  let d: Daemon | undefined;
  try {
    d = await startDaemon(fx);
    const a = "/v1/sessions/s_race_a";
    const b = "/v1/sessions/s_race_b";
    await createSession(d, fx, "s_race_a");
    await createSession(d, fx, "s_race_b");
    const files = path.join(fx.clientBaseDir, "acme");
    const { learnings } = validateProposals([
      { target: "modeling-rules", text: "Vendor dimensions carry date keys.", evidence: "Build the vendor dimension" },
      { target: "modeling-rules", text: "Vendor facts carry date keys.", evidence: "Build the vendor dimension" },
    ], { ...base, repoKey: await namesIgnoreCase(fx.repoRoot) ? fx.repoRoot.toLowerCase() : fx.repoRoot });
    const [first, second] = learnings;
    await queueProposedLearnings(path.join(files, "proposed-learnings.jsonl"), learnings);
    const approve = (session: string, id: string) => call(d!, "POST", session + "/learnings/" + id, { decision: "approved" });
    const responses = await Promise.all([approve(a, first!.id), approve(b, second!.id), approve(b, first!.id), approve(a, second!.id)]);
    assert.deepEqual(responses.map((r) => r.status).sort(), [200, 200, 409, 409]);
    const rules = await fs.readFile(path.join(fx.repoRoot, ".coop", "modeling-rules.md"), "utf8");
    for (const item of learnings) assert.equal(rules.split("\n").filter((line) => line === item.proposedAddition).length, 1);
    assert.deepEqual((await call(d, "GET", a + "/learnings")).json.learnings, []);
    assert.equal((await fs.readdir(files)).some((file) => file.endsWith(".tmp")), false);
  } finally {
    await cleanup(d, fx);
  }
});

test("heuristic: the cue fallback drops credentials, multiline and oversized turns, and duplicates", async () => {
  const safe = "Actually, our SQL facts always carry a date key.";
  const messages = [
    "Actually, use SQL password=synthetic-test-value.",
    "Actually, use SQL for facts.\nThis must not be written.",
    "Actually, use SQL " + "x".repeat(33_000),
    "No, gold SQL views start with v_.",
    safe,
    safe,
  ];
  const result = await reflectSession({
    ...base,
    turns: messages.map((text) => ({ role: "user", text })),
    rules: RULES + "- No, gold SQL views start with v_.\n",
  });
  assert.equal(result.source, "heuristic");
  assert.deepEqual(result.learnings.map((item) => item.proposedAddition), ["- " + safe]);
  assert.equal(result.rejected.length, 5);

  const many = await reflectSession({
    ...base,
    turns: Array.from({ length: 12 }, (_, i) => ({ role: "user", text: `Actually, our SQL dimension number ${i} needs a date key.` })),
  });
  assert.equal(many.learnings.length, 8);
});

test("reflection: filters credential and personal data shapes in every proposal field", () => {
  const shapes = [
    ["gh", "p_", "a".repeat(36)].join(""),
    ["sk", "-proj-", "a".repeat(32)].join(""),
    "abc8Q~" + "a".repeat(31),
    "?sig=" + "a".repeat(20),
    ["AI", "za", "a".repeat(35)].join(""),
    ["xox", "b-", "a".repeat(12)].join(""),
    "engineer@example.invalid",
    '"password": "synthetic-value"',
    "0".repeat(32),
    "ｐａｓｓｗｏｒｄ＝synthetic-value",
    ["AK", "\u200b", "IA", "A".repeat(16)].join(""),
  ];
  for (const [i, secret] of shapes.entries()) {
    const evidence = "Build the vendor dimension";
    const quote = `The draft holds ${secret} today.`;
    const proposal = { target: "memory", text: "Review vendor dimensions on Mondays.", evidence };
    const result = validateProposals([
      { ...proposal, text: `Use ${secret} when reviewing.` },
      { ...proposal, evidence: quote },
      { ...proposal, rationale: `The draft holds ${secret} today.` },
    ], { ...base, turns: [...base.turns, { role: "user", text: quote }] });
    assert.deepEqual(result.rejected.map((p) => p.reason), Array(3).fill("holds something shaped like a credential or an ID"), "shape " + i);
    assert.equal(result.learnings.length, 0);
  }
});

test("reflection: evidence is capped before credential scanning", () => {
  const evidence = "Use ordinary values " + "abcd ".repeat(200);
  const { learnings, rejected } = validateProposals([{ target: "memory", text: "Store value descriptions.", evidence }], {
    ...base,
    turns: [{ role: "user", text: evidence }],
  });
  assert.equal(learnings.length, 0);
  assert.match(rejected[0]!.reason, /evidence is longer than 1000/);
});

test("daemon: POST reflect returns 409 during a turn and a pending tool approval", async () => {
  const fx = await makeFixture("coop-reflection-busy-", 4000);
  let d: Daemon | undefined;
  const gate = Promise.withResolvers<void>();
  let running = false;
  try {
    d = await startDaemon(fx);
    const session = "/v1/sessions/s_busy";
    await createSession(d, fx, "s_busy");
    const stream = await openStream(d, "s_busy");
    fx.faux.setResponses([async () => {
      running = true;
      await gate.promise;
      return fauxAssistantMessage(fauxToolCall("write", { path: ".env", content: "fixture=1" }), { stopReason: "toolUse" });
    }]);
    const turn = await call(d, "POST", session + "/turns", { requestId: "t1", text: "Build the vendor dimension" });
    assert.equal(turn.status, 200);
    await waitFor("turn running", () => running);
    assert.equal((await call(d, "POST", session + "/reflect", {})).status, 409);
    gate.resolve();
    await waitFor("approval requested", () => opsOf(stream, "approval_requested")[0]);
    assert.equal((await call(d, "POST", session + "/reflect", {})).status, 409);
    stream.close();
  } finally {
    gate.resolve();
    await cleanup(d, fx);
  }
});

test("daemon: reflection runs once, blocks turns, and aborts on hub close", async (t) => {
  const fx = await makeFixture("coop-reflection-flight-", 4000);
  let d: Daemon | undefined;
  let first: ReturnType<typeof call> | undefined;
  const provider = Promise.withResolvers<ReturnType<typeof fauxAssistantMessage>>();
  try {
    d = await startDaemon(fx);
    const session = "/v1/sessions/s_flight";
    await createSession(d, fx, "s_flight");
    const stream = await openStream(d, "s_flight");
    fx.faux.setResponses([fauxAssistantMessage(fauxText("Ready."))]);
    assert.equal((await call(d, "POST", session + "/turns", { requestId: "t1", text: "Actually, use SQL for facts." })).status, 200);
    await waitFor("turn ended", () => opsOf(stream, "turn_ended")[0]);
    stream.close();

    let calls = 0;
    let signal: AbortSignal | undefined;
    let maxTokens: number | undefined;
    let timeoutMs: number | undefined;
    t.mock.method(fx.models, "completeSimple", async (_model: unknown, _context: unknown, options?: { signal?: AbortSignal; maxTokens?: number; timeoutMs?: number }) => {
      calls++;
      signal = options?.signal;
      maxTokens = options?.maxTokens;
      timeoutMs = options?.timeoutMs;
      return provider.promise;
    });
    first = call(d, "POST", session + "/reflect", {});
    await waitFor("reflector entered", () => calls === 1);
    assert.ok(signal);
    assert.ok(maxTokens && maxTokens <= 4096);
    assert.ok(timeoutMs && timeoutMs <= 30_000);
    const concurrent = await Promise.all(Array.from({ length: 4 }, () => call(d!, "POST", session + "/reflect", {})));
    assert.deepEqual(concurrent.map((r) => r.status), [409, 409, 409, 409]);
    const turn = await call(d, "POST", session + "/turns", { requestId: "t2", text: "Continue." });
    assert.equal(turn.status, 409);
    assert.equal(calls, 1);
    const closing = d.hub.close();
    assert.equal((await first).status, 503);
    await closing;
    assert.equal(signal.aborted, true);
    const queue = path.join(fx.clientBaseDir, "acme", "proposed-learnings.jsonl");
    assert.deepEqual(await listPendingLearnings(queue), []);
  } finally {
    provider.resolve(fauxAssistantMessage(fauxText('{"proposals":[]}')));
    await first?.catch(() => undefined);
    await cleanup(d, fx);
  }
});

test("daemon: repo proposals stay in their checkout while memory stays client-scoped", async () => {
  const fx = await makeFixture("coop-learning-repos-", 4000);
  let d: Daemon | undefined;
  try {
    d = await startDaemon(fx);
    const a = "/v1/sessions/s_repo_a";
    const b = "/v1/sessions/s_repo_b";
    const secondRoot = path.join(fx.tmp, "second-checkout");
    await fs.cp(fx.repoRoot, secondRoot, { recursive: true });
    await createSession(d, fx, "s_repo_a");
    await createSession(d, { ...fx, repoRoot: secondRoot }, "s_repo_b");

    const stream = await openStream(d, "s_repo_a");
    const ruleQuote = "Actually, our SQL dimensions use a date key.";
    const memoryQuote = "Remember that our reviews happen on Mondays.";
    fx.faux.setResponses([
      fauxAssistantMessage(fauxText("Ready.")),
      fauxAssistantMessage(fauxText(JSON.stringify({ proposals: [{ target: "modeling-rules", text: "SQL dimensions use a date key.", evidence: ruleQuote }] }))),
      fauxAssistantMessage(fauxText(JSON.stringify({ proposals: [{ target: "memory", text: "Reviews happen on Mondays.", evidence: memoryQuote }] }))),
    ]);
    const turn = await call(d, "POST", a + "/turns", { requestId: "t1", text: ruleQuote + " " + memoryQuote });
    assert.equal(turn.status, 200);
    await waitFor("turn ended", () => opsOf(stream, "turn_ended")[0]);
    stream.close();
    const rule = (await call(d, "POST", a + "/reflect", {})).json.proposals[0];
    assert.equal((await call(d, "GET", b + "/learnings")).status, 409);
    for (const decision of ["approved", "rejected"]) {
      assert.equal((await call(d, "POST", b + "/learnings/" + rule.id, { decision })).status, 409);
    }
    const memory = (await call(d, "POST", a + "/reflect", {})).json.proposals[0];
    const listing = await call(d, "GET", b + "/learnings");
    assert.equal(listing.status, 200);
    assert.deepEqual(listing.json.learnings.map((learning: { id: string }) => learning.id), [memory.id]);
    assert.equal((await call(d, "POST", b + "/learnings/" + memory.id, { decision: "approved" })).status, 200);
    assert.equal((await call(d, "POST", a + "/learnings/" + rule.id, { decision: "approved" })).status, 200);
    assert.match(await fs.readFile(path.join(fx.repoRoot, ".coop", "modeling-rules.md"), "utf8"), /SQL dimensions use a date key/);
    await assert.rejects(fs.lstat(path.join(secondRoot, ".coop", "modeling-rules.md")), { code: "ENOENT" });
    assert.match(await fs.readFile(path.join(fx.clientBaseDir, "acme", "memory.md"), "utf8"), /Reviews happen on Mondays/);
  } finally {
    await cleanup(d, fx);
  }
});

test("reflection: rejects assistant-only and stitched evidence", () => {
  const turns: ReflectionTurn[] = [
    { role: "assistant", text: "Store vendor dates in approved memory." },
    { role: "user", text: "Build the vendor" },
    { role: "user", text: "dimension after review." },
  ];
  for (const evidence of [turns[0]!.text, "Build the vendor dimension after review."]) {
    const { learnings, rejected } = validateProposals([{ target: "memory", text: "Account keys need review.", evidence }], { ...base, turns });
    assert.equal(learnings.length, 0);
    assert.match(rejected[0]!.reason, /own words/);
  }
});

test("reflection: evidence needs three words, twelve characters and an exact quotation", () => {
  const turns: ReflectionTurn[] = [{ role: "user", text: "Use a key for the vendor dimension." }];
  const text = "Account keys need review.";
  for (const evidence of ["", "the", "Use a key", "vendor dimension", "use a key for the vendor dimension", "the vendor  dimension"]) {
    assert.equal(validateProposals([{ target: "memory", text, evidence }], { ...base, turns }).learnings.length, 0, JSON.stringify(evidence));
  }
  assert.equal(validateProposals([{ target: "memory", text, evidence: "for the vendor dimension" }], { ...base, turns }).learnings.length, 1);
});

test("reflection: rejects hidden and control characters in all three proposal fields", () => {
  for (const hidden of ["\x1b", "\u202e", "\u200b", "\u2028", "\u2029", "\u034f", "\t"]) {
    const flagged = "Build the vendor dimension" + hidden + " after review.";
    const input = { ...base, turns: [...base.turns, { role: "user" as const, text: flagged }] };
    const valid = { target: "memory", text: "Reviews happen on Mondays.", evidence: "Build the vendor dimension" };
    for (const field of ["text", "evidence", "rationale"]) {
      const { learnings, rejected } = validateProposals([{ ...valid, [field]: flagged }], input);
      assert.equal(learnings.length, 0, field + " " + JSON.stringify(hidden));
      assert.match(rejected[0]!.reason, /control|invisible/);
    }
  }
});

test("reflection: rejects a model rule beyond the 400-character limit", () => {
  const text = "x".repeat(401);
  const { learnings, rejected } = validateProposals([{ target: "memory", text, evidence: "Build the vendor dimension" }], base);
  assert.equal(learnings.length, 0);
  assert.match(rejected[0]!.reason, /longer than 400/);
});

test("reflection: caps a model response at eight proposals", () => {
  const proposals = Array.from({ length: 10 }, (_, i) => ({ target: "memory", text: `Review vendor dimension number ${i}.`, evidence: "Build the vendor dimension" }));
  assert.equal(validateProposals(proposals, base).learnings.length, 8);
});

test("reflection: deduplicates model proposals across a response", () => {
  const original = { target: "memory", text: "Reviews happen on Mondays.", evidence: "Build the vendor dimension" };
  const { learnings, rejected } = validateProposals([original, { ...original, text: "reviews happen on mondays." }], base);
  assert.equal(learnings.length, 1);
  assert.match(rejected[0]!.reason, /repeats another proposal/);
});

test("reflection: an oversized newest turn and large material keep the prompt bounded", () => {
  const prompt = renderReflectionPrompt({
    turns: [{ role: "user", text: "Build the vendor dimension." }, { role: "user", text: "Newest correction " + "z".repeat(95_000) }],
    rules: "First rule " + "r".repeat(90_000) + "Omitted rule tail",
    memory: "First fact " + "m".repeat(90_000) + "Omitted memory tail",
  });
  assert.match(prompt.user, /Build the vendor dimension/);
  assert.match(prompt.user, /Newest correction/);
  assert.match(prompt.user, /First rule/);
  assert.match(prompt.user, /First fact/);
  assert.doesNotMatch(prompt.user, /Omitted (rule|memory) tail/);
  assert.ok(prompt.user.length < 125_000);
});

test("reflection: counts overflow proposals and conflicts on a line, and refuses headings", () => {
  const evidence = "Build the vendor dimension";
  const overflow = Array.from({ length: 10 }, (_, i) => ({ target: "memory", text: `Review vendor dimension number ${i}.`, evidence }));
  const capped = validateProposals(overflow, base);
  assert.deepEqual(capped.rejected.map((entry) => entry.index), [8, 9]);

  const removeHeading = { target: "modeling-rules", evidence, replaces: "# Modeling rules", action: "remove" };
  for (const action of ["remove", "replace"]) {
    assert.equal(validateProposals([{ ...removeHeading, action, text: "A new heading" }], base).learnings.length, 0);
  }
  const sameLine = { ...removeHeading, replaces: "- Gold views start with v_." };
  const actions = validateProposals([
    { ...sameLine, action: "replace", text: "Gold views use prefixes." },
    sameLine,
    { ...sameLine, text: "Different placeholder." },
  ], base);
  assert.equal(actions.learnings.length, 1);
  assert.deepEqual(actions.rejected.map((entry) => entry.index), [1, 2]);
});

test("reflection: extracts uppercase fences and bare JSON before trailing prose", () => {
  assert.deepEqual(parseReflection('A stray opening brace { in prose.\n```JSON\n{"proposals":[{"text":"holds } and \\"quotes\\""}]}\n```\nDone {x}.'), [
    { text: 'holds } and "quotes"' },
  ]);
  assert.deepEqual(parseReflection('Start {prose}. {"proposals":[{"target":"memory"}]} Then the footnote {later}.'), [{ target: "memory" }]);
});

test("decisions: a corrupt or truncated JSONL record does not hide valid proposals", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "coop-learning-jsonl-"));
  try {
    const file = path.join(tmp, "proposed-learnings.jsonl");
    const { learnings } = validateProposals([
      { target: "memory", text: "Reviews happen on Mondays.", evidence: "Build the vendor dimension" },
      { target: "memory", text: "Reviews are short.", evidence: "Build the vendor dimension" },
    ], base);
    await fs.writeFile(file, "not json\nnull\n" + JSON.stringify(learnings[0]) + '\n{"id":');
    assert.deepEqual(await listPendingLearnings(file), [learnings[0]]);
    await queueProposedLearnings(file, [learnings[1]!]);
    assert.deepEqual(await listPendingLearnings(file), learnings);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("reflection: fallback reasons do not expose provider messages", async () => {
  const result = await reflectSession({ ...base, complete: async () => {
    throw new Error("ECONNREFUSED /home/example/.coop/private-provider-state");
  } });
  assert.equal(result.source, "heuristic");
  assert.equal(result.fallbackReason, "reflector model call failed");
  const unparseable = await reflectSession({ ...base, complete: async () => "provider markup, not a proposal" });
  assert.equal(unparseable.fallbackReason, "reflector answer had no proposals list");
});

test("decisions: a failure staging the queue does not apply the approved rule", async (t) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "coop-learning-stage-")));
  try {
    const repoDir = path.join(root, "repo", ".coop");
    const clientDir = path.join(root, "client");
    const proposedLearningsPath = path.join(clientDir, "proposed-learnings.jsonl");
    const files = { repoDir, clientDir, proposedLearningsPath };
    const rules = path.join(repoDir, "modeling-rules.md");
    await fs.mkdir(repoDir, { recursive: true });
    await fs.writeFile(rules, RULES);
    const { learnings } = validateProposals([{ target: "modeling-rules", text: "Vendor facts carry date keys.", evidence: "Build the vendor dimension" }], base);
    await queueProposedLearnings(proposedLearningsPath, learnings);
    const open = fs.open;
    t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
      if (String(args[0]).startsWith(proposedLearningsPath + ".") && args[1] === "wx") {
        throw Object.assign(new Error("queue is not writable"), { code: "EACCES" });
      }
      return open(...args);
    });
    await assert.rejects(decideLearning(files, learnings[0]!.id, "approved"), { code: "EACCES" });
    assert.equal(await fs.readFile(rules, "utf8"), RULES);
    assert.equal((await listPendingLearnings(proposedLearningsPath)).length, 1);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("decisions: a failed queue replacement restores the original rules and allows a retry", async (t) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "coop-learning-rollback-")));
  try {
    const repoDir = path.join(root, "repo", ".coop");
    const clientDir = path.join(root, "client");
    const proposedLearningsPath = path.join(clientDir, "proposed-learnings.jsonl");
    const files = { repoDir, clientDir, proposedLearningsPath };
    const rules = path.join(repoDir, "modeling-rules.md");
    const original = Buffer.concat([Buffer.from(RULES), Buffer.from([0xff])]);
    await fs.mkdir(repoDir, { recursive: true });
    await fs.writeFile(rules, original);
    const { learnings } = validateProposals([{ target: "modeling-rules", text: "Vendor facts carry date keys.", evidence: "Build the vendor dimension" }], base);
    await queueProposedLearnings(proposedLearningsPath, learnings);
    const rename = fs.rename;
    t.mock.method(fs, "rename", async (from: string, to: string) => {
      if (to === proposedLearningsPath) throw Object.assign(new Error("queue replacement failed"), { code: "EIO" });
      await rename(from, to);
    });
    await assert.rejects(decideLearning(files, learnings[0]!.id, "approved"), { code: "EIO" });
    t.mock.restoreAll();
    assert.deepEqual(await fs.readFile(rules), original);
    assert.equal((await listPendingLearnings(proposedLearningsPath)).length, 1);
    assert.deepEqual(await fs.readdir(repoDir), ["modeling-rules.md"]);
    assert.equal((await decideLearning(files, learnings[0]!.id, "approved")).learning.status, "approved");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
