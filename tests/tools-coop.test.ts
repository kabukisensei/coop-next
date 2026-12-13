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

test("data_doc and lineage_impact refuse an outputDir that is a symlinked directory pointing outside the repository (N5)", async (t) => {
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
    for (const outputDir of ["docs/out", "docs/out/nested", path.join(repoRoot, "docs", "out")]) {
      await assert.rejects(
        handlers.get("data_doc")!.execute({ subcommand: "scan", outputDir }, ctx),
        /inside the repository roots/,
        `data_doc ${outputDir}`,
      );
      await assert.rejects(
        handlers.get("lineage_impact")!.execute({ object: "silver.orders", outputDir }, ctx),
        /inside the repository roots/,
        `lineage_impact ${outputDir}`,
      );
    }
    assert.deepEqual(executed, [], "nothing may run against the outside directory");

    // A real directory inside the repository is still accepted.
    await handlers.get("data_doc")!.execute({ subcommand: "scan", outputDir: "docs/real-out" }, ctx);
    assert.equal(executed.length, 1);
    assert.match(executed[0]!, /real-out/);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("data_doc and lineage_impact judge `..` in a dangling outputDir link after following the link before it (R1)", async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop-r1-out-"));
  try {
    const repoRoot = path.join(tmpRoot, "acme-repo");
    const outside = path.join(tmpRoot, "outside");
    await fs.mkdir(path.join(repoRoot, "docs", "sub"), { recursive: true });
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
    for (const outputDir of ["docs/evil", "docs/evil/nested"]) {
      await assert.rejects(
        handlers.get("data_doc")!.execute({ subcommand: "scan", outputDir }, ctx),
        /inside the repository roots/,
        `data_doc ${outputDir}`,
      );
      await assert.rejects(
        handlers.get("lineage_impact")!.execute({ object: "silver.orders", outputDir }, ctx),
        /inside the repository roots/,
        `lineage_impact ${outputDir}`,
      );
    }
    assert.deepEqual(executed, [], "nothing may run against the outside directory");

    // a/../b inside the repository is still accepted, through a link and as a plain path.
    await handlers.get("data_doc")!.execute({ subcommand: "scan", outputDir: "docs/fine" }, ctx);
    await handlers.get("data_doc")!.execute({ subcommand: "scan", outputDir: "docs/sub/../plain-out" }, ctx);
    assert.equal(executed.length, 2);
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
