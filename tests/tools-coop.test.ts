import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs/promises";
import os from "node:os";

import { resolveScope } from "../packages/config/src/index.ts";
import { CoopToolRegistry, PolicyKernel } from "../packages/policy/src/index.ts";
import type { ExecutionEnv, WorkflowState } from "../packages/policy/src/types.ts";
import { buildMicrosoftMcpContract, registerAllCoopCliTools } from "../packages/tools-coop/src/index.ts";
import { containmentRoots } from "../packages/policy/src/index.ts";
import { dirWithinRoots } from "../packages/tools-coop/src/validate.ts";

function makeScope(repoRoot = "/tmp/acme-repo") {
  return resolveScope({
    repoRoot,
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

async function lineageRepo(t: import("node:test").TestContext): Promise<string> {
  const repoRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "coop-lineage-")));
  t.after(() => fs.rm(repoRoot, { recursive: true, force: true }));
  await fs.writeFile(path.join(repoRoot, "coop-data-doc.yml"), "");
  return repoRoot;
}

function lineageConfig() {
  return JSON.stringify({ exists: true, path: "coop-data-doc.yml", output: { dir: "docs/data-doc", site_dir: "docs/site" } });
}

test("registerAllCoopCliTools registers all 11 Phase 2 contracts with valid replay policies", () => {
  const registry = new CoopToolRegistry();
  const handlers = registerAllCoopCliTools(registry);
  assert.equal(handlers.size, 11);
  assert.equal(registry.get("lineage_impact")?.replay, "safe");
  assert.equal(registry.get("schema_compare")?.replay, "unsafe");
  assert.equal(registry.get("te_bpa_check")?.replay, "safe");
  assert.equal(registry.get("sqlsc_mutate")?.replay, "unsafe");
  assert.equal(registry.get("te_mutate")?.replay, "unsafe");
});

test("lineage_impact detects stale docs, refreshes coop-data-doc, buckets impact, and unlocks PolicyKernel", async (t) => {
  const repoRoot = await lineageRepo(t);
  const scope = makeScope(repoRoot);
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
      if (command === "coop-data-doc show-config") {
        return { exitCode: 0, stdout: lineageConfig(), stderr: "" };
      }
      if (command.startsWith("git rev-parse")) {
        return { exitCode: 0, stdout: "abc123\n", stderr: "" };
      }
      if (command.startsWith("git status")) {
        return { exitCode: 0, stdout: " M sql/silver/orders.sql\n", stderr: "" };
      }
      if (command.startsWith("coop-data-doc build --non-interactive --config ")) {
        return { exitCode: 0, stdout: "built\n", stderr: "" };
      }
      if (command.startsWith("coop-data-doc impact")) {
        // `coop-data-doc impact --format json`: each seed node id with its downstream node ids.
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            "silver_table:silver.orders": [
              "stored_proc:dbo.usp_load_orders",
              "gold_table:gold.fact_orders",
              "measure:sales.total revenue",
              "report_page:executive summary",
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
      cwd: repoRoot,
      onLineageVerified: (t) => verifiedTargets.push(t),
    },
  );

  assert.equal(result.refreshed, true);
  assert.equal(result.staleness.stale, true);
  assert.deepEqual(result.seeds, ["silver_table:silver.orders"]);
  assert.deepEqual(result.impacted.stored_procs, ["dbo.usp_load_orders"]);
  assert.deepEqual(result.impacted.gold_tables, ["gold.fact_orders"]);
  assert.deepEqual(result.impacted.measures, ["sales.total revenue"]);
  assert.deepEqual(result.impacted.report_pages, ["executive summary"]);
  assert.equal(result.rawCount, 4);
  assert.deepEqual(verifiedTargets, ["sql/silver/orders.sql"]);
  // A file is looked up by its source path, relative to the repository and to the repository that holds it.
  assert.ok(
    executedCommands.includes(
      "coop-data-doc impact --git HEAD --files sql/silver/orders.sql --files silver/orders.sql --format json",
    ),
    JSON.stringify(executedCommands),
  );
  assert.match(executedCommands.find((cmd) => cmd.startsWith("coop-data-doc build ")) ?? "", /--non-interactive --config .*coop-data-doc\.yml/);
});

test("lineage_impact traces an object name with coop-data-doc lineage, by direction, and refuses an ambiguous name", async (t) => {
  const repoRoot = await lineageRepo(t);
  const scope = makeScope(repoRoot);
  const handlers = registerAllCoopCliTools(new CoopToolRegistry());
  const executed: string[] = [];
  let lineageOutput: unknown = {
    object: { id: "view:gold.vw_orders", name: "gold.vw_orders", type: "view", doc: "gold/vw_orders.md", source_file: "gold/vw_orders.sql", metadata: {} },
    schema: "gold",
    layer: "gold",
    source_file: "gold/vw_orders.sql",
    upstream: [{ id: "silver_table:silver.orders", name: "silver.Orders", type: "silver_table", doc: "", source_file: "", metadata: {} }],
    downstream: [
      { id: "pbi_table:sales.orders", name: "Sales.Orders", type: "pbi_table", doc: "", source_file: "", metadata: {} },
      { id: "measure:sales.total", name: "Sales.Total", type: "measure", doc: "", source_file: "", metadata: {} },
    ],
    relationships: [],
    loaded_by: [],
    evidence: {},
  };
  const env: ExecutionEnv = {
    readFile: async () => {
      throw new Error("ENOENT");
    },
    writeFile: async () => {},
    exec: async (command) => {
      executed.push(command);
      if (command === "coop-data-doc show-config") {
        return { exitCode: 0, stdout: lineageConfig(), stderr: "" };
      }
      if (command.startsWith("git")) return { exitCode: 0, stdout: "", stderr: "" };
      if (command.startsWith("coop-data-doc lineage")) return { exitCode: 0, stdout: JSON.stringify(lineageOutput), stderr: "" };
      return { exitCode: 1, stdout: "", stderr: `unexpected command: ${command}` };
    },
  };
  const verified: string[] = [];
  const ctx = { scope, env, cwd: repoRoot, onLineageVerified: (t: string) => verified.push(t) };
  const tool = handlers.get("lineage_impact")!;

  const down = await tool.execute({ object: "gold.vw_orders", autoRefresh: false }, ctx);
  assert.deepEqual(down.seeds, ["view:gold.vw_orders"]);
  assert.deepEqual(down.impacted.semantic_tables, ["Sales.Orders"]);
  assert.deepEqual(down.impacted.measures, ["Sales.Total"]);
  assert.deepEqual(down.impacted.other, []);
  assert.equal(executed.at(-1), "coop-data-doc lineage gold.vw_orders --depth 6");

  const both = await tool.execute({ object: "gold.vw_orders", direction: "both", maxDepth: 2, autoRefresh: false }, ctx);
  assert.equal(both.rawCount, 3);
  assert.deepEqual(both.impacted.other, ["silver.Orders"]);
  assert.equal(executed.at(-1), "coop-data-doc lineage gold.vw_orders --depth 2");
  assert.deepEqual(verified, ["gold.vw_orders", "gold.vw_orders"]);

  lineageOutput = {
    query: "orders",
    ambiguous: true,
    matches: [
      { id: "view:gold.vw_orders", name: "gold.vw_orders", type: "view" },
      { id: "silver_table:silver.orders", name: "silver.Orders", type: "silver_table" },
    ],
    loaded_by: [],
  };
  await assert.rejects(tool.execute({ object: "orders", autoRefresh: false }, ctx), /matches more than one documented object \(gold\.vw_orders, silver\.Orders\)/);
  assert.equal(verified.length, 2, "an ambiguous name verifies nothing");

  // What coop-data-doc cannot do is refused before anything runs.
  executed.length = 0;
  await assert.rejects(tool.execute({ object: "sql/x.sql", direction: "upstream" }, ctx), /downstream only/);
  await assert.rejects(tool.execute({ object: "sql/x.sql", maxDepth: 2 }, ctx), /any depth/);
  await assert.rejects(tool.execute({ object: "x", outputDir: "docs/out" }, ctx), /no output-folder flag/);
  assert.deepEqual(executed, []);
});

test("lineage_impact on a file no documented object comes from still records the check, with a note that no impact was found", async (t) => {
  const repoRoot = await lineageRepo(t);
  const scope = makeScope(repoRoot);
  const handlers = registerAllCoopCliTools(new CoopToolRegistry());
  const env: ExecutionEnv = {
    readFile: async () => {
      throw new Error("ENOENT");
    },
    writeFile: async () => {},
    exec: async (command) => {
      if (command === "coop-data-doc show-config") {
        return { exitCode: 0, stdout: lineageConfig(), stderr: "" };
      }
      return { exitCode: 0, stdout: command.startsWith("coop-data-doc impact") ? "{}" : "", stderr: "" };
    },
  };
  const verified: string[] = [];
  const result = await handlers.get("lineage_impact")!.execute(
    { object: "sql/gold/new_view.sql", autoRefresh: false },
    { scope, env, cwd: repoRoot, onLineageVerified: (t) => verified.push(t) },
  );
  assert.deepEqual(result.seeds, []);
  assert.equal(result.rawCount, 0);
  assert.match(result.note ?? "", /does not prove there is none/);
  assert.deepEqual(verified, ["sql/gold/new_view.sql"]);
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
  const readPaths: string[] = [];
  const commands: string[] = [];
  const fakeEnv: ExecutionEnv = {
    readFile: async (p) => {
      readPaths.push(p);
      return "DROP TABLE gold.old_fact;\n";
    },
    writeFile: async () => {},
    exec: async (command) => (commands.push(command), {
      exitCode: 0,
      // `coop-schema-compare compare SOURCE TARGET --json`
      stdout: JSON.stringify({
        ok: true,
        state: "ok",
        complete: true,
        path: "schema-compare/dev-to-prod",
        counts: { total: 3, add: 0, alter: 1, drop: 1, unknown: 0, destructive: 2, cosmetic: 0 },
        changes: [
          { kind: "table", schema: "gold", name: "dim_customer", action: "alter", detail: "column city added" },
          { kind: "table", schema: "gold", name: "old_fact", action: "drop", destructive: true },
          { kind: "view", schema: "gold", name: "vw_sales", action: "replace", destructive: true },
        ],
      }),
      stderr: "",
    }),
  };

  const compare = await handlers.get("schema_compare")!.execute(
    { source: "dev", target: "prod" },
    { scope, env: fakeEnv, cwd: path.resolve("/tmp/acme-repo") },
  );
  assert.deepEqual(compare.destructiveChanges.filter((change: string) => change.endsWith(" (drop)")), ["gold.old_fact (drop)"]);
  assert.deepEqual(compare.destructiveChanges, ["gold.old_fact (drop)", "gold.vw_sales (replace)"]);
  assert.equal(compare.complete, true);
  assert.deepEqual(compare.changes[0], { schema: "gold", object: "dim_customer", kind: "table", changeType: "alter", destructive: false, detail: "column city added" });
  assert.equal(commands.length, 1);
  assert.match(commands[0]!, /^coop-schema-compare compare dev prod --json --read-only-intent --out .+$/);
  // The promotion script is the deploy.sql the CLI wrote to its report folder.
  assert.equal(compare.promotionScript, "DROP TABLE gold.old_fact;\n");
  assert.deepEqual(readPaths, [path.resolve("/tmp/acme-repo", "schema-compare/dev-to-prod", "deploy.sql")]);

  commands.length = 0;
  readPaths.length = 0;
  const filtered = await handlers.get("schema_compare")!.execute(
    { source: "dev", target: "prod", schemas: ["gold", "silver"], includePromotionScript: false },
    { scope, env: fakeEnv, cwd: path.resolve("/tmp/acme-repo") },
  );
  assert.equal(commands.length, 1);
  assert.match(commands[0]!, /^coop-schema-compare compare dev prod --json --read-only-intent --out .+ --schema gold --schema silver$/);
  assert.equal(filtered.promotionScript, undefined);
  assert.deepEqual(readPaths, []);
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
  await assert.rejects(call("data_doc", { subcommand: "scan", outputDir: "/outside/repo" }), /no output-folder flag/);
  await assert.rejects(call("data_doc", { subcommand: "scan", target: "sql/x.sql" }), /scan takes no target/);
  await assert.rejects(call("data_doc", { subcommand: "lineage" }), /lineage needs a target/);
  await assert.rejects(call("lineage_impact", { object: "x.sql", outputDir: "/outside/repo" }), /no output-folder flag/);
  await assert.rejects(call("sqlsc_read", { subcommand: "status", target: "dbo.Customer" }), /status takes no target/);
  await assert.rejects(call("sqlsc_mutate", { subcommand: "checkout", environment: "dev" }), /checkout needs a target/);
  await assert.rejects(call("sqlsc_mutate", { subcommand: "data-add", target: "dbo.T", environment: "dev", message: "m" }), /data add takes no message/);
  await assert.rejects(call("sqlsc_mutate", { subcommand: "deploy" }), /deploy needs the database/);
  await assert.rejects(call("sqlsc_mutate", { subcommand: "deploy", environment: "test", message: "m" }), /deploy takes no message/);
  await assert.rejects(call("sqlsc_mutate", { subcommand: "deploy", environment: "test", target: "uat" }), /name different ones/);
  await assert.rejects(call("sqlsc_mutate", { subcommand: "drop-everything" }), /Invalid subcommand/);
  await assert.rejects(call("te_mutate", { mode: "shell", modelPath: "m" }), /Invalid mode/);
  // A mode without its own arguments used to run a bare `te <model>` and report success.
  await assert.rejects(call("te_mutate", { mode: "script", modelPath: "m.bim" }), /te_mutate script needs scriptPath; nothing was run/);
  await assert.rejects(call("te_mutate", { mode: "deploy", modelPath: "m.bim" }), /deploy needs targetServer and targetDatabase/);
  await assert.rejects(call("te_mutate", { mode: "deploy", modelPath: "m.bim", targetServer: "Acme-Dev" }), /deploy needs targetDatabase;/);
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

test("dirWithinRoots refuses a symlinked directory pointing outside the repository, and data_doc / lineage_impact pass no outputDir at all (N5)", async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop-n5-"));
  try {
    const repoRoot = path.join(tmpRoot, "acme-repo");
    const outside = path.join(tmpRoot, "outside");
    await fs.mkdir(path.join(repoRoot, "docs", "real-out"), { recursive: true });
    await fs.mkdir(outside, { recursive: true });
    try {
      await fs.symlink(outside, path.join(repoRoot, "docs", "out"), process.platform === "win32" ? "junction" : "dir");
    } catch {
      t.skip("no symlink support on this machine");
      return;
    }
    const scope = resolveScope({
      repoRoot,
      clientBaseDir: path.join(tmpRoot, "clients"),
      project: { schema_version: 1, client_id: "acme", repositories: [] },
    });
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
    const handlers = registerAllCoopCliTools(new CoopToolRegistry());
    const ctx = { scope, env, cwd: repoRoot };
    const within = (dir: string) => dirWithinRoots(dir, repoRoot, scope.allowedWriteRoots, "outputDir", scope.writeAuthority);
    for (const outputDir of ["docs/out", "docs/out/nested", path.join(repoRoot, "docs", "out")]) {
      await assert.rejects(within(outputDir), /inside the repository roots/, outputDir);
      // coop-data-doc has no output-folder flag (its config names the folder): any outputDir is refused.
      for (const call of [
        handlers.get("data_doc")!.execute({ subcommand: "scan", outputDir }, ctx),
        handlers.get("lineage_impact")!.execute({ object: "silver.orders", outputDir }, ctx),
      ]) {
        await assert.rejects(call, /no output-folder flag/, outputDir);
      }
    }
    assert.deepEqual(executed, [], "nothing may run against the outside directory");

    // A real directory inside the repository is still accepted by the check, and refused as an argument.
    assert.equal(await within("docs/real-out"), path.join(repoRoot, "docs", "real-out"));
    await assert.rejects(handlers.get("data_doc")!.execute({ subcommand: "scan", outputDir: "docs/real-out" }, ctx), /no output-folder flag/);
    await handlers.get("data_doc")!.execute({ subcommand: "scan" }, ctx);
    assert.deepEqual(executed, ["coop-data-doc scan --non-interactive"]);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("dirWithinRoots judges `..` in a dangling outputDir link after following the link before it (R1)", async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop-r1-out-"));
  try {
    const repoRoot = path.join(tmpRoot, "acme-repo");
    const outside = path.join(tmpRoot, "outside");
    await fs.mkdir(path.join(repoRoot, "docs", "sub"), { recursive: true });
  await fs.writeFile(path.join(repoRoot, "coop-data-doc.yml"), "");
    await fs.mkdir(path.join(outside, "sub"), { recursive: true });
    try {
      await fs.symlink(path.join(outside, "sub"), path.join(repoRoot, "docs", "dirlink"), process.platform === "win32" ? "junction" : "dir");
      await fs.symlink("dirlink/../pwned", path.join(repoRoot, "docs", "evil"), "dir");
      await fs.symlink("sub/../fresh-out", path.join(repoRoot, "docs", "fine"), "dir");
    } catch {
      t.skip("no symlink support on this machine");
      return;
    }
    const scope = resolveScope({
      repoRoot,
      clientBaseDir: path.join(tmpRoot, "clients"),
      project: { schema_version: 1, client_id: "acme", repositories: [] },
    });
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
    const handlers = registerAllCoopCliTools(new CoopToolRegistry());
    const ctx = { scope, env, cwd: repoRoot };
    const within = (dir: string) => dirWithinRoots(dir, repoRoot, scope.allowedWriteRoots, "outputDir", scope.writeAuthority);
    for (const outputDir of ["docs/evil", "docs/evil/nested"]) {
      await assert.rejects(within(outputDir), /inside the repository roots/, outputDir);
      await assert.rejects(handlers.get("lineage_impact")!.execute({ object: "silver.orders", outputDir }, ctx), /no output-folder flag/);
    }
    assert.deepEqual(executed, [], "nothing may run against the outside directory");

    // a/../b inside the repository is still accepted, through a link and as a plain path.
    assert.equal(await within("docs/fine"), path.join(repoRoot, "docs", "fine"));
    assert.equal(await within("docs/sub/../plain-out"), path.join(repoRoot, "docs", "plain-out"));
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("pbi_report_mutate: host service needs a person's approval for every subcommand, not only preview (R5)", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop-r5-"));
  try {
    const scope = resolveScope({
      repoRoot: path.join(tmpRoot, "acme-repo"),
      clientBaseDir: path.join(tmpRoot, "clients"),
      project: { schema_version: 1, client_id: "acme", repositories: [] },
    });
    const registry = new CoopToolRegistry();
    registerAllCoopCliTools(registry);
    const kernel = new PolicyKernel(registry);
    const { PBI_REPORT_MUTATE_SUBCOMMANDS } = await import("../packages/tools-coop/src/index.ts");
    const workflow: WorkflowState = { phase: "execute", approvedPlanId: "plan_r5", lineageCheckedTargets: [], activeProdPermits: [], isAtDeskSession: true };
    for (const subcommand of PBI_REPORT_MUTATE_SUBCOMMANDS) {
      const svc = await kernel.evaluate("pbi_report_mutate", { subcommand, reportPath: "reports/sales", host: "service" }, { sessionId: "s", turnId: subcommand, scope, workflow });
      assert.equal(svc.effectiveCapability, "write_external", subcommand);
      assert.equal(svc.action, "require_approval", `${subcommand}: ${svc.reason}`);
      // Local hosts stay local writes under the approved PLAN.
      for (const host of ["desktop", undefined]) {
        const local = await kernel.evaluate("pbi_report_mutate", { subcommand, reportPath: "reports/sales", ...(host ? { host } : {}) }, { sessionId: "s", turnId: subcommand, scope, workflow });
        assert.equal(local.action, "allow", `${subcommand} ${host ?? "(no host)"}: ${local.reason}`);
      }
    }
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("sqlsc deploy classifies both environment and target: production in either needs a typed permit, and a production/non-production mix is denied outright (finding 8)", async () => {
  const scope = makeScope();
  const registry = new CoopToolRegistry();
  registerAllCoopCliTools(registry);
  const kernel = new PolicyKernel(registry);
  const workflow: WorkflowState = {
    phase: "execute",
    approvedPlanId: "plan-1",
    lineageCheckedTargets: [],
    activeProdPermits: [],
    isAtDeskSession: true,
  };
  const evaluate = (args: Record<string, unknown>) =>
    kernel.evaluate("sqlsc_mutate", { subcommand: "deploy", ...args }, { sessionId: "s8", turnId: JSON.stringify(args), scope, workflow });

  // Production named only in `target` (the executor forwards it): a typed permit, never ordinary approval.
  for (const args of [{ target: "Acme-Prod" }, { environment: "Acme-Analytics", target: "Acme-Prod" }, { environment: "", target: "Acme-Prod" }]) {
    const decision = await evaluate(args);
    assert.equal(decision.action, "require_prod_permit", JSON.stringify(args));
    assert.equal(decision.environment, "production", JSON.stringify(args));
  }
  // Production in `environment`, as before.
  assert.equal((await evaluate({ environment: "Acme-Prod", target: "warehouse" })).action, "require_prod_permit");

  // One field production, the other an explicit non-production environment: denied, either way round.
  for (const args of [{ environment: "Acme-Dev", target: "Acme-Prod" }, { environment: "Acme-Prod", target: "Acme-Dev" }, { environment: "uat", target: "production" }]) {
    const decision = await evaluate(args);
    assert.equal(decision.action, "deny", JSON.stringify(args));
    assert.equal(decision.environment, "production", JSON.stringify(args));
    assert.match(decision.reason, /production destination .* and a non-production one/, JSON.stringify(args));
  }

  // Nothing production anywhere: ordinary approval, as before.
  for (const args of [{ environment: "Acme-Dev" }, { environment: "Acme-Dev", target: "warehouse" }, { target: "Acme-Dev" }]) {
    const decision = await evaluate(args);
    assert.equal(decision.action, "require_approval", JSON.stringify(args));
    assert.equal(decision.environment, "nonprod", JSON.stringify(args));
  }
});

test("a production permit binds to the destination the SQL classifier read, and two production destinations are refused (#3)", async () => {
  const scope = resolveScope({
    repoRoot: "/tmp/acme-repo",
    clientBaseDir: "/tmp/coop-clients",
    project: {
      schema_version: 1,
      client_id: "acme",
      repositories: [{ name: "warehouse", path: "./sql", role: "tsql" }],
      guardrails: { production_targets: ["Acme-East", "Acme-West"] },
    },
  });
  const registry = new CoopToolRegistry();
  registerAllCoopCliTools(registry);
  registry.register(buildMicrosoftMcpContract({ server: "fabric-sqlendpoint", toolName: "run_query" }));
  const kernel = new PolicyKernel(registry);
  const nowMs = 1_000;
  // A live permit for the first destination only.
  const workflow: WorkflowState = {
    phase: "execute",
    approvedPlanId: "plan-1",
    lineageCheckedTargets: ["pbi/model.tmdl"],
    activeProdPermits: [{ target: "Acme-East", issuedAtMs: nowMs, expiresAtMs: nowMs + 60_000, confirmedAtDesk: true }],
    isAtDeskSession: true,
  };
  const evaluate = (args: Record<string, unknown>) =>
    kernel.evaluate("sqlsc_mutate", { subcommand: "deploy", ...args }, { sessionId: "s3", turnId: JSON.stringify(args), scope, workflow }, nowMs);

  // The CLI deploys to the second destination; unrelated text names the first. The first's permit does not apply.
  for (const args of [
    { environment: "Acme-West", target: "warehouse", message: "same release as Acme-East" },
    { target: "Acme-West", message: "Acme-East" },
  ]) {
    const decision = await evaluate(args);
    assert.equal(decision.action, "require_prod_permit", JSON.stringify(args));
    assert.equal(decision.environment, "production", JSON.stringify(args));
    assert.doesNotMatch(decision.reason, /East/, JSON.stringify(args));
  }
  // The same for the other classifiers that read a destination from named fields.
  const other = (tool: string, args: Record<string, unknown>) =>
    kernel.evaluate(tool, args, { sessionId: "s3", turnId: tool, scope, workflow }, nowMs);
  const te = await other("te_mutate", {
    mode: "deploy", modelPath: "pbi/model.tmdl", scriptPath: "fixes/Acme-East.csx", targetServer: "Acme-West", targetDatabase: "Sales",
  });
  assert.equal(te.action, "require_prod_permit");
  assert.match(te.reason, /"Acme-West"/);
  const query = await other("mcp__fabric-sqlendpoint__run_query", {
    workspace: "Acme-West", sql: "INSERT INTO dbo.sales SELECT * FROM [Acme-East].dbo.sales",
  });
  assert.equal(query.action, "require_prod_permit");
  assert.match(query.reason, /"Acme-West"/);
  // The destination with the permit still gets the per-write confirmation, whatever the message says.
  for (const args of [{ environment: "Acme-East", target: "warehouse" }, { environment: "Acme-East", message: "not Acme-West" }]) {
    const decision = await evaluate(args);
    assert.equal(decision.action, "require_approval", JSON.stringify(args));
    assert.match(decision.reason, /Valid permit found for "Acme-East"/);
  }
  // The destination fields name both: ambiguous, refused outright either way round.
  for (const args of [{ environment: "Acme-East", target: "Acme-West" }, { environment: "Acme-West", target: "Acme-East" }, { target: "Acme-East and Acme-West" }]) {
    const decision = await evaluate(args);
    assert.equal(decision.action, "deny", JSON.stringify(args));
    assert.equal(decision.environment, "production", JSON.stringify(args));
    assert.match(decision.reason, /more than one production destination/, JSON.stringify(args));
  }
  // A configured name inside a longer one is the longer one: an environment key "east" inside the
  // workspace "Acme-East" is that one destination, not a second one or the permit's label.
  const keyed = resolveScope({
    repoRoot: "/tmp/acme-repo",
    clientBaseDir: "/tmp/coop-clients",
    project: {
      schema_version: 1,
      client_id: "acme",
      repositories: [],
      fabric: { environments: { east: { workspace: "Acme-East", tier: "production" } } },
    },
  });
  const deploy = (args: Record<string, unknown>) =>
    kernel.evaluate("sqlsc_mutate", { subcommand: "deploy", ...args }, { sessionId: "s3", turnId: "keyed", scope: keyed, workflow }, nowMs);
  assert.deepEqual(keyed.guardrails.productionTargets, ["east", "Acme-East"]);
  assert.equal((await deploy({ environment: "Acme-East" })).action, "require_approval");
  assert.equal((await deploy({ environment: "east" })).action, "require_prod_permit");
});

test("a production call with no classified destination is refused when its arguments name two production destinations (#3)", async () => {
  const scope = resolveScope({
    repoRoot: "/tmp/acme-repo",
    clientBaseDir: "/tmp/coop-clients",
    project: {
      schema_version: 1,
      client_id: "acme",
      repositories: [],
      guardrails: { production_targets: ["Acme-East", "Acme-West"] },
    },
  });
  const registry = new CoopToolRegistry();
  registry.register({ name: "deploy", capability: "prod_mutation", replay: "unsafe" });
  const kernel = new PolicyKernel(registry);
  const nowMs = 1_000;
  const workflow: WorkflowState = {
    phase: "execute",
    approvedPlanId: "plan-1",
    lineageCheckedTargets: [],
    activeProdPermits: [{ target: "Acme-East", issuedAtMs: nowMs, expiresAtMs: nowMs + 60_000, confirmedAtDesk: true }],
    isAtDeskSession: true,
  };
  const evaluate = (args: Record<string, unknown>) =>
    kernel.evaluate("deploy", args, { sessionId: "s3b", turnId: "t", scope, workflow }, nowMs);
  const both = await evaluate({ target: "Acme-West", note: "Acme-East" });
  assert.equal(both.action, "deny");
  assert.match(both.reason, /more than one production destination/);
  assert.equal((await evaluate({ target: "Acme-East" })).action, "require_approval");
  assert.equal((await evaluate({ target: "Acme-West" })).action, "require_prod_permit");
});

test("dirWithinRoots: a declared repository subdirectory replaced by a link is no root of its own; the enclosing repository decides (finding 6)", async () => {
  const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "coop-subroot-")));
  try {
    const repo = path.join(tmp, "repo");
    const outside = path.join(tmp, "outside");
    await fs.mkdir(path.join(repo, "docs"), { recursive: true });
    await fs.mkdir(outside, { recursive: true });
    const roots = [repo, path.join(repo, "docs")];
    // A plain subdirectory: inside, as before.
    assert.equal(await dirWithinRoots("docs/out", repo, roots, "outputDir"), path.join(repo, "docs", "out"));
    // The subdirectory becomes a link out (a junction on Windows: no extra privilege needed).
    await fs.rm(path.join(repo, "docs"), { recursive: true });
    await fs.symlink(outside, path.join(repo, "docs"), process.platform === "win32" ? "junction" : "dir");
    await assert.rejects(dirWithinRoots("docs/out", repo, roots, "outputDir"), /must be inside the repository roots/);
    // A root that is not inside another one still counts on its own.
    assert.deepEqual(containmentRoots([repo, path.join(repo, "docs"), outside, repo]), [repo, outside]);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("F2 lineage refresh refuses generated file links that lead outside the write roots", async (t) => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "coop-lineage-escape-"));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const repoRoot = path.join(temp, "repo");
  const outputDir = path.join(repoRoot, "generated");
  await fs.mkdir(outputDir, { recursive: true });
  await fs.writeFile(path.join(repoRoot, "coop-data-doc.yml"), "");
  const outside = path.join(temp, "outside");
  await fs.mkdir(outside);
  try {
    await fs.symlink(outside, path.join(outputDir, "gold_table"), process.platform === "win32" ? "junction" : "dir");
  } catch {
    t.skip("no symlink support on this machine");
    return;
  }
  const scope = resolveScope({
    repoRoot, clientBaseDir: path.join(temp, "clients"),
    project: { schema_version: 1, client_id: "acme", repositories: [] },
  });
  const commands: string[] = [];
  const env: ExecutionEnv = {
    readFile: async () => { throw new Error("missing marker"); },
    writeFile: async () => {},
    exec: async (command) => {
      commands.push(command);
      const stdout = command === "coop-data-doc show-config"
        ? JSON.stringify({ exists: true, path: path.join(repoRoot, "coop-data-doc.yml"), output: { dir: "generated", site_dir: "site" } })
        : command === "git status --porcelain" ? "" : "{}";
      return { exitCode: 0, stdout, stderr: "" };
    },
  };
  const tool = registerAllCoopCliTools(new CoopToolRegistry()).get("lineage_impact")!;
  const result = await tool.execute({ object: "dbo.Orders" }, {
    scope, env, cwd: repoRoot, onLineageVerified: () => assert.fail("escaping output verified the target"),
  });
  assert.match(result.staleness.reason, /inside the repository roots/);
  assert.ok(!commands.some((cmd) => cmd.startsWith("coop-data-doc build")));
});

for (const [scenario, outputDir, expected] of [
  ["outside", "../outside", /inside the repository roots/],
  ["unresolvable", "//example.invalid/out", /local path/],
  ["missing config", undefined, /config/],
  ["fresh custom output", "generated/lineage", /match current Git HEAD/],
] as const) {
  test(`F2 lineage refresh checks the selected config and marker: ${scenario}`, async (t) => {
    const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "coop-lineage-config-")));
    t.after(() => fs.rm(temp, { recursive: true, force: true }));
    const repoRoot = path.join(temp, "repo");
    await fs.mkdir(repoRoot);
    await fs.writeFile(path.join(repoRoot, "coop-data-doc.yml"), "");
    const scope = resolveScope({
      repoRoot, clientBaseDir: path.join(temp, "clients"),
      project: { schema_version: 1, client_id: "acme", repositories: [] },
    });
    const commands: string[] = [];
    const reads: string[] = [];
    const verified: string[] = [];
    const env: ExecutionEnv = {
      readFile: async (file) => {
        reads.push(file);
        if (file !== path.join(repoRoot, "generated", "lineage", ".coop-doc-meta.json")) throw new Error("ENOENT");
        return '{"commit":"abc123"}';
      },
      writeFile: async () => {},
      exec: async (command) => {
        commands.push(command);
        let stdout = "{}";
        if (command === "coop-data-doc show-config") {
          stdout = JSON.stringify({
            exists: outputDir !== undefined, path: path.join(repoRoot, "coop-data-doc.yml"),
            output: { dir: outputDir, site_dir: "generated/site" },
          });
        } else if (command === "git rev-parse HEAD") stdout = "abc123";
        else if (command === "git status --porcelain") stdout = "";
        return { exitCode: 0, stdout, stderr: "" };
      },
    };
    const tool = registerAllCoopCliTools(new CoopToolRegistry()).get("lineage_impact")!;
    const result = await tool.execute({ object: "dbo.Orders" }, {
      scope, env, cwd: repoRoot, onLineageVerified: (value) => verified.push(value),
    });
    const fresh = scenario === "fresh custom output";
    assert.equal(result.refreshed, false);
    assert.equal(result.staleness.stale, !fresh);
    assert.match(result.staleness.reason, expected);
    assert.equal(commands.some((cmd) => cmd.startsWith("coop-data-doc build")), false);
    assert.deepEqual(verified, fresh ? ["dbo.Orders"] : []);
    assert.deepEqual(reads, fresh ? [path.join(repoRoot, "generated", "lineage", ".coop-doc-meta.json")] : []);
    if (!fresh) assert.deepEqual(commands, ["coop-data-doc show-config"]);
  });
}

for (const subcommand of ["checkout", "checkin", "commit", "data-add", "deploy"]) {
  test(`F1 sqlsc ${subcommand} binds a production permit to the database it names`, async () => {
    const scope = resolveScope({
      repoRoot: path.resolve("/tmp/acme-repo"), clientBaseDir: path.resolve("/tmp/coop-clients"),
      project: {
        schema_version: 1, client_id: "acme", repositories: [],
        guardrails: { production_targets: ["Acme-East", "Acme-West"] },
      },
    });
    const registry = new CoopToolRegistry();
    registerAllCoopCliTools(registry);
    const kernel = new PolicyKernel(registry);
    const workflow: WorkflowState = {
      phase: "execute", approvedPlanId: "plan-1", lineageCheckedTargets: [],
      activeProdPermits: [], isAtDeskSession: true,
    };
    const evaluate = (environment: string | undefined, target?: string) => kernel.evaluate(
      "sqlsc_mutate", { subcommand, environment, target },
      { sessionId: "s1", turnId: subcommand, scope, workflow },
    );

    const object = subcommand === "deploy" ? undefined : "dbo.Orders";
    const namedEnvironment = await evaluate("Acme-West", object);
    assert.equal(namedEnvironment.action, "require_prod_permit");
    assert.equal(namedEnvironment.effectiveCapability, "prod_mutation");
    assert.equal(namedEnvironment.requiredPermitPhrase, "PERMIT PROD Acme-West");
    if (subcommand === "deploy") {
      assert.equal((await evaluate(undefined, "Acme-West")).requiredPermitPhrase, "PERMIT PROD Acme-West");
      assert.equal((await evaluate("Acme-West", "Acme-East")).action, "deny");
      assert.equal((await evaluate("dev", "Acme-West")).action, "deny");
    }
    const nonprod = await evaluate("dev", object);
    assert.equal(nonprod.action, subcommand === "deploy" ? "require_approval" : "allow");
    assert.equal(nonprod.effectiveCapability, subcommand === "deploy" ? "write_external" : "write_local");
  });
}

test("F5 schema compare refuses outside report paths before reading a promotion script", async (t) => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "coop-compare-"));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const repoRoot = path.join(temp, "repo");
  await fs.mkdir(repoRoot);
  const scope = resolveScope({
    repoRoot, clientBaseDir: path.join(temp, "clients"),
    project: { schema_version: 1, client_id: "acme", repositories: [] },
  });
  const tool = registerAllCoopCliTools(new CoopToolRegistry()).get("schema_compare")!;
  const reads: string[] = [];
  let reportPath = "../outside";
  const env: ExecutionEnv = {
    readFile: async (p) => (reads.push(p), ""),
    writeFile: async () => {},
    exec: async () => ({ exitCode: 0, stdout: JSON.stringify({ complete: true, path: reportPath }), stderr: "" }),
  };
  for (const spelling of ["../outside", "//example.invalid/out", "report:stream"]) {
    reportPath = spelling;
    await assert.rejects(tool.execute({ source: "dev", target: "test" }, { scope, env, cwd: repoRoot }), /report (path|directory)/);
    assert.deepEqual(reads, []);
  }
});

test("F5 schema compare requests read-only connections and a jailed report folder", async () => {
  const scope = makeScope();
  const cwd = path.resolve("/tmp/acme-repo");
  const tool = registerAllCoopCliTools(new CoopToolRegistry()).get("schema_compare")!;
  const env: ExecutionEnv = {
    readFile: async () => "",
    writeFile: async () => {},
    exec: async (command) => {
      assert.match(command, / --read-only-intent(?: |$)/);
      const match = / --out ([^ ]+|'[^']+')/.exec(command);
      assert.ok(match);
      const output = match[1]!.replace(/^'|'$/g, "");
      assert.equal(path.dirname(output), path.join(cwd, "schema-compare"));
      return { exitCode: 0, stdout: "{}", stderr: "" };
    },
  };
  await tool.execute({ source: "dev", target: "test" }, { scope, env, cwd });
  assert.equal(tool.contract.replay, "unsafe");
});

test("F5 live schema compare sides require a destination permit in production", async () => {
  const scope = makeScope();
  const registry = new CoopToolRegistry();
  registerAllCoopCliTools(registry);
  const kernel = new PolicyKernel(registry);
  const workflow: WorkflowState = {
    phase: "execute", approvedPlanId: "plan-1", lineageCheckedTargets: [],
    activeProdPermits: [], isAtDeskSession: true,
  };
  for (const args of [
    { source: "dev", target: "sql.example.invalid/Acme-Prod" },
    { source: "sql.example.invalid/Acme-Prod", target: "dev" },
  ]) {
    const decision = await kernel.evaluate("schema_compare", args, { sessionId: "s", turnId: "t", scope, workflow });
    assert.equal(decision.effectiveCapability, "prod_mutation");
    assert.equal(decision.requiredPermitPhrase, "PERMIT PROD Acme-Prod");
  }
  for (const target of ["sql.example.invalid/Acme-Dev", "./snapshots/Acme-Prod"]) {
    const decision = await kernel.evaluate("schema_compare", { source: "dev", target }, { sessionId: "s", turnId: "t", scope, workflow });
    assert.equal(decision.action, "allow");
  }
});

for (const name of ["data_doc", "lineage_impact"]) {
  test(`F6 ${name} accepts graph IDs only in its lineage argument`, async (t) => {
    const repoRoot = await lineageRepo(t);
    const scope = makeScope(repoRoot);
    const commands: string[] = [];
    const env: ExecutionEnv = {
      readFile: async () => '{"commit":"abc123"}',
      writeFile: async () => {},
      exec: async (command) => {
        commands.push(command);
        const stdout = command === "coop-data-doc show-config" ? lineageConfig() :
          command === "git rev-parse HEAD" ? "abc123" : command === "git status --porcelain" ? "" : "{}";
        return { exitCode: 0, stdout, stderr: "" };
      },
    };
    const tool = registerAllCoopCliTools(new CoopToolRegistry()).get(name)!;
    const execute = (value: string) => tool.execute(
      name === "data_doc" ? { subcommand: "lineage", target: value } : { object: value, autoRefresh: false },
      { scope, env, cwd: repoRoot },
    );
    for (const value of ["gold_table:dbo.Orders", "measure:sales.total revenue", "view:dbo.example.sql", "C:\\x", "C:/x"]) {
      await execute(value);
      assert.ok(commands.at(-1)?.startsWith("coop-data-doc lineage "), value);
      assert.ok(commands.at(-1)?.includes(value), value);
    }
    commands.length = 0;
    for (const value of [
      "gold_table:   ",
      "GOLD_TABLE:dbo.Orders", "gold_table:", "file:", "file:graph", "http:", "http://example.invalid",
      "\\\\example.invalid\\share", "C:relative", "orders.sql:stream", "orders:stream", "view:orders:stream",
    ]) {
      await assert.rejects(execute(value), /local path/, value);
    }
    if (name === "data_doc") {
      await assert.rejects(tool.execute({ subcommand: "impact", target: "gold_table:dbo.Orders" }, {
        scope, env, cwd: repoRoot,
      }), /local path/);
    }
    assert.deepEqual(commands, []);
  });
}

test("configured data-doc output folders follow the write jail through links, with ordinary local paths still accepted", async (t) => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "coop-lineage-linked-"));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const repoRoot = path.join(temp, "repo");
  const outside = path.join(temp, "outside");
  await fs.mkdir(path.join(repoRoot, "docs", "sub"), { recursive: true });
  await fs.writeFile(path.join(repoRoot, "coop-data-doc.yml"), "");
  await fs.mkdir(path.join(outside, "sub"), { recursive: true });
  try {
    await fs.symlink(path.join(outside, "sub"), path.join(repoRoot, "docs", "out"), process.platform === "win32" ? "junction" : "dir");
    if (process.platform !== "win32") {
      await fs.symlink("out/../dangling", path.join(repoRoot, "docs", "dangling"), "dir");
    }
  } catch {
    t.skip("no symlink support on this machine");
    return;
  }
  const scope = resolveScope({
    repoRoot, clientBaseDir: path.join(temp, "clients"),
    project: { schema_version: 1, client_id: "acme", repositories: [] },
  });
  const tool = registerAllCoopCliTools(new CoopToolRegistry()).get("lineage_impact")!;
  let output = { dir: "", site_dir: "docs/site" };
  const commands: string[] = [];
  const verified: string[] = [];
  const env: ExecutionEnv = {
    readFile: async () => { throw new Error("no marker"); },
    writeFile: async () => {},
    exec: async (command) => {
      commands.push(command);
      const stdout = command === "coop-data-doc show-config"
        ? JSON.stringify({ exists: true, path: path.join(repoRoot, "coop-data-doc.yml"), output })
        : command === "git status --porcelain" ? "" : "{}";
      return { exitCode: 0, stdout, stderr: "" };
    },
  };
  const execute = () => tool.execute({ object: "dbo.Orders" }, {
    scope, env, cwd: repoRoot, onLineageVerified: (value) => verified.push(value),
  });
  const rejected = [
    { dir: "docs/out", site_dir: "docs/site" },
    { dir: "docs/out/nested", site_dir: "docs/site" },
    { dir: "docs/real-out", site_dir: "docs/out" },
  ];
  if (process.platform !== "win32") rejected.push({ dir: "docs/dangling", site_dir: "docs/site" });
  for (output of rejected) {
    commands.length = 0;
    const result = await execute();
    assert.match(result.staleness.reason, /inside the repository roots/);
    assert.deepEqual(commands, ["coop-data-doc show-config"]);
    assert.deepEqual(verified, []);
  }
  for (const dir of ["docs/real-out", "docs/fine", "docs/sub/../plain-out"]) {
    output = { dir, site_dir: "docs/site" };
    commands.length = 0;
    assert.equal((await execute()).refreshed, true, dir);
    assert.equal(commands.filter((cmd) => cmd.startsWith("coop-data-doc build ")).length, 1, dir);
  }
  assert.deepEqual(verified, ["dbo.Orders", "dbo.Orders", "dbo.Orders"]);
});

function productionScope() {
  return resolveScope({
    repoRoot: path.resolve("/tmp/acme-repo"), clientBaseDir: path.resolve("/tmp/coop-clients"),
    project: {
      schema_version: 1, client_id: "acme", repositories: [],
      guardrails: { production_targets: ["Acme-West", "Acme-East", "Caf\u00e9", "Re\u0301sume\u0301"] },
    },
  });
}

test("F4 case-insensitive destination binding names the configured database and refuses two mixed-case destinations", async () => {
  const scope = productionScope();
  const { matchesProductionTarget, productionDestinationsIn } = await import("../packages/policy/src/index.ts");
  assert.equal(matchesProductionTarget("acme-west", scope), "Acme-West");
  assert.deepEqual(productionDestinationsIn(["acme-west", "ACME-WEST"], scope), ["Acme-West"]);
  assert.deepEqual(productionDestinationsIn(["acme-west", "ACME-east"], scope), ["Acme-West", "Acme-East"]);

  const registry = new CoopToolRegistry();
  registerAllCoopCliTools(registry);
  const kernel = new PolicyKernel(registry);
  const workflow: WorkflowState = {
    phase: "execute", approvedPlanId: "plan-1", lineageCheckedTargets: [],
    activeProdPermits: [], isAtDeskSession: true,
  };
  const ctx = { sessionId: "s-case", turnId: "t-case", scope, workflow };
  const one = await kernel.evaluate("sqlsc_mutate", { subcommand: "deploy", environment: "acme-west" }, ctx);
  assert.equal(one.requiredPermitPhrase, "PERMIT PROD Acme-West");
  const two = await kernel.evaluate("sqlsc_mutate", { subcommand: "deploy", environment: "acme-west", target: "ACME-east" }, ctx);
  assert.equal(two.action, "deny");
  assert.match(two.reason, /more than one production destination/);
});

test("F11 both production matchers normalize NFC and fold the query and configured names", async () => {
  const scope = productionScope();
  const { matchesProductionTarget, productionDestinationsIn } = await import("../packages/policy/src/index.ts");
  for (const [query, configured] of [
    ["Cafe\u0301", "Caf\u00e9"],
    ["CAFÉ", "Caf\u00e9"],
    ["RÉSUMÉ", "Re\u0301sume\u0301"],
  ] as const) {
    assert.equal(matchesProductionTarget(query, scope), configured);
    assert.deepEqual(productionDestinationsIn([query], scope), [configured]);
  }
});

test("F12 lineage impact never emits an option-looking source file candidate", async (t) => {
  const repoRoot = await lineageRepo(t);
  const scope = makeScope(repoRoot);
  const commands: string[] = [];
  const env: ExecutionEnv = {
    readFile: async () => '{"commit":"abc123"}',
    writeFile: async () => {},
    exec: async (command) => {
      commands.push(command);
      const stdout = command === "coop-data-doc show-config" ? lineageConfig() :
        command === "git rev-parse HEAD" ? "abc123" : command === "git status --porcelain" ? "" : "{}";
      return { exitCode: 0, stdout, stderr: "" };
    },
  };
  const tool = registerAllCoopCliTools(new CoopToolRegistry()).get("lineage_impact")!;
  const ctx = { scope, env, cwd: repoRoot };
  await tool.execute({ object: "sql/-demo.sql", autoRefresh: false }, ctx);
  assert.match(commands.at(-1)!, /--files sql\/-demo\.sql --format json$/);
  await assert.rejects(tool.execute({ object: "./-demo.sql", autoRefresh: false }, ctx), /option-looking/);
  assert.ok(!commands.some((cmd) => cmd.includes("--files -demo.sql")));
});

async function linkFile(t: import("node:test").TestContext, target: string, link: string): Promise<boolean> {
  try {
    await fs.symlink(target, link, "file");
    return true;
  } catch (error) {
    if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    t.skip("creating file symlinks requires Windows Developer Mode or elevated privileges");
    return false;
  }
}

for (const scenario of [
  "missing config", "config directory", "real config", "real output.dir", "real output.site_dir",
  "printed output.dir", "real output tree", "printed output tree", "staleness marker",
  "lineage cache", "parse cache", "output file",
]) {
  test(`R2-1 lineage refresh checks ${scenario}`, async (t) => {
    const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "coop-lineage-config-")));
    t.after(() => fs.rm(tmp, { recursive: true, force: true }));
    const repoRoot = path.join(tmp, "repo");
    const sub = path.join(repoRoot, "sub");
    await fs.mkdir(sub, { recursive: true });
    const outside = path.join(tmp, "outside");
    await fs.writeFile(outside, "{}");
    let config = path.join(repoRoot, "coop-data-doc.yml");
    if (scenario === "config directory") config = sub;
    if (scenario === "printed output.dir") config = path.join(sub, "coop-data-doc.yml");
    if (scenario !== "missing config" && scenario !== "config directory") await fs.writeFile(config, "");
    let printed = config;
    const output = { dir: "docs", site_dir: "site" };
    const usesLink = ["real config", "real output.dir", "real output.site_dir", "printed output.dir",
      "real output tree", "printed output tree", "lineage cache", "parse cache"].includes(scenario);
    if (usesLink) {
      printed = path.join(scenario === "printed output.dir" ? repoRoot : sub, "linked.yml");
      if (!await linkFile(t, config, printed)) return;
    }
    if (scenario === "real output.dir" || scenario === "printed output.dir") output.dir = "../outside";
    if (scenario === "real output.site_dir") output.site_dir = "../outside";
    if (scenario === "output file") await fs.writeFile(path.join(repoRoot, "docs"), "");
    if (scenario.endsWith("output tree") || scenario === "staleness marker") {
      const docs = path.join(scenario === "printed output tree" ? sub : repoRoot, "docs");
      await fs.mkdir(docs);
      const name = scenario === "staleness marker" ? ".coop-doc-meta.json" : "generated.md";
      if (!await linkFile(t, outside, path.join(docs, name))) return;
    }
    if (scenario === "lineage cache" || scenario === "parse cache") {
      const name = scenario === "lineage cache" ? ".lineage-cache.json" : ".coop-data-doc-parse-cache.json";
      const base = scenario === "lineage cache" ? repoRoot : sub;
      if (!await linkFile(t, outside, path.join(base, name))) return;
    }

    const scope = resolveScope({
      repoRoot, clientBaseDir: path.join(tmp, "clients"),
      project: { schema_version: 1, client_id: "acme", repositories: [] },
    });
    const commands: string[] = [];
    const verified: string[] = [];
    const env: ExecutionEnv = {
      readFile: async () => {
        if (scenario === "staleness marker") return '{"commit":"abc123"}';
        throw new Error("no marker");
      },
      writeFile: async () => {},
      exec: async (command) => {
        commands.push(command);
        const stdout = command === "coop-data-doc show-config"
          ? JSON.stringify({ exists: true, path: printed, output })
          : command === "git status --porcelain" ? "" : command === "git rev-parse HEAD" ? "abc123" : "{}";
        return { exitCode: 0, stdout, stderr: "" };
      },
    };
    const tool = registerAllCoopCliTools(new CoopToolRegistry()).get("lineage_impact")!;
    const result = await tool.execute({ object: "dbo.Orders" }, {
      scope, env, cwd: repoRoot, onLineageVerified: (object) => verified.push(object),
    });
    const builds = commands.filter((command) => command.startsWith("coop-data-doc build "));
    if (scenario === "real config") {
      assert.equal(result.refreshed, true);
      assert.equal(builds.length, 1);
      assert.ok(builds[0]!.includes(config), builds[0]);
      assert.deepEqual(verified, ["dbo.Orders"]);
    } else {
      assert.deepEqual(builds, []);
      assert.deepEqual(verified, []);
      assert.equal(result.staleness.stale, true);
      assert.equal(result.refreshed, false);
      assert.match(result.staleness.reason,
        scenario === "missing config" || scenario === "config directory" ? /config.*regular file/
          : scenario === "output file" ? /output.dir must be a directory/ : /inside the repository roots/);
    }
  });
}

for (const subcommand of ["checkout", "checkin", "commit", "data-add"] as const) {
  test(`R2-2 sqlsc ${subcommand} denies a missing environment before execution`, async () => {
    const scope = makeScope();
    const registry = new CoopToolRegistry();
    const tool = registerAllCoopCliTools(registry).get("sqlsc_mutate")!;
    const kernel = new PolicyKernel(registry);
    const workflow: WorkflowState = {
      phase: "execute", approvedPlanId: "plan-1", lineageCheckedTargets: [],
      activeProdPermits: [], isAtDeskSession: true,
    };
    const args = { subcommand, target: "dbo.Orders" };
    const decision = await kernel.evaluate("sqlsc_mutate", args, { sessionId: "s", turnId: "t", scope, workflow });
    const reason = new RegExp(`sqlsc ${subcommand} needs the database it works against: set environment`);
    const commands: string[] = [];
    const env: ExecutionEnv = {
      readFile: async () => "",
      writeFile: async () => {},
      exec: async (command) => (commands.push(command), { exitCode: 0, stdout: "{}", stderr: "" }),
    };
    const [execution] = await Promise.allSettled([tool.execute(args, { scope, env, cwd: scope.repoRoot })]);
    assert.deepEqual(
      { action: decision.action, reason: reason.test(decision.reason), execution: execution.status, commands },
      { action: "deny", reason: true, execution: "rejected", commands: [] },
    );
    assert.ok(execution.status === "rejected");
    assert.match(String(execution.reason), reason);
  });

  test(`R2-2 sqlsc ${subcommand} classifies only the named database`, async () => {
    const scope = makeScope();
    const registry = new CoopToolRegistry();
    registerAllCoopCliTools(registry);
    const kernel = new PolicyKernel(registry);
    const workflow: WorkflowState = {
      phase: "execute", approvedPlanId: "plan-1", lineageCheckedTargets: [],
      activeProdPermits: [], isAtDeskSession: true,
    };
    const ctx = { sessionId: "s", turnId: "t", scope, workflow };
    const production = await kernel.evaluate("sqlsc_mutate",
      { subcommand, target: "dev.Orders", environment: "Acme-Prod" }, ctx);
    const nonprod = await kernel.evaluate("sqlsc_mutate",
      { subcommand, target: "prod.Orders", environment: "dev" }, ctx);
    assert.deepEqual([production.action, production.effectiveCapability, production.requiredPermitPhrase,
      nonprod.action, nonprod.effectiveCapability],
    ["require_prod_permit", "prod_mutation", "PERMIT PROD Acme-Prod", "allow", "write_local"]);
  });
}

for (const [side, expected] of [
  ["prod-sql\\SQLEXPRESS/SalesDB", "require_prod_permit"],
  ["Acme-Prod\\INST1/SalesDB", "require_prod_permit"],
  ["prod-sql.database.windows.net/SalesDB/", "require_prod_permit"],
  ["C:\\snapshots\\Acme-Prod", "allow"],
  ["C:/Acme-Prod", "allow"],
] as const) {
  test(`R2-3 schema compare classifies ${side} on either side`, async () => {
    const scope = makeScope();
    const registry = new CoopToolRegistry();
    registerAllCoopCliTools(registry);
    const kernel = new PolicyKernel(registry);
    const workflow: WorkflowState = {
      phase: "execute", approvedPlanId: "plan-1", lineageCheckedTargets: [],
      activeProdPermits: [], isAtDeskSession: true,
    };
    for (const args of [{ source: side, target: "dev" }, { source: "dev", target: side }]) {
      const decision = await kernel.evaluate("schema_compare", args, { sessionId: "s", turnId: "t", scope, workflow });
      assert.equal(decision.action, expected);
      assert.equal(decision.effectiveCapability, expected === "allow" ? "read" : "prod_mutation");
    }
  });
}

test("R2-3 schema compare refuses an outside deploy.sql link before reading it", async (t) => {
  const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "coop-compare-")));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const cwd = path.join(tmp, "repo");
  const report = path.join(cwd, "report");
  await fs.mkdir(report, { recursive: true });
  const outside = path.join(tmp, "outside.sql");
  await fs.writeFile(outside, "-- fixture");
  if (!await linkFile(t, outside, path.join(report, "deploy.sql"))) return;
  const tool = registerAllCoopCliTools(new CoopToolRegistry()).get("schema_compare")!;
  const reads: string[] = [];
  const env: ExecutionEnv = {
    readFile: async (file) => (reads.push(file), fs.readFile(file, "utf8")),
    writeFile: async () => {},
    exec: async () => ({ exitCode: 0, stdout: '{"path":"report"}', stderr: "" }),
  };
  await assert.rejects(tool.execute({ source: "dev", target: "test" }, { scope: makeScope(cwd), env, cwd }),
    /report promotion script must be inside the repository roots/);
  assert.deepEqual(reads, []);
});

test("R2-3 schema compare gives each call a unique --out directory and refuses UNC inputs", async (t) => {
  const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "coop-compare-")));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const tool = registerAllCoopCliTools(new CoopToolRegistry()).get("schema_compare")!;
  const reports: string[] = [];
  const env: ExecutionEnv = {
    readFile: async () => "",
    writeFile: async () => {},
    exec: async (command) => {
      const [, out] = / --out (.+)$/.exec(command) ?? [];
      assert.ok(out, command);
      assert.equal(path.dirname(out.replace(/^'|'$/g, "")), path.join(cwd, "schema-compare"));
      reports.push(out);
      return { exitCode: 0, stdout: "{}", stderr: "" };
    },
  };
  const ctx = { scope: makeScope(cwd), env, cwd };
  const args = { source: "dev", target: "test" };
  await assert.rejects(tool.execute({ ...args, source: "\\\\example.invalid\\share" }, ctx), /local path/);
  assert.deepEqual(reports, []);
  await Promise.all([tool.execute(args, ctx), tool.execute(args, ctx)]);
  assert.equal(new Set(reports).size, 2);
});

for (const [label, side, expected, productionTarget] of [
  ["accepts multiple trailing slashes", "prod-sql.database.windows.net/SalesDB//", "require_prod_permit", undefined],
  ["refuses a whitespace-only database name as live", "a/   ", "allow", "a"],
] as const) {
  test(`R3-1 schema compare ${label}`, async () => {
    const scope = makeScope();
    if (productionTarget) scope.guardrails.productionTargets.push(productionTarget);
    const registry = new CoopToolRegistry();
    registerAllCoopCliTools(registry);
    const kernel = new PolicyKernel(registry);
    const workflow: WorkflowState = {
      phase: "execute", approvedPlanId: "plan-1", lineageCheckedTargets: [],
      activeProdPermits: [], isAtDeskSession: true,
    };
    for (const args of [{ source: side, target: "dev" }, { source: "dev", target: side }]) {
      const decision = await kernel.evaluate("schema_compare", args, { sessionId: "s", turnId: "t", scope, workflow });
      assert.equal(decision.action, expected);
    }
  });
}

test("R3-1 schema compare classifies long space-padded sides in under 250 ms total", async () => {
  const scope = makeScope();
  const registry = new CoopToolRegistry();
  registerAllCoopCliTools(registry);
  const kernel = new PolicyKernel(registry);
  const workflow: WorkflowState = {
    phase: "execute", approvedPlanId: "plan-1", lineageCheckedTargets: [],
    activeProdPermits: [], isAtDeskSession: true,
  };
  const ctx = { sessionId: "s", turnId: "t", scope, workflow };
  const padded = "a/" + " ".repeat(100_000);
  const started = performance.now();
  const plain = await kernel.evaluate("schema_compare", { source: padded, target: "dev" }, ctx);
  const backslash = await kernel.evaluate("schema_compare", { source: padded + "\\", target: "dev" }, ctx);
  const elapsed = performance.now() - started;
  assert.equal(plain.action, "allow");
  assert.equal(backslash.action, "allow");
  assert.ok(elapsed < 250, `classification took ${elapsed.toFixed(1)} ms`);
});

for (const scenario of [
  "output.dir relative to cwd", "output.site_dir relative to cwd", "lineage cache in cwd",
  "parse cache in cwd", "config through a directory link and parent", "dot-space components",
  "three-dot component", "space-only component",
] as const) {
  test(`R3-2 lineage refresh checks ${scenario}`, async (t) => {
    const repoRoot = await lineageRepo(t);
    const cwd = path.join(repoRoot, "sub");
    const outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "coop-lineage-outside-")));
    t.after(() => fs.rm(outside, { recursive: true, force: true }));
    await fs.mkdir(path.join(cwd, "nested"), { recursive: true });
    let configPath = path.join(repoRoot, "coop-data-doc.yml");
    const output = { dir: "docs", site_dir: "site" };
    let expected = /inside the repository roots/;
    if (scenario === "output.dir relative to cwd") {
      configPath = path.join(cwd, "nested", "coop-data-doc.yml");
      await fs.writeFile(configPath, "");
      // From the config this stays in the repo. From cwd the final '..' leaves it.
      output.dir = "../..";
    }
    if (scenario === "output.site_dir relative to cwd") {
      await fs.symlink(outside, path.join(cwd, "site"), "junction");
    }
    if (scenario === "lineage cache in cwd" || scenario === "parse cache in cwd") {
      const name = scenario === "lineage cache in cwd" ? ".lineage-cache.json" : ".coop-data-doc-parse-cache.json";
      await fs.symlink(outside, path.join(cwd, name), "junction");
    }
    if (scenario === "config through a directory link and parent") {
      const child = path.join(outside, "child");
      await fs.mkdir(child);
      await fs.writeFile(path.join(outside, "coop-data-doc.yml"), "");
      await fs.symlink(child, path.join(repoRoot, "dirlink"), "junction");
      configPath = "../dirlink/../coop-data-doc.yml";
      output.dir = path.join(repoRoot, "docs");
      output.site_dir = path.join(repoRoot, "site");
    }
    if (scenario === "dot-space components" || scenario === "three-dot component" || scenario === "space-only component") {
      output.dir = scenario === "dot-space components" ? "newdir/.. /.. /outside" :
        scenario === "three-dot component" ? "newdir/.../outside" : "newdir/ /outside";
      expected = /component of only dots and spaces/;
    }
    const builds: string[] = [];
    const verified: string[] = [];
    const env: ExecutionEnv = {
      readFile: async () => {
        if (scenario === "config through a directory link and parent") return '{"commit":"abc123"}';
        throw new Error("no marker");
      },
      writeFile: async () => {},
      exec: async (command) => {
        if (command.startsWith("coop-data-doc build ")) builds.push(command);
        const stdout = command === "coop-data-doc show-config"
          ? JSON.stringify({ exists: true, path: configPath, output })
          : command === "git status --porcelain" ? "" : command === "git rev-parse HEAD" ? "abc123" : "{}";
        return { exitCode: 0, stdout, stderr: "" };
      },
    };
    const tool = registerAllCoopCliTools(new CoopToolRegistry()).get("lineage_impact")!;
    const result = await tool.execute({ object: "dbo.Orders" }, {
      scope: makeScope(repoRoot), env, cwd, onLineageVerified: (object) => verified.push(object),
    });
    // Windows normalizes the literal '..' before opening the junction.
    if (scenario === "config through a directory link and parent" && process.platform === "win32") {
      assert.equal(result.staleness.stale, false);
      assert.deepEqual(builds, []);
      assert.deepEqual(verified, ["dbo.Orders"]);
      return;
    }
    assert.equal(result.refreshed, false);
    assert.match(result.staleness.reason, expected);
    assert.deepEqual(builds, []);
    assert.deepEqual(verified, []);
  });
}

test("R3-3 sqlsc classifies whitespace-only environments as denied", () => {
  const scope = makeScope();
  const tool = registerAllCoopCliTools(new CoopToolRegistry()).get("sqlsc_mutate")!;
  for (const subcommand of ["checkout", "checkin", "commit", "data-add"]) {
    const decision = tool.contract.classifyArgs!({ subcommand, target: "dbo.Orders", environment: "   " }, scope);
    assert.equal(decision.action, "deny", subcommand);
    assert.match(decision.reason ?? "", /needs the database it works against/, subcommand);
  }
});

for (const scenario of ["repository root", "outside directory", "outside directory link", "outside with absolute outputs"] as const) {
  test(`#68 lineage refresh checks its working directory: ${scenario}`, async (t) => {
    const repoRoot = await lineageRepo(t);
    const outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "coop-lineage-outside-")));
    t.after(() => fs.rm(outside, { recursive: true, force: true }));
    let cwd = scenario === "repository root" ? repoRoot : outside;
    if (scenario === "outside directory link") {
      cwd = path.join(repoRoot, "outside-link");
      await fs.symlink(outside, cwd, "junction");
    }
    const absoluteOutputs = scenario === "outside with absolute outputs";
    const output = absoluteOutputs
      ? { dir: path.join(repoRoot, "docs"), site_dir: path.join(repoRoot, "site") }
      : { dir: "docs", site_dir: "site" };
    const config = JSON.stringify({ exists: true, path: path.join(repoRoot, "coop-data-doc.yml"), output });
    const builds: Array<string | undefined> = [];
    const verified: string[] = [];
    const env: ExecutionEnv = {
      readFile: async () => {
        if (absoluteOutputs) return '{"commit":"abc123"}';
        throw new Error("no marker");
      },
      writeFile: async () => {},
      exec: async (command, options) => {
        if (command.startsWith("coop-data-doc build ")) builds.push(options?.cwd);
        const stdout = command === "coop-data-doc show-config" ? config
          : command === "git rev-parse HEAD" ? "abc123"
          : command === "git status --porcelain" ? "" : "{}";
        return { exitCode: 0, stdout, stderr: "" };
      },
    };
    const tool = registerAllCoopCliTools(new CoopToolRegistry()).get("lineage_impact")!;
    const result = await tool.execute({ object: "dbo.Orders" }, {
      scope: makeScope(repoRoot), env, cwd, onLineageVerified: (object) => verified.push(object),
    });
    if (scenario === "repository root") {
      assert.deepEqual(builds, [repoRoot]);
      assert.equal(result.refreshed, true);
      assert.deepEqual(verified, ["dbo.Orders"]);
    } else {
      assert.deepEqual({ builds, verified, refreshed: result.refreshed, stale: result.staleness.stale },
        { builds: [], verified: [], refreshed: false, stale: true });
      assert.match(result.staleness.reason, /working directory must be inside the repository roots/);
    }
  });
}

test("te_mutate's approval reason says when a deploy is missing its target", async () => {
  const { teMutateMissingArgs, createTabularEditorMutateTool } = await import("../packages/tools-coop/src/index.ts");
  assert.deepEqual(teMutateMissingArgs({ mode: "deploy", targetServer: "Acme-Dev" }), ["targetDatabase"]);
  assert.deepEqual(teMutateMissingArgs({ mode: "script", scriptPath: "fix.csx" }), []);
  const tool = createTabularEditorMutateTool();
  const scope = { guardrails: { productionTargets: [] } } as never;
  const decision = tool.contract.classifyArgs!({ mode: "deploy", modelPath: "m.bim" }, scope);
  assert.match(decision.reason, /without targetServer and targetDatabase: it will not run/);
});
