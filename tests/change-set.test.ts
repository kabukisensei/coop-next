import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import * as runtime from "../packages/runtime/src/index.ts";

const { diffLines, changeSetHash, partsOf } = runtime;

function changes(before: string, after: string) {
  return diffLines(before, after).flatMap((hunk) => hunk.lines.filter(({ op }) => op !== "ctx"));
}

test("diff gives exact numbers for replacement, insertion and deletion at the first and last lines", () => {
  assert.deepEqual(changes("first\nmiddle\nlast\n", "FIRST\nmiddle\nlast\nextra\n"), [
    { op: "del", oldNo: 1, text: "first" },
    { op: "add", newNo: 1, text: "FIRST" },
    { op: "add", newNo: 4, text: "extra" },
  ]);
  assert.deepEqual(changes("first\nmiddle\nlast\n", "middle\n"), [
    { op: "del", oldNo: 1, text: "first" },
    { op: "del", oldNo: 3, text: "last" },
  ]);
  assert.deepEqual(changes("a\nc\n", "a\nb\nc\n"), [{ op: "add", newNo: 2, text: "b" }]);
  assert.deepEqual(changes("a\nb\nc\n", "a\nc\n"), [{ op: "del", oldNo: 2, text: "b" }]);
});

test("diff folds distant unchanged lines and merges overlapping context", () => {
  const before = Array.from({ length: 24 }, (_, i) => `line-${i + 1}\n`).join("");
  const far = diffLines(before, before.replace("line-6\n", "six\n").replace("line-19\n", "nineteen\n"));
  assert.deepEqual(far.map(({ oldStart, oldLines, newStart, newLines }) => [oldStart, oldLines, newStart, newLines]), [
    [3, 7, 3, 7], [16, 7, 16, 7],
  ]);
  assert.deepEqual(far[0]!.lines[0], { op: "ctx", oldNo: 3, newNo: 3, text: "line-3" });
  const near = diffLines(before, before.replace("line-6\n", "six\n").replace("line-12\n", "twelve\n"));
  assert.equal(near.length, 1);
  assert.equal(near[0]!.oldLines, 13);
});

test("diff represents missing final newlines on both sides and strips CRLF and BOM for display", () => {
  assert.deepEqual(changes("\uFEFFa\r\nbefore", "\uFEFFa\r\nafter"), [
    { op: "del", oldNo: 2, text: "before", noNewline: true },
    { op: "add", newNo: 2, text: "after", noNewline: true },
  ]);
  assert.deepEqual(changes("same", "same\n"), [
    { op: "del", oldNo: 1, text: "same", noNewline: true },
    { op: "add", newNo: 1, text: "same" },
  ]);
  assert.deepEqual(diffLines("\uFEFFa\r\n", "a\n"), []);
});

test("diff handles empty and identical content without inventing lines", () => {
  assert.deepEqual(changes("", "first\n"), [{ op: "add", newNo: 1, text: "first" }]);
  assert.deepEqual(changes("first\n", ""), [{ op: "del", oldNo: 1, text: "first" }]);
  assert.deepEqual(diffLines("same\n", "same\n"), []);
  assert.deepEqual(diffLines("", ""), []);
});

test("one edit in 20,000 lines stays local and exact", { timeout: 2_000 }, () => {
  const before = Array.from({ length: 20_000 }, (_, i) => `line-${i}\n`).join("");
  const hunks = diffLines(before, before.replace("line-10000\n", "replacement\n"));
  assert.equal(hunks.length, 1);
  assert.equal(hunks[0]!.oldLines, 7);
  assert.equal(hunks[0]!.approximate, undefined);
});

test("the diff work limit falls back to one approximate middle hunk", () => {
  const surround = (middle: string) => "start\n".repeat(20) + middle.repeat(2_000) + "end\n".repeat(20);
  const hunks = diffLines(surround("old\n"), surround("new\n"));
  assert.equal(hunks.length, 1);
  assert.equal(hunks[0]!.approximate, true);
  assert.equal(hunks[0]!.oldStart, 18);
  assert.equal(hunks[0]!.oldLines, 2_006);
});

function hop(name: string, hunks: runtime.Hunk[] = []): runtime.Hop {
  return {
    path: path.resolve(name), display: name, kind: "create", baseHash: null, afterHash: "a".repeat(64),
    afterBytes: Uint8Array.of(1), beforeSize: 0, afterSize: 1, hunks, added: 0, removed: 0,
  };
}

test("approval hash binds every hop, its bytes and the hop order", () => {
  const a = hop("a.txt");
  const b = hop("b.txt");
  const full = changeSetHash([a, b]);
  assert.match(full, /^[0-9a-f]{64}$/);
  assert.notEqual(full, changeSetHash([a]));
  assert.notEqual(full, changeSetHash([b, a]));
  assert.notEqual(full, changeSetHash([a, { ...b, afterHash: "b".repeat(64) }]));
  assert.notEqual(full, changeSetHash([a, { ...b, baseHash: "c".repeat(64) }]));
  assert.notEqual(full, changeSetHash([a, { ...b, kind: "overwrite" }]));
  assert.notEqual(full, changeSetHash([a, { ...b, path: path.resolve("c.txt") }]));
  assert.equal(full, changeSetHash([{ ...a, display: "different label" }, b]));
});

const linesIn = (part: runtime.ChangeSetPart) => part.hunks.flatMap(({ hunk: value }) => value.lines);
const changedIn = (part: runtime.ChangeSetPart) => linesIn(part).filter(({ op }) => op !== "ctx").length;

test("presentation splits a 450-change hunk under the hard cap without losing lines", () => {
  const hunks = diffLines("", "new\n".repeat(450));
  const parts = partsOf({ hops: [hop("a.txt", hunks)], hash: "" });
  assert.ok(parts.length > 1);
  assert.ok(parts.every((part) => part.continued && changedIn(part) <= 400));
  assert.deepEqual(parts.flatMap(linesIn), hunks[0]!.lines);
  assert.equal(parts[1]!.hunks[0]!.hunk.newStart, parts[0]!.hunks[0]!.hunk.newLines + 1);
});

test("presentation groups intact small hunks under the soft cap", () => {
  const before = Array.from({ length: 1_500 }, (_, i) => `line-${i}\n`).join("");
  const after = before.replace(/line-\d*0\n/g, "changed\n");
  const hunks = diffLines(before, after);
  const parts = partsOf({ hops: [hop("a.txt", hunks)], hash: "" });
  assert.deepEqual(parts.map(changedIn), [200, 100]);
  assert.ok(parts.every((part) => !part.continued));
  assert.deepEqual(parts.flatMap((part) => part.hunks.map(({ hunk: value }) => value)), hunks);
});
