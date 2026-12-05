/**
 * Tests for the fixes from the sixth review round (Codex re-review of d34e9f9). Same approach as
 * daemon-review5.test.ts: real HTTP server on an ephemeral port, pi-ai's faux provider, the real kernel,
 * harness and SQLite. Waits poll a condition with a bound.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type FauxProviderHandle,
} from "@earendil-works/pi-ai";

import { loadProjectConfig, ProjectConfigError, resolveScope, verifyRepositoryRoot } from "../packages/config/src/index.ts";
import { GuardedEnv, namesIgnoreCase, rootContainment } from "../packages/policy/src/index.ts";
import type { ExecutionEnv } from "../packages/policy/src/types.ts";
import { CoopSessionRuntime, realPathTargets } from "../packages/runtime/src/index.ts";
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

interface Stream {
  frames: StreamFrame[];
  close(): void;
}

async function openStream(d: Daemon, sessionId: string): Promise<Stream> {
  const controller = new AbortController();
  const res = await fetch(`${d.url}/v1/sessions/${sessionId}/stream`, {
    headers: { authorization: `Bearer ${TOKEN}` },
    signal: controller.signal,
  });
  assert.equal(res.status, 200);
  const frames: StreamFrame[] = [];
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        buffer += decoder.decode(value, { stream: true });
        let cut: number;
        while ((cut = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, cut);
          buffer = buffer.slice(cut + 2);
          for (const line of block.split("\n")) {
            if (line.startsWith("data: ")) frames.push(JSON.parse(line.slice(6)) as StreamFrame);
          }
        }
      }
    } catch {
      // aborted by close()
    }
  })();
  await waitFor("snapshot frame", () => frames.some((f) => f.type === "snapshot"));
  return { frames, close: () => controller.abort() };
}

type DeltaOp = Extract<StreamFrame, { type: "delta" }>["op"];

function opsOf<K extends DeltaOp["kind"]>(stream: Stream, kind: K): Extract<DeltaOp, { kind: K }>[] {
  return stream.frames.flatMap((f) => (f.type === "delta" && f.op.kind === kind ? [f.op as Extract<DeltaOp, { kind: K }>] : []));
}

async function readOrNull(file: string): Promise<string | null> {
  return fs.readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}

/** Points `link` at `target`: a directory junction on Windows (no privilege needed), a symlink elsewhere. */
async function relink(link: string, target: string): Promise<void> {
  await fs.rm(link, { force: true }).catch(() => fs.rmdir(link));
  await fs.symlink(target, link, process.platform === "win32" ? "junction" : "dir");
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

// ---------------------------------------------------------------------------------------------
// Finding 7: the approved target is resolved through the checkout's physical directory; CLI file arguments are bound too
// ---------------------------------------------------------------------------------------------

test("realPathTargets: an absolute path through the checkout's alias keeps its interior link; a tool's declared file arguments are bound too (finding 7)", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "coop-r6-targets-"));
  try {
    const repo = path.join(tmp, "repo");
    await fs.mkdir(path.join(repo, "d1"), { recursive: true });
    await fs.mkdir(path.join(repo, "plain"));
    await relink(path.join(repo, "current"), path.join(repo, "d1"));
    const alias = path.join(tmp, "alias");
    await relink(alias, repo);

    // Spelled through the alias the checkout was opened with: the interior link `current` is bound.
    const viaAlias = await realPathTargets({ path: path.join(alias, "current", ".env") }, repo);
    assert.deepEqual(viaAlias.realPaths, { path: path.join(repo, "d1", ".env") });
    assert.deepEqual(viaAlias.aliases, [path.join(repo, "d1", ".env")]);
    // Through the alias but no link inside the repository: nothing to bind.
    assert.deepEqual(await realPathTargets({ path: path.join(alias, "plain", "a.md") }, repo), { aliases: [], realPaths: {} });

    // A CLI tool's file argument, relative to the working directory: bound when the tool declares it.
    const cli = { reportPath: path.join("current", "report.pbir"), modelPath: path.join(alias, "current", "model.tmdl") };
    assert.deepEqual(await realPathTargets(cli, repo), { aliases: [], realPaths: {} }, "undeclared arguments are not paths");
    assert.deepEqual((await realPathTargets(cli, repo, ["reportPath", "modelPath"])).realPaths, {
      reportPath: path.join(repo, "d1", "report.pbir"),
      modelPath: path.join(repo, "d1", "model.tmdl"),
    });
  } finally {
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("daemon approvals: an absolute path spelled through the checkout's alias, its interior junction moved while the person decides, asks again (finding 7)", async () => {
  const fx = await makeFixture("coop-r6-aliaslink-");
  const d = await startDaemon(fx);
  try {
    const alias = path.join(fx.tmp, "alias");
    await relink(alias, fx.repoRoot);
    const { sessionId } = await createSession(d, alias, "s_alias");
    const stream = await openStream(d, sessionId);
    const d1 = path.join(fx.repoRoot, "d1");
    const d2 = path.join(fx.repoRoot, "d2");
    await fs.mkdir(d1);
    await fs.mkdir(d2);
    await fs.writeFile(path.join(d1, ".env"), "ONE=1\n", "utf8");
    await fs.writeFile(path.join(d2, ".env"), "TWO=2\n", "utf8");
    const current = path.join(fx.repoRoot, "current");
    await relink(current, d1);

    // The model spells the file through the alias the person opened the checkout with.
    const write = { path: path.join(alias, "current", ".env"), content: "X=1\n" };
    fx.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("write", write), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("Waiting for approval.")),
      fauxAssistantMessage(fauxToolCall("write", write), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("Blocked again.")),
      fauxAssistantMessage(fauxToolCall("write", write), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("Written.")),
    ]);
    assert.equal((await call(d, "POST", `/v1/sessions/${sessionId}/turns`, { requestId: "a1", text: "Update the current env" })).status, 200);
    const ask = await waitFor("approval", () => opsOf(stream, "approval_requested")[0]?.approval);
    assert.ok(ask.decision.targets?.includes(path.join(d1, ".env")), `the person is shown the real file: ${JSON.stringify(ask.decision.targets)}`);
    await waitFor("the waiting answer", () => opsOf(stream, "message_added").find((op) => op.message.text === "Waiting for approval."));

    await relink(current, d2);
    assert.equal((await call(d, "POST", `/v1/sessions/${sessionId}/approvals/${ask.approvalId}`, { approved: true })).status, 200);
    const again = await waitFor("a fresh approval for the new file", () => opsOf(stream, "approval_requested")[1]?.approval);
    assert.ok(again.decision.targets?.includes(path.join(d2, ".env")), `the fresh decision shows d2: ${JSON.stringify(again.decision.targets)}`);
    assert.equal(await readOrNull(path.join(d2, ".env")), "TWO=2\n", "the old grant did not write the new file");
    assert.equal(await readOrNull(path.join(d1, ".env")), "ONE=1\n");

    // Positive control: approving what is shown now writes it.
    await waitFor("the second waiting answer", () => opsOf(stream, "message_added").find((op) => op.message.text === "Blocked again."));
    assert.equal((await call(d, "POST", `/v1/sessions/${sessionId}/approvals/${again.approvalId}`, { approved: true })).status, 200);
    assert.equal((await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0])).reason, "answered");
    assert.equal(await readOrNull(path.join(d2, ".env")), "X=1\n");
    assert.equal(await readOrNull(path.join(d1, ".env")), "ONE=1\n");
    stream.close();
  } finally {
    await cleanup(d, fx);
  }
});

test("daemon approvals: a CLI tool's file argument (pbi_report_mutate reportPath) is shown and bound by its real path; a junction moved while the person decides asks again (finding 7)", async () => {
  const fx = await makeFixture("coop-r6-cliarg-");
  const d = await startDaemon(fx);
  try {
    const { sessionId } = await createSession(d, fx.repoRoot, "s_cli");
    const stream = await openStream(d, sessionId);
    const d1 = path.join(fx.repoRoot, "d1");
    const d2 = path.join(fx.repoRoot, "d2");
    await fs.mkdir(d1);
    await fs.mkdir(d2);
    const current = path.join(fx.repoRoot, "current");
    await relink(current, d1);

    // `--host service` makes this an external write, which asks for an ordinary approval.
    const mutate = { subcommand: "scaffold", reportPath: "current/report.pbir", host: "service" };
    fx.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("pbi_report_mutate", mutate), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("Waiting for approval.")),
      fauxAssistantMessage(fauxToolCall("pbi_report_mutate", mutate), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("Blocked again.")),
      fauxAssistantMessage(fauxToolCall("pbi_report_mutate", mutate), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("Done.")),
    ]);
    assert.equal((await call(d, "POST", `/v1/sessions/${sessionId}/turns`, { requestId: "c1", text: "Scaffold the report" })).status, 200);
    const ask = await waitFor("approval", () => opsOf(stream, "approval_requested")[0]?.approval);
    assert.equal(ask.decision.action, "require_approval");
    assert.ok(ask.decision.targets?.includes(path.join(d1, "report.pbir")), `the person is shown the real file: ${JSON.stringify(ask.decision.targets)}`);
    await waitFor("the waiting answer", () => opsOf(stream, "message_added").find((op) => op.message.text === "Waiting for approval."));

    await relink(current, d2);
    assert.equal((await call(d, "POST", `/v1/sessions/${sessionId}/approvals/${ask.approvalId}`, { approved: true })).status, 200);
    const again = await waitFor("a fresh approval for the other report", () => opsOf(stream, "approval_requested")[1]?.approval);
    assert.ok(again.decision.targets?.includes(path.join(d2, "report.pbir")), `the fresh decision shows d2: ${JSON.stringify(again.decision.targets)}`);
    assert.equal(
      opsOf(stream, "tool_status").some((op) => op.tool === "pbi_report_mutate" && op.status === "running"),
      false,
      "the old grant ran nothing",
    );

    // Positive control: approving what is shown now lets the call run (the CLI itself is not installed here,
    // so it ends as a tool error); nothing is asked a third time.
    await waitFor("the second waiting answer", () => opsOf(stream, "message_added").find((op) => op.message.text === "Blocked again."));
    assert.equal((await call(d, "POST", `/v1/sessions/${sessionId}/approvals/${again.approvalId}`, { approved: true })).status, 200);
    assert.equal((await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0])).reason, "answered");
    assert.ok(opsOf(stream, "tool_status").some((op) => op.tool === "pbi_report_mutate" && op.status === "running"), "the approved call ran");
    assert.equal(opsOf(stream, "approval_requested").length, 2);
    stream.close();
  } finally {
    await cleanup(d, fx);
  }
});

// ---------------------------------------------------------------------------------------------
// Finding 6: a case-insensitive name match inside the verified root is trusted only with the root's identity
// ---------------------------------------------------------------------------------------------

const NO_IO_ENV: ExecutionEnv = { readFile: async () => "", writeFile: async () => undefined, exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }) };

async function guardFor(tmp: string, repoRoot: string): Promise<GuardedEnv> {
  const scope = resolveScope({
    repoRoot,
    verifiedRoot: await verifyRepositoryRoot(repoRoot),
    project: await loadProjectConfig(repoRoot),
    clientBaseDir: path.join(tmp, "clients"),
    machineDir: path.join(tmp, "machine"),
  });
  return new GuardedEnv(NO_IO_ENV, scope);
}

test("rootContainment: a destination inside the root only when case is ignored is 'case-only', never plainly inside (finding 6)", () => {
  const w = path.win32;
  assert.equal(rootContainment("C:\\work\\Repo", "C:\\work\\Repo\\docs\\a.md", w), "exact");
  assert.equal(rootContainment("C:\\work\\Repo", "C:\\work\\Repo", w), "exact");
  assert.equal(rootContainment("C:\\work\\Repo", "C:\\work\\repo\\docs\\a.md", w), "case-only", "a case-distinct sibling is not taken as inside");
  assert.equal(rootContainment("C:\\work\\Repo", "c:\\WORK\\REPO\\x", w), "case-only");
  assert.equal(rootContainment("C:\\work\\Repo", "C:\\work\\Repo2\\x", w), "outside");
  assert.equal(rootContainment("C:\\work\\Repo", "C:\\work", w), "outside");
  assert.equal(rootContainment("C:\\work\\Repo", "D:\\work\\Repo\\x", w), "outside");
  const x = path.posix;
  assert.equal(rootContainment("/srv/Repo", "/srv/Repo/a", x), "exact");
  assert.equal(rootContainment("/srv/Repo", "/srv/repo/a", x), "case-only");
  assert.equal(rootContainment("/srv/Repo", "/srv/Repository/a", x), "outside");
});

test("GuardedEnv on Windows: in a case-sensitive directory holding Repo and repo, the verified Repo admits no write into repo (finding 6)", async (t) => {
  if (process.platform !== "win32") {
    t.skip("per-directory case sensitivity is a Windows (NTFS) setting; the name comparison is covered with path.win32 on every OS above");
    return;
  }
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "coop-r6-wincs-"));
  try {
    const parent = path.join(tmp, "parent");
    await fs.mkdir(parent);
    try {
      execFileSync("fsutil.exe", ["file", "setCaseSensitiveInfo", parent, "enable"], { stdio: "pipe" });
    } catch (error) {
      t.skip(`this machine cannot make a directory case-sensitive (fsutil: ${String((error as Error).message).split("\n")[0]})`);
      return;
    }
    const repo = await makeCheckout(path.join(parent, "Repo"));
    const sibling = await makeCheckout(path.join(parent, "repo"));
    const env = await guardFor(tmp, repo);
    assert.equal(await env.assertWithinAllowedRoots(path.join(repo, "a.md")), path.join(repo, "a.md"));
    await assert.rejects(env.assertWithinAllowedRoots(path.join(sibling, "a.md")), /outside declared repository boundaries/);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("GuardedEnv: a case-only rename of the verified root itself (same directory) still admits writes inside it (finding 6)", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "coop-r6-casemv-"));
  try {
    const repo = await makeCheckout(path.join(tmp, "Repo"));
    if (!(await namesIgnoreCase(await fs.realpath(repo)))) {
      t.skip("names are case-sensitive here: a case-only rename makes the old spelling disappear, which is a moved root");
      return;
    }
    const env = await guardFor(tmp, repo);
    const renamed = path.join(tmp, "REPO");
    await fs.rename(repo, renamed);
    // Windows reports the new canonical spelling for the old one too; either way it is the same directory.
    t.diagnostic(`real path after the rename: ${path.basename(await fs.realpath(repo))}`);
    assert.ok(await env.assertWithinAllowedRoots(path.join(renamed, "a.md")));
    assert.ok(await env.assertWithinAllowedRoots(path.join(repo, "b.md")));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("GuardedEnv: where names are case-sensitive, a case-distinct sibling of the verified root admits no write (finding 6)", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "coop-r6-cssib-"));
  try {
    const repo = await makeCheckout(path.join(tmp, "Repo"));
    const made = await fs.mkdir(path.join(tmp, "repo")).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === "EEXIST") return false;
        throw error;
      },
    );
    if (!made) {
      t.skip("names ignore case here: repo is Repo (the Windows case-sensitive directory test covers that host)");
      return;
    }
    const env = await guardFor(tmp, repo);
    assert.equal(await env.assertWithinAllowedRoots(path.join(repo, "a.md")), path.join(repo, "a.md"));
    await assert.rejects(env.assertWithinAllowedRoots(path.join(tmp, "repo", "a.md")), /outside declared repository boundaries/);
    await assert.rejects(env.assertWithinAllowedRoots(path.join(tmp, "REPO", "a.md")), /outside declared repository boundaries/, "a spelling that does not exist");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// ---------------------------------------------------------------------------------------------
// Review 5 minors: the session lock is free while the transcript flush is held at a known point
// ---------------------------------------------------------------------------------------------

/** `promise`'s value, or a rejection naming `label` once `ms` pass first. */
async function within<T>(label: string, promise: Promise<T>, ms = 5_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test("daemon lock: while submitTurn's and an approval decision's transcript flush is held, a request that needs the session's lock completes (review 5 minor)", async () => {
  const fx = await makeFixture("coop-r6-flushhold-");
  let hold: Promise<void> = Promise.resolve();
  let held = 0;
  const d = await startDaemon(fx, {
    beforeFlush: async () => {
      held += 1;
      await hold;
    },
  });
  try {
    const { sessionId } = await createSession(d, fx.repoRoot, "s_flush");
    const frames: StreamFrame[] = [];
    const unsub = d.hub.watch(sessionId, (f) => frames.push(f));
    fx.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("write", { path: ".env", content: "R=1" }), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("Need approval.")),
      fauxAssistantMessage(fauxText("Fine, not writing it.")),
    ]);
    const lockProbe = () => within("a locked request while the flush is held", d.hub.answerQuestion(sessionId, "no-such-question", {}));

    // submitTurn: held at the flush, after its locked part.
    let release!: () => void;
    hold = new Promise((r) => (release = r));
    let returned = false;
    const submitted = d.hub.submitTurn(sessionId, { requestId: "h1", text: "Write .env" }).then((r) => ((returned = true), r));
    await waitFor("submitTurn to reach the held flush", () => held === 1);
    assert.equal((await lockProbe()).ok, false, "the locked request ran (an unknown question is answered ok:false)");
    assert.equal(returned, false, "submitTurn is still held at its flush");
    release();
    assert.equal((await submitted).accepted, true);

    // An approval decision: held at its flush the same way.
    const ask = await waitFor("approval", () =>
      frames.flatMap((f) => (f.type === "delta" && f.op.kind === "approval_requested" ? [f.op.approval] : []))[0],
    );
    await waitFor("the waiting answer", () => frames.some((f) => f.type === "delta" && f.op.kind === "message_added" && f.op.message.text === "Need approval."));
    hold = new Promise((r) => (release = r));
    let decided = false;
    const decision = d.hub.resolveApproval(sessionId, ask.approvalId, { approved: false }).then((r) => ((decided = true), r));
    await waitFor("the decision to reach the held flush", () => held === 2);
    assert.equal((await lockProbe()).ok, false);
    assert.equal(decided, false, "the decision is still held at its flush");
    release();
    assert.equal((await decision).ok, true);
    await waitFor("turn_ended", () => frames.some((f) => f.type === "delta" && f.op.kind === "turn_ended"));
    unsub();
  } finally {
    await cleanup(d, fx);
  }
});

// ---------------------------------------------------------------------------------------------
// Review 5 minor (finding 5 residual): a relative repository path naming a DOS device is refused before any lookup
// ---------------------------------------------------------------------------------------------

test("client pack: a repository path with a component naming a Windows device (CON, nul.txt, COM1.log) is refused from its text, before any filesystem call on it (review 5 minor)", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "coop-r6-device-"));
  try {
    // Every path the loader hands to the filesystem while the test watches; an entry path is never forwarded.
    const touched: string[] = [];
    for (const name of ["realpath", "lstat", "stat", "open", "readFile", "access", "opendir", "readdir"] as const) {
      const real = (fs as any)[name].bind(fs);
      t.mock.method(fs, name, (p: unknown, ...rest: unknown[]) => {
        touched.push(String(p));
        return real(p, ...rest);
      });
    }
    const hostile = ["CON", "docs/CON.txt", "nul", "sub\\NUL.md", "COM1.log", "lpt9", "aux.", "CON .txt", "conin$", "data/com¹.csv", "a/b/Prn.x.y"];
    for (const [i, repoPath] of hostile.entries()) {
      const repoRoot = path.join(tmp, `device-${i}`);
      await makeCheckout(repoRoot, `schema_version: 1\nclient_id: acme\nrepositories: [{ name: x, path: ${JSON.stringify(repoPath)}, role: other }]\n`);
      touched.length = 0;
      await assert.rejects(loadProjectConfig(repoRoot), (error: unknown) => {
        assert.ok(error instanceof ProjectConfigError, `${repoPath}: ${String(error)}`);
        assert.match(error.message, /repositories\[0\]\.path .* names a Windows device/, repoPath);
        return true;
      });
      const pack = path.join(repoRoot, ".coop", "project.yml");
      assert.deepEqual(touched.filter((p) => p !== repoRoot && p !== pack), [], `${repoPath}: only the repository root and its pack were touched, never the entry`);
    }

    // Names that only start like a device are ordinary directories.
    for (const repoPath of ["console", "docs/nullable", "com10", "lpt", "auxiliary/x", "CONFIG.txt", "sub/con-tracts"]) {
      const repoRoot = path.join(tmp, `ok-${repoPath.replace(/\W+/g, "-")}`);
      await makeCheckout(repoRoot, `schema_version: 1\nclient_id: acme\nrepositories: [{ name: x, path: ${JSON.stringify(repoPath)}, role: other }]\n`);
      assert.equal((await loadProjectConfig(repoRoot)).repositories[0]?.path, repoPath);
    }
  } finally {
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
