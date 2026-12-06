import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { ProjectConfig, ResolvedScope } from "../packages/config/src/index.ts";
import { DaemonHttpError, SessionHub } from "../packages/daemon/src/index.ts";
import { openHost } from "../apps/desktop/src/main/host.ts";
import { createFakeModel } from "../apps/desktop/src/main/fake-model.ts";
import {
  assertNoProductionScope,
  judgePack,
  NO_NONPROD_REFUSAL,
  PackRefusal,
  PRODUCTION_REFUSAL,
} from "../apps/desktop/src/main/pack-gate.ts";

// The A2 gate: a pack must declare at least one nonprod environment (fail closed), on top of A1's
// production refusal. Packs are written to disk and opened through the real host, so the refusal is
// what a person sees in the window. Since the merge of A1's fix rounds, A1's gate does the nonprod
// check itself (`judgePack`, `assertNoProductionScope`); these tests now drive that one implementation.

function pack(environments: Record<string, { workspace: string; tier: "nonprod" | "production" }> | undefined): ProjectConfig {
  return { schema_version: 1, client_id: "acme", repositories: [], ...(environments ? { fabric: { environments } } : {}) };
}

async function client(prefix: string, packText: string[]) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const repoRoot = path.join(tmp, "acme-repo");
  await fs.mkdir(path.join(repoRoot, ".coop"), { recursive: true });
  await fs.writeFile(path.join(repoRoot, ".coop", "project.yml"), ["schema_version: 1", "client_id: acme", "repositories: []", ...packText, ""].join("\n"), "utf8");
  return {
    tmp,
    repoRoot,
    clientBaseDir: path.join(tmp, "clients"),
    machineDir: path.join(tmp, "machine"),
    cleanup: () => fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  };
}

test("desktop pack gate: a pack with no nonprod environment is refused; one nonprod is enough", () => {
  assert.equal(judgePack(pack(undefined)).refusal, NO_NONPROD_REFUSAL, "no fabric section");
  assert.equal(judgePack(pack({})).refusal, NO_NONPROD_REFUSAL, "an empty environments mapping");
  // Only production: refused either way; A1's gate names production first, as the window shows it.
  assert.equal(judgePack(pack({ prod: { workspace: "Acme-Prod", tier: "production" } })).refusal, PRODUCTION_REFUSAL);
  assert.equal(judgePack(pack({ dev: { workspace: "Acme-Dev", tier: "nonprod" } })).refusal, undefined);
  // The message is one line and names no workspace.
  assert.ok(!NO_NONPROD_REFUSAL.includes("\n"));
});

test("desktop pack gate: the scope the daemon resolves must still hold a nonprod environment", () => {
  const scope = (nonproductionTargets: string[] | undefined) =>
    ({ guardrails: { productionTargets: [], ...(nonproductionTargets ? { nonproductionTargets } : {}) } }) as unknown as ResolvedScope;
  assert.throws(() => assertNoProductionScope(scope(undefined)), (e: unknown) => e instanceof PackRefusal && e.message === NO_NONPROD_REFUSAL);
  assert.throws(() => assertNoProductionScope(scope([])), (e: unknown) => e instanceof PackRefusal && e.message === NO_NONPROD_REFUSAL);
  assert.doesNotThrow(() => assertNoProductionScope(scope(["dev", "Acme-Dev"])));
});

test("desktop host: a pack that declares no environments is refused before any session or daemon exists", async () => {
  for (const [label, text] of [
    ["no fabric", []],
    ["empty environments", ["fabric:", "  environments: {}"]],
  ] as const) {
    const fx = await client("coop-desk-nononprod-", [...text]);
    try {
      const result = await openHost({ repoRoot: fx.repoRoot, fakeModel: true, clientBaseDir: fx.clientBaseDir, machineDir: fx.machineDir });
      assert.ok(result.kind === "closed", label);
      assert.deepEqual(result.status, { state: "refused", clientId: "acme", environments: [], message: NO_NONPROD_REFUSAL, reason: "no-nonprod" }, label);
      await assert.rejects(fs.access(fx.clientBaseDir), `${label}: no session storage was created`);
    } finally {
      await fx.cleanup();
    }
  }
});

test("desktop host: a pack with only production, or nonprod and production, gets the production refusal", async () => {
  for (const envs of [
    ["    prod: { workspace: Acme-Prod, tier: production }"],
    ["    dev: { workspace: Acme-Dev, tier: nonprod }", "    prod: { workspace: Acme-Prod, tier: production }"],
  ]) {
    const fx = await client("coop-desk-prodonly-", ["fabric:", "  environments:", ...envs]);
    try {
      const result = await openHost({ repoRoot: fx.repoRoot, fakeModel: true, clientBaseDir: fx.clientBaseDir, machineDir: fx.machineDir });
      assert.ok(result.kind === "closed" && result.status.state === "refused");
      assert.equal(result.status.message, PRODUCTION_REFUSAL);
      assert.equal(result.status.reason, undefined, "production is the reason shown");
      await assert.rejects(fs.access(fx.clientBaseDir));
    } finally {
      await fx.cleanup();
    }
  }
});

test("desktop host: a tier written as a sequence or a mapping shows the daemon's own 422 message, not a crash", async () => {
  for (const tier of ["[nonprod]", "{ nonprod: true }", "[production]"]) {
    const fx = await client("coop-desk-tierform-", ["fabric:", "  environments:", `    dev: { workspace: Acme-Dev, tier: ${tier} }`]);
    try {
      // What the daemon answers for this pack when asked to open a session on it.
      const hub = new SessionHub({ clientBaseDir: fx.clientBaseDir, machineDir: fx.machineDir, modelFactory: () => createFakeModel() });
      const daemonError = await hub.openSession({ repoRoot: fx.repoRoot }).then(
        () => undefined,
        (e: unknown) => e,
      );
      await hub.close();
      assert.ok(daemonError instanceof DaemonHttpError, `tier ${tier}: the daemon refuses`);
      assert.equal(daemonError.status, 422);

      const result = await openHost({ repoRoot: fx.repoRoot, fakeModel: true, clientBaseDir: fx.clientBaseDir, machineDir: fx.machineDir });
      assert.ok(result.kind === "closed" && result.status.state === "none", `tier ${tier}`);
      assert.equal(result.status.message, daemonError.message);
      assert.match(result.status.message ?? "", /tier/);
      assert.ok(!(result.status.message ?? "").includes(fx.tmp), "no path in the message");
    } finally {
      await fx.cleanup();
    }
  }
});
