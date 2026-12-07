import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { previewChangeSet } from "../packages/daemon/src/change-set-preview.ts";
import { changeSetHash, makeHop, MAX_FILE_BYTES } from "../packages/runtime/src/change-set.ts";
import type { ChangeSetPreview } from "../packages/daemon/src/protocol.ts";
import { GuardedDurableEnv } from "../packages/runtime/dist/index.js";
import { call, cleanup, createSession, makeFixture, openStream, opsOf, startDaemon, textOf, waitFor } from "./daemon-helpers.ts";

const linesOf = (preview: ChangeSetPreview) => preview.parts.flatMap((part) => part.hunks.flatMap((hunk) => hunk.lines));
const numbered = (count: number, offset = 0) => Array.from({ length: count }, (_, i) => `added ${offset + i + 1}`);
const write = (file: string, lines: string[]) => fauxAssistantMessage(
  fauxToolCall("write", { path: file, content: lines.join("\n") + "\n" }), { stopReason: "toolUse" },
);

async function fixture(t: TestContext) {
  const fx = await makeFixture("coop-complete-review-", 100_000);
  const d = await startDaemon(fx, { hub: { stageFileEdits: true } });
  t.after(() => cleanup(d, fx));
  const { sessionId } = await createSession(d, fx, "complete-review");
  const stream = await openStream(d, sessionId);
  t.after(() => stream.close());
  const coop = d.hub["requireSession"](sessionId).coop!;
  const route = `/v1/sessions/${sessionId}`;
  const start = async () => {
    assert.equal((await call(d, "POST", `${route}/turns`, { requestId: "review", text: "Prepare the changes." })).status, 200);
  };
  const outcome = () => waitFor("approval or turn end", () =>
    opsOf(stream, "approval_requested")[0]?.approval ?? (opsOf(stream, "turn_ended").length ? "ended" : undefined), 8_000);
  const decide = (id: string, hash: string) => call(d, "POST", `${route}/approvals/${id}`, {
    approved: true, changeSetHash: hash,
  });
  return { fx, d, stream, coop, start, outcome, decide };
}

async function assertRefused(f: Awaited<ReturnType<typeof fixture>>, file: string, original?: Buffer) {
  let explanation = "";
  let stagedHopsAtFeedback: number | undefined;
  f.fx.faux.setResponses([
    write(file, original ? ["replacement"] : numbered(3_001)),
    fauxAssistantMessage(fauxText("Proposed.")),
    (ctx) => {
      explanation = textOf(ctx.messages.at(-1)?.content);
      stagedHopsAtFeedback = f.coop.changeSet().hops.length;
      return fauxAssistantMessage(fauxText("I will stage smaller sets."));
    },
  ]);
  await f.start();
  assert.ok(await f.outcome() === "ended", "An incomplete set must never get a card");
  assert.equal(opsOf(f.stream, "approval_requested").length, 0);
  assert.match(explanation, /too large for the person to review in full/);
  assert.match(explanation, /3,000 hunk lines/);
  assert.match(explanation, /stage the work in smaller sets/i);
  assert.equal(stagedHopsAtFeedback, 0);
  assert.deepEqual(f.coop.changeSet().hops, []);
  const absolute = path.join(f.fx.repoRoot, file);
  if (original) {
    assert.deepEqual(await fs.readFile(absolute), original);
  } else {
    await assert.rejects(fs.stat(absolute), { code: "ENOENT" });
  }
}

test("900 added lines arrive exactly once and all three hops have hunks", async (t) => {
  const f = await fixture(t);
  f.fx.faux.setResponses([
    ...Array.from({ length: 3 }, (_, i) => write(`docs/big-${i}.txt`, numbered(300, i * 300))),
    fauxAssistantMessage(fauxText("Proposed.")),
  ]);
  await f.start();
  const approval = await f.outcome();
  if (approval === "ended") assert.fail("Expected a complete approval");
  const preview = approval.changeSet!;
  assert.equal(preview.complete, true);
  assert.equal(preview.omittedLines, 0);
  assert.deepEqual(preview.hops.map((hop) => hop.path.replaceAll("\\", "/")), ["docs/big-0.txt", "docs/big-1.txt", "docs/big-2.txt"]);
  const hunks = preview.parts.flatMap((part) => part.hunks);
  assert.equal(hunks.length, 3);
  for (const [index, hop] of preview.hops.entries()) {
    const lines = hunks.filter((hunk) => hunk.hopId === hop.id).flatMap((hunk) => hunk.lines);
    assert.deepEqual(lines.map((line) => [line.op, line.newNo, line.text]),
      numbered(300, index * 300).map((text, i) => ["add", i + 1, text]));
  }
  assert.equal(linesOf(preview).length, 900);
});

test("exactly 3,000 hunk lines are offered whole", async (t) => {
  const f = await fixture(t);
  const expected = numbered(3_000);
  f.fx.faux.setResponses([write("docs/limit.txt", expected), fauxAssistantMessage(fauxText("Proposed."))]);
  await f.start();
  const approval = await f.outcome();
  if (approval === "ended") assert.fail("Expected a complete approval at the limit");
  const preview = approval.changeSet!;
  assert.equal(preview.complete, true);
  assert.equal(preview.omittedLines, 0);
  assert.deepEqual(linesOf(preview).map((line) => line.text), expected);
});

test("3,001 hunk lines produce feedback, clear the overlay and write nothing", async (t) => {
  await assertRefused(await fixture(t), "docs/over-limit.txt");
});

test("a hostile 2 MiB newline file is refused within the review time bound", { timeout: 12_000 }, async (t) => {
  const f = await fixture(t);
  const file = "docs/newlines.txt";
  const original = Buffer.alloc(MAX_FILE_BYTES, 10);
  await fs.writeFile(path.join(f.fx.repoRoot, file), original);
  await assertRefused(f, file, original);
});

test("a 3,000-character line is incomplete and refused", async (t) => {
  const f = await fixture(t);
  let explanation = "";
  f.fx.faux.setResponses([
    write("docs/long.txt", ["x".repeat(3_000)]),
    fauxAssistantMessage(fauxText("Proposed.")),
    (ctx) => {
      explanation = textOf(ctx.messages.at(-1)?.content);
      assert.deepEqual(f.coop.changeSet().hops, []);
      return fauxAssistantMessage(fauxText("I will shorten the line."));
    },
  ]);
  await f.start();
  assert.equal(await f.outcome(), "ended");
  assert.equal(opsOf(f.stream, "approval_requested").length, 0);
  assert.match(explanation, /line or other text longer than the 2,000-character display limit/);
  await assert.rejects(fs.stat(path.join(f.fx.repoRoot, "docs", "long.txt")), { code: "ENOENT" });
});

test("one truncated path, format notice, or hunk line independently makes a preview incomplete", () => {
  const long = "x".repeat(3_000);
  for (const field of ["path", "format", "line"] as const) {
    const hop = makeHop("/file", field === "path" ? long : "file", false, "create", undefined, Buffer.from(field === "line" ? long : "short"));
    if (field === "format") hop.formatChange.push(long);
    const preview = previewChangeSet({ hash: changeSetHash([hop]), hops: [hop] });
    assert.equal(preview.omittedLines, 0);
    const flags = [preview.hops[0]!.truncated, ...preview.hops[0]!.formatChange.map((f) => f.truncated), ...linesOf(preview).map((l) => l.truncated)];
    assert.equal(flags.filter(Boolean).length, 1, field);
    assert.equal(preview.complete, false, field);
  }
  const hop = makeHop("/file", "file", false, "create", undefined, Buffer.from("short\n"));
  hop.hunks[0]!.omitted = [{ at: 1, op: "add", count: 1 }];
  const preview = previewChangeSet({ hash: changeSetHash([hop]), hops: [hop] });
  assert.equal(preview.omittedLines, 1);
  assert.equal(preview.complete, false);
});

test("the decision route refuses an incomplete held preview before reaching apply", async (t) => {
  const f = await fixture(t);
  f.fx.faux.setResponses([write("docs/held.txt", ["complete"]), fauxAssistantMessage(fauxText("Proposed."))]);
  await f.start();
  const card = await f.outcome();
  if (card === "ended") assert.fail("Expected a held card");
  // Simulate an incomplete card that bypassed the offer check, preserving the exact staged hash.
  const held = f.coop.changeSet();
  const hops = held.hops.map((hop) => ({ ...hop, display: "x".repeat(3_000) }));
  const preview = previewChangeSet({ ...held, hops });
  assert.equal(preview.complete, false);
  const apply = t.mock.method(f.coop, "applyApprovedChangeSet", f.coop.applyApprovedChangeSet);
  const writes = t.mock.method(GuardedDurableEnv.prototype, "writeFile", GuardedDurableEnv.prototype.writeFile);
  // Snapshot returns the live approval object in process. HTTP and the decision handler are real.
  const approval = f.d.hub.getSnapshot(card.sessionId)!.pendingApprovals[0]!;
  approval.changeSet = preview;
  f.fx.faux.setResponses([fauxAssistantMessage(fauxText("Acknowledged."))]);
  assert.equal((await f.decide(card.approvalId, held.hash)).status, 409);
  assert.equal(apply.mock.callCount(), 0);
  assert.equal(writes.mock.callCount(), 0);
  await assert.rejects(fs.stat(path.join(f.fx.repoRoot, "docs", "held.txt")), { code: "ENOENT" });
});

for (const { name, original, lines, mixed } of [
  { name: "NUL in a 5,000-line write", lines: [...numbered(5_000), "\0"] },
  { name: "Latin-1 base overwritten with 4,000 UTF-8 lines", original: Buffer.from("caf\xe9\n", "latin1"), lines: numbered(4_000) },
  { name: "PNG header in the base file", original: Buffer.from("89504e470d0a1a0a", "hex"), lines: ["replacement"] },
  { name: "one binary hop mixed with three text hops", lines: ["\0"], mixed: true },
]) {
  test(`${name} prevents the entire set from being offered`, async (t) => {
    const f = await fixture(t);
    const file = "docs/unreadable.dat";
    const absolute = path.join(f.fx.repoRoot, file);
    if (original) await fs.writeFile(absolute, original);
    const textFiles = mixed ? ["docs/first.txt", "docs/second.txt", "docs/third.txt"] : [];
    let note = "";
    let stagedCount: number | undefined;
    f.fx.faux.setResponses([
      ...textFiles.map((target) => write(target, ["text change"])),
      write(file, lines),
      () => {
        assert.equal(f.coop.changeSet().hops.length, textFiles.length + 1);
        return fauxAssistantMessage(fauxText("Proposed."));
      },
      (ctx) => {
        note = textOf(ctx.messages.at(-1)?.content);
        stagedCount = f.coop.changeSet().hops.length;
        return fauxAssistantMessage(fauxText("Understood."));
      },
    ]);
    await f.start();
    assert.ok(await f.outcome() === "ended", "A binary hop must never get a card");
    assert.match(note, /Binary or non-UTF-8 content cannot be reviewed and must not be written with the file tools/);
    assert.match(note, /unreadable\.dat/);
    assert.equal(stagedCount, 0);
    assert.equal(opsOf(f.stream, "approval_requested").length, 0);
    if (original) await fs.readFile(absolute).then((bytes) => assert.deepEqual(bytes, original));
    else await assert.rejects(fs.stat(absolute), { code: "ENOENT" });
    for (const target of textFiles) await assert.rejects(fs.stat(path.join(f.fx.repoRoot, target)), { code: "ENOENT" });
  });
}

test("BOM-only and line-ending-only changes are offered", async (t) => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.fx.repoRoot, "docs/bom.txt"), "\uFEFFsame\n");
  await fs.writeFile(path.join(f.fx.repoRoot, "docs/eol.txt"), "same\r\n");
  f.fx.faux.setResponses([
    write("docs/bom.txt", ["same"]),
    write("docs/eol.txt", ["same"]),
    fauxAssistantMessage(fauxText("Proposed.")),
  ]);
  await f.start();
  const approval = await f.outcome();
  assert.ok(approval !== "ended" && approval.changeSet?.complete);
  assert.equal(approval.changeSet.hops.length, 2);
});
