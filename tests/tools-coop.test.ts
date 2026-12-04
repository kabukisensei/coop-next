import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

import { resolveScope } from "../packages/config/src/index.ts";
import { CoopToolRegistry, PolicyKernel } from "../packages/policy/src/index.ts";
import type { ExecutionEnv, WorkflowState } from "../packages/policy/src/types.ts";
import { registerAllCoopCliTools } from "../packages/tools-coop/src/index.ts";

function makeScope() {
  return resolveScope({
    repoRoot: "/tmp/acme-repo",
    clientBaseDir: "/tmp/coop-clients",
    project: {
      schema_version: 1,
      client_id: "acme",
      repositories: [
        { name: "warehouse", path: "./sql", role: "tsql" },
        { name: "model", path: "./pbi", role: "tmdl" },
      ],
      fabric: {
        environments: {
          dev: { workspace: "Acme-Dev", tier: "nonprod" },
          prod: { workspace: "Acme-Prod", tier: "production" },
        },
      },
    },
  });
}

test("registerAllCoopCliTools registers all 11 Phase 2 contracts with valid replay policies", () => {
  const registry = new CoopToolRegistry();
  const handlers = registerAllCoopCliTools(registry);
  assert.equal(handlers.size, 11);
  assert.equal(registry.get("lineage_impact")?.replay, "safe");
  assert.equal(registry.get("schema_compare")?.replay, "safe");
  assert.equal(registry.get("te_bpa_check")?.replay, "safe");
  assert.equal(registry.get("sqlsc_mutate")?.replay, "unsafe");
  assert.equal(registry.get("te_mutate")?.replay, "unsafe");
});

test("lineage_impact detects stale docs, refreshes coop-data-doc, buckets impact, and unlocks PolicyKernel", async () => {
  const scope = makeScope();
  const registry = new CoopToolRegistry();
  const handlers = registerAllCoopCliTools(registry);

  const executedCommands: string[] = [];
  const fakeEnv: ExecutionEnv = {
    readFile: async () => {
      throw new Error("ENOENT");
    },
    writeFile: async () => {},
    exec: async (command) => {
      executedCommands.push(command);
      if (command.startsWith("git rev-parse")) {
        return { exitCode: 0, stdout: "abc123\n", stderr: "" };
      }
      if (command.startsWith("git status")) {
        return { exitCode: 0, stdout: " M sql/silver/orders.sql\n", stderr: "" };
      }
      if (command.startsWith("coop-data-doc build")) {
        return { exitCode: 0, stdout: "built\n", stderr: "" };
      }
      if (command.startsWith("coop-data-doc impact")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            nodes: [
              { name: "dbo.usp_load_orders", kind: "stored_proc" },
              { name: "gold.fact_orders", kind: "gold_table" },
              { name: "Sales[Total Revenue]", kind: "measure" },
              { name: "Executive Summary", kind: "report_page" },
            ],
          }),
          stderr: "",
        };
      }
      return { exitCode: 1, stdout: "", stderr: `unexpected command: ${command}` };
    },
  };

  const verifiedTargets: string[] = [];
  const tool = handlers.get("lineage_impact")!;
  const result = await tool.execute(
    { object: "sql/silver/orders.sql" },
    {
      scope,
      env: fakeEnv,
      cwd: "/tmp/acme-repo",
      onLineageVerified: (t) => verifiedTargets.push(t),
    },
  );

  assert.equal(result.refreshed, true);
  assert.equal(result.staleness.stale, true);
  assert.deepEqual(result.impacted.stored_procs, ["dbo.usp_load_orders"]);
  assert.deepEqual(result.impacted.gold_tables, ["gold.fact_orders"]);
  assert.deepEqual(result.impacted.measures, ["Sales[Total Revenue]"]);
  assert.deepEqual(verifiedTargets, ["sql/silver/orders.sql"]);
  assert.ok(executedCommands.some((c) => c.startsWith("coop-data-doc build")));
});

test("schema_compare flags destructive changes and sqlsc_mutate/te_mutate escalate prod deploys", async () => {
  const scope = makeScope();
  const registry = new CoopToolRegistry();
  const handlers = registerAllCoopCliTools(registry);
  const kernel = new PolicyKernel(registry);

  const workflow: WorkflowState = {
    phase: "execute",
    approvedPlanId: "plan-1",
    lineageCheckedTargets: ["pbi/model.tmdl"],
    activeProdPermits: [],
    isAtDeskSession: true,
  };

  // Production sqlsc deploy requires typed permit
  const sqlscProd = await kernel.evaluate(
    "sqlsc_mutate",
    { subcommand: "deploy", environment: "Acme-Prod" },
    { sessionId: "s1", turnId: "t1", scope, workflow },
  );
  assert.equal(sqlscProd.action, "require_prod_permit");

  // Production Tabular Editor deploy requires typed permit
  const teProd = await kernel.evaluate(
    "te_mutate",
    {
      mode: "deploy",
      modelPath: "pbi/model.tmdl",
      targetServer: "powerbi://api.powerbi.com/v1.0/myorg/Acme-Prod",
      targetDatabase: "SalesModel",
    },
    { sessionId: "s1", turnId: "t2", scope, workflow },
  );
  assert.equal(teProd.action, "require_prod_permit");

  // schema_compare extracts destructive changes cleanly
  const fakeEnv: ExecutionEnv = {
    readFile: async () => "",
    writeFile: async () => {},
    exec: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        changes: [
          { schema: "gold", object: "dim_customer", changeType: "alter", destructive: false },
          { schema: "gold", object: "old_fact", changeType: "drop", destructive: true },
        ],
        promotion_script: "DROP TABLE gold.old_fact;",
      }),
      stderr: "",
    }),
  };

  const compare = await handlers.get("schema_compare")!.execute(
    { source: "dev", target: "prod" },
    { scope, env: fakeEnv, cwd: path.resolve("/tmp/acme-repo") },
  );
  assert.deepEqual(compare.destructiveChanges, ["gold.old_fact (drop)"]);
});

test("coop tool handlers re-validate model arguments at runtime and never run a disallowed command", async () => {
  const scope = makeScope();
  const registry = new CoopToolRegistry();
  const handlers = registerAllCoopCliTools(registry, { tabularEditor: { executablePath: "/opt/te/te" } });
  const executed: string[] = [];
  const env: ExecutionEnv = {
    readFile: async () => {
      throw new Error("ENOENT");
    },
    writeFile: async () => {},
    exec: async (command) => {
      executed.push(command);
      return { exitCode: 0, stdout: "{}", stderr: "" };
    },
  };
  const ctx = { scope, env, cwd: "/tmp/acme-repo" };
  const call = (name: string, args: Record<string, unknown>) => handlers.get(name)!.execute(args, ctx);

  await assert.rejects(call("sqlsc_read", { subcommand: "deploy", target: "Acme-Prod" }), /Invalid subcommand "deploy"/);
  await assert.rejects(call("sqlsc_read", { subcommand: "status", target: "--force" }), /Invalid target/);
  await assert.rejects(call("pbi_report_read", { subcommand: "pack", reportPath: "r" }), /Invalid subcommand "pack"/);
  await assert.rejects(call("data_doc", { subcommand: "build", outputDir: "/outside" }), /Invalid subcommand "build"/);
  await assert.rejects(call("data_doc", { subcommand: "scan", outputDir: "/outside/repo" }), /inside the repository roots/);
  await assert.rejects(call("lineage_impact", { object: "x.sql", outputDir: "/outside/repo" }), /inside the repository roots/);
  await assert.rejects(call("sqlsc_mutate", { subcommand: "drop-everything" }), /Invalid subcommand/);
  await assert.rejects(call("te_mutate", { mode: "shell", modelPath: "m" }), /Invalid mode/);
  assert.deepEqual(executed, [], "no rejected call may reach a subprocess");

  // The binary comes from host configuration, not from the arguments.
  await call("te_bpa_check", { modelPath: "pbi/model.tmdl", executablePath: "sh" });
  assert.deepEqual(executed, ["/opt/te/te pbi/model.tmdl -A --json"]);
});

test("pbi_report_mutate takes no free-form extraArgs; the service host is only reachable through the typed, classified host (N4)", async () => {
  const scope = makeScope();
  const registry = new CoopToolRegistry();
  const handlers = registerAllCoopCliTools(registry);
  const executed: string[] = [];
  const env: ExecutionEnv = {
    readFile: async () => "",
    writeFile: async () => {},
    exec: async (command) => {
      executed.push(command);
      return { exitCode: 0, stdout: "ok", stderr: "" };
    },
  };
  const tool = handlers.get("pbi_report_mutate")!;
  const ctx = { scope, env, cwd: "/tmp/acme-repo" };
  await assert.rejects(
    tool.execute({ subcommand: "preview", reportPath: "reports/sales", extraArgs: ["--host", "service"] }, ctx),
    /no extraArgs/,
  );
  await assert.rejects(tool.execute({ subcommand: "theme", reportPath: "reports/sales", extraArgs: [] }, ctx), /no extraArgs/);
  assert.deepEqual(executed, [], "extraArgs must never reach the CLI");

  // The typed host is what classifyArgs sees: service preview is an external write.
  const classify = registry.get("pbi_report_mutate")!.classifyArgs!;
  assert.equal(classify({ subcommand: "preview", reportPath: "r", host: "service" }, scope).effectiveCapability, "write_external");
  assert.equal(classify({ subcommand: "preview", reportPath: "r", host: "desktop" }, scope).effectiveCapability, "write_local");
  await tool.execute({ subcommand: "preview", reportPath: "reports/sales", host: "desktop" }, ctx);
  assert.equal(executed.length, 1);
  assert.match(executed[0]!, /preview reports\/sales --host desktop$/);
});
