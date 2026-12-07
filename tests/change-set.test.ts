import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import * as runtime from "../packages/runtime/src/index.ts";

import { makeHop } from "../packages/runtime/src/change-set.ts";

const { diffLines, changeSetHash, partsOf } = runtime;

function changes(before: string, after: string) {
  return diffLines(before, after).flatMap((hunk) => hunk.lines.filter(({ op }) => op !== "ctx"));
}

test("diff gives exact numbers for replacement, insertion and deletion at the first and last lines", () => {
  assert.deepEqual(changes("first\nmiddle\nlast\n", "FIRST\nmiddle\nlast\nextra\n"), [
    { op: "del", oldNo: 1, text: "first", eol: "lf" },
    { op: "add", newNo: 1, text: "FIRST", eol: "lf" },
    { op: "add", newNo: 4, text: "extra", eol: "lf" },
  ]);
  assert.deepEqual(changes("first\nmiddle\nlast\n", "middle\n"), [
    { op: "del", oldNo: 1, text: "first", eol: "lf" },
    { op: "del", oldNo: 3, text: "last", eol: "lf" },
  ]);
  assert.deepEqual(changes("a\nc\n", "a\nb\nc\n"), [{ op: "add", newNo: 2, text: "b", eol: "lf" }]);
  assert.deepEqual(changes("a\nb\nc\n", "a\nc\n"), [{ op: "del", oldNo: 2, text: "b", eol: "lf" }]);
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
    { op: "del", oldNo: 2, text: "before", noNewline: true, eol: "none" },
    { op: "add", newNo: 2, text: "after", noNewline: true, eol: "none" },
  ]);
  assert.deepEqual(changes("same", "same\n"), [
    { op: "del", oldNo: 1, text: "same", noNewline: true, eol: "none" },
    { op: "add", newNo: 1, text: "same", eol: "lf" },
  ]);
  assert.deepEqual(diffLines("\uFEFFa\r\n", "a\r\n"), []);
  assert.deepEqual(changes("\uFEFFa\r\n", "a\n"), [
    { op: "del", oldNo: 1, text: "a", eol: "crlf" },
    { op: "add", newNo: 1, text: "a", eol: "lf" },
  ]);
});

test("diff handles empty and identical content without inventing lines", () => {
  assert.deepEqual(changes("", "first\n"), [{ op: "add", newNo: 1, text: "first", eol: "lf" }]);
  assert.deepEqual(changes("first\n", ""), [{ op: "del", oldNo: 1, text: "first", eol: "lf" }]);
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

test("one edit in 100,000 lines gives one exact hunk with true line numbers", { timeout: 5_000 }, () => {
  const before = Array.from({ length: 100_000 }, (_, i) => `line-${i}\n`).join("");
  const hunks = diffLines(before, before.replace("line-50000\n", "replacement\n"));
  assert.equal(hunks.length, 1);
  const [hunk] = hunks;
  assert.equal(hunk!.approximate, undefined);
  assert.deepEqual([hunk!.oldStart, hunk!.oldLines, hunk!.newStart, hunk!.newLines], [49_998, 7, 49_998, 7]);
  assert.deepEqual(hunk!.lines.filter(({ op }) => op !== "ctx"), [
    { op: "del", oldNo: 50_001, text: "line-50000", eol: "lf" },
    { op: "add", newNo: 50_001, text: "replacement", eol: "lf" },
  ]);
  assert.deepEqual(hunk!.lines[0], { op: "ctx", oldNo: 49_998, newNo: 49_998, text: "line-49997" });
  assert.deepEqual(hunk!.lines.at(-1), { op: "ctx", oldNo: 50_004, newNo: 50_004, text: "line-50003" });
});

test("100,000 changed lines give one approximate hunk quickly", { timeout: 10_000 }, () => {
  const before = Array.from({ length: 100_000 }, (_, i) => `line-${i}\n`).join("");
  const started = performance.now();
  const hunks = diffLines("keep\n" + before + "tail\n", "keep\n" + before.replaceAll("line-", "LINE-") + "tail\n");
  assert.ok(performance.now() - started < 5_000, `took ${performance.now() - started} ms`);
  assert.equal(hunks.length, 1);
  const [hunk] = hunks;
  assert.equal(hunk!.approximate, true);
  assert.deepEqual([hunk!.oldStart, hunk!.oldLines, hunk!.newStart, hunk!.newLines], [1, 100_002, 1, 100_002]);
  assert.equal(hunk!.lines.filter(({ op }) => op === "del").length, 100_000);
  assert.equal(hunk!.lines.filter(({ op }) => op === "add").length, 100_000);
  assert.deepEqual(hunk!.lines[1], { op: "del", oldNo: 2, text: "line-0", eol: "lf" });
  assert.deepEqual(hunk!.lines[100_001], { op: "add", newNo: 2, text: "LINE-0", eol: "lf" });
});

test("a created empty file has neither hunks nor a format change and is shown by its kind", () => {
  const created = makeHop(path.resolve("empty.txt"), "empty.txt", false, "create", undefined, new Uint8Array());
  assert.deepEqual(
    [created!.kind, created!.baseHash, created!.afterSize, created!.hunks, created!.formatChange],
    ["create", null, 0, [], []],
  );
});

function hop(name: string, hunks: runtime.Hunk[] = []): runtime.Hop {
  return {
    path: path.resolve(name), display: name, kind: "create", baseHash: null, afterHash: "a".repeat(64),
    afterBytes: Uint8Array.of(1), beforeSize: 0, afterSize: 1, hunks, formatChange: [], added: 0, removed: 0,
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

test("approval hash binds the case of each path and the case-folding flag", () => {
  const lower = { ...hop("ReadMe.md"), ignorePathCase: true as const };
  const upper = { ...hop("README.md"), ignorePathCase: true as const };
  assert.notEqual(changeSetHash([lower]), changeSetHash([upper]));
  assert.equal(changeSetHash([lower]), changeSetHash([{ ...lower }]));
  assert.equal(changeSetHash([lower]), changeSetHash([{ ...lower, path: lower.path.replace("ReadMe.md", "./ReadMe.md") }]));
  assert.notEqual(changeSetHash([lower]), changeSetHash([hop("ReadMe.md")]));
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

function textHop(before: string, after: string) {
  return makeHop(path.resolve("a.txt"), "a.txt", false, "overwrite", Buffer.from(before), Buffer.from(after));
}

test("BOM additions and removals are visible with or without text changes", () => {
  for (const [before, after, message] of [
    ["", "\uFEFF", "BOM added"],
    ["\uFEFF", "", "BOM removed"],
    ["a\n", "\uFEFFb\r\n", "BOM added"],
    ["\uFEFFa\n", "b\r\n", "BOM removed"],
  ] as const) {
    assert.deepEqual(textHop(before, after).formatChange, [message]);
  }
  assert.deepEqual(textHop("\uFEFFa\n", "\uFEFFb\n").formatChange, []);
});

test("different binary bytes have a visible format-only hop", () => {
  const binaryHop = (before: Uint8Array | undefined, after: Uint8Array) =>
    makeHop(path.resolve("a.bin"), "a.bin", false, before ? "overwrite" : "create", before, after);
  const old = Uint8Array.of(0, 1);
  const next = Uint8Array.of(0, 2);
  assert.deepEqual(binaryHop(old, next).hunks, []);
  assert.deepEqual(binaryHop(old, next).formatChange, ["Binary bytes changed"]);
  assert.deepEqual(binaryHop(undefined, next).formatChange, ["Binary bytes changed"]);
  assert.deepEqual(binaryHop(old, old.slice()).formatChange, []);
});

test("presentation charges format-only hops against the 200-line soft cap", () => {
  const endingChange = textHop("a\r\n".repeat(100), "a\n".repeat(100));
  const bomChange = textHop("a", "\uFEFFa");
  assert.deepEqual([endingChange.added, endingChange.removed], [100, 100]);
  assert.deepEqual([bomChange.added, bomChange.removed], [0, 0]);
  assert.deepEqual(partsOf({ hops: [endingChange, bomChange], hash: "" }).map((part) => part.hopIndexes), [[0], [1]]);
  assert.deepEqual(partsOf({ hops: [bomChange, endingChange], hash: "" }).map((part) => part.hopIndexes), [[0], [1]]);
});

test("presentation splits 402 ending-only changes at the 400-line hard cap", () => {
  const hop = textHop("a\r\n".repeat(201), "a\n".repeat(201));
  assert.deepEqual([hop.added, hop.removed], [201, 201]);
  const parts = partsOf({ hops: [hop], hash: "" });
  assert.deepEqual(parts.map(changedIn), [400, 2]);
  assert.ok(parts.every((part) => part.continued));
  assert.deepEqual(parts.flatMap(linesIn), hop.hunks.flatMap((hunk) => hunk.lines));
});

const endings = { lf: "\n", crlf: "\r\n", cr: "\r", none: "" } as const;

function rawLines(text: string): string[] {
  const fields = text.replace(/^\uFEFF/, "").split(/(\r\n|\r|\n)/);
  const lines = [];
  for (let i = 0; i < fields.length - 1; i += 2) lines.push(fields[i]! + fields[i + 1]!);
  if (fields.at(-1)) lines.push(fields.at(-1)!);
  return lines;
}

function reconstruct(before: string, after: string, { hunks, formatChange }: runtime.Hop, label: string): Buffer {
  const old = rawLines(before);
  const next = rawLines(after);
  const result: string[] = [];
  let oldOffset = 0;
  for (const hunk of hunks) {
    assert.equal(hunk.oldLines, hunk.lines.filter(({ op }) => op !== "add").length, label);
    assert.equal(hunk.newLines, hunk.lines.filter(({ op }) => op !== "del").length, label);
    const start = hunk.oldStart - Number(hunk.oldLines > 0);
    assert.ok(start >= oldOffset && start <= old.length, label);
    result.push(...old.slice(oldOffset, start));
    oldOffset = start;
    assert.equal(hunk.newStart, result.length + Number(hunk.newLines > 0), label);
    for (const line of hunk.lines) {
      assert.doesNotMatch(line.text, /[\r\n]/, label);
      assert.equal(line.oldNo, line.op === "add" ? undefined : oldOffset + 1, label);
      assert.equal(line.newNo, line.op === "del" ? undefined : result.length + 1, label);
      const oldLine = line.op === "add" ? undefined : old[oldOffset++];
      if (line.op === "ctx") {
        assert.equal(line.text, oldLine?.replace(/(?:\r\n|\r|\n)$/, ""), label);
        assert.equal(oldLine, next[result.length], label);
        result.push(oldLine!);
      } else {
        assert.ok(line.eol !== undefined && Object.hasOwn(endings, line.eol), label);
        const raw = line.text + endings[line.eol];
        if (line.op === "del") {
          assert.equal(raw, oldLine, label);
        } else {
          assert.equal(raw, next[result.length], label);
          result.push(raw);
        }
      }
    }
  }
  result.push(...old.slice(oldOffset));
  let bom = before.startsWith("\uFEFF");
  for (const change of formatChange) {
    assert.equal(change, bom ? "BOM removed" : "BOM added", label);
    bom = !bom;
  }
  return Buffer.from((bom ? "\uFEFF" : "") + result.join(""));
}

test("2500 seeded text pairs round-trip their exact bytes and check visibility and hunk positions", () => {
  let seed = 0x4a410002;
  function pick<T>(items: readonly T[]): T {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return items[(seed >>> 0) % items.length]!;
  }
  const counts = Array.from({ length: 22 }, (_, i) => i);
  const text = () => Array.from({ length: pick(counts) }, () => pick(["", "a", "b", "é"]) + pick(Object.values(endings))).join("");
  const bom = () => pick(["", "\uFEFF"]);
  for (let i = 0; i < 2_500; i++) {
    // Shared spans exercise separated hunks and omitted context as well as unrelated files.
    const shared = text();
    const before = bom() + text() + shared + text();
    const after = i % 5 === 0 ? before : i % 5 === 1 ? bom() + text() : bom() + text() + shared + text();
    const hop = textHop(before, after);
    const label = `pair ${i}: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`;
    assert.equal(hop.hunks.length > 0 || (hop.formatChange?.length ?? 0) > 0, before !== after, label);
    const expectedFormat = before.startsWith("\uFEFF") === after.startsWith("\uFEFF") ? []
      : [after.startsWith("\uFEFF") ? "BOM added" : "BOM removed"];
    assert.deepEqual(hop.formatChange, expectedFormat, label);
    assert.deepEqual(reconstruct(before, after, hop, label), Buffer.from(after), label);
  }
});

/** Diffs a large pair through a hop, checks every hunk line and the rebuilt bytes, and returns the hunks. */
function bigDiff(before: string, after: string, label: string): runtime.Hunk[] {
  const hop = textHop(before, after);
  assert.deepEqual(reconstruct(before, after, hop, label), Buffer.from(after), label);
  return hop.hunks;
}

function shape(hunks: runtime.Hunk[]) {
  return hunks.map(({ oldStart, oldLines, newStart, newLines, approximate }) =>
    [oldStart, oldLines, newStart, newLines, approximate === true]);
}

function changedLines(hunks: runtime.Hunk[]) {
  return hunks.flatMap((hunk) => hunk.lines.filter(({ op }) => op !== "ctx"));
}

function joined(lines: readonly string[], ending = "\n"): string {
  return lines.map((line) => line + ending).join("");
}

const numbered = (count: number) => Array.from({ length: count }, (_, i) => `line-${i}`);
// Mostly repeated lines; a unique procedure header every 1,000 lines.
const repetitive = (count: number) => Array.from({ length: count }, (_, i) =>
  i % 1_000 === 0 ? `PROCEDURE p${i};` : ["END;", "", "  x := 0;"][i % 3]!);

test("edits at both ends of 100,000 lines stay exact and small with true line numbers", { timeout: 20_000 }, () => {
  const lines = numbered(100_000);
  const after = lines.slice();
  after[1] = "edited-1";
  after[99_998] = "edited-99998";
  const hunks = bigDiff(joined(lines), joined(after), "both ends");
  assert.deepEqual(shape(hunks), [[1, 5, 1, 5, false], [99_996, 5, 99_996, 5, false]]);
  assert.deepEqual(changedLines(hunks), [
    { op: "del", oldNo: 2, text: "line-1", eol: "lf" },
    { op: "add", newNo: 2, text: "edited-1", eol: "lf" },
    { op: "del", oldNo: 99_999, text: "line-99998", eol: "lf" },
    { op: "add", newNo: 99_999, text: "edited-99998", eol: "lf" },
  ]);
});

test("far-apart edits among mostly duplicate lines anchor on the unique ones and stay exact", { timeout: 20_000 }, () => {
  const lines = repetitive(100_000);
  const after = lines.slice();
  after[9] = "END; -- a";
  after[95_004] = "END; -- b";
  const hunks = bigDiff(joined(lines), joined(after), "duplicates");
  assert.deepEqual(shape(hunks), [[7, 7, 7, 7, false], [95_002, 7, 95_002, 7, false]]);
  assert.deepEqual(changedLines(hunks), [
    { op: "del", oldNo: 10, text: "END;", eol: "lf" },
    { op: "add", newNo: 10, text: "END; -- a", eol: "lf" },
    { op: "del", oldNo: 95_005, text: "END;", eol: "lf" },
    { op: "add", newNo: 95_005, text: "END; -- b", eol: "lf" },
  ]);
});

test("a large file with no unique lines, changed everywhere, falls back to one approximate hunk", { timeout: 20_000 }, () => {
  // Every text line occurs twice and the shared blank lines repeat, so nothing can anchor.
  const lines = (tag: string) => Array.from({ length: 50_000 }, (_, i) => i % 2 ? "" : `${tag}-${Math.floor(i / 4)}`);
  const hunks = bigDiff(joined(lines("old")), joined(lines("new")), "no anchors");
  assert.deepEqual(shape(hunks), [[1, 50_000, 1, 50_000, true]]);
  assert.equal(changedLines(hunks).length, 2 * 49_999);
});

test("edits right next to an anchor line keep the anchor as context", { timeout: 20_000 }, () => {
  const lines = repetitive(100_000);
  const after = lines.slice();
  after[5] = "start";
  after[99_995] = "finish";
  // Replace the line before the unique header at 50,000 and delete the line after it.
  after[49_999] = "before the anchor";
  after.splice(50_001, 1);
  const hunks = bigDiff(joined(lines), joined(after), "adjacent");
  assert.deepEqual(shape(hunks), [
    [3, 7, 3, 7, false], [49_997, 9, 49_997, 8, false], [99_993, 7, 99_992, 7, false],
  ]);
  assert.deepEqual(hunks[1]!.lines.slice(3, 6), [
    { op: "del", oldNo: 50_000, text: lines[49_999], eol: "lf" },
    { op: "add", newNo: 50_000, text: "before the anchor", eol: "lf" },
    { op: "ctx", oldNo: 50_001, newNo: 50_001, text: "PROCEDURE p50000;" },
  ]);
  assert.deepEqual(hunks[1]!.lines[6], { op: "del", oldNo: 50_002, text: lines[50_001], eol: "lf" });
});

test("insertions at the very start and very end of 100,000 lines are two exact hunks", { timeout: 20_000 }, () => {
  const before = joined(numbered(100_000));
  const hunks = bigDiff(before, "new first\n" + before + "new last\n", "start and end");
  assert.deepEqual(shape(hunks), [[1, 3, 1, 4, false], [99_998, 3, 99_999, 4, false]]);
  assert.deepEqual(changedLines(hunks), [
    { op: "add", newNo: 1, text: "new first", eol: "lf" },
    { op: "add", newNo: 100_002, text: "new last", eol: "lf" },
  ]);
});

test("scattered edits in large CRLF and mixed-ending files are exact, including an ending-only edit", { timeout: 20_000 }, () => {
  const lines = numbered(100_000);
  const crlf = lines.slice();
  crlf.splice(0, 1);
  crlf[99_998] = "last edited";
  const crlfHunks = bigDiff(joined(lines, "\r\n"), joined(crlf, "\r\n"), "crlf");
  assert.deepEqual(shape(crlfHunks), [[1, 4, 1, 3, false], [99_997, 4, 99_996, 4, false]]);
  assert.deepEqual(changedLines(crlfHunks), [
    { op: "del", oldNo: 1, text: "line-0", eol: "crlf" },
    { op: "del", oldNo: 100_000, text: "line-99999", eol: "crlf" },
    { op: "add", newNo: 99_999, text: "last edited", eol: "crlf" },
  ]);

  const endings = ["\r\n", "\n", "\r"];
  const mixed = (texts: string[], ends: string[]) => texts.map((text, i) => text + ends[i]!).join("");
  const ends = lines.map((_, i) => endings[i % 3]!);
  const newEnds = ends.slice();
  newEnds[2] = "\r\n";
  const texts = lines.slice();
  texts[99_000] = "edited";
  const mixedHunks = bigDiff(mixed(lines, ends), mixed(texts, newEnds), "mixed");
  assert.deepEqual(shape(mixedHunks), [[1, 6, 1, 6, false], [98_998, 7, 98_998, 7, false]]);
  assert.deepEqual(changedLines(mixedHunks), [
    { op: "del", oldNo: 3, text: "line-2", eol: "cr" },
    { op: "add", newNo: 3, text: "line-2", eol: "crlf" },
    { op: "del", oldNo: 99_001, text: "line-99000", eol: "crlf" },
    { op: "add", newNo: 99_001, text: "edited", eol: "crlf" },
  ]);
});

test("two unique lines that swap places far apart cannot cross anchors and stay exact", { timeout: 20_000 }, () => {
  const lines = numbered(100_000);
  const after = lines.slice();
  [after[10], after[90_000]] = [after[90_000]!, after[10]!];
  const hunks = bigDiff(joined(lines), joined(after), "crossing");
  assert.ok(hunks.every((hunk) => !hunk.approximate));
  assert.equal(hunks.length, 2);
  assert.equal(changedLines(hunks).length, 4);
});

test("a stretch between anchors that is still too long is split again at its own unique lines", { timeout: 20_000 }, () => {
  // Each line of the two halves repeats in the other, so the first split finds few anchors.
  const half = numbered(30_000);
  const lines = [...half, "separator", ...half];
  const after = lines.slice();
  after[1_000] = "edit-a";
  after[20_000] = "edit-b";
  after[32_001] = "edit-c";
  after[52_001] = "edit-d";
  const hunks = bigDiff(joined(lines), joined(after), "recursion");
  assert.deepEqual(shape(hunks), [1_001, 20_001, 32_002, 52_002].map((n) => [n - 3, 7, n - 3, 7, false]));
  assert.deepEqual(changedLines(hunks).filter(({ op }) => op === "add").map(({ text }) => text),
    ["edit-a", "edit-b", "edit-c", "edit-d"]);
});

test("only the stretch with no anchors is approximate; edits elsewhere stay exact", { timeout: 20_000 }, () => {
  const lines = numbered(100_000);
  const after = lines.slice();
  after[4] = "edit-start";
  for (let i = 50_000; i < 62_000; i++) after[i] = `fresh-${i}`;
  after[99_990] = "edit-end";
  const hunks = bigDiff(joined(lines), joined(after), "partial");
  assert.deepEqual(shape(hunks), [
    [2, 7, 2, 7, false], [49_998, 12_006, 49_998, 12_006, true], [99_988, 7, 99_988, 7, false],
  ]);
  assert.deepEqual(changedLines([hunks[0]!, hunks[2]!]), [
    { op: "del", oldNo: 5, text: "line-4", eol: "lf" },
    { op: "add", newNo: 5, text: "edit-start", eol: "lf" },
    { op: "del", oldNo: 99_991, text: "line-99990", eol: "lf" },
    { op: "add", newNo: 99_991, text: "edit-end", eol: "lf" },
  ]);
});

test("approximate lines past the per-hop listing limit are counted as gaps, and presentation keeps them (R2-1)", { timeout: 20_000 }, () => {
  const edge = runtime.APPROXIMATE_EDGE_LINES;
  assert.equal(runtime.MAX_APPROXIMATE_LINES, 250_000);
  // Two stretches with no anchors, split at one shared unique line: 200,000 lines fit the limit, the next 60,000 do not.
  const before = "keep\n" + "o\n".repeat(100_000) + "SEP\n" + "p\n".repeat(30_000) + "tail\n";
  const after = "keep\n" + "n\n".repeat(100_000) + "SEP\n" + "q\n".repeat(30_000) + "tail\n";
  const hop = textHop(before, after);
  assert.deepEqual([hop.removed, hop.added], [130_000, 130_000]);
  assert.equal(hop.hunks.length, 1);
  const [hunk] = hop.hunks;
  assert.deepEqual(shape(hop.hunks), [[1, 130_003, 1, 130_003, true]]);
  assert.equal(hunk!.lines.length, 1 + 200_000 + 1 + 4 * edge + 1);
  assert.deepEqual(hunk!.omitted, [
    { at: 200_002 + edge, op: "del", count: 30_000 - 2 * edge },
    { at: 200_002 + 3 * edge, op: "add", count: 30_000 - 2 * edge },
  ]);
  assert.deepEqual(hunk!.lines[200_001], { op: "ctx", oldNo: 100_002, newNo: 100_002, text: "SEP" });
  assert.deepEqual(hunk!.lines[200_002 + edge - 1], { op: "del", oldNo: 100_002 + edge, text: "p", eol: "lf" });
  assert.deepEqual(hunk!.lines[200_002 + edge], { op: "del", oldNo: 130_002 - edge + 1, text: "p", eol: "lf" });
  assert.deepEqual(hunk!.lines[200_002 + 2 * edge], { op: "add", newNo: 100_003, text: "q", eol: "lf" });
  assert.deepEqual(hunk!.lines[200_002 + 3 * edge], { op: "add", newNo: 130_002 - edge + 1, text: "q", eol: "lf" });
  assert.deepEqual(hunk!.lines.at(-1), { op: "ctx", oldNo: 130_003, newNo: 130_003, text: "tail" });

  const parts = partsOf({ hops: [hop], hash: "" });
  assert.equal(parts.length, 501);
  assert.ok(parts.every((part) => part.continued && changedIn(part) <= 400));
  const pieces = parts.flatMap((part) => part.hunks.map(({ hunk: piece }) => piece));
  assert.deepEqual(pieces.flatMap((piece) => piece.lines), hunk!.lines);
  assert.ok(pieces.every((piece) => piece.approximate === true));
  assert.deepEqual(pieces.map((piece) => [piece.oldLines, piece.newLines]).reduce(([o, n], [a, b]) => [o + a!, n + b!]), [130_003, 130_003]);
  const last = pieces.at(-1)!;
  assert.deepEqual(last.omitted, [{ at: edge, op: "del", count: 30_000 - 2 * edge }, { at: 3 * edge, op: "add", count: 30_000 - 2 * edge }]);
  assert.deepEqual([last.oldStart, last.oldLines, last.newStart, last.newLines], [100_003, 30_001, 100_003, 30_001]);
  assert.ok(pieces.slice(0, -1).every((piece) => piece.omitted === undefined));
});

test("presentation keeps the approximate flag on every piece of a split approximate hunk (N2)", () => {
  const surround = (middle: string) => "start\n".repeat(20) + middle.repeat(2_000) + "end\n".repeat(20);
  const hunks = diffLines(surround("old\n"), surround("new\n"));
  assert.equal(hunks.length, 1);
  assert.equal(hunks[0]!.approximate, true);
  const parts = partsOf({ hops: [hop("a.txt", hunks)], hash: "" });
  assert.equal(parts.length, 10);
  assert.ok(parts.every((part) => part.continued && part.hunks.every(({ hunk: piece }) => piece.approximate === true)));
  assert.deepEqual(parts.flatMap(linesIn), hunks[0]!.lines);
});

test("hunks whose context ranges just touch are merged; one more shared line keeps them apart (N10)", () => {
  const lines = Array.from({ length: 16 }, (_, i) => `L${i + 1}`);
  const edited = (at: number[]) => joined(lines.map((line, i) => at.includes(i + 1) ? `X${i + 1}` : line));
  // Six shared lines between the edits: the two three-line contexts meet exactly.
  assert.deepEqual(shape(diffLines(joined(lines), edited([2, 9]))), [[1, 12, 1, 12, false]]);
  // Seven shared lines: one line separates the contexts, so the hunks stay apart.
  assert.deepEqual(shape(diffLines(joined(lines), edited([2, 10]))), [[1, 5, 1, 5, false], [7, 7, 7, 7, false]]);
});

test("the whole-diff work budget stops a cascade of one-anchor splits from taking quadratic time", { timeout: 120_000 }, () => {
  // Each stretch has one anchor near its start (old = x1 a0 x2 x1 x3 x2 …, new = y1 a0 y2 x1 y3 x2 …), so each
  // split leaves almost the whole stretch to split again. Charging each stretch's length bounds the cascade:
  // without that charge this input took about 24 s here (the reviewer measured 85 s), over ten times the bound.
  const pairs = 60_000;
  const old = ["x1", "a0"];
  const next = ["y1", "a0"];
  for (let k = 2; k <= pairs; k++) {
    old.push(`x${k}`, `x${k - 1}`);
    next.push(`y${k}`, `x${k - 1}`);
  }
  const started = performance.now();
  diffLines(joined(old), joined(next));
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 2_000, `took ${Math.round(elapsed)} ms`);
  assert.deepEqual(shape(bigDiff(joined(old), joined(next), "staircase")), [[1, 2 * pairs, 1, 2 * pairs, true]]);
});
