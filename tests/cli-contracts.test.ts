import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { resolveScope } from "../packages/config/src/index.ts";
import { CoopToolRegistry } from "../packages/policy/src/index.ts";
import type { ExecutionEnv } from "../packages/policy/src/types.ts";
import { registerAllCoopCliTools } from "../packages/tools-coop/src/index.ts";

/**
 * The coop CLI adapters build argv for three real CLIs (coop-data-doc, sqlsc, coop-schema-compare).
 * Each fixture records one CLI's real subcommands and options, written from its parser definitions;
 * every argv an adapter builds must use only what its fixture holds. A flag the CLI lacks makes the
 * real CLI exit with a usage error, so a mocked test that matches the adapter's own strings proves nothing.
 */

type OptionSpec = "flag" | "value" | string[];
interface CommandSpec {
  positionals: [number, number | null];
  options: Record<string, OptionSpec>;
  required?: string[];
  group?: true;
}
interface CliContract {
  cli: string;
  version: string;
  globalOptions: Record<string, OptionSpec>;
  commands: Record<string, CommandSpec>;
}

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "cli-contracts");

async function loadContracts(): Promise<Map<string, CliContract>> {
  const out = new Map<string, CliContract>();
  for (const file of ["coop-data-doc.json", "sqlsc.json", "coop-schema-compare.json"]) {
    const contract = JSON.parse(await fs.readFile(path.join(FIXTURES, file), "utf8")) as CliContract;
    out.set(contract.cli, contract);
  }
  return out;
}

/** Splits a POSIX shell command line (single quotes, double quotes, backslash) into words. */
function shellWords(command: string): string[] {
  const words: string[] = [];
  let word = "";
  let started = false;
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote === "'") {
      if (ch === "'") quote = undefined;
      else word += ch;
    } else if (quote === '"') {
      if (ch === '"') quote = undefined;
      else if (ch === "\\" && i + 1 < command.length) word += command[++i];
      else word += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
    } else if (ch === "\\" && i + 1 < command.length) {
      word += command[++i];
      started = true;
    } else if (/\s/.test(ch)) {
      if (started) words.push(word);
      word = "";
      started = false;
    } else {
      word += ch;
      started = true;
    }
  }
  assert.equal(quote, undefined, `unterminated quote in ${command}`);
  if (started) words.push(word);
  return words;
}

/** Problems with `argv` (the words after the binary) against `contract`; empty when it conforms. */
function contractProblems(contract: CliContract, argv: readonly string[]): string[] {
  const problems: string[] = [];
  let i = 0;
  const takeOption = (options: Record<string, OptionSpec>, where: string): boolean => {
    const word = argv[i]!;
    const eq = word.startsWith("--") ? word.indexOf("=") : -1;
    const name = eq > 0 ? word.slice(0, eq) : word;
    const spec = options[name];
    if (spec === undefined) {
      problems.push(`${where}: ${contract.cli} has no option ${name}`);
      i++;
      return false;
    }
    i++;
    if (spec === "flag") {
      if (eq > 0) problems.push(`${where}: ${name} is a flag and takes no value`);
      return true;
    }
    const value = eq > 0 ? word.slice(eq + 1) : argv[i++];
    if (value === undefined) problems.push(`${where}: ${name} needs a value`);
    else if (Array.isArray(spec) && !spec.includes(value)) problems.push(`${where}: ${name} takes one of ${spec.join(", ")}, not ${value}`);
    return true;
  };

  while (i < argv.length && argv[i]!.startsWith("-")) takeOption(contract.globalOptions, "before the subcommand");
  const first = argv[i];
  if (first === undefined) return [...problems, `${contract.cli}: no subcommand`];
  let name = first;
  i++;
  const two = argv[i] !== undefined ? `${first} ${argv[i]}` : undefined;
  if (two !== undefined && contract.commands[two]) {
    name = two;
    i++;
  }
  const command = contract.commands[name];
  if (!command) return [...problems, `${contract.cli} has no subcommand ${JSON.stringify(name)}`];
  if (command.group && Object.keys(contract.commands).some((c) => c.startsWith(`${name} `))) {
    problems.push(`${contract.cli} ${name} is a group: it needs one of its subcommands`);
  }
  const seen = new Set<string>();
  let positionals = 0;
  while (i < argv.length) {
    const word = argv[i]!;
    if (word.startsWith("-") && word !== "-") {
      const optionName = word.split("=")[0]!;
      if (takeOption(command.options, `${contract.cli} ${name}`)) seen.add(optionName);
    } else {
      positionals++;
      i++;
    }
  }
  const [min, max] = command.positionals;
  if (positionals < min) problems.push(`${contract.cli} ${name} needs at least ${min} argument(s), got ${positionals}`);
  if (max !== null && positionals > max) problems.push(`${contract.cli} ${name} takes at most ${max} argument(s), got ${positionals}`);
  for (const req of command.required ?? []) if (!seen.has(req)) problems.push(`${contract.cli} ${name} requires ${req}`);
  return problems;
}

/** The real output each CLI prints for the commands the adapters parse, in its real shape. */
function realOutput(bin: string, argv: readonly string[]): string {
  if (bin === "coop-data-doc") {
    const sub = argv[0];
    if (sub === "show-config") return JSON.stringify({
      exists: true, path: "coop-data-doc.yml",
      output: { dir: "docs/data-doc", site_dir: "docs/site" },
    });
    if (sub === "lineage") {
      return JSON.stringify({
        object: { id: "view:gold.vw_orders", name: "gold.vw_orders", type: "view", doc: "", source_file: "gold/vw_orders.sql", metadata: {} },
        schema: "gold",
        layer: "gold",
        source_file: "gold/vw_orders.sql",
        upstream: [{ id: "silver_table:silver.orders", name: "silver.orders", type: "silver_table", doc: "", source_file: "", metadata: {} }],
        downstream: [{ id: "pbi_table:sales.orders", name: "Sales.Orders", type: "pbi_table", doc: "", source_file: "", metadata: {} }],
        relationships: [],
        loaded_by: [],
        evidence: {},
      });
    }
    if (sub === "impact") return JSON.stringify({ "view:gold.vw_orders": ["pbi_table:sales.orders", "measure:sales.total revenue"] });
    return "done\n";
  }
  if (bin === "sqlsc") return JSON.stringify({ ok: true, command: argv[1], changes: [] });
  if (bin === "coop-schema-compare") {
    return JSON.stringify({
      ok: true,
      state: "ok",
      complete: true,
      path: "schema-compare/dev-to-prod",
      counts: { total: 1, add: 0, alter: 0, drop: 1, unknown: 0, destructive: 1, cosmetic: 0 },
      changes: [{ kind: "table", schema: "gold", name: "old_fact", action: "drop", destructive: true }],
    });
  }
  return "";
}

function makeScope(repoRoot: string) {
  return resolveScope({
    repoRoot,
    clientBaseDir: path.join(path.dirname(repoRoot), "clients"),
    project: {
      schema_version: 1,
      client_id: "acme",
      repositories: [{ name: "warehouse", path: "./sql", role: "tsql" }],
    },
  });
}

/** Every call an adapter accepts, across its subcommands and optional arguments. */
const ACCEPTED_CALLS: Array<[tool: string, args: Record<string, unknown>]> = [
  ["data_doc", { subcommand: "scan" }],
  ["data_doc", { subcommand: "check" }],
  ["data_doc", { subcommand: "lineage", target: "gold.vw_orders" }],
  ["data_doc", { subcommand: "impact" }],
  ["data_doc", { subcommand: "impact", target: "gold/vw_orders.sql" }],
  ["lineage_impact", { object: "gold.vw_orders" }],
  ["lineage_impact", { object: "gold.vw_orders", direction: "upstream", maxDepth: 3 }],
  ["lineage_impact", { object: "gold.vw_orders", direction: "both", autoRefresh: false }],
  ["lineage_impact", { object: "sql/gold/vw_orders.sql" }],
  ["lineage_impact", { object: "sql/gold/vw_orders.sql", direction: "downstream", autoRefresh: false }],
  ["sqlsc_read", { subcommand: "status" }],
  ["sqlsc_read", { subcommand: "diff" }],
  ["sqlsc_read", { subcommand: "diff", target: "dbo.Customer" }],
  ["sqlsc_mutate", { subcommand: "checkout", target: "dbo.Customer", environment: "dev" }],
  ["sqlsc_mutate", { subcommand: "checkout", target: "dbo.Customer", environment: "dev", message: "editing-it" }],
  ["sqlsc_mutate", { subcommand: "checkin", environment: "dev" }],
  ["sqlsc_mutate", { subcommand: "checkin", target: "dbo.Customer", environment: "dev", message: "done" }],
  ["sqlsc_mutate", { subcommand: "commit", environment: "dev" }],
  ["sqlsc_mutate", { subcommand: "commit", target: "dbo.Customer", message: "add column", environment: "dev" }],
  ["sqlsc_mutate", { subcommand: "data-add", target: "dbo.Country", environment: "dev" }],
  ["sqlsc_mutate", { subcommand: "deploy", environment: "test" }],
  ["sqlsc_mutate", { subcommand: "deploy", target: "test" }],
  ["sqlsc_mutate", { subcommand: "deploy", environment: "test", target: "TEST" }],
  ["schema_compare", { source: "snapshots/dev", target: "snapshots/prod" }],
  ["schema_compare", { source: "snapshots/dev", target: "snapshots/prod", schemas: ["gold", "silver"], includePromotionScript: false }],
];

test("every argv the coop CLI adapters build uses only subcommands and options the real CLI defines (contract fixtures)", async (t) => {
  const contracts = await loadContracts();
  const repoRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "coop-contract-")));
  t.after(() => fs.rm(repoRoot, { recursive: true, force: true }));
  await fs.writeFile(path.join(repoRoot, "coop-data-doc.yml"), "");
  const scope = makeScope(repoRoot);
  const handlers = registerAllCoopCliTools(new CoopToolRegistry());
  let launches: Array<{ bin: string; argv: string[] }> = [];
  const env: ExecutionEnv = {
    readFile: async (p) => {
      if (p.endsWith(".coop-doc-meta.json")) throw new Error("ENOENT");
      return "-- deploy script\n";
    },
    writeFile: async () => {},
    exec: async (command) => {
      const [bin, ...argv] = shellWords(command);
      if (bin === "git") return { exitCode: 0, stdout: command.includes("rev-parse") ? "abc123\n" : "", stderr: "" };
      launches.push({ bin: bin!, argv });
      return { exitCode: 0, stdout: realOutput(bin!, argv), stderr: "" };
    },
  };
  const ctx = { scope, env, cwd: repoRoot };

  const covered = new Set<string>();
  for (const [tool, args] of ACCEPTED_CALLS) {
    launches = [];
    await handlers.get(tool)!.execute(args, ctx);
    assert.ok(launches.length > 0, `${tool} ${JSON.stringify(args)} launched a CLI`);
    for (const { bin, argv } of launches) {
      const contract = contracts.get(bin);
      assert.ok(contract, `${tool} launched ${bin}, which has no contract fixture`);
      assert.deepEqual(contractProblems(contract, argv), [], `${tool} ${JSON.stringify(args)} -> ${bin} ${argv.join(" ")}`);
      covered.add(bin);
    }
  }
  assert.deepEqual([...covered].sort(), ["coop-data-doc", "coop-schema-compare", "sqlsc"]);
});

test("the contract checker itself rejects the flags the adapters used to pass (control)", async () => {
  const contracts = await loadContracts();
  const dataDoc = contracts.get("coop-data-doc")!;
  const sqlsc = contracts.get("sqlsc")!;
  const schemaCompare = contracts.get("coop-schema-compare")!;
  assert.notDeepEqual(contractProblems(dataDoc, ["build", "--output", "docs/data-doc"]), []);
  assert.notDeepEqual(contractProblems(dataDoc, ["impact", "sql/x.sql", "--direction", "downstream", "--max-depth", "6", "--json"]), []);
  assert.notDeepEqual(contractProblems(dataDoc, ["lineage"]), [], "lineage needs its object");
  assert.notDeepEqual(contractProblems(dataDoc, ["impact", "--format", "yaml"]), [], "a value outside the choices");
  assert.notDeepEqual(contractProblems(sqlsc, ["status", "--json"]), [], "--json belongs before the subcommand");
  assert.notDeepEqual(contractProblems(sqlsc, ["--json", "deploy", "Acme-Prod", "--env", "Acme-Prod"]), []);
  assert.notDeepEqual(contractProblems(sqlsc, ["--json", "data"]), [], "data is a group");
  assert.notDeepEqual(
    contractProblems(schemaCompare, ["compare", "--source", "dev", "--target", "prod", "--json", "--emit-script"]),
    [],
  );
  assert.notDeepEqual(contractProblems(schemaCompare, ["snapshot", "dev"]), [], "snapshot requires --out");
  // And it accepts the real forms.
  assert.deepEqual(contractProblems(sqlsc, ["--json", "status"]), []);
  assert.deepEqual(contractProblems(dataDoc, ["lineage", "dbo.Orders", "--depth", "6"]), []);
  assert.deepEqual(contractProblems(schemaCompare, ["compare", "a", "b", "--json", "--schema", "gold"]), []);
});

test("shellWords reads back what the subprocess helper quotes", () => {
  assert.deepEqual(shellWords(`sqlsc --json commit dbo.Customer -m 'add column'`), ["sqlsc", "--json", "commit", "dbo.Customer", "-m", "add column"]);
  assert.deepEqual(shellWords(`x 'it'\\''s' "a b"`), ["x", "it's", "a b"]);
});
