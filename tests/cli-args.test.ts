import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parseArgs, UsageError } from "../apps/cli/src/args.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const COOP = path.join(ROOT, "apps", "cli", "dist", "index.js");

test("parseArgs: known flags, --name=value, and every mistake is a UsageError", () => {
  const spec = { booleans: ["--check"], values: ["--columns", "--repo"] };
  const ok = parseArgs(["--check", "--columns", "a.csv", "--repo=../client"], spec);
  assert.equal(ok.help, false);
  assert.deepEqual([...ok.flags], ["--check"]);
  assert.deepEqual(Object.fromEntries(ok.values), { "--columns": "a.csv", "--repo": "../client" });
  assert.equal(parseArgs(["-h"], spec).help, true);
  assert.equal(parseArgs(["--columns=-odd-name.csv"], spec).values.get("--columns"), "-odd-name.csv", "an inline value may start with a dash");

  const mistakes: [string[], RegExp][] = [
    [["--chek"], /unknown option "--chek"/],
    [["check"], /unexpected argument "check"/],
    [["--columns"], /--columns needs a value/],
    [["--columns", "--check"], /--columns needs a value/],
    [["--columns="], /--columns needs a value/],
    [["--check=yes"], /--check takes no value/],
    [["--check", "--check"], /given twice/],
    [["--columns", "a", "--columns=b"], /given twice/],
  ];
  for (const [argv, message] of mistakes) assert.throws(() => parseArgs(argv, spec), (e: unknown) => e instanceof UsageError && message.test(e.message), argv.join(" "));
});

function coop(args: string[], cwd: string) {
  return spawnSync(process.execPath, [COOP, ...args], { cwd, encoding: "utf8", timeout: 60_000 });
}

test("coop: help exits 0, a mistake exits 2 and runs nothing, a failed sync exits 1 with one line", async () => {
  await fs.access(COOP).catch(() => assert.fail(`${COOP} is missing; run pnpm build first`));
  // An empty directory: no config/upstreams.yml, so a sync that really ran would fail.
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "coop-cli-args-"));
  try {
    for (const args of [[], ["--help"], ["help"], ["sync", "--help"], ["sync", "-h"], ["catalog"], ["catalog", "import", "--help"]]) {
      const run = coop(args, cwd);
      assert.equal(run.status, 0, `coop ${args.join(" ")}: ${run.stderr}`);
      assert.match(run.stdout, /Usage: coop/, `coop ${args.join(" ")}`);
    }

    for (const args of [["bogus"], ["sync", "--chek"], ["sync", "now"], ["catalog", "export"], ["catalog", "import"], ["catalog", "import", "--colums", "a.csv"]]) {
      const run = coop(args, cwd);
      assert.equal(run.status, 2, `coop ${args.join(" ")}: ${run.stdout}${run.stderr}`);
      assert.match(run.stderr, /Usage: coop/, `coop ${args.join(" ")} prints the usage`);
      assert.equal(run.stdout, "", `coop ${args.join(" ")} prints no report`);
    }
    assert.deepEqual(await fs.readdir(cwd), [], "nothing was written by a help or a mistaken call");

    const failed = coop(["sync", "--check"], cwd);
    assert.equal(failed.status, 1, failed.stdout + failed.stderr);
    assert.match(failed.stderr, /^coop sync: /);
    assert.doesNotMatch(failed.stderr, /\n\s+at /, "no stack trace from an unhandled rejection");
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});
