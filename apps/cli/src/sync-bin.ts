#!/usr/bin/env node
import { exec as cpExec } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { scriptEntry } from "@coop/config";
import type { ExecutionEnv } from "@coop/policy";
import { runCoopSync } from "./sync.ts";

const execAsync = promisify(cpExec);

const nodeEnv: ExecutionEnv = {
  readFile: (p) => fs.readFile(p, "utf8"),
  writeFile: (p, c) => fs.writeFile(p, c, "utf8"),
  async exec(command, options) {
    try {
      const { stdout, stderr } = await execAsync(command, {
        cwd: options?.cwd,
        env: options?.env as NodeJS.ProcessEnv,
      });
      return { exitCode: 0, stdout, stderr };
    } catch (err: any) {
      return {
        exitCode: typeof err?.code === "number" ? err.code : 1,
        stdout: String(err?.stdout ?? ""),
        stderr: String(err?.stderr ?? err?.message ?? ""),
      };
    }
  },
};

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const checkOnly = argv.includes("--check");
  const lockOnly = argv.includes("--lock-only");
  const installTools = argv.includes("--install-tools");
  const failOnDrift = argv.includes("--fail-on-drift");

  const cwd = process.cwd();
  const report = await runCoopSync({
    manifestPath: path.join(cwd, "config", "upstreams.yml"),
    lockfilePath: path.join(cwd, "config", "upstreams.lock.json"),
    checkOnly,
    lockOnly,
    installTools,
    env: nodeEnv,
    cwd,
  });

  console.log(JSON.stringify(report, null, 2));

  const hasDrift =
    report.skillChecks.some((c) => c.updateAvailable) ||
    report.cliChecks.some((c) => c.updateAvailable);

  if (report.validationErrors.length > 0 || (failOnDrift && hasDrift)) {
    process.exitCode = 1;
  }
}

// `coop` (index.ts) imports this module and calls `main` itself; run here only as the script.
const entry = scriptEntry(process.argv[1], import.meta.url);
if (entry === "run") {
  await main();
} else if (entry === "unrecognised") {
  console.error(`coop-sync: ${process.argv[1]} looks like this script, but its path does not match the module; nothing was run.`);
  process.exitCode = 2;
}
