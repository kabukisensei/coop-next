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

import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  type FauxProviderHandle,
} from "@earendil-works/pi-ai";

import { resolveScope } from "../packages/config/src/index.ts";
import { namesIgnoreCase } from "../packages/policy/src/index.ts";
import type { ExecutionEnv } from "../packages/policy/src/types.ts";
import { CoopSessionRuntime } from "../packages/runtime/src/index.ts";
import {
  CoopDaemonServer,
  repoBindingFormat,
  SessionHub,
  type SessionSnapshot,
  type StreamFrame,
} from "../packages/daemon/src/index.ts";

// Fixtures live under the temp directory's physical path (see daemon-review5.test.ts).
process.env.TMPDIR = process.env.TEMP = process.env.TMP = realpathSync.native(os.tmpdir());

const TOKEN = "review6-test-token";

const PACK = ["schema_version: 1", 'client_id: "acme"', "repositories: []", ""].join("\n");

interface Fixture {
  tmp: string;
  repoRoot: string;
  clientBaseDir: string;
  faux: FauxProviderHandle;
  models: ReturnType<typeof createModels>;
  model: { provider: string; modelId: string };
}

interface Daemon {
  hub: SessionHub;
  url: string;
  stop(): Promise<void>;
}

async function makeCheckout(dir: string, pack = PACK): Promise<string> {
  await fs.mkdir(path.join(dir, ".coop"), { recursive: true });
  await fs.writeFile(path.join(dir, ".coop", "project.yml"), pack, "utf8");
  return dir;
}

async function makeFixture(prefix: string, repoName = "acme-repo"): Promise<Fixture> {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const repoRoot = await makeCheckout(path.join(tmp, repoName));
  const faux = fauxProvider({ tokensPerSecond: 4000, tokenSize: { min: 8, max: 8 } });
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  return { tmp, repoRoot, clientBaseDir: path.join(tmp, "clients"), faux, models, model: { provider: m.provider, modelId: m.id } };
}

type HubOptions = NonNullable<ConstructorParameters<typeof SessionHub>[0]>;

async function startDaemon(fx: Fixture, options: Partial<HubOptions> = {}): Promise<Daemon> {
  const hub = new SessionHub({
    clientBaseDir: fx.clientBaseDir,
    machineDir: path.join(fx.tmp, "machine"),
    modelFactory: () => ({ models: fx.models, model: fx.model }),
    ...options,
  });
  const server = new CoopDaemonServer({ hub, bearerToken: TOKEN });
  const { url } = await server.start();
  return {
    hub,
    url,
    async stop() {
      await server.stop();
      await hub.close();
    },
  };
}

async function call(d: Daemon, method: string, route: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`${d.url}${route}`, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : undefined };
}

async function createSession(d: Daemon, repoRoot: string, sessionId: string): Promise<{ sessionId: string; resumed: boolean; snapshot: SessionSnapshot }> {
  const res = await call(d, "POST", "/v1/sessions", { repoRoot, sessionId });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  return res.json;
}

/** Runs one answered turn, so the session's SQLite file holds a root conversation and its cwd. */
async function oneTurn(d: Daemon, fx: Fixture, sessionId: string, answer: string): Promise<void> {
  fx.faux.setResponses([fauxAssistantMessage(fauxText(answer))]);
  assert.equal((await call(d, "POST", `/v1/sessions/${sessionId}/turns`, { requestId: `r_${answer.length}`, text: "Hello" })).status, 200);
  await waitForAsync("the answer to be stored", async () => {
    const snap = (await call(d, "GET", `/v1/sessions/${sessionId}/snapshot`)).json as SessionSnapshot;
    return !snap.busy && snap.messages.some((m) => m.text === answer);
  });
}

async function cleanup(d: Daemon | undefined, fx: Fixture): Promise<void> {
  await d?.stop();
  await fs.rm(fx.tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

async function waitForAsync<T>(label: string, check: () => Promise<T | undefined | false>, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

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

// ---------------------------------------------------------------------------------------------
// Finding 3: a session stored with the round-6 binding key reopens; its stored cwd is checked first
// ---------------------------------------------------------------------------------------------

test("repository binding: both legitimate key encodings are recognised on every platform, anything else is another repository (finding 3)", () => {
  // macOS, default APFS: names ignore case. Round 6 stored the real path as spelled (mixed case).
  const mac = { path: "/Users/Ada/Repo", key: "/users/ada/repo", foldsCase: true };
  assert.equal(repoBindingFormat("/users/ada/repo", mac, "darwin"), "current");
  assert.equal(repoBindingFormat("/Users/Ada/Repo", mac, "darwin"), "round6");
  assert.equal(repoBindingFormat("/USERS/ADA/REPO", mac, "darwin"), "round6");
  assert.equal(repoBindingFormat("/Users/Ada/Other", mac, "darwin"), undefined);
  assert.equal(repoBindingFormat("/Users/Ada/Repo/sub", mac, "darwin"), undefined);
  // Windows, ordinary NTFS: round 6 lower-cased, which is the current key too.
  const win = { path: "C:\\Work\\Repo", key: "c:\\work\\repo", foldsCase: true };
  assert.equal(repoBindingFormat("c:\\work\\repo", win, "win32"), "current");
  assert.equal(repoBindingFormat("C:\\Work\\Repo", win, "win32"), "round6");
  assert.equal(repoBindingFormat("c:\\work\\other", win, "win32"), undefined);
  // Windows, a case-sensitive directory: the current key keeps case, round 6 lower-cased anyway.
  const winCs = { path: "C:\\Work\\Repo", key: "C:\\Work\\Repo", foldsCase: false };
  assert.equal(repoBindingFormat("C:\\Work\\Repo", winCs, "win32"), "current");
  assert.equal(repoBindingFormat("c:\\work\\repo", winCs, "win32"), "round6");
  assert.equal(repoBindingFormat("C:\\Work\\REPO", winCs, "win32"), undefined);
  // Linux (or any case-sensitive directory elsewhere): only the exact real path.
  const linux = { path: "/srv/Repo", key: "/srv/Repo", foldsCase: false };
  assert.equal(repoBindingFormat("/srv/Repo", linux, "linux"), "current");
  assert.equal(repoBindingFormat("/srv/repo", linux, "linux"), undefined);
  assert.equal(repoBindingFormat("/srv/repo", linux, "darwin"), undefined);
});

test("daemon sessions: a session stored with the round-6 binding key reopens and the key is migrated; a stored cwd elsewhere or another repository's key is still 409 (finding 3)", async (t) => {
  const fx = await makeFixture("coop-r6-binding-", "Mixed-Case-Repo");
  const repoB = await makeCheckout(path.join(fx.tmp, "Other-Repo"));
  const physical = await fs.realpath(fx.repoRoot);
  const foldsCase = await namesIgnoreCase(physical);
  const currentKey = foldsCase ? physical.toLowerCase() : physical;
  // The round-6 key for this checkout on this host: the real path, lower-cased on Windows only.
  const round6Key = process.platform === "win32" ? physical.toLowerCase() : physical;
  const sessionsDir = path.join(fx.clientBaseDir, "acme", "sessions");
  const binding = (id: string) => path.join(sessionsDir, `${id}.repo.json`);
  const writeBinding = (id: string, repoKey: string) => fs.writeFile(binding(id), JSON.stringify({ repoKey }), "utf8");
  const readBinding = async (id: string) => (JSON.parse(await fs.readFile(binding(id), "utf8")) as { repoKey: string }).repoKey;
  let d: Daemon | undefined = await startDaemon(fx);
  try {
    await createSession(d, fx.repoRoot, "s_r6");
    await oneTurn(d, fx, "s_r6", "Stored before the upgrade.");
    await createSession(d, repoB, "s_foreign");
    await oneTurn(d, fx, "s_foreign", "Stored for the other checkout.");
    await d.stop();
    d = undefined;

    // Reopen with the round-6 key: the stored cwd is this directory, so it opens and the key is migrated.
    await writeBinding("s_r6", round6Key);
    d = await startDaemon(fx);
    const reopened = await createSession(d, fx.repoRoot, "s_r6");
    assert.equal(reopened.resumed, true);
    assert.ok(reopened.snapshot.messages.some((m) => m.text === "Stored before the upgrade."), "the transcript is back");
    assert.equal(await readBinding("s_r6"), currentKey, "the binding now holds the current key");
    await d.stop();
    d = undefined;

    // Another repository's key, in either encoding, is still another repository: 409, binding untouched.
    const otherPhysical = await fs.realpath(repoB);
    for (const otherKey of [otherPhysical, otherPhysical.toLowerCase()]) {
      await writeBinding("s_r6", otherKey);
      d = await startDaemon(fx);
      const res = await call(d, "POST", "/v1/sessions", { repoRoot: fx.repoRoot, sessionId: "s_r6" });
      assert.equal(res.status, 409, JSON.stringify(res.json));
      assert.equal(await readBinding("s_r6"), otherKey, "a refused binding is not rewritten");
      await d.stop();
      d = undefined;
    }

    // This checkout's round-6 key on a session whose stored cwd is the other checkout: the stored cwd
    // is checked before any migration, so it is 409 and the binding stays as it was.
    await writeBinding("s_foreign", round6Key);
    d = await startDaemon(fx);
    const foreign = await call(d, "POST", "/v1/sessions", { repoRoot: fx.repoRoot, sessionId: "s_foreign" });
    assert.equal(foreign.status, 409, JSON.stringify(foreign.json));
    assert.equal(JSON.stringify(foreign.json).includes("Stored for the other checkout."), false);
    assert.equal(await readBinding("s_foreign"), round6Key, "not migrated before the stored cwd was checked");
    await d.stop();
    d = undefined;

    await t.test("where names ignore case: a round-6 key spelled in another case reopens through that spelling", async (st) => {
      if (!foldsCase) {
        st.skip("the temp directory's file system is case-sensitive: two case spellings are two directories here");
        return;
      }
      // As round 6 stored it on macOS: the real path as the person spelled it, here all upper case.
      const spelled = path.join(path.dirname(physical), path.basename(physical).toUpperCase());
      await writeBinding("s_r6", spelled);
      d = await startDaemon(fx);
      const again = await createSession(d, spelled, "s_r6");
      assert.equal(again.resumed, true);
      assert.equal(await readBinding("s_r6"), currentKey);
      await d.stop();
      d = undefined;
    });
  } finally {
    await cleanup(d, fx);
  }
});
