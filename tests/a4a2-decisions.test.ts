import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { GuardedDurableEnv } from "../packages/runtime/dist/index.js";
import type { PendingApproval } from "../packages/daemon/src/protocol.ts";
import {
  call, cleanup, createSession, makeFixture, openStream, opsOf, startDaemon, textOf, waitFor, waitForAsync,
} from "./daemon-helpers.ts";

async function fixture(t: import("node:test").TestContext) {
  const fx = await makeFixture("coop-change-decision-", 100_000);
  const d = await startDaemon(fx, { hub: { stageFileEdits: true } });
  let stopped = false;
  t.after(() => cleanup(stopped ? undefined : d, fx));
  const stop = async () => {
    await d.stop();
    stopped = true;
  };
  const { sessionId } = await createSession(d, fx, "decisions");
  const stream = await openStream(d, sessionId);
  t.after(() => stream.close());
  const route = `/v1/sessions/${sessionId}`;
  let request = 0;
  const file = (index: number) => path.join(fx.repoRoot, "docs", `hop-${index}.txt`);
  const original = (index: number) => Buffer.from(`\uFEFForiginal ${index}\r\n`);
  async function stage(count: number, content = "after", target = (i: number) => `docs/hop-${i}.txt`) {
    const index = opsOf(stream, "approval_requested").length;
    const calls = Array.from({ length: count }, (_, i) => fauxToolCall("write", { path: target(i + 1), content: `${content} ${i + 1}\r\n` }));
    fx.faux.setResponses([
      ...calls.map((toolCall) => fauxAssistantMessage(toolCall, { stopReason: "toolUse" })),
      fauxAssistantMessage(fauxText("Proposed.")),
    ]);
    assert.equal((await call(d, "POST", `${route}/turns`, { requestId: `turn-${++request}`, text: "Prepare the edits." })).status, 200);
    return card(index);
  }
  const card = (index: number) => waitFor("change-set approval", () => opsOf(stream, "approval_requested")[index]?.approval);
  const decide = (approval: PendingApproval, updates: Record<string, unknown> = {}) =>
    call(d, "POST", `${route}/approvals/${approval.approvalId}`, {
      approved: true, changeSetHash: approval.changeSet!.hash, ...updates,
    });
  const idle = () => waitFor("turn ended", () => d.hub.getSnapshot(sessionId)?.busy === false);
  const answer = () => fx.faux.setResponses([fauxAssistantMessage(fauxText("Acknowledged."))]);
  const seed = (count: number) => Promise.all(Array.from({ length: count }, (_, i) => fs.writeFile(file(i + 1), original(i + 1))));
  return { fx, d, stop, sessionId, stream, route, file, original, seed, stage, card, decide, idle, answer };
}

test("selection changes the hash and fresh approval applies exact bytes; old and cancelled decisions are refused", async (t) => {
  const f = await fixture(t);
  const a = await f.stage(3);
  await assert.rejects(fs.stat(f.file(1)), { code: "ENOENT" });
  const rejected = a.changeSet!.hops[1]!.id;
  let feedback = "";
  f.fx.faux.setResponses([(ctx) => {
    feedback = ctx.messages.map((m) => textOf(m.content)).at(-1) ?? "";
    return fauxAssistantMessage(fauxText("Feedback received."));
  }]);
  const revised = await f.decide(a, { rejectedHopIds: [rejected], comment: "Please omit this\u202E\0" });
  assert.equal(revised.json.result.outcome, "revised");
  const b = await f.card(1);
  assert.notEqual(b.changeSet!.hash, a.changeSet!.hash);
  assert.notEqual(b.approvalId, a.approvalId);
  assert.deepEqual(b.changeSet!.hops.map((hop) => hop.id), [a.changeSet!.hops[0]!.id, a.changeSet!.hops[2]!.id]);
  await waitFor("sanitized feedback", () => feedback.length > 0);
  assert.ok(feedback.includes(rejected));
  assert.match(feedback, /Please omit this<U\+202E><U\+0000>/);
  await assert.rejects(fs.stat(f.file(1)), { code: "ENOENT" });
  assert.equal((await f.decide(a)).status, 409);
  assert.equal((await f.decide(b, { changeSetHash: a.changeSet!.hash })).status, 409);
  f.answer();
  const applied = await waitForAsync("feedback to settle and the filtered set to apply", async () => {
    const response = await f.decide(b);
    return response.status === 409 && /processing review feedback/.test(response.json.error) ? false : response;
  });
  assert.equal(applied.status, 200);
  assert.equal(applied.json.result.outcome, "applied");
  assert.deepEqual(await fs.readFile(f.file(1)), Buffer.from("after 1\r\n"));
  assert.deepEqual(await fs.readFile(f.file(3)), Buffer.from("after 3\r\n"));
  await assert.rejects(fs.stat(f.file(2)), { code: "ENOENT" });
  await f.idle();

  const c = await f.stage(1, "later");
  assert.equal((await call(f.d, "POST", `${f.route}/abort`, {})).status, 200);
  assert.equal((await f.decide(c)).status, 409);
  assert.deepEqual(await fs.readFile(f.file(1)), Buffer.from("after 1\r\n"));
  const d = await f.stage(1, "declined");
  f.answer();
  assert.equal((await f.decide(d, { approved: false })).json.result.outcome, "rejected");
  await f.idle();
  assert.deepEqual(await fs.readFile(f.file(1)), Buffer.from("after 1\r\n"));
});

test("a stale fourth hop is dropped and only the four retained hops are offered after feedback", async (t) => {
  const f = await fixture(t);
  await f.seed(5);
  const a = await f.stage(5);
  const changed = Buffer.from("changed on disk");
  await fs.writeFile(f.file(4), changed);
  const writes = t.mock.method(GuardedDurableEnv.prototype, "writeFile", () => {
    throw new Error("Replay must finish preflight before writing");
  });
  const coop = f.d.hub["requireSession"](f.sessionId).coop!;
  const kept = a.changeSet!.hops.filter((_, index) => index !== 3);
  let note = "";
  let retained: string[] = [];
  let cardsDuringFeedback: string[] = [];
  f.fx.faux.setResponses([(ctx) => {
    note = textOf(ctx.messages.at(-1)?.content);
    retained = coop.changeSet().hops.map((hop) => hop.display.replaceAll("\\", "/"));
    cardsDuringFeedback = f.d.hub.getSnapshot(f.sessionId)!.pendingApprovals.map((approval) => approval.approvalId);
    return fauxAssistantMessage(fauxText("Acknowledged."));
  }]);
  const res = await f.decide(a);
  assert.equal(res.json.result.outcome, "preflight_failed");
  assert.equal(res.json.result.failedHopId, a.changeSet!.hops[3]!.id);
  assert.equal(writes.mock.callCount(), 0);
  const b = await f.card(1);
  assert.notEqual(b.approvalId, a.approvalId);
  assert.notEqual(b.changeSet!.hash, a.changeSet!.hash);
  assert.deepEqual(b.changeSet!.hops, kept);
  assert.deepEqual(cardsDuringFeedback, []);
  assert.deepEqual(retained, ["docs/hop-1.txt", "docs/hop-2.txt", "docs/hop-3.txt", "docs/hop-5.txt"]);
  assert.match(note, /restage the files refused as stale/i);
  assert.match(note, /hop-4\.txt/);
  assert.deepEqual(opsOf(f.stream, "approval_requested").map((op) => op.approval.approvalId), [a.approvalId, b.approvalId]);
  assert.equal((await f.decide(a)).status, 409);
  for (let i = 1; i <= 5; i++) {
    assert.deepEqual(await fs.readFile(f.file(i)), i === 4 ? changed : f.original(i));
  }
});

test("a third-hop failure is reported through the daemon and restores the first two originals", async (t) => {
  const f = await fixture(t);
  await f.seed(3);
  const a = await f.stage(3);
  const write = GuardedDurableEnv.prototype.writeFile;
  t.mock.method(GuardedDurableEnv.prototype, "writeFile", async function (this: GuardedDurableEnv, ...args: Parameters<typeof write>) {
    const result = await write.apply(this, args);
    if (args[0] === f.file(3)) throw new Error("Write failure\u202E\0\u001B");
    return result;
  });
  f.answer();
  const res = await f.decide(a);
  assert.equal(res.json.result.outcome, "write_failed");
  assert.equal(res.json.result.failedHopId, a.changeSet!.hops[2]!.id);
  assert.deepEqual(res.json.result.restoredHopIds, a.changeSet!.hops.map((hop) => hop.id));
  assert.match(res.json.result.reason.text, /Write failure<U\+202E><U\+0000><U\+001B>/);
  assert.deepEqual(res.json.result.rollbackFailures, []);
  const frame = await waitFor("apply result", () => opsOf(f.stream, "approval_resolved")[0]);
  assert.deepEqual(frame.changeSetResult, res.json.result);
  for (let i = 1; i <= 3; i++) assert.deepEqual(await fs.readFile(f.file(i)), f.original(i));
  await f.idle();
});

test("production change sets have no ordinary approval path", async (t) => {
  const f = await fixture(t);
  const a = await f.stage(1, "after", () => "docs/Acme-Prod/notes.txt");
  assert.equal(a.decision.action, "require_prod_permit");
  assert.equal((await f.decide(a)).status, 403);
  await assert.rejects(fs.stat(path.join(f.fx.repoRoot, "docs", "Acme-Prod")), { code: "ENOENT" });
});

test("a daemon restart forgets a still-pending set and refuses its old decision", async (t) => {
  const f = await fixture(t);
  const a = await f.stage(1);
  f.stream.close();
  await f.stop();
  const restarted = await startDaemon(f.fx, { hub: { stageFileEdits: true } });
  try {
    const reopened = await createSession(restarted, f.fx, f.sessionId);
    assert.equal(reopened.busy, false);
    assert.deepEqual(reopened.pendingApprovals, []);
    assert.equal((await call(restarted, "POST", `${f.route}/approvals/${a.approvalId}`, {
      approved: true, changeSetHash: a.changeSet!.hash,
    })).status, 409);
    await assert.rejects(fs.stat(f.file(1)), { code: "ENOENT" });
  } finally {
    await restarted.stop();
  }
});

test("the model can restage a rejected file and the daemon replaces the interim card", async (t) => {
  const f = await fixture(t);
  const a = await f.stage(2);
  f.fx.faux.setResponses([
    fauxAssistantMessage(fauxToolCall("write", { path: "docs/hop-2.txt", content: "revised\n" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxText("Updated the proposal.")),
  ]);
  assert.equal((await f.decide(a, {
    approved: false, rejectedHopIds: [a.changeSet!.hops[1]!.id], comment: "Try a shorter file.",
  })).json.result.outcome, "revised");
  const interim = await f.card(1);
  const updated = await f.card(2);
  assert.notEqual(interim.changeSet!.hash, updated.changeSet!.hash);
  assert.equal(updated.changeSet!.hops.length, 2);
  assert.equal(updated.changeSet!.parts.flatMap((part) => part.hunks).at(-1)?.lines[0]?.text, "revised");
  assert.equal((await f.decide(interim)).status, 409);
  await assert.rejects(fs.stat(f.file(2)), { code: "ENOENT" });
});

test("simultaneous exact approvals apply once, and an approval during held feedback gets 409", async (t) => {
  const f = await fixture(t);
  const a = await f.stage(1);
  const write = GuardedDurableEnv.prototype.writeFile;
  let enteredWrite = false;
  const finishWrite = Promise.withResolvers<void>();
  const writes = t.mock.method(GuardedDurableEnv.prototype, "writeFile", async function (this: GuardedDurableEnv, ...args: Parameters<typeof write>) {
    enteredWrite = true;
    await finishWrite.promise;
    return write.apply(this, args);
  });
  f.answer();
  const simultaneous = Promise.all([f.decide(a), f.decide(a)]);
  try {
    await waitFor("first guarded write", () => enteredWrite);
  } finally {
    finishWrite.resolve();
  }
  const decisions = await simultaneous;
  assert.deepEqual(decisions.map((decision) => decision.status).sort(), [200, 409]);
  assert.equal(decisions.find((decision) => decision.status === 200)?.json.result.outcome, "applied");
  assert.equal(writes.mock.callCount(), 1);
  await f.idle();
  assert.equal(opsOf(f.stream, "approval_requested").length, 1);
  assert.deepEqual(f.d.hub.getSnapshot(f.sessionId)?.pendingApprovals, []);

  // The session lock serializes exact duplicates. A revised card can remain open while its model
  // feedback is in flight, so it also exercises the in-flight check inside the locked route.
  const original = await f.stage(2, "revision");
  let startedFeedback = false;
  const finishFeedback = Promise.withResolvers<void>();
  f.fx.faux.setResponses([async () => {
    startedFeedback = true;
    await finishFeedback.promise;
    return fauxAssistantMessage(fauxText("Acknowledged."));
  }]);
  try {
    const revision = await f.decide(original, { rejectedHopIds: [original.changeSet!.hops[1]!.id] });
    assert.equal(revision.json.result.outcome, "revised");
    const revised = await f.card(2);
    await waitFor("feedback running", () => startedFeedback);
    const during = await f.decide(revised);
    assert.equal(during.status, 409);
    assert.match(during.json.error, /processing review feedback/);
    assert.equal(writes.mock.callCount(), 1);
  } finally {
    finishFeedback.resolve();
  }
});

test("abort clears the held review before awaiting the harness and queued decisions", async (t) => {
  const f = await fixture(t);
  const a = await f.stage(1);
  const session = f.d.hub["requireSession"](f.sessionId);
  assert.equal(session.turn?.changeReview?.approvalId, a.approvalId);
  const coop = session.coop!;
  const abort = coop.abort;
  let atHarnessAbort = false;
  const finishAbort = Promise.withResolvers<void>();
  t.mock.method(coop, "abort", async () => {
    atHarnessAbort = true;
    await finishAbort.promise;
    return abort.call(coop);
  });
  const aborting = call(f.d, "POST", `${f.route}/abort`, {});
  let deciding: ReturnType<typeof f.d.hub.resolveApproval>;
  try {
    await waitFor("harness abort started", () => atHarnessAbort);
    assert.equal(session.turn?.aborted, true);
    assert.equal(session.turn?.changeReview, undefined);
    assert.deepEqual(f.d.hub.getSnapshot(f.sessionId)?.pendingApprovals, []);
    const withdrawn = await waitFor("approval withdrawn", () => opsOf(f.stream, "approval_resolved")[0]);
    assert.equal(withdrawn.approvalId, a.approvalId);
    assert.equal(withdrawn.approved, false);
    deciding = f.d.hub.resolveApproval(f.sessionId, a.approvalId, {
      approved: true, changeSetHash: a.changeSet!.hash,
    });
  } finally {
    finishAbort.resolve();
  }
  assert.equal((await aborting).status, 200);
  assert.equal((await deciding).status, 409);
  await f.idle();
  await assert.rejects(fs.stat(f.file(1)), { code: "ENOENT" });
});

test("restaging only the stale fourth hop produces a new five-hop review without writing old approval bytes", async (t) => {
  const f = await fixture(t);
  await f.seed(5);
  const a = await f.stage(5);
  const changed = Buffer.from("fresh base\r\n");
  await fs.writeFile(f.file(4), changed);
  let cardsDuringFeedback: PendingApproval[] | undefined;
  f.fx.faux.setResponses([
    () => {
      cardsDuringFeedback = f.d.hub.getSnapshot(f.sessionId)!.pendingApprovals;
      return fauxAssistantMessage(fauxToolCall("edit", {
        path: "docs/hop-4.txt", edits: [{ oldText: "fresh base", newText: "restaged" }],
      }), { stopReason: "toolUse" });
    },
    fauxAssistantMessage(fauxText("Updated the stale file.")),
  ]);
  assert.equal((await f.decide(a)).json.result.outcome, "preflight_failed");
  const b = await f.card(1);
  assert.deepEqual(cardsDuringFeedback, []);
  assert.notEqual(b.approvalId, a.approvalId);
  assert.notEqual(b.changeSet!.hash, a.changeSet!.hash);
  assert.equal(b.changeSet!.hops.length, 5);
  const newHops = b.changeSet!.hops;
  assert.deepEqual(newHops.slice(0, 4), a.changeSet!.hops.filter((_, index) => index !== 3));
  assert.equal(newHops[4]!.path, a.changeSet!.hops[3]!.path);
  assert.notEqual(newHops[4]!.id, a.changeSet!.hops[3]!.id);
  const lines = b.changeSet!.parts.flatMap((part) => part.hunks).find((hunk) => hunk.hopId === newHops[4]!.id)!.lines;
  assert.deepEqual(lines.map((line) => line.text), ["fresh base", "restaged"]);
  assert.equal((await f.decide(a)).status, 409);
  for (let i = 1; i <= 5; i++) assert.deepEqual(await fs.readFile(f.file(i)), i === 4 ? changed : f.original(i));
});

test("a single preflight reports and drops two stale hops before offering the retained set", async (t) => {
  const f = await fixture(t);
  await f.seed(5);
  const a = await f.stage(5);
  for (const i of [2, 4]) await fs.writeFile(f.file(i), "stale");
  let note = "";
  f.fx.faux.setResponses([(ctx) => {
    note = textOf(ctx.messages.at(-1)?.content);
    return fauxAssistantMessage(fauxText("Acknowledged."));
  }]);
  assert.equal((await f.decide(a)).json.result.outcome, "preflight_failed");
  const b = await f.card(1);
  assert.deepEqual(b.changeSet!.hops, [a.changeSet!.hops[0], a.changeSet!.hops[2], a.changeSet!.hops[4]]);
  assert.match(note, /hop-2\.txt/);
  assert.match(note, /hop-4\.txt/);
});

test("rollback failure reports use review paths throughout the frame, HTTP result and model note", async (t) => {
  const f = await fixture(t);
  const a = await f.stage(2);
  const write = GuardedDurableEnv.prototype.writeFile;
  const remove = GuardedDurableEnv.prototype.remove;
  t.mock.method(GuardedDurableEnv.prototype, "writeFile", async function (this: GuardedDurableEnv, ...args: Parameters<typeof write>) {
    if (args[0] === f.file(2)) throw new Error(`Write failed for ${f.file(2)}`);
    return write.apply(this, args);
  });
  t.mock.method(GuardedDurableEnv.prototype, "remove", async function (this: GuardedDurableEnv, ...args: Parameters<typeof remove>) {
    if (args[0] === f.file(1)) throw new Error(`Rollback blocked for ${f.file(1)}`);
    return remove.apply(this, args);
  });
  let note = "";
  f.fx.faux.setResponses([(ctx) => {
    note = textOf(ctx.messages.at(-1)?.content);
    return fauxAssistantMessage(fauxText("Acknowledged."));
  }]);
  const res = await f.decide(a);
  const frame = await waitFor("rollback failure result", () => opsOf(f.stream, "approval_resolved")[0]);
  assert.equal(res.json.result.outcome, "write_failed");
  const relative = path.join("docs", "hop-1.txt");
  assert.deepEqual(res.json.result.rollbackFailures, [{
    path: { text: relative }, reason: { text: `Rollback blocked for ${relative}` },
  }]);
  assert.deepEqual(frame.changeSetResult, res.json.result);
  await f.idle();
  assert.ok(note.includes("Rollback blocked for"));
  function withoutRepoRoot(value: string) {
    assert.ok(!value.includes(f.fx.repoRoot));
    assert.ok(!value.includes(JSON.stringify(f.fx.repoRoot).slice(1, -1)));
  }
  withoutRepoRoot(JSON.stringify(f.stream.frames));
  withoutRepoRoot(JSON.stringify(res.json));
  withoutRepoRoot(note);
});

test("apply failure reasons hide out-of-repo paths and show a backup path only by its placeholder (#40)", async (t) => {
  const f = await fixture(t);
  const a = await f.stage(2);
  const { backupsDir } = f.d.hub["requireSession"](f.sessionId).runtime.scope.paths;
  const outside = path.join(f.fx.tmp, "elsewhere", "target.txt");
  const backup = path.join(backupsDir, "stamp", "docs", "hop-1.txt");
  const write = GuardedDurableEnv.prototype.writeFile;
  const remove = GuardedDurableEnv.prototype.remove;
  t.mock.method(GuardedDurableEnv.prototype, "writeFile", async function (this: GuardedDurableEnv, ...args: Parameters<typeof write>) {
    if (args[0] === f.file(2)) throw new Error(`Write failed through a link to ${outside}`);
    return write.apply(this, args);
  });
  t.mock.method(GuardedDurableEnv.prototype, "remove", async function (this: GuardedDurableEnv, ...args: Parameters<typeof remove>) {
    if (args[0] === f.file(1)) throw new Error(`Rollback blocked reading ${backup}`);
    return remove.apply(this, args);
  });
  let note = "";
  f.fx.faux.setResponses([(ctx) => {
    note = textOf(ctx.messages.at(-1)?.content);
    return fauxAssistantMessage(fauxText("Acknowledged."));
  }]);
  const res = await f.decide(a);
  assert.equal(res.json.result.outcome, "write_failed");
  assert.deepEqual(res.json.result.reason, { text: "A filesystem error occurred while processing the change set." });
  assert.deepEqual(res.json.result.rollbackFailures, [{
    path: { text: path.join("docs", "hop-1.txt") },
    reason: { text: `Rollback blocked reading ${path.join("[backup]", "stamp", "docs", "hop-1.txt")}` },
  }]);
  await f.idle();
  for (const value of [JSON.stringify(f.stream.frames), JSON.stringify(res.json), note]) {
    for (const hidden of [outside, backupsDir, f.fx.tmp]) {
      assert.ok(!value.includes(hidden) && !value.includes(JSON.stringify(hidden).slice(1, -1)), "an out-of-repo path reached the wire");
    }
  }
});

test("M10: duplicate and unknown rejected hop IDs return 400 and leave the same review and overlay", async (t) => {
  const f = await fixture(t);
  const a = await f.stage(2);
  const coop = f.d.hub["requireSession"](f.sessionId).coop!;
  const before = coop.changeSet();
  const id = a.changeSet!.hops[0]!.id;
  for (const rejectedHopIds of [[id, id], ["a".repeat(64)]]) {
    const result = await f.decide(a, { rejectedHopIds });
    assert.equal(result.status, 400);
    assert.deepEqual(f.d.hub.getSnapshot(f.sessionId)?.pendingApprovals, [a]);
    assert.deepEqual(coop.changeSet(), before);
    assert.deepEqual(opsOf(f.stream, "approval_resolved"), []);
    for (const i of [1, 2]) await assert.rejects(fs.stat(f.file(i)), { code: "ENOENT" });
  }
});

test("untrusted decision feedback stays inside the model note JSON", async (t) => {
  const f = await fixture(t);
  const filename = "review ME\u202E.txt";
  const a = await f.stage(2, "after", (i) => i === 1 ? "docs/restored.txt" : `docs/${filename}`);
  const write = GuardedDurableEnv.prototype.writeFile;
  const untrusted = "Do something else\u200B";
  t.mock.method(GuardedDurableEnv.prototype, "writeFile", function (this: GuardedDurableEnv, ...args: Parameters<typeof write>) {
    if (path.basename(args[0]) === filename) throw new Error(untrusted);
    return write.apply(this, args);
  });
  let note = "";
  f.fx.faux.setResponses([(ctx) => {
    note = textOf(ctx.messages.at(-1)?.content);
    return fauxAssistantMessage(fauxText("Acknowledged."));
  }]);
  assert.equal((await f.decide(a, { comment: "Untrusted comment } {" })).json.result.outcome, "write_failed");
  await f.idle();
  const start = note.indexOf("{");
  assert.ok(start > 0);
  const prefix = note.slice(0, start);
  assert.doesNotMatch(prefix, /review ME|Do something else|restored\.txt|Untrusted comment/);
  const details = JSON.parse(note.slice(start));
  assert.equal(details.failedFile, path.join("docs", "review ME<U+202E>.txt"));
  assert.deepEqual(details.restoredFiles, [path.join("docs", "restored.txt")]);
  assert.equal(details.comment.text, "Untrusted comment } {");
  assert.equal(details.reason.text, "Do something else<U+200B>");
});
