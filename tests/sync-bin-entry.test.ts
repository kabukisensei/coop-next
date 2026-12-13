import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { scriptEntry } from "../packages/config/src/script-entry.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BUILT_BIN = path.join(ROOT, "apps", "cli", "dist", "sync-bin.js");

test("coop-sync entry: a win32 path that differs only in drive or directory case runs the bin", () => {
  const url = "file:///C:/Users/dev/coop-next/apps/cli/dist/sync-bin.js";
  assert.equal(scriptEntry("C:\\Users\\dev\\coop-next\\apps\\cli\\dist\\sync-bin.js", url, "win32"), "run");
  assert.equal(scriptEntry("c:\\users\\Dev\\Coop-Next\\apps\\cli\\dist\\SYNC-BIN.js", url, "win32"), "run");
  // A path with a space is URL-encoded in the module URL but not in argv[1].
  assert.equal(
    scriptEntry("C:\\Program Files\\coop\\dist\\sync-bin.js", "file:///C:/Program%20Files/coop/dist/sync-bin.js", "win32"),
    "run",
  );
  assert.equal(scriptEntry("/opt/my tools/dist/sync-bin.js", "file:///opt/my%20tools/dist/sync-bin.js", "linux"), "run");
  // `coop sync` imports the module from index.js: not run here, and not an error.
  assert.equal(scriptEntry("C:\\Users\\dev\\coop-next\\apps\\cli\\dist\\index.js", url, "win32"), "imported");
  assert.equal(scriptEntry(undefined, url, "win32"), "imported");
  // Same name, other path: refused rather than passing as an empty run.
  assert.equal(scriptEntry("D:\\elsewhere\\sync-bin.js", url, "win32"), "unrecognised");
});

test("coop-sync entry: the built bin started through a symlink prints the report instead of exiting 0 silently", async (t) => {
  await fs.access(BUILT_BIN).catch(() => assert.fail(`${BUILT_BIN} is missing; run pnpm build first`));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "coop-sync-link-"));
  try {
    const link = path.join(dir, "coop-sync");
    try {
      await fs.symlink(BUILT_BIN, link);
    } catch (error) {
      // Windows without the symlink privilege: the win32 cases are covered by the test above.
      t.skip(`no symlink here (${(error as NodeJS.ErrnoException).code})`);
      return;
    }
    const work = path.join(dir, "work");
    await fs.mkdir(path.join(work, "config"), { recursive: true });
    await fs.writeFile(path.join(work, "config", "upstreams.yml"), "schema_version: 1\nskill_repos: []\n", "utf8");

    const run = spawnSync(process.execPath, [link, "--check"], { cwd: work, encoding: "utf8", timeout: 60_000 });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    const report = JSON.parse(run.stdout) as { skillChecks: unknown[]; validationErrors: unknown[] };
    assert.deepEqual(report.skillChecks, []);
    assert.deepEqual(report.validationErrors, []);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
