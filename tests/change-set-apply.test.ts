import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import * as runtime from "../packages/runtime/src/index.ts";
import { namesIgnoreCase } from "../packages/policy/src/index.ts";
import { caseFoldingEnv, codingFixture, snapshot, tempTree, write } from "./staging-fixture.ts";

const { openStaging, applyChangeSet, changeSetHash } = runtime;

async function stageWrites(env: runtime.GuardedDurableEnv, files: Record<string, string>) {
  const session = openStaging(env);
  for (const [file, content] of Object.entries(files)) await session.run("write", write(file, content).args);
  return session.changeSet();
}

function spyWrites(
  env: runtime.GuardedDurableEnv,
  onWrite: (file: string, write: () => ReturnType<runtime.GuardedDurableEnv["writeFile"]>) =>
    ReturnType<runtime.GuardedDurableEnv["writeFile"]>,
) {
  return new Proxy(env, {
    get(target, key) {
      if (key === "writeFile") {
        return (...args: Parameters<runtime.GuardedDurableEnv["writeFile"]>) =>
          onWrite(args[0], () => target.writeFile(...args));
      }
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

test("a stale fourth hop blocks all five before any write or backup", async (t) => {
  const root = await tempTree(t);
  const { cwd, env } = await codingFixture(t, root);
  const files = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`hop-${i + 1}.txt`, "after\n"]));
  for (const file of Object.keys(files)) await fs.writeFile(path.join(cwd, file), "before\n");
  const set = await stageWrites(env, files);
  await fs.writeFile(path.join(cwd, "hop-4.txt"), "changed elsewhere\n");
  const before = await snapshot(root);
  const called: string[] = [];
  const result = await applyChangeSet(set, spyWrites(env, (file, run) => {
    called.push(file);
    return run();
  }), set.hash);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.stage, "preflight");
  assert.equal(result.failedHop?.path, path.join(cwd, "hop-4.txt"));
  assert.match(result.reason, /base hash/i);
  assert.deepEqual(called, []);
  assert.deepEqual(await snapshot(root), before);
});

test("third write failure restores bytes from backups and removes created files and dirs", async (t) => {
  const root = await tempTree(t);
  const { cwd, env, backupDir } = await codingFixture(t, root);
  const first = path.join(cwd, "first.txt");
  const second = path.join(cwd, "second.txt");
  const nested = path.join("created", "deep", "third.txt");
  const firstBytes = Buffer.from("\uFEFFfirst\r\n");
  const secondBytes = Buffer.from([0x00, 0xff, 0x0a]);
  await fs.writeFile(first, firstBytes);
  await fs.writeFile(second, secondBytes);
  const set = await stageWrites(env, { "first.txt": "first new", "second.txt": "second new", [nested]: "third new" });
  const touched: string[] = [];
  const failing = spyWrites(env, async (file, run) => {
    touched.push(file);
    const result = await run();
    assert.equal(result.ok, true);
    if (file === path.join(cwd, nested)) throw new Error("injected third write failure after bytes landed");
    return result;
  });
  const result = await applyChangeSet(set, failing, set.hash);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.stage, "write");
  assert.equal(result.failedHop?.path, path.join(cwd, nested));
  assert.match(result.reason, /injected third write failure/);
  assert.deepEqual(new Set(result.restored), new Set([first, second, path.join(cwd, nested)]));
  assert.deepEqual(touched, [first, second, path.join(cwd, nested)]);
  assert.deepEqual(await fs.readFile(first), firstBytes);
  assert.deepEqual(await fs.readFile(second), secondBytes);
  assert.deepEqual((await fs.readdir(cwd)).sort(), ["first.txt", "second.txt"]);
  const backups = await snapshot(backupDir);
  assert.deepEqual(backups.find(({ path: p }) => p.endsWith("first.txt"))?.bytes, firstBytes);
  assert.deepEqual(backups.find(({ path: p }) => p.endsWith("second.txt"))?.bytes, secondBytes);
});

test("successful replay reports each hop and refuses a repeated apply", async (t) => {
  const root = await tempTree(t);
  const { cwd, env } = await codingFixture(t, root);
  const nested = path.join("new", "sub", "binary.txt");
  const set = await stageWrites(env, { [nested]: "\0binary", "note.txt": "note\r\n" });
  const result = await applyChangeSet(set, env, set.hash);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.hops.map(({ path: p, afterHash }) => [p, afterHash]), set.hops.map(({ path: p, afterHash }) => [p, afterHash]));
  assert.deepEqual(await fs.readFile(path.join(cwd, nested)), Buffer.from("\0binary"));
  assert.deepEqual(await fs.readFile(path.join(cwd, "note.txt")), Buffer.from("note\r\n"));
  const before = await snapshot(root);
  const repeated = await applyChangeSet(set, env, set.hash);
  assert.equal(repeated.ok, false);
  if (repeated.ok) return;
  assert.equal(repeated.stage, "preflight");
  assert.deepEqual(await snapshot(root), before);
});

test("a path moved outside the guarded root is refused at preflight", async (t) => {
  const root = await tempTree(t);
  const { cwd, env } = await codingFixture(t, root);
  const nested = path.join("sub", "note.txt");
  const set = await stageWrites(env, { [nested]: "note\n" });
  const outside = path.join(root, "outside");
  await fs.mkdir(outside);
  try {
    await fs.symlink(outside, path.join(cwd, "sub"), "junction");
  } catch (error) {
    if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") {
      t.skip("filesystem does not allow junctions");
      return;
    }
    throw error;
  }
  const result = await applyChangeSet(set, env, set.hash);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.stage, "preflight");
  assert.equal(result.failedHop?.path, path.join(cwd, nested));
  assert.match(result.reason, /outside declared repository boundaries/);
  assert.deepEqual(await fs.readdir(outside), []);
});

test("approval for one set cannot apply a shortened or mutated set", async (t) => {
  const root = await tempTree(t);
  const { env } = await codingFixture(t, root);
  const set = await stageWrites(env, { "first.txt": "first", "second.txt": "second" });
  const subset = { hops: set.hops.slice(1), hash: changeSetHash(set.hops.slice(1)) };
  const before = await snapshot(root);
  const wrong = await applyChangeSet(subset, env, set.hash);
  assert.equal(wrong.ok, false);
  if (wrong.ok) return;
  assert.equal(wrong.stage, "preflight");
  assert.match(wrong.reason, /approval hash/i);
  const changed = { ...set, hops: [{ ...set.hops[0]!, afterBytes: Buffer.from("other") }, set.hops[1]!] };
  const corrupt = await applyChangeSet(changed, env, set.hash);
  assert.equal(corrupt.ok, false);
  if (corrupt.ok) return;
  assert.equal(corrupt.stage, "preflight");
  assert.match(corrupt.reason, /after hash/i);
  assert.deepEqual(await snapshot(root), before);
});

test("post-write verification failure rolls back the failed hop too", async (t) => {
  const root = await tempTree(t);
  const { cwd, env } = await codingFixture(t, root);
  const file = path.join(cwd, "note.txt");
  await fs.writeFile(file, "original\n");
  const set = await stageWrites(env, { "note.txt": "after\n" });
  const corrupting = spyWrites(env, async (target, run) => {
    const result = await run();
    if (result.ok) await fs.writeFile(target, "unverified bytes\n");
    return result;
  });
  const result = await applyChangeSet(set, corrupting, set.hash);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.stage, "write");
  assert.match(result.reason, /verify.*after hash/i);
  assert.deepEqual(result.restored, [file]);
  assert.equal(await fs.readFile(file, "utf8"), "original\n");
});

test("an apply rechecks the base between preflight and its write", async (t) => {
  const root = await tempTree(t);
  const { cwd, env } = await codingFixture(t, root);
  const first = path.join(cwd, "first.txt");
  const second = path.join(cwd, "second.txt");
  await fs.writeFile(first, "first before");
  await fs.writeFile(second, "second before");
  const set = await stageWrites(env, { "first.txt": "first after", "second.txt": "second after" });
  const result = await applyChangeSet(set, spyWrites(env, async (file, run) => {
    if (file === second) await fs.writeFile(second, "external change");
    return run();
  }), set.hash);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.stage, "write");
  assert.match(result.reason, /base hash/);
  assert.deepEqual(result.restored, [first]);
  assert.equal(await fs.readFile(first, "utf8"), "first before");
  assert.equal(await fs.readFile(second, "utf8"), "external change");
});

test("replay handles different casing of a shared new parent on case-insensitive volumes", async (t) => {
  const root = await tempTree(t);
  if (!(process.platform === "win32" || await namesIgnoreCase(root))) {
    // On a case-sensitive disk New and new are two directories, so this would pass without testing
    // anything. The simulated Windows/macOS tests below carry the proof on every platform.
    t.skip("the temp directory's path is case-sensitive; to make this real, set TMPDIR on a case-folding volume "
      + "whose root and every ancestor directory are case-folding or have no letters in their names (docs/A4A-STAGING.md)");
    return;
  }
  const { cwd, env } = await codingFixture(t, root);
  const first = path.join("New", "first.txt");
  const second = path.join("new", "second.txt");
  const set = await stageWrites(env, { [first]: "first", [second]: "second" });
  const result = await applyChangeSet(set, env, set.hash);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(await fs.readFile(path.join(cwd, first), "utf8"), "first");
  assert.equal(await fs.readFile(path.join(cwd, second), "utf8"), "second");
});

test("concurrent applies of the same set admit only one replay", async (t) => {
  const root = await tempTree(t);
  const { env } = await codingFixture(t, root);
  const set = await stageWrites(env, { "note.txt": "new" });
  const results = await Promise.all([
    applyChangeSet(set, env, set.hash),
    applyChangeSet(set, env, set.hash),
  ]);
  assert.equal(results.filter(({ ok }) => ok).length, 1);
  assert.equal(results.filter((result) => !result.ok && result.stage === "preflight").length, 1);
});

test("replay creates a nested shared parent once when hops spell it in different cases (simulated Windows/macOS)", async (t) => {
  const root = await tempTree(t);
  const { cwd, env } = await codingFixture(t, root);
  const folding = caseFoldingEnv(env);
  const first = path.join("New", "a", "first.txt");
  const second = path.join("new", "b", "second.txt");
  const set = await stageWrites(folding, { [first]: "first", [second]: "second" });
  const result = await applyChangeSet(set, folding, set.hash);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(await fs.readdir(cwd), ["New"]);
  assert.deepEqual((await fs.readdir(path.join(cwd, "New"))).sort(), ["a", "b"]);
  assert.equal(await fs.readFile(path.join(cwd, "New", "a", "first.txt"), "utf8"), "first");
  assert.equal(await fs.readFile(path.join(cwd, "New", "b", "second.txt"), "utf8"), "second");
});

test("rollback removes every directory created under a differently cased shared parent (simulated Windows/macOS)", async (t) => {
  const root = await tempTree(t);
  const { cwd, env } = await codingFixture(t, root);
  const folding = caseFoldingEnv(env);
  const files = [path.join("New", "a", "first.txt"), path.join("new", "b", "second.txt"), path.join("nEW", "c", "third.txt")];
  const set = await stageWrites(folding, Object.fromEntries(files.map((file) => [file, file])));
  const third = path.join(cwd, files[2]!);
  const failing = Object.create(folding) as runtime.GuardedDurableEnv;
  Object.defineProperty(failing, "writeFile", {
    value: async function (this: runtime.GuardedDurableEnv, ...args: Parameters<runtime.GuardedDurableEnv["writeFile"]>) {
      const result = await folding.writeFile.apply(this, args);
      if (args[0] === third) throw new Error("injected third write failure after the shared parent exists");
      return result;
    },
  });
  const result = await applyChangeSet(set, failing, set.hash);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.stage, "write");
  assert.equal(result.failedHop.path, third);
  assert.equal(result.reason, "injected third write failure after the shared parent exists");
  assert.equal(result.restored.length, 3);
  assert.deepEqual(await fs.readdir(cwd), [], "no file or directory may leak, in any casing");
});

test("a forged set.hash cannot carry altered hops past the approval (M1)", async (t) => {
  const root = await tempTree(t);
  const { cwd, env } = await codingFixture(t, root);
  const set = await stageWrites(env, { "first.txt": "first", "second.txt": "second" });
  const before = await snapshot(root);
  // The caller claims the approved hash for a set that drops a hop: apply must hash the hops itself.
  const forged = { hops: set.hops.slice(1), hash: set.hash };
  const result = await applyChangeSet(forged, env, set.hash);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.stage, "preflight");
  assert.match(result.reason, /approval hash/i);
  assert.deepEqual(await snapshot(root), before);
  await assert.rejects(fs.stat(path.join(cwd, "second.txt")), { code: "ENOENT" });
});

test("a directory swapped for a link between preflight and the write is refused at write time (M2)", async (t) => {
  const root = await tempTree(t);
  const { cwd, env } = await codingFixture(t, root);
  await fs.mkdir(path.join(cwd, "sub"));
  await fs.mkdir(path.join(cwd, "other"));
  const target = path.join(cwd, "sub", "note.txt");
  const set = await stageWrites(env, { [path.join("sub", "note.txt")]: "note\n" });
  let linked = true;
  const swapping = spyWrites(env, async (file, run) => {
    if (file === target) {
      // Both directories are inside the repository, so only the write-time path check can notice.
      await fs.rename(path.join(cwd, "sub"), path.join(cwd, "sub-moved"));
      try {
        await fs.symlink(path.join(cwd, "other"), path.join(cwd, "sub"), "junction");
      } catch (error) {
        if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
        linked = false;
      }
    }
    return run();
  });
  const result = await applyChangeSet(set, swapping, set.hash);
  if (!linked) {
    t.skip("filesystem does not allow junctions");
    return;
  }
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.stage, "write");
  assert.equal(result.failedHop.path, target);
  assert.match(result.reason, /Apply path changed since preflight/);
  assert.deepEqual(await fs.readdir(path.join(cwd, "other")), []);
  assert.deepEqual(await fs.readdir(path.join(cwd, "sub-moved")), []);
});

test("mutating a queued set or its bytes does not change what is written (M10)", async (t) => {
  const root = await tempTree(t);
  const { cwd, env } = await codingFixture(t, root);
  const ahead = await stageWrites(env, { "ahead.txt": "ahead" });
  const set = await stageWrites(env, { "first.txt": "approved one", "second.txt": "approved two" });
  const running = applyChangeSet(ahead, env, ahead.hash);
  const queued = applyChangeSet(set, env, set.hash);
  // The caller still holds the set it handed over and changes it while the apply waits its turn.
  set.hops[0]!.afterBytes.set(Buffer.from("tampered one"));
  set.hops.pop();
  set.hash = "0".repeat(64);
  assert.equal((await running).ok, true);
  const result = await queued;
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(await fs.readFile(path.join(cwd, "first.txt"), "utf8"), "approved one");
  assert.equal(await fs.readFile(path.join(cwd, "second.txt"), "utf8"), "approved two");
});

test("apply snapshots only what replay reads and never copies the hunks (R2-1)", async (t) => {
  const root = await tempTree(t);
  const { cwd, env } = await codingFixture(t, root);
  const set = await stageWrites(env, { "first.txt": "approved one", "second.txt": "approved two" });
  // Hunks are presentation only and not bound by the hash. A deep copy of these would throw, and a
  // deep copy of millions of real lines froze the event loop for seconds.
  const shown = { hash: set.hash, hops: set.hops.map((hop) => ({ ...hop, hunks: [...hop.hunks, { render() {} } as never] })) };
  const queued = applyChangeSet(shown, env, set.hash);
  shown.hops[0]!.afterBytes.set(Buffer.from("tampered one"));
  shown.hops.pop();
  const result = await queued;
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(await fs.readFile(path.join(cwd, "first.txt"), "utf8"), "approved one");
  assert.equal(await fs.readFile(path.join(cwd, "second.txt"), "utf8"), "approved two");
});

test("duplicate hop paths are refused at preflight, including a case-only duplicate (M11)", async (t) => {
  const root = await tempTree(t);
  const { env } = await codingFixture(t, root);
  async function duplicateSet(on: runtime.GuardedDurableEnv, names: [string, string]) {
    const one = await stageWrites(on, { [names[0]]: "one" });
    const two = await stageWrites(on, { [names[1]]: "two" });
    const hops = [...one.hops, ...two.hops];
    return { hops, hash: changeSetHash(hops) };
  }
  const folding = caseFoldingEnv(env);
  for (const [on, names] of [[env, ["dup.txt", "dup.txt"]], [folding, ["Dup.txt", "dup.txt"]]] as const) {
    const set = await duplicateSet(on, [...names]);
    const before = await snapshot(root);
    const called: string[] = [];
    const result = await applyChangeSet(set, spyWrites(on, (file, run) => {
      called.push(file);
      return run();
    }), set.hash);
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.stage, "preflight", names.join(" + "));
    assert.equal(result.failedHop?.path, set.hops[1]!.path, result.reason);
    assert.match(result.reason, /duplicate path/);
    assert.deepEqual(called, []);
    assert.deepEqual(await snapshot(root), before);
  }
});

test("rollback leaves a file someone else changed during the apply and reports it (M13)", async (t) => {
  const root = await tempTree(t);
  const { cwd, env } = await codingFixture(t, root);
  const first = path.join(cwd, "first.txt");
  const second = path.join(cwd, "second.txt");
  await fs.writeFile(first, "first before");
  await fs.writeFile(second, "second before");
  const set = await stageWrites(env, { "first.txt": "first after", "second.txt": "second after" });
  const result = await applyChangeSet(set, spyWrites(env, async (file, run) => {
    if (file !== second) return run();
    await fs.writeFile(first, "someone else's edit");
    throw new Error("injected second write failure");
  }), set.hash);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.stage, "write");
  assert.deepEqual(result.restored, []);
  assert.match(result.reason, /^injected second write failure\nRollback failed for .*first\.txt: File changed during apply; left as found$/);
  assert.equal(await fs.readFile(first, "utf8"), "someone else's edit");
  assert.equal(await fs.readFile(second, "utf8"), "second before");
});

test("rollback verifies each restore against the base hash and reports one that did not take (M13)", async (t) => {
  const root = await tempTree(t);
  const { cwd, env } = await codingFixture(t, root);
  const made = path.join(cwd, "made.txt");
  const second = path.join(cwd, "second.txt");
  const set = await stageWrites(env, { "made.txt": "created", "second.txt": "second" });
  const failing = spyWrites(env, async (file, run) => {
    if (file === second) throw new Error("injected second write failure");
    return run();
  });
  // A removal that reports success without removing anything, as a locked file can on some systems.
  const silent = new Proxy(failing, {
    get(target, key) {
      if (key === "remove") return async () => ({ ok: true, value: undefined });
      return Reflect.get(target, key, target);
    },
  });
  const result = await applyChangeSet(set, silent, set.hash);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.stage, "write");
  assert.deepEqual(result.restored, []);
  assert.match(result.reason, /Rollback failed for .*made\.txt: Could not verify the restored base hash/);
  assert.equal(await fs.readFile(made, "utf8"), "created");
});

test("write-stage failures list rollback failures as structured entries and as text", async (t) => {
  const root = await tempTree(t);
  const { cwd, env } = await codingFixture(t, root);
  const created = path.join(cwd, "created");
  const one = path.join(created, "one.txt");
  const second = path.join(cwd, "second.txt");
  const set = await stageWrites(env, { [path.join("created", "one.txt")]: "one", "second.txt": "second" });
  const result = await applyChangeSet(set, spyWrites(env, async (file, run) => {
    if (file !== second) return run();
    // Someone adds a file to the directory the apply created, so rollback cannot remove it.
    await fs.writeFile(path.join(created, "stray.txt"), "stray");
    throw new Error("injected second write failure");
  }), set.hash);
  assert.equal(result.ok, false);
  if (result.ok || result.stage !== "write") return;
  assert.deepEqual(result.restored, [one]);
  assert.equal(result.rollbackFailures.length, 1);
  assert.equal(result.rollbackFailures[0]!.path, created);
  assert.match(result.rollbackFailures[0]!.reason, /ENOTEMPTY|EEXIST|not empty/i);
  assert.equal(result.reason, `injected second write failure\nRollback failed for ${created}: ${result.rollbackFailures[0]!.reason}`);

  const clean = await applyChangeSet(set, spyWrites(env, async (file, run) => {
    if (file === second) throw new Error("injected again");
    return run();
  }), set.hash);
  assert.equal(clean.ok, false);
  if (clean.ok || clean.stage !== "write") return;
  assert.deepEqual(clean.rollbackFailures, []);
  assert.equal(clean.reason, "injected again");
});

test("replay-only restore and directory removal are not on the guarded env's public surface", async (t) => {
  const root = await tempTree(t);
  const { cwd, env, context } = await codingFixture(t, root);
  for (const name of ["restoreChangeFile", "removeEmptyChangeDir"]) {
    assert.equal(name in runtime.GuardedDurableEnv.prototype, false, name);
    assert.equal(name in env, false, name);
    assert.equal(name in runtime, false, name);
  }
  assert.equal(runtime.GuardedDurableEnv.prototype.writeFile.length, 3);
  // A caller that still passes a fourth hook argument gets an ordinary guarded write; the hook never runs.
  let hookCalled = false;
  const file = path.join(cwd, "plain.txt");
  const result = await Reflect.apply(env.writeFile, env, [file, "plain", context, async () => {
    hookCalled = true;
  }]) as Awaited<ReturnType<runtime.GuardedDurableEnv["writeFile"]>>;
  assert.equal(result.ok, true);
  assert.equal(hookCalled, false);
  assert.equal(await fs.readFile(file, "utf8"), "plain");
});

test("rollback checks a created file's path before removing it and leaves a file behind a swapped link (N3)", async (t) => {
  const root = await tempTree(t);
  const { cwd, env } = await codingFixture(t, root);
  await fs.mkdir(path.join(cwd, "sub"));
  await fs.mkdir(path.join(cwd, "other"));
  // Someone else's file, with the same bytes the apply creates, in the directory the link will point to.
  await fs.writeFile(path.join(cwd, "other", "new.txt"), "created\n");
  const created = path.join(cwd, "sub", "new.txt");
  const second = path.join(cwd, "second.txt");
  const set = await stageWrites(env, { [path.join("sub", "new.txt")]: "created\n", "second.txt": "second" });
  let linked = true;
  const result = await applyChangeSet(set, spyWrites(env, async (file, run) => {
    if (file !== second) return run();
    await fs.rename(path.join(cwd, "sub"), path.join(cwd, "sub-moved"));
    try {
      await fs.symlink(path.join(cwd, "other"), path.join(cwd, "sub"), "junction");
    } catch (error) {
      if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
      linked = false;
    }
    throw new Error("injected second write failure");
  }), set.hash);
  if (!linked) {
    t.skip("filesystem does not allow junctions");
    return;
  }
  assert.equal(result.ok, false);
  if (result.ok || result.stage !== "write") return;
  assert.deepEqual(result.restored, []);
  assert.deepEqual(result.rollbackFailures, [{ path: created, reason: "Restore path changed" }]);
  assert.equal(await fs.readFile(path.join(cwd, "other", "new.txt"), "utf8"), "created\n");
  assert.equal(await fs.readFile(path.join(cwd, "sub-moved", "new.txt"), "utf8"), "created\n");
});

test("preflight refuses a hop whose case-folding flag disagrees with the volume, even under a matching hash (N4)", async (t) => {
  const root = await tempTree(t);
  const { cwd, env } = await codingFixture(t, root);
  const set = await stageWrites(env, { "note.txt": "note\n" });
  const { ignorePathCase, ...rest } = set.hops[0]!;
  const flipped: runtime.Hop = ignorePathCase ? rest : { ...rest, ignorePathCase: true };
  const hops = [flipped];
  const before = await snapshot(root);
  const result = await applyChangeSet({ hops, hash: changeSetHash(hops) }, env, changeSetHash(hops));
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.stage, "preflight");
  assert.equal(result.failedHop?.path, path.join(cwd, "note.txt"));
  assert.match(result.reason, /noncanonical or duplicate path/);
  assert.deepEqual(await snapshot(root), before);
});

test("replay preflight enforces the 10 MiB change-set limit on a set assembled from two sessions (N5)", async (t) => {
  const root = await tempTree(t);
  const { cwd, env } = await codingFixture(t, root);
  const full = "x".repeat(2 * 1024 * 1024);
  // Each session stays within 10 MiB; together the six 2 MiB files make 12 MiB.
  const one = await stageWrites(env, { "a1.txt": full, "a2.txt": full, "a3.txt": full });
  const two = await stageWrites(env, { "b1.txt": full, "b2.txt": full, "b3.txt": full });
  const hops = [...one.hops, ...two.hops];
  const called: string[] = [];
  const result = await applyChangeSet({ hops, hash: changeSetHash(hops) }, spyWrites(env, (file, run) => {
    called.push(file);
    return run();
  }), changeSetHash(hops));
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.stage, "preflight");
  assert.equal(result.failedHop?.path, path.join(cwd, "b3.txt"));
  assert.equal(result.reason, "Staging limit: 10 MiB per change set");
  assert.deepEqual(called, []);
  assert.deepEqual(await fs.readdir(cwd), []);
});

test("rollback removes created files without backing up their aborted bytes and still restores a modified file (R2-2)", async (t) => {
  const root = await tempTree(t);
  const { cwd, env, backupDir } = await codingFixture(t, root);
  const folding = caseFoldingEnv(env);
  const files = [path.join("New", "a", "first.txt"), path.join("new", "b", "second.txt"), path.join("nEW", "c", "third.txt")];
  const set = await stageWrites(folding, Object.fromEntries(files.map((file) => [file, `payload of ${file}`])));
  const third = path.join(cwd, files[2]!);
  const failing = Object.create(folding) as runtime.GuardedDurableEnv;
  Object.defineProperty(failing, "writeFile", {
    value: async function (this: runtime.GuardedDurableEnv, ...args: Parameters<runtime.GuardedDurableEnv["writeFile"]>) {
      const result = await folding.writeFile.apply(this, args);
      if (args[0] === third) throw new Error("injected third write failure");
      return result;
    },
  });
  const result = await applyChangeSet(set, failing, set.hash);
  assert.equal(result.ok, false);
  if (result.ok || result.stage !== "write") return;
  assert.equal(result.restored.length, 3);
  assert.deepEqual(result.rollbackFailures, []);
  assert.deepEqual(await fs.readdir(cwd), []);
  // The repository started empty, so nothing had to be backed up.
  await assert.rejects(fs.stat(backupDir), { code: "ENOENT" });

  // A modified file is still restored from its backup, and only its original bytes are backed up.
  const kept = path.join(cwd, "kept.txt");
  const made = path.join(cwd, "made.txt");
  const last = path.join(cwd, "last.txt");
  await fs.writeFile(kept, "original\n");
  const mixed = await stageWrites(env, { "kept.txt": "changed\n", "made.txt": "made\n", "last.txt": "last\n" });
  const second = await applyChangeSet(mixed, spyWrites(env, async (file, run) => {
    if (file === last) throw new Error("injected last write failure");
    return run();
  }), mixed.hash);
  assert.equal(second.ok, false);
  if (second.ok || second.stage !== "write") return;
  assert.deepEqual(second.restored, [made, kept]);
  assert.equal(await fs.readFile(kept, "utf8"), "original\n");
  assert.deepEqual(await fs.readdir(cwd), ["kept.txt"]);
  const backedUp = (await snapshot(backupDir)).filter(({ bytes }) => bytes !== undefined);
  assert.deepEqual(backedUp.map(({ path: p, bytes }) => [path.basename(p), bytes!.toString()]), [["kept.txt", "original\n"]]);
});
