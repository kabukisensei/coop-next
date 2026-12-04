#!/usr/bin/env node
import { main as runSyncCli } from "./sync-bin.ts";

const [subcommand, ...rest] = process.argv.slice(2);
if (subcommand === "sync") {
  await runSyncCli(rest);
} else {
  console.log("Usage: coop sync [--check] [--lock-only] [--install-tools] [--fail-on-drift]");
}
