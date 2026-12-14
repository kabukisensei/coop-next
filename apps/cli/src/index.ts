#!/usr/bin/env node
import { main as runSyncCli } from "./sync-bin.ts";
import { main as runCatalogCli } from "./catalog.ts";

const [subcommand, ...rest] = process.argv.slice(2);
if (subcommand === "sync") {
  await runSyncCli(rest);
} else if (subcommand === "catalog") {
  await runCatalogCli(rest);
} else {
  console.log("Usage: coop sync [--check] [--lock-only] [--install-tools] [--fail-on-drift]\n       coop catalog import --columns <columns.csv> [...]");
}
