import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { resolveScope } from "../packages/config/src/index.ts";
import { CoopToolRegistry, PolicyKernel } from "../packages/policy/src/index.ts";

async function fixture(t: import("node:test").TestContext) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "coop-set-policy-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const scope = resolveScope({
    repoRoot: path.join(tmp, "repo"),
    clientBaseDir: path.join(tmp, "clients"),
    project: { schema_version: 1, client_id: "acme", repositories: [] },
  });
  const registry = new CoopToolRegistry();
  registry.register({ name: "edit", capability: "write_local", replay: "unsafe" });
  registry.register({ name: "overlay", capability: "write_staged", replay: "unsafe" });
  registry.register({ name: "bash", capability: "read", replay: "unsafe" });
  registry.register({ name: "apply_change_set", capability: "apply_change_set", replay: "unsafe" });
  return {
    kernel: new PolicyKernel(registry),
    ctx: {
      sessionId: "s", turnId: "t", scope,
      workflow: { phase: "plan" as const, isAtDeskSession: true, activeProdPermits: [], lineageCheckedTargets: [] },
    },
  };
}

test("only the staged registration can write without a plan", async (t) => {
  const { kernel, ctx } = await fixture(t);
  assert.equal((await kernel.evaluate("overlay", { path: "notes.md" }, { ...ctx, executionEnv: "staging" })).action, "allow");
  assert.equal((await kernel.evaluate("overlay", { path: "notes.md", staged: true }, ctx)).action, "deny");
  assert.equal((await kernel.evaluate("edit", { path: "notes.md" }, ctx)).action, "deny");
  assert.equal((await kernel.evaluate("edit", { path: "notes.md", staged: true }, ctx)).action, "deny");
  for (let call = 0; call < 2; call++) {
    assert.equal((await kernel.evaluate("bash", { command: "rm notes.md", staged: true }, ctx)).action, "require_approval");
  }
});

test("a set needs its own one-shot grant and production cannot spend one", async (t) => {
  const { kernel, ctx } = await fixture(t);
  const a = "a".repeat(64);
  const b = "b".repeat(64);
  const paths = ["notes.md"];
  const grant = kernel.grantChangeSet(a);
  assert.equal((await kernel.evaluateChangeSet(a, paths, ctx)).action, "require_approval");
  assert.equal((await kernel.evaluateChangeSet(b, paths, ctx, kernel.grantChangeSet(a))).action, "require_approval");
  assert.equal((await kernel.evaluateChangeSet(a, paths, ctx, grant)).action, "allow");
  assert.equal((await kernel.evaluateChangeSet(a, paths, ctx, grant)).action, "require_approval");
  assert.equal((await kernel.evaluate("apply_change_set", { hash: a }, ctx)).action, "deny");
  for (const override of [{}, { approvedPlanId: a }, { editModeEnabled: true }]) {
    assert.equal((await kernel.evaluateChangeSet(a, ["Acme-Prod/notes.md"], {
      ...ctx, workflow: { ...ctx.workflow, ...override },
    }, kernel.grantChangeSet(a))).action, "require_prod_permit");
  }
});

test("a single secret-named path denies review of the entire set", async (t) => {
  const { kernel, ctx } = await fixture(t);
  const hash = "a".repeat(64);
  const paths = ["docs/notes.md", "docs/.env"];
  assert.equal(kernel.reviewChangeSet(hash, paths, ctx.scope).action, "deny");
  assert.equal((await kernel.evaluateChangeSet(hash, paths, ctx, kernel.grantChangeSet(hash))).action, "deny");
});

test("M2: a contract classifier claiming staged writes still needs an approved local write plan", async (t) => {
  const { ctx } = await fixture(t);
  const registry = new CoopToolRegistry();
  registry.register({
    name: "custom_edit", capability: "read", replay: "unsafe",
    classifyArgs: () => ({ action: "allow", effectiveCapability: "write_staged", reason: "Write requested" }),
  });
  const decision = await new PolicyKernel(registry).evaluate("custom_edit", { path: "notes.md" }, ctx);
  assert.equal(decision.action, "deny");
  assert.equal(decision.effectiveCapability, "write_local");
  assert.match(decision.reason, /plan/i);
});
