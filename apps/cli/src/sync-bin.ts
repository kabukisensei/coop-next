#!/usr/bin/env node
import path from "node:path";
import { scriptEntry } from "@coop/config";
import { parseArgs, UsageError } from "./args.ts";
import { createNodeSyncEnv } from "./sync-env.ts";
import { runCoopSync } from "./sync.ts";

export const SYNC_USAGE = [
  "Usage: coop sync [--check] [--lock-only] [--install-tools] [--fail-on-drift]",
  "",
  "Reads config/upstreams.yml in the current directory, fetches skill repositories that have new",
  "commits, records them in config/upstreams.lock.json and checks the listed CLI tools. Prints a JSON report.",
  "",
  "  --check          report what is out of date and change nothing",
  "  --lock-only      record new skill commits in the lockfile without fetching them; skips the CLI tools",
  "  --install-tools  also upgrade CLI tools that have an update",
  "  --fail-on-drift  exit 1 when anything has an update",
].join("\n");

export async function main(argv = process.argv.slice(2)): Promise<void> {
  let args;
  try {
    args = parseArgs(argv, { booleans: ["--check", "--lock-only", "--install-tools", "--fail-on-drift"] });
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.error(`coop sync: ${error.message}; nothing was run.\n\n${SYNC_USAGE}`);
    process.exitCode = 2;
    return;
  }
  if (args.help) {
    console.log(SYNC_USAGE);
    return;
  }

  const cwd = process.cwd();
  let report;
  try {
    report = await runCoopSync({
      manifestPath: path.join(cwd, "config", "upstreams.yml"),
      lockfilePath: path.join(cwd, "config", "upstreams.lock.json"),
      checkOnly: args.flags.has("--check"),
      lockOnly: args.flags.has("--lock-only"),
      installTools: args.flags.has("--install-tools"),
      env: createNodeSyncEnv(),
      cwd,
    });
  } catch (error) {
    console.error(`coop sync: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    return;
  }
  const failOnDrift = args.flags.has("--fail-on-drift");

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
