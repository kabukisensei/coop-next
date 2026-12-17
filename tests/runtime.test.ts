import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { resolveScope } from "../packages/config/src/index.ts";
import type { ExecutionEnv } from "../packages/policy/src/types.ts";
import {
  BusinessAuthRequiredError,
  CoopSessionRuntime,
  formatRouterDiagnostics,
  listPendingLearnings,
  selectModelForRole,
  type ModelCandidate,
} from "../packages/runtime/src/index.ts";

const BUSINESS_CANDIDATES: ModelCandidate[] = [
  { provider: "openai-codex", modelId: "sol-1", available: true },
  { provider: "openai-codex", modelId: "5.3-codex", available: true },
  // Non-business providers must be ignored for data-privacy compliance
  { provider: "openai", modelId: "gpt-5", available: true },
  { provider: "mlx", modelId: "local-qwen", available: true },
];

test("Model router strictly enforces ChatGPT Business (openai-codex) login and ignores non-business providers", () => {
  const planner = selectModelForRole("planner", BUSINESS_CANDIDATES);
  assert.equal(planner.provider, "openai-codex");
  assert.equal(planner.modelId, "sol-1");

  const explorer = selectModelForRole("explorer", BUSINESS_CANDIDATES, {
    lightRoleModelId: "5.3-codex",
  });
  assert.equal(explorer.provider, "openai-codex");
  assert.equal(explorer.modelId, "5.3-codex");

  // Fails closed if no openai-codex business auth is available
  assert.throws(
    () =>
      selectModelForRole("coder", [
        { provider: "openai", modelId: "gpt-5", available: true },
        { provider: "mlx", modelId: "local-qwen", available: true },
      ]),
    BusinessAuthRequiredError,
  );

  const diag = formatRouterDiagnostics(BUSINESS_CANDIDATES);
  assert.match(diag, /openai-codex only/);
  assert.match(diag, /planner: openai-codex\/sol-1/);
});

test("CoopSessionRuntime enforces lineage_impact -> approvePlan -> GuardedEnv backup -> post-session reflection", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop-rt-"));
  const repoRoot = path.join(tmpRoot, "acme-repo");
  const sqlFile = path.join(repoRoot, "sql", "silver", "orders.sql");
  await fs.mkdir(path.dirname(sqlFile), { recursive: true });
  await fs.writeFile(sqlFile, "SELECT 1;", "utf8");
  await fs.writeFile(path.join(repoRoot, "coop-data-doc.yml"), "");

  const scope = resolveScope({
    repoRoot,
    clientBaseDir: path.join(tmpRoot, "clients"),
    project: {
      schema_version: 1,
      client_id: "acme",
      repositories: [{ name: "warehouse", path: "./sql", role: "tsql" }],
    },
  });

  const realLikeEnv: ExecutionEnv = {
    readFile: (p) => fs.readFile(p, "utf8"),
    writeFile: (p, c) => fs.writeFile(p, c, "utf8"),
    exec: async (cmd) => {
      if (cmd.startsWith("git rev-parse")) return { exitCode: 0, stdout: "aaa111\n", stderr: "" };
      if (cmd.startsWith("git status")) return { exitCode: 0, stdout: "", stderr: "" };
      if (cmd === "coop-data-doc show-config") return {
        exitCode: 0, stderr: "",
        stdout: JSON.stringify({
          exists: true, path: path.join(repoRoot, "coop-data-doc.yml"),
          output: { dir: "docs/data-doc", site_dir: "docs/site" },
        }),
      };
      if (cmd.startsWith("coop-data-doc build --non-interactive --config ")) return { exitCode: 0, stdout: "ok", stderr: "" };
      // A file is traced by coop-data-doc's lookup by source file: `impact --git HEAD --files ...`.
      if (cmd.startsWith("coop-data-doc impact --git HEAD --files ")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ "silver_table:silver.orders": ["gold_table:gold.fact_orders"] }),
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };

  const rt = new CoopSessionRuntime({
    sessionId: "s_e2e",
    scope,
    rawEnv: realLikeEnv,
    cwd: repoRoot,
    modelCandidates: BUSINESS_CANDIDATES,
  });

  rt.registerTool({
    contract: {
      name: "edit",
      capability: "write_local",
      replay: "unsafe",
      requiresLineageCheck: true,
    },
    async execute(args: { path: string; content: string }, ctx) {
      await ctx.env.writeFile(args.path, args.content);
      return { written: args.path };
    },
  });

  // 1. Blocked before plan
  const blocked = await rt.invokeTool("t1", "edit", { path: sqlFile, content: "SELECT 2;" });
  assert.equal(blocked.executed, false);
  assert.equal(blocked.decision.action, "deny");

  // 2. Approve plan, still blocked until lineage_impact runs
  rt.approvePlan("plan_01");
  const blockedLineage = await rt.invokeTool("t2", "edit", { path: sqlFile, content: "SELECT 2;" });
  assert.equal(blockedLineage.executed, false);
  assert.match(blockedLineage.decision.reason, /lineage_impact/);

  // 3. Run lineage_impact (read-only) -> unlocks target
  const lineage = await rt.invokeTool("t3", "lineage_impact", { object: sqlFile });
  assert.equal(lineage.executed, true);
  assert.deepEqual((lineage.result as { seeds: string[] }).seeds, ["silver_table:silver.orders"]);

  // 4. Now edit succeeds and GuardedEnv writes an out-of-repo backup
  const ok = await rt.invokeTool("t4", "edit", { path: sqlFile, content: "SELECT 2;" });
  assert.equal(ok.executed, true);
  assert.equal(await fs.readFile(sqlFile, "utf8"), "SELECT 2;");
  const backups = await fs.readdir(scope.paths.backupsDir);
  assert.equal(backups.length, 1);

  // 5. Post-session reflection queues user correction without mutating .coop/modeling-rules.md
  const queued = await rt.runPostSessionReflection([
    { role: "user", text: "Actually, at this client we prefix all gold views with vw_." },
  ]);
  assert.equal(queued.source, "heuristic");
  assert.equal(queued.learnings.length, 1);
  assert.equal(queued.learnings[0]?.targetFile, ".coop/modeling-rules.md");
  const pending = await listPendingLearnings(scope.paths.proposedLearningsPath);
  assert.equal(pending.length, 1);

  await fs.rm(tmpRoot, { recursive: true, force: true });
});
