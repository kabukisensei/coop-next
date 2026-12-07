import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { changeSetHash, MAX_FILE_BYTES } from "../packages/runtime/src/index.ts";
import { makeHop } from "../packages/runtime/src/change-set.ts";
import { previewChangeSet } from "../packages/daemon/src/change-set-preview.ts";
import { call, cleanup, createSession, makeFixture, openStream, opsOf, startDaemon, waitFor } from "./daemon-helpers.ts";

test("the wire preview bounds hostile text and hunk lines while keeping all 100 hop summaries", () => {
  const hostile = "\u202E\u2066\u200B\0\u001B[31m";
  const huge = hostile + "x".repeat(5 * 1024 * 1024);
  const first = makeHop("/a", hostile, false, "create", undefined, Buffer.from("hello"));
  first.hunks[0]!.lines[0]!.text = huge;
  first.formatChange.push(hostile);
  const newline = makeHop("/newline", "newline", false, "overwrite", Buffer.alloc(MAX_FILE_BYTES, 13), Buffer.alloc(MAX_FILE_BYTES, 10));
  const hops = [
    first, newline, ...Array.from({ length: 98 }, (_, index) =>
      makeHop(`/file-${index}`, `file-${index}`, false, "create", undefined, Buffer.from("x"))),
  ];
  const wire = previewChangeSet({ hash: changeSetHash(hops), hops });
  assert.equal(wire.hops.length, 100);
  assert.equal(new Set(wire.hops.map(({ id }) => id)).size, 100);
  assert.equal(wire.hops[1]!.added, MAX_FILE_BYTES);
  assert.equal(wire.hops[1]!.approximate, true);
  assert.ok(wire.hops[1]!.omitted > 0);
  const lines = wire.parts.flatMap((part) => part.hunks.flatMap((hunk) => hunk.lines));
  assert.ok(wire.parts.length > 1);
  assert.ok(wire.parts.every((part) => part.hunks.flatMap((hunk) => hunk.lines).filter((line) => line.op !== "ctx").length <= 400));
  assert.equal(lines.length, 499);
  assert.equal(wire.complete, false);
  assert.equal(wire.omittedLines, 2 * MAX_FILE_BYTES + 99 - lines.length);
  assert.equal(lines[0]?.newNo, 1);
  assert.equal(lines[0]?.truncated, true);
  assert.ok(lines[0]!.text.length <= 2_000);
  assert.match(lines[0]!.text, /<U\+202E><U\+2066><U\+200B><U\+0000><U\+001B>.*\.\.\.$/);
  const json = JSON.stringify(wire);
  assert.doesNotMatch(json, /[\u202E\u2066\u200B]|\\u0000|\\u001b|afterBytes|beforeSize/);
  assert.match(wire.hops[0]!.path, /<U\+202E>/);
  assert.match(wire.hops[0]!.formatChange[0]!.text, /<U\+001B>/);
});

test("a real daemon holds a staged edit with real context and no disk write", async (t) => {
  const fx = await makeFixture("coop-change-preview-", 100_000);
  const d = await startDaemon(fx, { hub: { stageFileEdits: true } });
  t.after(() => cleanup(d, fx));
  const { sessionId } = await createSession(d, fx, "preview");
  const stream = await openStream(d, sessionId);
  t.after(() => stream.close());
  const file = path.join(fx.repoRoot, "docs", "notes.txt");
  const base = ["zero", "a", "b", "c", "old", "d", "e", "f", "last"].join("\n");
  await fs.writeFile(file, base);
  fx.faux.setResponses([
    fauxAssistantMessage(fauxToolCall("edit", { path: "docs/notes.txt", edits: [{ oldText: "old", newText: "new\u202E" }] }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxText("Proposed.")),
  ]);
  assert.equal((await call(d, "POST", `/v1/sessions/${sessionId}/turns`, { requestId: "preview", text: "Prepare an edit." })).status, 200);
  const approval = await waitFor("preview or turn end", () =>
    opsOf(stream, "approval_requested")[0]?.approval ?? (opsOf(stream, "turn_ended").length ? "ended" : undefined));
  assert.notEqual(approval, "ended", "A staged edit must hold the turn for review");
  if (approval === "ended") throw new Error("No change-set approval");
  assert.match(approval.changeSet!.hash, /^[a-f0-9]{64}$/);
  assert.deepEqual(approval.args, {});
  const lines = approval.changeSet!.parts[0]!.hunks[0]!.lines;
  assert.deepEqual(lines.map((line) => [line.op, line.oldNo, line.newNo]), [
    ["ctx", 2, 2], ["ctx", 3, 3], ["ctx", 4, 4], ["del", 5, undefined],
    ["add", undefined, 5], ["ctx", 6, 6], ["ctx", 7, 7], ["ctx", 8, 8],
  ]);
  assert.equal(lines[4]!.text, "new<U+202E>");
  assert.equal(d.hub.getSnapshot(sessionId)?.busy, true);
  assert.equal(await fs.readFile(file, "utf8"), base);
});

test("failed dry runs and protected names do not produce a change-set card", async (t) => {
  const fx = await makeFixture("coop-change-empty-", 100_000);
  const d = await startDaemon(fx, { hub: { stageFileEdits: true } });
  t.after(() => cleanup(d, fx));
  const { sessionId } = await createSession(d, fx, "empty");
  const stream = await openStream(d, sessionId);
  t.after(() => stream.close());
  const file = path.join(fx.repoRoot, "docs", "notes.txt");
  await fs.writeFile(file, "base");
  fx.faux.setResponses([
    fauxAssistantMessage(fauxToolCall("edit", { path: "docs/notes.txt", edits: [{ oldText: "missing", newText: "new" }] }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxToolCall("write", { path: "docs/.env", content: "fake=1" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxText("No changes.")),
  ]);
  assert.equal((await call(d, "POST", `/v1/sessions/${sessionId}/turns`, { requestId: "empty", text: "Attempt the edits." })).status, 200);
  await waitFor("turn ended", () => opsOf(stream, "turn_ended").length > 0);
  assert.equal(opsOf(stream, "approval_requested").length, 0);
  const errors = opsOf(stream, "tool_status").filter((op) => op.status === "error");
  assert.match(errors[0]?.summary ?? "", /Could not find the exact text/, JSON.stringify(stream.frames));
  assert.match(errors[1]?.summary ?? "", /Secret file/);
  assert.equal(await fs.readFile(file, "utf8"), "base");
  await assert.rejects(fs.stat(path.join(fx.repoRoot, "docs", ".env")), { code: "ENOENT" });
});

test("a TMDL hunk preserves real tabs on the wire while invisible read summary text is escaped", async (t) => {
  const fx = await makeFixture("coop-change-tab-preview-", 100_000);
  const d = await startDaemon(fx, { hub: { stageFileEdits: true } });
  t.after(() => cleanup(d, fx));
  const { sessionId } = await createSession(d, fx, "tab-preview");
  const stream = await openStream(d, sessionId);
  t.after(() => stream.close());
  const relative = "docs/table.tmdl";
  const file = path.join(fx.repoRoot, relative);
  d.hub["requireSession"](sessionId).coop!.workflow.recordLineage(file);
  await fs.writeFile(file, "\tmeasure = 1\r\n");
  fx.faux.setResponses([
    fauxAssistantMessage(fauxToolCall("edit", { path: relative, edits: [{ oldText: "1", newText: "2\u200B" }] }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxToolCall("read", { path: relative }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxText("Proposed.")),
  ]);
  assert.equal((await call(d, "POST", `/v1/sessions/${sessionId}/turns`, { requestId: "tabs", text: "Prepare an edit." })).status, 200);
  const approval = await waitFor("TMDL approval or turn end", () =>
    opsOf(stream, "approval_requested")[0]?.approval ?? (opsOf(stream, "turn_ended").length ? "ended" : undefined));
  assert.ok(approval !== "ended", JSON.stringify(opsOf(stream, "tool_status")));
  const lines = approval.changeSet!.parts[0]!.hunks[0]!.lines;
  assert.deepEqual(lines.map((line) => [line.text, line.eol]), [
    ["\tmeasure = 1", "crlf"],
    ["\tmeasure = 2<U+200B>", "crlf"],
  ]);
  const read = opsOf(stream, "tool_status").find((op) => op.tool === "read" && op.status === "done");
  assert.match(read?.summary ?? "", /<U\+200B>/);
});
