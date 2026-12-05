/**
 * Tests for the fixes from the sixth review round (Codex re-review of d34e9f9). Same approach as
 * daemon-review5.test.ts: real HTTP server on an ephemeral port, pi-ai's faux provider, the real kernel,
 * harness and SQLite. Waits poll a condition with a bound.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { resolveScope } from "../packages/config/src/index.ts";
import type { ExecutionEnv } from "../packages/policy/src/types.ts";
import { CoopSessionRuntime } from "../packages/runtime/src/index.ts";
import { CoopDaemonServer, SessionHub, type StreamFrame } from "../packages/daemon/src/index.ts";

// Fixtures live under the temp directory's physical path (see daemon-review5.test.ts).
process.env.TMPDIR = process.env.TEMP = process.env.TMP = realpathSync.native(os.tmpdir());

const TOKEN = "review6-test-token";

/** Polls `check` until it returns a value (not undefined/false), or fails after `ms`. */
async function waitFor<T>(label: string, check: () => T | undefined | false, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

// ---------------------------------------------------------------------------------------------
// Finding 1: an attached runtime honours an ordinary approval only against a fresh require_approval
// ---------------------------------------------------------------------------------------------

test("an approval given after the production authorization expired is refused with 403 and runs nothing (finding 1)", async () => {
  const scope = resolveScope({
    repoRoot: "/tmp/acme-repo",
    clientBaseDir: "/tmp/coop-clients",
    project: {
      schema_version: 1,
      client_id: "acme",
      repositories: [],
      fabric: { environments: { prod: { workspace: "Acme-Prod", tier: "production" } } },
    },
  });
  let execCalls = 0;
  const env: ExecutionEnv = {
    readFile: async () => "",
    writeFile: async () => {},
    exec: async () => {
      execCalls += 1;
      return { exitCode: 0, stdout: '{"ok":true}', stderr: "" };
    },
  };
  const hub = new SessionHub();
  const rt = new CoopSessionRuntime({
    sessionId: "sess_expiry",
    scope,
    rawEnv: env,
    cwd: "/tmp/acme-repo",
    modelCandidates: [],
  });
  hub.attachRuntime(rt);
  const frames: StreamFrame[] = [];
  const unsub = hub.watch("sess_expiry", (f) => frames.push(f));
  const server = new CoopDaemonServer({ hub, bearerToken: TOKEN });
  const { url } = await server.start();
  const post = (route: string, body: unknown) =>
    fetch(`${url}${route}`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  try {
    // The production target the kernel names for this call (read from its decision, not guessed).
    const first = await rt.kernel.evaluate(
      "sqlsc_mutate",
      { subcommand: "deploy", environment: "Acme-Prod" },
      { sessionId: "sess_expiry", turnId: "probe", scope, workflow: rt.getWorkflowState() },
    );
    assert.equal(first.action, "require_prod_permit");
    const target = first.requiredPermitPhrase!.replace(/^PERMIT PROD /, "");
    // A valid authorization exists when the call is made: the kernel asks for an ordinary confirmation.
    const permit = rt.grantProdPermit(target, 300);
    const req = await hub.requestToolExecution("sess_expiry", "turn_1", "sqlsc_mutate", {
      subcommand: "deploy",
      environment: "Acme-Prod",
    });
    assert.equal(req.executed, false);
    assert.equal(req.approval?.decision.action, "require_approval", "the saved decision is an ordinary approval");
    assert.equal(execCalls, 0);

    // The authorization expires while the person decides.
    await waitFor("the authorization to expire", () => Date.now() > permit.expiresAtMs + 5);

    const approve = await post(`/v1/sessions/sess_expiry/approvals/${req.approval!.approvalId}`, { approved: true });
    assert.equal(approve.status, 403, "an expired authorization is never replaced by an ordinary approval");
    assert.match(((await approve.json()) as { error: string }).error, /never given through the daemon.*nothing was run/);
    assert.equal(execCalls, 0, "the deploy was not invoked");
    assert.equal(
      frames.some((f) => f.type === "delta" && f.op.kind === "approval_resolved" && f.op.approved === true),
      false,
      "no frame reports the call approved",
    );

    // Positive control: with a valid authorization at decision time, the same approval runs the call.
    rt.grantProdPermit(target, 60_000);
    const again = await hub.requestToolExecution("sess_expiry", "turn_2", "sqlsc_mutate", {
      subcommand: "deploy",
      environment: "Acme-Prod",
    });
    assert.equal(again.approval?.decision.action, "require_approval");
    const ok = await post(`/v1/sessions/sess_expiry/approvals/${again.approval!.approvalId}`, { approved: true });
    assert.equal(ok.status, 200);
    assert.equal(execCalls, 1, "the approved deploy ran once");
  } finally {
    unsub();
    await server.stop();
  }
});
