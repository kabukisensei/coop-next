#!/usr/bin/env node
import path from "node:path";
import { scriptEntry } from "@coop/config";
import { createNodeSyncEnv } from "./sync-env.ts";
import { runCoopSync } from "./sync.ts";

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
    env: createNodeSyncEnv(),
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
