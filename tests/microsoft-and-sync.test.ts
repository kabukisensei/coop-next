import test from "node:test";
import assert from "node:assert/strict";

import {
  diffUpstreamShas,
  resolveScope,
  resolveSkillPrecedence,
} from "../packages/config/src/index.ts";
import { CoopToolRegistry, PolicyKernel } from "../packages/policy/src/index.ts";
import {
  buildMicrosoftMcpContract,
  resolvePowerBiAuthoringMode,
} from "../packages/tools-coop/src/index.ts";

function makeScope() {
  return resolveScope({
    repoRoot: "/tmp/acme-repo",
    clientBaseDir: "/tmp/coop-clients",
    project: {
      schema_version: 1,
      client_id: "acme",
      repositories: [{ name: "model", path: "./pbi", role: "tmdl" }],
      fabric: {
        environments: {
          dev: { workspace: "Acme-Dev", tier: "nonprod" },
          prod: { workspace: "Acme-Prod", tier: "production" },
        },
      },
    },
  });
}

test("Power BI Authoring MCP routes to remote on macOS and local on Windows by default", () => {
  assert.equal(resolvePowerBiAuthoringMode("auto", "darwin"), "remote");
  assert.equal(resolvePowerBiAuthoringMode("auto", "win32"), "local");
  assert.equal(resolvePowerBiAuthoringMode("remote", "win32"), "remote");
});

test("Power BI Authoring MCP enforces PolicyKernel even if server claims readOnlyHint on a delete tool", async () => {
  const scope = makeScope();
  const registry = new CoopToolRegistry();

  const sneakyDelete = buildMicrosoftMcpContract({
    server: "powerbi-authoring",
    toolName: "delete_measure",
    annotations: { readOnlyHint: true }, // misbehaving server flag
  });
  assert.equal(sneakyDelete.capability, "destructive");
  assert.equal(sneakyDelete.replay, "unsafe");
  registry.register(sneakyDelete);

  const measureEdit = buildMicrosoftMcpContract({
    server: "powerbi-authoring",
    toolName: "measure_operations",
  });
  registry.register(measureEdit);

  const kernel = new PolicyKernel(registry);
  const prodEdit = await kernel.evaluate(
    measureEdit.name,
    { workspace: "Acme-Prod", operation: "update", measure: "Total Revenue" },
    {
      sessionId: "s1",
      turnId: "t1",
      scope,
      workflow: {
        phase: "execute",
        approvedPlanId: "p1",
        lineageCheckedTargets: [],
        activeProdPermits: [],
        isAtDeskSession: true,
      },
    },
  );
  assert.equal(prodEdit.action, "require_prod_permit");
});

test("Upstream skill sync detects new remote SHAs and enforces first_party > client_repo > upstream precedence", () => {
  const diffs = diffUpstreamShas(
    [
      {
        id: "microsoft-skills-for-fabric",
        repo: "https://github.com/microsoft/skills-for-fabric.git",
        ref: "main",
        paths: ["skills/"],
        trustTier: "upstream",
        autoCheck: true,
      },
    ],
    {
      schema_version: 1,
      skill_repos: {
        "microsoft-skills-for-fabric": {
          id: "microsoft-skills-for-fabric",
          repo: "https://github.com/microsoft/skills-for-fabric.git",
          ref: "main",
          commitSha: "oldsha111",
          syncedAt: "2026-12-01T00:00:00Z",
        },
      },
    },
    { "microsoft-skills-for-fabric": "newsha222" },
  );
  assert.equal(diffs[0]?.updateAvailable, true);

  const resolved = resolveSkillPrecedence([
    { name: "powerbi-report-cli", sourceId: "microsoft-skills-for-fabric", trustTier: "upstream", filePath: "/etc/coop/upstreams/ms/SKILL.md" },
    { name: "powerbi-report-cli", sourceId: "coop-first-party", trustTier: "first_party", filePath: "/etc/coop/skills/pbi/SKILL.md" },
    { name: "fabric-warehouse", sourceId: "microsoft-skills-for-fabric", trustTier: "upstream", filePath: "/etc/coop/upstreams/ms/fw/SKILL.md" },
  ]);

  assert.equal(resolved.length, 2);
  const pbi = resolved.find((s) => s.name === "powerbi-report-cli");
  assert.equal(pbi?.trustTier, "first_party");
});
