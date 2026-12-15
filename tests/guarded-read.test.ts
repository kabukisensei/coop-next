import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { GuardedReadError, readGuardedText } from "../packages/config/src/guarded-read.ts";

async function makeRoot(t: TestContext): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "coop-guarded-read-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return fs.realpath(dir);
}

test("guarded read: refuses invalid path text with a plain reason", async (t) => {
  const root = await makeRoot(t);
  for (const [label, file] of [
    ["UNC", "\\\\example.invalid\\share\\file.sql"],
    ["alternate data stream", path.join(root, "file.sql:stream")],
    ["device name", path.join(root, "CON.sql")],
    ["NUL byte", path.join(root, "file\u0000.sql")],
    ["newline", path.join(root, "file\n.sql")],
    ["trailing dot", path.join(root, "file.sql.")],
    ["trailing space", path.join(root, "file.sql ")],
  ] as const) {
    await t.test(label, async () => {
      await assert.rejects(readGuardedText(file, [root], 16), {
        constructor: GuardedReadError,
        message: "invalid local file path",
      });
    });
  }
});

test("guarded read: refuses a symlink to a regular file within the root", async (t) => {
  const root = await makeRoot(t);
  const target = path.join(root, "file.sql");
  const link = path.join(root, "link.sql");
  await fs.writeFile(target, "SELECT 1");
  try {
    await fs.symlink(target, link, "file");
  } catch (error) {
    if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    return t.skip("file symlinks require privileges on this Windows host");
  }
  await assert.rejects(readGuardedText(link, [root], 16), {
    message: "file is not a regular file",
  });
});

test("guarded read: refuses a FIFO", { skip: process.platform === "win32" }, async (t) => {
  const root = await makeRoot(t);
  const fifo = path.join(root, "pipe.sql");
  execFileSync("mkfifo", [fifo]);
  await assert.rejects(readGuardedText(fifo, [root], 16), {
    message: "file is not a regular file",
  });
});

test("guarded read: enforces the UTF-8 byte limit", async (t) => {
  const root = await makeRoot(t);
  const file = path.join(root, "file.sql");
  await fs.writeFile(file, "éé");
  assert.equal(await readGuardedText(file, [root], 4), "éé");
  await assert.rejects(readGuardedText(file, [root], 3), {
    message: "file is larger than 3 bytes",
  });
});
