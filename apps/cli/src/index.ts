#!/usr/bin/env node
import { main as runSyncCli } from "./sync-bin.ts";
import { main as runCatalogCli } from "./catalog.ts";

const USAGE = [
  "Usage: coop <command> [options]",
  "",
  "Commands:",
  "  sync      check, lock or install the upstream skills and tools (coop sync --help)",
  "  catalog   import a client's catalog snapshot from CSV exports (coop catalog --help)",
].join("\n");

const [subcommand, ...rest] = process.argv.slice(2);
if (subcommand === "sync") {
  await runSyncCli(rest);
} else if (subcommand === "catalog") {
  await runCatalogCli(rest);
} else if (subcommand === undefined || subcommand === "--help" || subcommand === "-h" || subcommand === "help") {
  console.log(USAGE);
} else {
  console.error(`coop: unknown command ${JSON.stringify(subcommand)}\n\n${USAGE}`);
  process.exitCode = 2;
}
