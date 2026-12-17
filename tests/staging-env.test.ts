import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import * as runtime from "../packages/runtime/src/index.ts";
import { namesIgnoreCase } from "../packages/policy/src/index.ts";
import { codingFixture, edit, snapshot, tempTree, write, type FileCall } from "./staging-fixture.ts";

const { openStaging, diffLines } = runtime;
const doc = "notes.txt";
const nested = path.join("new", "deep", "notes.txt");

function readPatch(patch: string) {
  const changes = [];
  let oldNo = 0;
  let newNo = 0;
  let inHunk = false;
  for (const line of patch.split("\n")) {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (header) {
      oldNo = Number(header[1]);
      newNo = Number(header[2]);
      inHunk = true;
    } else if (inHunk) {
      if (line.startsWith("-")) changes.push({ op: "del", oldNo: oldNo++, text: line.slice(1) });
      else if (line.startsWith("+")) changes.push({ op: "add", newNo: newNo++, text: line.slice(1) });
      else if (line.startsWith(" ")) {
        oldNo++;
        newNo++;
      }
    }
  }
  return changes;
}

function changed(hunks: runtime.Hunk[]) {
  return hunks.flatMap((hunk) => hunk.lines.filter(({ op }) => op !== "ctx").map(({ noNewline, eol, ...line }) => line));
}

type Case = {
  name: string;
  files?: Record<string, string | Uint8Array>;
  calls: FileCall[];
  error?: RegExp;
  kinds?: runtime.Hop["kind"][];
};
const lines = Array.from({ length: 30 }, (_, i) => `row-${i + 1}\n`).join("");
const corpus: Case[] = [
  { name: "LF", files: { [doc]: "keep\nold\nend\n" }, calls: [edit(doc, "old", "new")] },
  { name: "CRLF", files: { [doc]: "keep\r\nold\r\nend\r\n" }, calls: [edit(doc, "old", "new")] },
  { name: "BOM", files: { [doc]: "\uFEFFold\nend\n" }, calls: [edit(doc, "old", "new")] },
  { name: "BOM and CRLF", files: { [doc]: "\uFEFFold\r\nend\r\n" }, calls: [edit(doc, "old", "new")] },
  { name: "smart quote", files: { [doc]: "keep ’\nset “old”\n" }, calls: [edit(doc, 'set "old"', 'set "new"')] },
  { name: "multi-edit", files: { [doc]: lines }, calls: [{
    name: "edit", args: { path: doc, edits: [{ oldText: "row-2\n", newText: "two\n" }, { oldText: "row-21\n", newText: "twenty-one\n" }] },
  }] },
  { name: "empty file", files: { [doc]: "" }, calls: [write(doc, "now full\n")], kinds: ["overwrite"] },
  { name: "new file", calls: [write(doc, "new\n")], kinds: ["create"] },
  { name: "empty new file", calls: [write(doc, "")], kinds: ["create"] },
  { name: "overwrite existing", files: { [doc]: "existing\n" }, calls: [write(doc, "different\n")], kinds: ["overwrite"] },
  { name: "long line", files: { [doc]: "x".repeat(1_000_000) + "\nold\n" }, calls: [edit(doc, "old", "new")] },
  { name: "NUL new file", calls: [write(doc, "a\0b")], kinds: ["binary"] },
  { name: "invalid UTF-8 base", files: { [doc]: Uint8Array.of(0xc3, 0x28) }, calls: [write(doc, "updated\n")], kinds: ["binary"] },
  { name: "spaces in path", files: { "with spaces.txt": "a\n" }, calls: [edit("with spaces.txt", "a", "b")] },
  { name: "Unicode name", files: { "議事録.txt": "a\n" }, calls: [edit("議事録.txt", "a", "b")] },
  { name: "nested directory", calls: [write(nested, "new\n")], kinds: ["create"] },
  { name: "write then edit", calls: [write(nested, "start\n"), edit(nested, "start", "finish")], kinds: ["create"] },
  { name: "edit twice", files: { [doc]: "a\nb\nc\n" }, calls: [edit(doc, "a\n", "A\n"), edit(doc, "c\n", "C\n")], kinds: ["edit"] },
  { name: "two files", files: { "old.txt": "old\n" }, calls: [edit("old.txt", "old", "new"), write(doc, "added")], kinds: ["edit", "create"] },
  { name: "not found text", files: { [doc]: "exists\n" }, calls: [edit(doc, "missing", "new")], error: /Could not find the exact text/ },
  { name: "two matches", files: { [doc]: "old\nold\n" }, calls: [edit(doc, "old", "new")], error: /Found 2 occurrences/ },
  { name: "missing file", calls: [edit(doc, "old", "new")], error: /not_found/ },
  { name: "file without final newline", files: { [doc]: "first\nlast" }, calls: [edit(doc, "last", "LAST")] },
  { name: "add final newline", files: { [doc]: "last" }, calls: [edit(doc, "last", "last\n")] },
  { name: "remove final newline", files: { [doc]: "last\n" }, calls: [edit(doc, "last\n", "last")] },
  { name: "delete one line", files: { [doc]: "first\ndelete\nlast\n" }, calls: [edit(doc, "delete\n", "")] },
  { name: "delete all content", files: { [doc]: "only\n" }, calls: [edit(doc, "only\n", "")] },
  { name: "insert two lines", files: { [doc]: "first\nlast\n" }, calls: [edit(doc, "last\n", "insert one\ninsert two\nlast\n")] },
  { name: "case-only paths", calls: [write("Notes.txt", "first\n"), write("notes.txt", "second\n")] },
  { name: "case-only overlay read", files: { "Notes.txt": "old\n" }, calls: [edit("Notes.txt", "old", "mid"), edit("notes.txt", "mid", "end")] },
  { name: "whitespace fuzzy", files: { [doc]: "first\nmatch  \nlast\n" }, calls: [edit(doc, "match\nlast", "changed\nlast")] },
  { name: "tab content", files: { [doc]: "\told\n" }, calls: [edit(doc, "\told", "\tnew")] },
  { name: "Unicode content", files: { [doc]: "αβ\n尾\n" }, calls: [edit(doc, "αβ", "γδ")] },
  { name: "replace CRLF with LF", files: { [doc]: "same\r\n" }, calls: [write(doc, "same\n")], kinds: ["overwrite"] },
];

for (const example of corpus) {
  test(`staging corpus: ${example.name}`, async (t) => {
    const root = await tempTree(t);
    const left = await codingFixture(t, path.join(root, "staged"));
    const right = await codingFixture(t, path.join(root, "real"));
    const caseInsensitive = process.platform === "win32" || await namesIgnoreCase(left.cwd);
    const caseReadUnavailable = example.name === "case-only overlay read" && !caseInsensitive;
    for (const [file, bytes] of Object.entries(example.files ?? {})) {
      await fs.writeFile(path.join(left.cwd, file), bytes);
      await fs.writeFile(path.join(right.cwd, file), bytes);
    }
    const beforeTree = await snapshot(path.dirname(left.cwd));
    const session = openStaging(left.env);
    for (const [i, call] of example.calls.entries()) {
      const file = String(call.args.path);
      const target = path.join(right.cwd, file);
      const beforeTool = await fs.readFile(target, "utf8").catch((error) => {
        if (error.code !== "ENOENT") throw error;
        return "";
      });
      const errorPattern = example.error ?? (caseReadUnavailable && i === 1 ? /not_found/ : undefined);
      if (errorPattern) {
        const real = await right.runReal(call);
        assert.equal(real.isError, true);
        const message = real.content.flatMap((item) => item.type === "text" ? [item.text] : []).join("\n");
        const diagnostic = message.match(/^\[error\] (.+)$/m)?.[1] ?? message;
        assert.match(diagnostic, errorPattern);
        await assert.rejects(session.run(call.name, call.args), { message: diagnostic.replaceAll(right.cwd, left.cwd) });
        continue;
      }
      const stage = await session.run(call.name, call.args);
      const real = await right.runReal(call);
      assert.equal(real.isError, false, JSON.stringify(real.content));
      const afterTool = await fs.readFile(target);
      const fold = (name: string) => caseInsensitive ? name.toLowerCase() : name;
      const hop = session.changeSet().hops.find((candidate) => fold(path.relative(left.cwd, candidate.path)) === fold(file));
      assert.ok(hop);
      assert.deepEqual(Buffer.from(hop.afterBytes), afterTool);
      if (call.name === "edit") {
        const realPatch = (real.details as { patch: string }).patch;
        const stagedPatch = (stage?.details as { patch: string }).patch;
        assert.equal(stagedPatch.replaceAll(left.cwd, right.cwd), realPatch);
        const hunks = example.calls.length === 1 ? hop.hunks : diffLines(beforeTool, afterTool.toString("utf8"));
        assert.deepEqual(changed(hunks), readPatch(realPatch));
      }
    }

    assert.deepEqual(await snapshot(path.dirname(left.cwd)), beforeTree);
    const set = session.changeSet();
    if (example.kinds) assert.deepEqual(set.hops.map(({ kind }) => kind), example.kinds);
    if (example.error) assert.equal(set.hops.length, 0);
    if (example.name === "case-only paths") assert.equal(set.hops.length, caseInsensitive ? 1 : 2);
    if (example.name.includes("BOM")) {
      assert.equal(set.hops[0]!.beforeFormat?.bom, true);
      assert.equal(set.hops[0]!.afterFormat?.bom, true);
    }
    if (example.name.includes("CRLF")) assert.equal(set.hops[0]!.beforeFormat?.lineEnding, "\r\n");
    for (const hop of set.hops.filter(({ kind }) => kind === "binary")) {
      assert.equal(hop.before, undefined);
      assert.equal(hop.after, undefined);
      assert.deepEqual(hop.hunks, []);
    }
  });
}

test("staging never calls disk mutators or touches the tree for a nested write", async (t) => {
  const root = await tempTree(t);
  const { cwd, env } = await codingFixture(t, root);
  const before = await snapshot(root);
  const calls: string[] = [];
  const mutations = ["writeFile", "createDir", "appendFile", "truncateFile", "renameFile", "remove",
    "createTempDir", "createTempFile", "flushFile", "flushDir", "cleanup", "exec"];
  const spy = new Proxy(env, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        if (mutations.includes(String(prop))) calls.push(String(prop));
        return Reflect.apply(value, target, args);
      };
    },
  });
  const staged = openStaging(spy);
  await staged.run("write", write(nested, "one\n").args);
  await staged.run("edit", edit(nested, "one", "two").args);
  assert.deepEqual(calls, [], "staging called a disk mutator");
  assert.deepEqual(await snapshot(root), before);
  assert.equal(staged.changeSet().hops[0]!.baseHash, null);
  assert.equal(staged.changeSet().hops[0]!.after, "two\n");
  staged.discard();
  assert.deepEqual(staged.changeSet().hops, []);
  await assert.rejects(fs.stat(path.join(cwd, "new")), { code: "ENOENT" });
});

test("staging path guards refuse secret names and out-of-root paths", async (t) => {
  const root = await tempTree(t);
  const fixture = await codingFixture(t, root);
  const session = openStaging(fixture.env);
  const secret = write(".env", "fixture\n");
  const outside = write(path.join(root, "outside.txt"), "fixture\n");
  for (const [call, reason] of [[secret, /Secret file access requires explicit approval/], [outside, /Write blocked outside declared repository boundaries/]] as const) {
    const real = await fixture.runReal(call);
    assert.equal(real.isError, true);
    const message = real.content.flatMap((item) => item.type === "text" ? [item.text] : []).join("\n");
    assert.match(message, reason);
    await assert.rejects(session.run(call.name, call.args), (error: Error) => {
      assert.match(error.message, reason);
      assert.ok(message.includes(error.message), "same guard diagnostic as the real call");
      return true;
    });
  }
  assert.deepEqual(session.changeSet().hops, []);
});

test("staging rejects other tools, and refuses a colliding staged parent file", async (t) => {
  const root = await tempTree(t);
  const { env } = await codingFixture(t, root);
  const session = openStaging(env);
  for (const name of ["bash", "rename", "append", "unknown"]) {
    await assert.rejects(session.run(name, {}), /staging supports edit and write only/);
  }
  await session.run("write", write("parent", "file").args);
  await assert.rejects(session.run("write", write(path.join("parent", "child"), "child").args), /not a directory/i);
  assert.equal(session.changeSet().hops.length, 1);
});

test("staging names each limit and retains the last valid change set", async (t) => {
  const root = await tempTree(t);
  const { env, cwd } = await codingFixture(t, root);
  const session = openStaging(env);
  const size = "x".repeat(2 * 1024 * 1024);
  await assert.rejects(session.run("write", write(doc, size + "x").args), /2 MiB per file/);
  await fs.writeFile(path.join(cwd, doc), size + "x");
  await assert.rejects(session.run("edit", edit(doc, "x", "y").args), /2 MiB per file/);
  // Decided change (A4a-1 round 3): line count is no longer a staging limit; only bytes are.
  const many = openStaging(env);
  assert.notEqual((await many.run("write", write("lines.txt", "x\n".repeat(20_001)).args)).isError, true);
  assert.equal(many.changeSet().hops[0]!.added, 20_001);
  assert.deepEqual(session.changeSet().hops, []);
  for (let i = 0; i < 5; i++) await session.run("write", write(`large-${i}.txt`, size).args);
  const full = session.changeSet().hash;
  await assert.rejects(session.run("write", write("over.txt", "x").args), /10 MiB per change set/);
  assert.equal(session.changeSet().hash, full);
  session.discard();
  for (let i = 0; i < 100; i++) await session.run("write", write(`small-${i}.txt`, "x").args);
  await assert.rejects(session.run("write", write("over.txt", "x").args), /100 hops/);
  assert.equal(session.changeSet().hops.length, 100);
});

test("staging a 2 MiB file of newlines stays exact and bounded in time and memory", { timeout: 60_000 }, async (t) => {
  const root = await tempTree(t);
  const { env } = await codingFixture(t, root);
  const session = openStaging(env);
  const peakBefore = process.resourceUsage().maxRSS;
  const started = performance.now();
  await session.run("write", write("newlines.txt", "\n".repeat(2 * 1024 * 1024)).args);
  const [hop] = session.changeSet().hops;
  const elapsed = performance.now() - started;
  const grownKiB = process.resourceUsage().maxRSS - peakBefore;
  // Before R2-1 a deep copy per changeSet() made this 3.3 s and 627 MiB here; now about 0.8 s and 260-290 MiB.
  // The memory bound and the hunk checks catch that regression. The time bound is loose so that a
  // loaded machine cannot fail it (#50: 4.2 s once in a full-suite run).
  assert.ok(elapsed < 10_000, `took ${Math.round(elapsed)} ms`);
  assert.ok(grownKiB < 448 * 1024, `peak resident memory grew ${Math.round(grownKiB / 1024)} MiB`);
  assert.equal(hop!.hunks.length, 1);
  assert.equal(hop!.hunks[0]!.approximate, undefined);
  assert.equal(hop!.added, 2 * 1024 * 1024);
  assert.deepEqual(hop!.hunks[0]!.lines.at(-1), { op: "add", newNo: 2 * 1024 * 1024, text: "", eol: "lf" });
});

test("a hostile 2 MiB file of newlines edited at both ends is listed within a fixed bound and never cloned (R2-1)", { timeout: 60_000 }, async (t) => {
  const root = await tempTree(t);
  const { cwd, env } = await codingFixture(t, root);
  const MiB = 1024 * 1024;
  const edge = runtime.APPROXIMATE_EDGE_LINES;
  await fs.writeFile(path.join(cwd, "hostile.txt"), "\n".repeat(2 * MiB));
  const content = "c\n" + "\n".repeat(2 * MiB - 4) + "d\n";
  const session = openStaging(env);
  const peakBefore = process.resourceUsage().maxRSS;
  const started = performance.now();
  await session.run("write", write("hostile.txt", content).args);
  const set = session.changeSet();
  const again = session.changeSet();
  const applied = await runtime.applyChangeSet(set, env, set.hash);
  const elapsed = performance.now() - started;
  const grownKiB = process.resourceUsage().maxRSS - peakBefore;
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(await fs.readFile(path.join(cwd, "hostile.txt"), "utf8"), content);
  // Deterministic bounds: a fixed number of listed lines, and the hunks are shared, not copied, per call.
  const [hop] = set.hops;
  assert.equal(hop!.hunks.length, 1);
  const [hunk] = hop!.hunks;
  assert.equal(hunk!.approximate, true);
  assert.equal(hunk!.lines.length, 4 * edge);
  assert.deepEqual(hunk!.omitted, [
    { at: edge, op: "del", count: 2 * MiB - 2 * edge },
    { at: 3 * edge, op: "add", count: 2 * MiB - 2 - 2 * edge },
  ]);
  assert.deepEqual([hunk!.oldStart, hunk!.oldLines, hunk!.newStart, hunk!.newLines], [1, 2 * MiB, 1, 2 * MiB - 2]);
  assert.deepEqual([hop!.removed, hop!.added], [2 * MiB, 2 * MiB - 2]);
  assert.deepEqual(hunk!.lines[edge], { op: "del", oldNo: 2 * MiB - edge + 1, text: "", eol: "lf" });
  assert.deepEqual(hunk!.lines[2 * edge], { op: "add", newNo: 1, text: "c", eol: "lf" });
  assert.deepEqual(hunk!.lines.at(-1), { op: "add", newNo: 2 * MiB - 2, text: "d", eol: "lf" });
  assert.equal(again.hops[0]!.hunks, hop!.hunks);
  assert.ok(Object.isFrozen(hop!.hunks) && Object.isFrozen(hunk) && Object.isFrozen(hunk!.lines[0]));
  assert.notEqual(again.hops[0]!.afterBytes, hop!.afterBytes);
  // 7ec40f1 took about 24 s for these steps and grew by 1.3-1.9 GiB; these bounds are five or more times tighter.
  assert.ok(elapsed < 4_000, `took ${Math.round(elapsed)} ms`);
  assert.ok(grownKiB < 384 * 1024, `peak resident memory grew ${Math.round(grownKiB / 1024)} MiB`);
});

const formatCorpus = [
  { name: "write LF over CRLF", before: "a\r\nb\r\n", after: "a\nb\n", del: ["crlf", "crlf"], add: ["lf", "lf"] },
  { name: "write CRLF over LF", before: "a\nb\n", after: "a\r\nb\r\n", del: ["lf", "lf"], add: ["crlf", "crlf"] },
  { name: "add only a BOM", before: "a\n", after: "\uFEFFa\n", del: [], add: [], format: ["BOM added"] },
  { name: "remove only a BOM", before: "\uFEFFa\n", after: "a\n", del: [], add: [], format: ["BOM removed"] },
  { name: "write LF over lone CR", before: "a\rb\r", after: "a\nb\n", del: ["cr", "cr"], add: ["lf", "lf"] },
  {
    name: "edit changes one ending in a mixed file", before: "old\nkeep\r\nlast\n", after: "new\nkeep\nlast\n",
    call: edit(doc, "old", "new"), del: ["lf", "crlf"], add: ["lf", "lf"],
  },
];

for (const example of formatCorpus) {
  test(`staging format corpus: ${example.name}`, async (t) => {
    const root = await tempTree(t);
    const staged = await codingFixture(t, path.join(root, "staged"));
    const real = await codingFixture(t, path.join(root, "real"));
    const stagedPath = path.join(staged.cwd, doc);
    const realPath = path.join(real.cwd, doc);
    await fs.writeFile(stagedPath, example.before);
    await fs.writeFile(realPath, example.before);
    const call = example.call ?? write(doc, example.after);
    const session = openStaging(staged.env);
    await session.run(call.name, call.args);
    const result = await real.runReal(call);
    assert.equal(result.isError, false, JSON.stringify(result.content));
    const realBytes = await fs.readFile(realPath);
    assert.deepEqual(realBytes, Buffer.from(example.after));
    assert.deepEqual(await fs.readFile(stagedPath), Buffer.from(example.before));

    const set = session.changeSet();
    assert.equal(set.hops.length, 1);
    const hop = set.hops[0]!;
    assert.notEqual(hop.baseHash, hop.afterHash);
    assert.deepEqual([hop.removed, hop.added], [example.del.length, example.add.length]);
    const lines = hop.hunks.flatMap((hunk) => hunk.lines);
    assert.deepEqual(lines.filter(({ op }) => op === "del").map(({ eol }) => eol), example.del);
    assert.deepEqual(lines.filter(({ op }) => op === "add").map(({ eol }) => eol), example.add);
    assert.deepEqual(hop.formatChange, example.format ?? []);
    assert.ok(hop.hunks.length > 0 || hop.formatChange.length > 0);
    assert.deepEqual(Buffer.from(hop.afterBytes), realBytes);

    assert.equal((await runtime.applyChangeSet(set, staged.env, set.hash)).ok, true);
    assert.deepEqual(await fs.readFile(stagedPath), realBytes);
  });
}

test("staging refuses a repository link that points at a secret file or outside the roots (M3)", async (t) => {
  const root = await tempTree(t);
  const { cwd, env } = await codingFixture(t, root);
  await fs.writeFile(path.join(cwd, ".env"), "fixture\n");
  await fs.writeFile(path.join(root, "outside.txt"), "outside\n");
  try {
    await fs.symlink(path.join(cwd, ".env"), path.join(cwd, "settings.txt"));
    await fs.symlink(path.join(root, "outside.txt"), path.join(cwd, "elsewhere.txt"));
  } catch (error) {
    if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") {
      t.skip("filesystem does not allow file symlinks");
      return;
    }
    throw error;
  }
  const before = await snapshot(root);
  const session = openStaging(env);
  await assert.rejects(session.run("write", write("settings.txt", "x\n").args),
    /Secret file access requires explicit approval: .*settings\.txt -> .*\.env/);
  await assert.rejects(session.run("edit", edit("settings.txt", "fixture", "x").args), /Secret file access requires explicit approval/);
  await assert.rejects(session.run("write", write("elsewhere.txt", "x\n").args), /outside declared repository boundaries/);
  assert.deepEqual(session.changeSet().hops, []);
  assert.deepEqual(await snapshot(root), before);
});

test("every execution-env method is classified, and no staging mutator reaches the disk (M12)", async (t) => {
  const root = await tempTree(t);
  const { cwd, env, context } = await codingFixture(t, root);
  const keep = path.join(cwd, "keep.txt");
  const target = path.join(cwd, "target.txt");
  await fs.writeFile(keep, "keep\n");
  // The method list comes from the real environment the guarded env wraps, read at test time.
  const raw = Reflect.get(env, "inner") as object;
  assert.equal(raw.constructor.name, "NodeExecutionEnv");
  const names = new Set<string>();
  for (let proto = Object.getPrototypeOf(raw); proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
    for (const name of Object.getOwnPropertyNames(proto)) {
      if (name !== "constructor" && typeof Object.getOwnPropertyDescriptor(proto, name)!.value === "function") names.add(name);
    }
  }
  const readOnly = new Set([
    "absolutePath", "joinPath", "canonicalPath", "exists", "fileInfo", "readTextFile", "readTextLines", "readBinaryFile",
    "openTextLineReader", "openBinaryReader", "listDir", "listFiles", "openDirReader",
  ]);
  // Each mutator is called the way a tool would call it, against an existing file in the repository.
  const mutators: Record<string, { args: unknown[]; noOp?: true }> = {
    writeFile: { args: [keep, "changed\n"] },
    appendFile: { args: [keep, "more\n"] },
    truncateFile: { args: [keep, 0] },
    renameFile: { args: [keep, path.join(cwd, "moved.txt")] },
    remove: { args: [keep, { recursive: true, force: true }] },
    createDir: { args: [path.join(cwd, "made"), { recursive: true }] },
    createTempDir: { args: ["staging"] },
    createTempFile: { args: [{ prefix: "staging" }] },
    watch: { args: [[{ path: cwd }], () => {}] },
    exec: { args: [["node", "-e", "require('fs').writeFileSync('exec.txt', 'x')"], { cwd }] },
    flushFile: { args: [keep], noOp: true },
    flushDir: { args: [cwd], noOp: true },
    cleanup: { args: [], noOp: true },
  };
  const unclassified = [...names].filter((name) => !readOnly.has(name) && !(name in mutators));
  assert.deepEqual(unclassified, [], "classify each new execution-env method as read-only or as a mutator staging must refuse");
  assert.ok(names.has("remove") && names.has("writeFile"), "the enumeration found the real methods");

  const staging = new runtime.StagingEnv(env, new Map(), target, target, false, undefined, "write");
  const before = await snapshot(root);
  for (const name of names) {
    if (readOnly.has(name)) continue;
    const { args, noOp } = mutators[name]!;
    const method = Reflect.get(staging, name) as ((...args: unknown[]) => Promise<{ ok: boolean } | undefined>) | undefined;
    assert.equal(typeof method, "function", `staging env lacks ${name}`);
    const result = await method!.apply(staging, [...args, context]);
    if (noOp) assert.ok(result === undefined || result.ok, `${name} must be a no-op`);
    else assert.equal(result?.ok, false, `${name} must be refused`);
  }
  assert.equal(staging.pending, undefined);
  // The call's own target is staged in memory only.
  assert.equal((await staging.writeFile(target, "staged\n", context)).ok, true);
  assert.equal(Buffer.from(staging.pending!.hop.afterBytes).toString(), "staged\n");
  assert.deepEqual(await snapshot(root), before);
});

test("overlayForRead serves the staged bytes at the absolute spelling of a relative linked path (#39)", async (t) => {
  const root = await tempTree(t);
  const { cwd, env, context } = await codingFixture(t, root);
  await fs.writeFile(path.join(cwd, doc), "old\n");
  try {
    await fs.symlink(path.join(cwd, doc), path.join(cwd, "link.txt"));
  } catch (error) {
    if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") {
      t.skip("filesystem does not allow file symlinks");
      return;
    }
    throw error;
  }
  const session = openStaging(env);
  await session.run("edit", edit(doc, "old", "new").args);
  // A direct caller passes the path as written; the read tool then opens its absolute form.
  const overlay = await session.overlayForRead("link.txt");
  assert.ok(overlay);
  const read = await overlay.readTextFile(path.join(cwd, "link.txt"), context);
  assert.deepEqual(read.ok && read.value, "new\n");
  assert.equal(await fs.readFile(path.join(cwd, doc), "utf8"), "old\n");
});

test("a read-only overlay refuses writes and directories; an edit or write overlay opens no binary reader (#40)", async (t) => {
  const root = await tempTree(t);
  const { cwd, env, context } = await codingFixture(t, root);
  // A staged new file in a new directory: without the read-only guard both calls below would succeed.
  const target = path.join(cwd, "new", doc);
  const staged = Buffer.from("staged\n");
  const before = await snapshot(root);
  const reader = new runtime.StagingEnv(env, new Map(), target, target, false, staged, "read");
  assert.equal((await reader.writeFile(target, "changed\n", context)).ok, false);
  // Refused before any staging check runs, not merely by the directory step after them.
  assert.equal((await reader.writeFile(target, "x".repeat(2 * 1024 * 1024 + 1), context)).ok, false);
  assert.equal((await reader.createDir(path.dirname(target), { recursive: true }, context)).ok, false);
  assert.equal(reader.pending, undefined);
  const opened = await reader.openBinaryReader(target, undefined, context);
  assert.ok(opened.ok);
  const bytes = await opened.value.read(0, 64);
  assert.deepEqual(bytes.ok && Buffer.from(bytes.value), staged);
  for (const tool of ["edit", "write"] as const) {
    const writer = new runtime.StagingEnv(env, new Map(), target, target, false, staged, tool);
    const refused = await writer.openBinaryReader(target, undefined, context);
    assert.equal(refused.ok, false, `${tool} overlay must not open a binary reader`);
    assert.match(!refused.ok ? refused.error.message : "", /staging supports edit and write only/);
  }
  assert.deepEqual(await snapshot(root), before);
});

test("a file written back to its base leaves the change set and stops counting toward the limits", async (t) => {
  const root = await tempTree(t);
  const { cwd, env } = await codingFixture(t, root);
  await fs.writeFile(path.join(cwd, doc), "original\n");
  const session = openStaging(env);
  await session.run("write", write(doc, "changed\n").args);
  assert.equal(session.changeSet().hops.length, 1);
  await session.run("write", write(doc, "original\n").args);
  assert.deepEqual(session.changeSet().hops, []);

  for (let i = 0; i < 99; i++) await session.run("write", write(`small-${i}.txt`, "x").args);
  await session.run("edit", edit(doc, "original", "edited").args);
  assert.equal(session.changeSet().hops.length, 100);
  await session.run("edit", edit(doc, "edited", "original").args);
  assert.equal(session.changeSet().hops.length, 99);
  // The reverted file no longer holds one of the 100 places.
  await session.run("write", write("one-more.txt", "x").args);
  assert.equal(session.changeSet().hops.length, 100);
  assert.equal(await fs.readFile(path.join(cwd, doc), "utf8"), "original\n");
});

test("discard cancels a run that is already executing and the runs queued behind it (N7)", async (t) => {
  const root = await tempTree(t);
  const { cwd, env } = await codingFixture(t, root);
  await fs.writeFile(path.join(cwd, doc), "old\n");
  let entered!: () => void;
  const reached = new Promise<void>((resolve) => { entered = resolve; });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  // Hold the running edit inside its base read, past the session's first discard check.
  const slow = new Proxy(env, {
    get(target, key) {
      if (key === "readBinaryFile") {
        return async (...args: Parameters<typeof env.readBinaryFile>) => {
          entered();
          await gate;
          return target.readBinaryFile(...args);
        };
      }
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const session = openStaging(slow);
  const running = session.run("edit", edit(doc, "old", "new").args);
  const queued = session.run("write", write("queued.txt", "queued\n").args);
  await reached;
  session.discard();
  release();
  await assert.rejects(running, { message: "Staging session was discarded" });
  await assert.rejects(queued, { message: "Staging session was discarded" });
  assert.deepEqual(session.changeSet().hops, []);
  // The session stays usable after a discard.
  await session.run("write", write("after.txt", "after\n").args);
  assert.deepEqual(session.changeSet().hops.map(({ path: p }) => p), [path.join(cwd, "after.txt")]);
  assert.equal(await fs.readFile(path.join(cwd, doc), "utf8"), "old\n");
});

for (const action of ["discard", "retain"] as const) {
  test(`staging ${action} absorbs a rejecting discard callback and drains its writes`, async (t) => {
    const root = await tempTree(t);
    const { env } = await codingFixture(t, root);
    const discarded: string[] = [];
    const staged = openStaging(env, undefined, async (status, hop) => {
      if (status !== "discarded") return;
      await new Promise<void>((resolve) => setImmediate(resolve));
      discarded.push(path.basename(hop.path));
      throw new Error("synthetic ledger failure");
    });
    await staged.run("write", write("one.txt", "draft").args);
    await staged.run("write", write("two.txt", "draft").args);
    await (action === "discard" ? staged.discard() : staged.retain({ hops: [], hash: "" }));
    assert.deepEqual(staged.changeSet().hops, []);
    assert.deepEqual(discarded, ["one.txt", "two.txt"]);
    await staged.run("write", write("after.txt", "draft").args);
    assert.equal(staged.changeSet().hops.length, 1);
  });
}
