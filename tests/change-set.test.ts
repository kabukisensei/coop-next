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
