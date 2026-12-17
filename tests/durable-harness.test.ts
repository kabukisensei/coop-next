import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pathToFileURL } from "node:url";

import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type FauxProviderHandle,
  type ToolResultMessage,
  type TranscriptContext,
} from "@earendil-works/pi-ai";

import { resolveScope } from "../packages/config/src/index.ts";
import type { ExecutionEnv } from "../packages/policy/src/types.ts";
import {
  ApprovalLedger,
  CoopSessionRuntime,
  InMemoryWorkflow,
  nestedCallBlock,
  openCoopHarness,
  type ModelCandidate,
} from "../packages/runtime/src/index.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));

function makeScope(tmpRoot: string) {
  const repoRoot = path.join(tmpRoot, "acme-repo");
  return resolveScope({
    repoRoot,
    clientBaseDir: path.join(tmpRoot, "clients"),
    project: {
      schema_version: 1,
      client_id: "acme",
      repositories: [{ name: "warehouse", path: "./sql", role: "tsql" }],
    },
  });
}

function makeFaux(): { faux: FauxProviderHandle; models: ReturnType<typeof createModels>; model: { provider: string; modelId: string } } {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  return { faux, models, model: { provider: m.provider, modelId: m.id } };
}

function toolResults(context: TranscriptContext): ToolResultMessage[] {
  return context.messages.filter((m): m is ToolResultMessage => m.role === "toolResult");
}

function textOf(message: ToolResultMessage | undefined): string {
  return (message?.content ?? [])
    .map((c) => (c.type === "text" ? c.text : ""))
    .join("");
}

/** Scripts one tool call, then records the tool result the model received and answers. */
function scriptOneCall(
  faux: FauxProviderHandle,
  name: string,
  args: Parameters<typeof fauxToolCall>[1],
  seen: ToolResultMessage[],
): void {
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" }),
    (context) => {
      const last = toolResults(context).at(-1);
      if (last) seen.push(last);
      return fauxAssistantMessage(fauxText("ok"));
    },
  ]);
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

test("durable harness: write without an approved PLAN is blocked by the policy hook and the model sees why", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop-dh-a-"));
  const scope = makeScope(tmpRoot);
  const target = path.join(scope.allowedWriteRoots[0]!, "docs", "notes.md");
  await fs.mkdir(path.dirname(target), { recursive: true });

  const { faux, models, model } = makeFaux();
  const coop = await openCoopHarness({
    sessionId: "s_a",
    scope,
    cwd: scope.allowedWriteRoots[0]!,
    models,
    model,
    storage: "memory",
  });
  try {
    const seen: ToolResultMessage[] = [];
    scriptOneCall(faux, "write", { path: target, content: "hello" }, seen);
    const settled = await coop.prompt("write the notes");
    assert.equal(settled.status, "done");

    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.isError, true);
    assert.match(textOf(seen[0]), /Plan-before-edit rule/);
    assert.equal(await exists(target), false, "blocked write must not touch disk");

    const audit = await fs.readFile(scope.paths.auditLogPath, "utf8");
    assert.match(audit, /"tool":"write".*"decision":"deny"/);
  } finally {
    await coop.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

async function makeGitRepo(repoRoot: string): Promise<void> {
  await fs.mkdir(path.join(repoRoot, "sql", "silver"), { recursive: true });
  await fs.mkdir(path.join(repoRoot, "docs"), { recursive: true });
  await fs.writeFile(path.join(repoRoot, "sql", "silver", "orders.sql"), "SELECT 1;\n", "utf8");
  await fs.writeFile(path.join(repoRoot, "docs", "readme.md"), "# Orders\n", "utf8");
  git(repoRoot, "init", "-q");
  git(repoRoot, "config", "user.email", "agent@example.invalid");
  git(repoRoot, "config", "user.name", "Coop Test");
  git(repoRoot, "config", "commit.gpgsign", "false");
  git(repoRoot, "config", "core.hooksPath", path.join(repoRoot, ".no-hooks"));
}

test("durable harness: git commit staging a .sql file is blocked; a .md docs commit runs only after approval", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop-dh-b-"));
  const scope = makeScope(tmpRoot);
  const repoRoot = scope.allowedWriteRoots[0]!;
  await makeGitRepo(repoRoot);

  const { faux, models, model } = makeFaux();
  const coop = await openCoopHarness({
    sessionId: "s_b",
    scope,
    cwd: repoRoot,
    models,
    model,
    storage: "memory",
    probes: {
      // Real probe: what git has staged right now.
      getStagedFiles: async () =>
        git(repoRoot, "diff", "--cached", "--name-only")
          .split(/\r?\n/)
          .filter(Boolean),
    },
  });
  const commit = { command: 'git commit -q -m "docs: update"' };
  try {
    // 1. Source file staged: never committed.
    git(repoRoot, "add", "sql/silver/orders.sql", "docs/readme.md");
    const seenSql: ToolResultMessage[] = [];
    scriptOneCall(faux, "bash", commit, seenSql);
    await coop.prompt("commit the change");
    assert.equal(seenSql[0]?.isError, true);
    assert.match(textOf(seenSql[0]), /\[coop-policy:deny\].*Never commit source.*orders\.sql/);
    assert.throws(() => git(repoRoot, "rev-parse", "--verify", "-q", "HEAD"), "no commit may exist");

    // 2. Docs only, no approval yet: blocked pending approval.
    git(repoRoot, "rm", "-q", "--cached", "sql/silver/orders.sql");
    const seenUnapproved: ToolResultMessage[] = [];
    scriptOneCall(faux, "bash", commit, seenUnapproved);
    await coop.prompt("commit the docs");
    assert.equal(seenUnapproved[0]?.isError, true);
    assert.match(textOf(seenUnapproved[0]), /\[coop-policy:require_approval\].*Docs-only git commit/);
    assert.throws(() => git(repoRoot, "rev-parse", "--verify", "-q", "HEAD"), "no commit before approval");

    // 3. A person approves this exact call: it runs and commits only the doc.
    coop.approvals.grant("bash", commit);
    const seenApproved: ToolResultMessage[] = [];
    scriptOneCall(faux, "bash", commit, seenApproved);
    await coop.prompt("commit the docs (approved)");
    assert.equal(seenApproved[0]?.isError, false, textOf(seenApproved[0]));
    const committed = git(repoRoot, "show", "--name-only", "--format=", "HEAD")
      .split(/\r?\n/)
      .filter(Boolean);
    assert.deepEqual(committed, ["docs/readme.md"]);
  } finally {
    await coop.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("durable harness: edit snapshots the original file to <client>/backups/<timestamp>/ before modifying it", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop-dh-c-"));
  const scope = makeScope(tmpRoot);
  const repoRoot = scope.allowedWriteRoots[0]!;
  const target = path.join(repoRoot, "docs", "notes.md");
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, "status: old line\n", "utf8");

  const unusedEnv: ExecutionEnv = {
    readFile: () => Promise.reject(new Error("unused")),
    writeFile: () => Promise.reject(new Error("unused")),
    exec: () => Promise.reject(new Error("unused")),
  };
  const candidates: ModelCandidate[] = [{ provider: "openai-codex", modelId: "sol-1", available: true }];
  const rt = new CoopSessionRuntime({
    sessionId: "s_c",
    scope,
    rawEnv: unusedEnv,
    cwd: repoRoot,
    modelCandidates: candidates,
  });

  const { faux, models, model } = makeFaux();
  const coop = await rt.openDurableHarness({ models, model, storage: "memory" });
  try {
    rt.approvePlan("plan_docs_01"); // the runtime's workflow governs the durable hook
    const seen: ToolResultMessage[] = [];
    scriptOneCall(
      faux,
      "edit",
      { path: target, edits: [{ oldText: "old line", newText: "new line" }] },
      seen,
    );
    await coop.prompt("update the notes");
    assert.equal(seen[0]?.isError, false, textOf(seen[0]));
    assert.equal(await fs.readFile(target, "utf8"), "status: new line\n");

    const stamps = await fs.readdir(scope.paths.backupsDir);
    assert.equal(stamps.length, 1);
    assert.match(stamps[0]!, /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/);
    const backup = path.join(scope.paths.backupsDir, stamps[0]!, "docs", "notes.md");
    assert.equal(await fs.readFile(backup, "utf8"), "status: old line\n");
    assert.ok(
      path.relative(repoRoot, backup).startsWith(".."),
      "backups must live outside the repository",
    );
  } finally {
    await coop.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

const CHILD = path.join(HERE, "fixtures", "durable-crash-child.ts");

function runChild(mode: "start" | "recover", workDir: string) {
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", CHILD, mode, workDir], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    child.on("exit", (code, signal) => resolve({ code, signal })),
  );
  return { child, exited, stderr: () => stderr };
}

async function countLines(file: string): Promise<number> {
  try {
    return (await fs.readFile(file, "utf8")).split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
}

async function waitFor(cond: () => Promise<boolean>, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await cond())) {
    if (Date.now() > deadline) throw new Error(`Timed out after ${timeoutMs} ms waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    p.finally(() => clearTimeout(timer)),
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out after ${ms} ms waiting for ${what}`)), ms);
    }),
  ]);
}

// child.kill("SIGKILL") is portable: on win32 Node maps it to TerminateProcess (also a hard kill).
test("durable harness: SIGKILL mid-call, reopen: replay-safe tool reruns, replay-unsafe tool is interrupted and ran exactly once", async () => {
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "coop-dh-d-"));
  const safeCount = path.join(workDir, "probe_safe.count");
  const unsafeCount = path.join(workDir, "probe_unsafe.count");
  try {
    // Process 1: both tools are mid-call (their side effects happened), then a hard kill.
    const first = runChild("start", workDir);
    await waitFor(
      async () => (await countLines(safeCount)) === 1 && (await countLines(unsafeCount)) === 1,
      20_000,
      `both probes to start (child stderr: ${first.stderr()})`,
    );
    first.child.kill("SIGKILL");
    const killed = await withTimeout(first.exited, 10_000, "killed child to exit");
    assert.ok(killed.signal === "SIGKILL" || process.platform === "win32", `child exit: ${JSON.stringify(killed)}`);

    // Process 2: reopen the same SQLite storage and resume.
    const second = runChild("recover", workDir);
    const recovered = await withTimeout(second.exited, 30_000, "recovering child to finish");
    assert.equal(recovered.code, 0, `recover child failed: ${second.stderr()}`);

    const results = JSON.parse(await fs.readFile(path.join(workDir, "result.json"), "utf8")) as Array<{
      toolName: string;
      isError: boolean;
      text: string;
    }>;
    const safe = results.find((r) => r.toolName === "probe_safe");
    const unsafe = results.find((r) => r.toolName === "probe_unsafe");

    // replay: "safe" reran after the crash and completed.
    assert.equal(safe?.isError, false, JSON.stringify(safe));
    assert.equal(safe?.text, "probe_safe completed");
    assert.equal(await countLines(safeCount), 2, "safe probe: started once per process");

    // replay: "unsafe" was NOT rerun; the model sees an interrupted error result instead.
    assert.equal(unsafe?.isError, true, JSON.stringify(unsafe));
    assert.match(unsafe?.text ?? "", /interrupt/i);
    assert.equal(await countLines(unsafeCount), 1, "unsafe side effect must happen exactly once");
  } finally {
    await fs.rm(workDir, { recursive: true, force: true });
  }
});

/** Puts a fake `sqlsc` on PATH that logs its argv to `logFile` and prints `{}`. */
async function fakeSqlscOnPath(binDir: string, logFile: string): Promise<() => void> {
  await fs.mkdir(binDir, { recursive: true });
  const script = path.join(binDir, "sqlsc");
  const logPosix = logFile.replace(/\\/g, "/");
  await fs.writeFile(script, `#!/bin/sh\necho "$@" >> "${logPosix}"\necho '{}'\n`, "utf8");
  await fs.chmod(script, 0o755);
  const before = process.env.PATH;
  process.env.PATH = `${binDir}${path.delimiter}${before ?? ""}`;
  return () => {
    process.env.PATH = before;
  };
}

test("durable harness: sqlsc_read with a subcommand outside its allowlist is an error result and nothing executes", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop-dh-f1-"));
  const scope = makeScope(tmpRoot);
  const repoRoot = scope.allowedWriteRoots[0]!;
  await fs.mkdir(repoRoot, { recursive: true });
  const log = path.join(tmpRoot, "sqlsc.log");
  const restorePath = await fakeSqlscOnPath(path.join(tmpRoot, "bin"), log);

  const { faux, models, model } = makeFaux();
  const coop = await openCoopHarness({ sessionId: "s_f1", scope, cwd: repoRoot, models, model, storage: "memory" });
  try {
    // Control: an allowed read subcommand reaches the (fake) CLI, so the log is a working recorder.
    const seenOk: ToolResultMessage[] = [];
    scriptOneCall(faux, "sqlsc_read", { subcommand: "status" }, seenOk);
    await coop.prompt("status please");
    assert.equal(seenOk[0]?.isError, false, textOf(seenOk[0]));
    assert.equal((await fs.readFile(log, "utf8")).trim(), "--json status");

    // The model tries to smuggle a mutation through the read tool.
    const seen: ToolResultMessage[] = [];
    scriptOneCall(faux, "sqlsc_read", { subcommand: "deploy", target: "Acme-Prod" }, seen);
    await coop.prompt("deploy it");
    assert.equal(seen[0]?.isError, true, textOf(seen[0]));
    assert.equal((await fs.readFile(log, "utf8")).trim(), "--json status", "deploy must never reach sqlsc");

    // te_bpa_check no longer takes a model-supplied binary.
    const seenTe: ToolResultMessage[] = [];
    scriptOneCall(faux, "te_bpa_check", { modelPath: "m.tmdl", executablePath: "sqlsc" }, seenTe);
    await coop.prompt("bpa");
    assert.equal(seenTe[0]?.isError, true, textOf(seenTe[0]));
    assert.equal((await fs.readFile(log, "utf8")).trim(), "--json status", "executablePath must not pick the binary");
  } finally {
    restorePath();
    await coop.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("durable harness: @-prefixed and percent-encoded file:// paths are judged as the file the tool really opens", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop-dh-f2-"));
  const scope = makeScope(tmpRoot);
  const repoRoot = scope.allowedWriteRoots[0]!;
  const sqlFile = path.join(repoRoot, "sql", "silver", "orders.sql");
  await fs.mkdir(path.dirname(sqlFile), { recursive: true });
  await fs.writeFile(path.join(repoRoot, ".env"), "API_TOKEN=fake-not-a-secret\n", "utf8");
  await fs.writeFile(sqlFile, "SELECT 1;\n", "utf8");

  const { faux, models, model } = makeFaux();
  const coop = await openCoopHarness({ sessionId: "s_f2", scope, cwd: repoRoot, models, model, storage: "memory" });
  try {
    const envUrl = pathToFileURL(path.join(repoRoot, ".env")).href.replace(/\/\.env$/, "/%2eenv");
    for (const p of ["@.env", envUrl]) {
      const seen: ToolResultMessage[] = [];
      scriptOneCall(faux, "read", { path: p }, seen);
      await coop.prompt(`read ${p}`);
      assert.equal(seen[0]?.isError, true, `${p}: ${textOf(seen[0])}`);
      assert.match(textOf(seen[0]), /\[coop-policy:require_approval\] Secret file access/, p);
      assert.doesNotMatch(textOf(seen[0]), /fake-not-a-secret/, p);
    }

    // With an approved PLAN but no lineage check, an encoded .sql path still hits the lineage gate.
    (coop.workflow as InMemoryWorkflow).approvePlan("plan_docs");
    const sqlUrl = pathToFileURL(sqlFile).href.replace(/\.sql$/, ".%73ql");
    const seenEdit: ToolResultMessage[] = [];
    scriptOneCall(faux, "edit", { path: sqlUrl, edits: [{ oldText: "SELECT 1", newText: "SELECT 2" }] }, seenEdit);
    await coop.prompt("edit orders");
    assert.equal(seenEdit[0]?.isError, true, textOf(seenEdit[0]));
    assert.match(textOf(seenEdit[0]), /\[coop-policy:deny\] Lineage gate/);
    assert.equal(await fs.readFile(sqlFile, "utf8"), "SELECT 1;\n");

    // A normal relative path still works, and the tool runs on the path the kernel judged.
    const seenRead: ToolResultMessage[] = [];
    scriptOneCall(faux, "read", { path: "@sql/silver/orders.sql" }, seenRead);
    await coop.prompt("read orders");
    assert.equal(seenRead[0]?.isError, false, textOf(seenRead[0]));
    assert.match(textOf(seenRead[0]), /SELECT 1;/);
  } finally {
    await coop.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("durable harness: no extension selection can leave the coop tools callable without the policy hook", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop-dh-f3-"));
  const scope = makeScope(tmpRoot);
  const repoRoot = scope.allowedWriteRoots[0]!;
  await fs.mkdir(repoRoot, { recursive: true });

  const { faux, models, model } = makeFaux();
  const coop = await openCoopHarness({ sessionId: "s_f3", scope, cwd: repoRoot, models, model, storage: "memory" });
  try {
    const conv = await coop.root();
    const installed = (await conv.agent(coop.context)).extensions;
    assert.ok(installed.length >= 1);
    // Deselect each installed extension in turn; a write without a PLAN must never land.
    for (const ext of installed) {
      await conv.configure({ extensions: { remove: [ext] } }, coop.context);
      const target = path.join(repoRoot, `without-${ext.name}.md`);
      const seen: ToolResultMessage[] = [];
      scriptOneCall(faux, "write", { path: target, content: "unguarded" }, seen);
      await coop.prompt(`write without ${ext.name}`);
      assert.equal(seen[0]?.isError, true, `${ext.name} removed: ${textOf(seen[0])}`);
      assert.equal(await exists(target), false, `${ext.name} removed: the write must not land`);
      await conv.configure({ extensions: null }, coop.context);
    }
  } finally {
    await coop.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("durable harness: git -C . commit with a .sql file staged is denied like a plain git commit", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop-dh-git-"));
  const scope = makeScope(tmpRoot);
  const repoRoot = scope.allowedWriteRoots[0]!;
  await makeGitRepo(repoRoot);
  git(repoRoot, "add", "sql/silver/orders.sql", "docs/readme.md");

  const { faux, models, model } = makeFaux();
  const coop = await openCoopHarness({
    sessionId: "s_git",
    scope,
    cwd: repoRoot,
    models,
    model,
    storage: "memory",
    probes: {
      getStagedFiles: async () =>
        git(repoRoot, "diff", "--cached", "--name-only")
          .split(/\r?\n/)
          .filter(Boolean),
    },
  });
  try {
    for (const command of ['git -C . commit -q -m "docs"', 'git -c user.name=x commit -q -m "docs"']) {
      const seen: ToolResultMessage[] = [];
      scriptOneCall(faux, "bash", { command }, seen);
      await coop.prompt(command);
      assert.equal(seen[0]?.isError, true, `${command}: ${textOf(seen[0])}`);
      assert.match(textOf(seen[0]), /\[coop-policy:deny\].*Never commit source.*orders\.sql/, command);
      assert.throws(() => git(repoRoot, "rev-parse", "--verify", "-q", "HEAD"), `${command}: no commit may exist`);
    }
  } finally {
    await coop.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("durable harness: an approval grant is one-shot, exact-args only, and audited as approved", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop-dh-f5-"));
  const scope = makeScope(tmpRoot);
  const repoRoot = scope.allowedWriteRoots[0]!;
  await fs.mkdir(path.join(repoRoot, "scratch-a"), { recursive: true });
  await fs.mkdir(path.join(repoRoot, "scratch-b"), { recursive: true });

  const { faux, models, model } = makeFaux();
  const coop = await openCoopHarness({ sessionId: "s_f5", scope, cwd: repoRoot, models, model, storage: "memory" });
  const rmA = { command: "rm -rf scratch-a" };
  const rmB = { command: "rm -rf scratch-b" };
  const run = async (args: { command: string }) => {
    const seen: ToolResultMessage[] = [];
    scriptOneCall(faux, "bash", args, seen);
    await coop.prompt(args.command);
    return seen[0];
  };
  try {
    coop.approvals.grant("bash", rmA);

    // A grant for other arguments does not cover this call.
    const mismatched = await run(rmB);
    assert.equal(mismatched?.isError, true);
    assert.match(textOf(mismatched), /\[coop-policy:require_approval\]/);
    assert.equal(await exists(path.join(repoRoot, "scratch-b")), true);

    // The exact call runs once ...
    const first = await run(rmA);
    assert.equal(first?.isError, false, textOf(first));
    assert.equal(await exists(path.join(repoRoot, "scratch-a")), false);
    // ... and the grant is used up.
    await fs.mkdir(path.join(repoRoot, "scratch-a"));
    const second = await run(rmA);
    assert.equal(second?.isError, true, textOf(second));
    assert.match(textOf(second), /\[coop-policy:require_approval\]/);
    assert.equal(await exists(path.join(repoRoot, "scratch-a")), true);

    // The audit log and the host's decisions record that a person approved the call that ran.
    const audit = (await fs.readFile(scope.paths.auditLogPath, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(audit.filter((e) => e.tool === "bash" && e.decision === "approved").length, 1);
    const approvedDecisions = [...coop.decisions.values()].filter((d) => /Approved by a person/.test(d.reason));
    assert.equal(approvedDecisions.length, 1);
    assert.equal(approvedDecisions[0]!.action, "allow");
  } finally {
    await coop.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("ApprovalLedger: grants expire, bind to conversation and cwd, never serve nested calls, and can be revoked", () => {
  let now = 1_000_000;
  const cwd = path.resolve(os.tmpdir(), "coop-ledger-repo");
  const ledger = new ApprovalLedger({ defaultCwd: cwd, now: () => now });
  const args = { command: "rm -rf build" };
  const rootCall = { conversationId: 1, cwd, isRoot: true, nested: false };

  // TTL: 15 minutes by default.
  ledger.grant("bash", args);
  now += 15 * 60_000 + 1;
  assert.equal(ledger.consume("bash", args, rootCall), false, "expired grant");

  // Scope: another conversation, another cwd, or a nested call cannot use a root grant.
  ledger.grant("bash", args);
  assert.equal(ledger.consume("bash", args, { ...rootCall, conversationId: 7, isRoot: false }), false);
  assert.equal(ledger.consume("bash", args, { ...rootCall, cwd: path.join(cwd, "other") }), false);
  assert.equal(ledger.consume("bash", args, { ...rootCall, nested: true }), false);
  assert.equal(ledger.consume("bash", args, rootCall), true);
  assert.equal(ledger.consume("bash", args, rootCall), false, "one-shot");

  // A grant for a child conversation is usable there only.
  ledger.grant("bash", args, { conversationId: 7 });
  assert.equal(ledger.consume("bash", args, rootCall), false);
  assert.equal(ledger.consume("bash", args, { ...rootCall, conversationId: 7, isRoot: false }), true);

  // revoke() and clear().
  ledger.grant("bash", args);
  ledger.revoke("bash", args);
  assert.equal(ledger.consume("bash", args, rootCall), false);
  ledger.grant("bash", args);
  ledger.grant("read", { path: "x" });
  ledger.clear();
  assert.equal(ledger.consume("bash", args, rootCall), false);
  assert.equal(ledger.consume("read", { path: "x" }, rootCall), false);

  // Canonical arguments: [undefined] is not [].
  ledger.grant("t", { list: [undefined] });
  assert.equal(ledger.consume("t", { list: [] }, rootCall), false);
  assert.equal(ledger.consume("t", { list: [null] }, rootCall), true);
});

test("GuardedDurableEnv: rename, flush, temp names and symlinked directories cannot reach outside the jail", async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop-dh-f6-"));
  const scope = makeScope(tmpRoot);
  const repoRoot = scope.allowedWriteRoots[0]!;
  const outside = path.join(tmpRoot, "outside");
  await fs.mkdir(path.join(repoRoot, "docs"), { recursive: true });
  await fs.mkdir(outside, { recursive: true });
  await fs.writeFile(path.join(repoRoot, "docs", "notes.md"), "notes\n", "utf8");
  await fs.writeFile(path.join(outside, "victim.md"), "victim\n", "utf8");

  const { models, model } = makeFaux();
  const coop = await openCoopHarness({ sessionId: "s_f6", scope, cwd: repoRoot, models, model, storage: "memory" });
  const env = coop.env();
  const c = coop.context;
  try {
    // rename to outside: denied before anything is backed up.
    const renamed = await env.renameFile("docs/notes.md", path.join(outside, "escape.md"), c);
    assert.equal(renamed.ok, false);
    assert.equal(!renamed.ok && renamed.error.code, "permission_denied");
    assert.equal(await exists(scope.paths.backupsDir), false, "a denied rename leaves no backup");
    assert.equal(await exists(path.join(repoRoot, "docs", "notes.md")), true);

    // flushFile opens for writing: jail-checked.
    const flushed = await env.flushFile(path.join(outside, "victim.md"), c);
    assert.equal(flushed.ok, false);
    assert.equal(!flushed.ok && flushed.error.code, "permission_denied");

    // Temp name parts are names, not paths.
    const relToTmp = path.relative(os.tmpdir(), tmpRoot);
    const sepPrefix = `${relToTmp}${path.sep}esc-`;
    const dotPrefix = `..${path.sep}${path.basename(os.tmpdir())}${path.sep}${relToTmp}${path.sep}esc2-`;
    for (const prefix of [sepPrefix, dotPrefix]) {
      const dir = await env.createTempDir(prefix, c);
      assert.equal(dir.ok, false, `createTempDir(${prefix}) must be refused`);
      const file = await env.createTempFile({ prefix }, c);
      assert.equal(file.ok, false, `createTempFile(prefix ${prefix}) must be refused`);
    }
    assert.equal((await env.createTempFile({ suffix: `${path.sep}x` }, c)).ok, false);
    assert.deepEqual((await fs.readdir(tmpRoot)).filter((n) => n.startsWith("esc")), []);
    const plain = await env.createTempDir("coop-ok-", c);
    assert.equal(plain.ok, true, "a plain prefix still works");
    if (plain.ok) await fs.rm(plain.value, { recursive: true, force: true });

    // A symlinked directory inside the repository does not extend the jail.
    const link = path.join(repoRoot, "linked");
    try {
      await fs.symlink(outside, link, process.platform === "win32" ? "junction" : "dir");
    } catch {
      t.skip("no symlink support on this machine; the checks above still ran");
      return;
    }
    const written = await env.writeFile("linked/planted.md", "planted\n", c);
    assert.equal(written.ok, false);
    assert.equal(!written.ok && written.error.code, "permission_denied");
    assert.equal(await exists(path.join(outside, "planted.md")), false);
  } finally {
    await coop.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("GuardedDurableEnv: flushDir (pi-durable 1.8) is jail-checked and reaches the real directory inside the jail", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop-dh-flushdir-"));
  const scope = makeScope(tmpRoot);
  const repoRoot = scope.allowedWriteRoots[0]!;
  const outside = path.join(tmpRoot, "outside");
  await fs.mkdir(path.join(repoRoot, "docs"), { recursive: true });
  await fs.mkdir(outside, { recursive: true });
  await fs.writeFile(path.join(repoRoot, "docs", "notes.md"), "notes\n", "utf8");

  const { models, model } = makeFaux();
  const coop = await openCoopHarness({ sessionId: "s_flushdir", scope, cwd: repoRoot, models, model, storage: "memory" });
  const env = coop.env();
  const c = coop.context;
  try {
    // Windows opens a directory with write access to flush it: outside the jail it is refused.
    const refused = await env.flushDir(outside, c);
    assert.equal(refused.ok, false);
    assert.equal(!refused.ok && refused.error.code, "permission_denied");
    // Inside the jail it reaches the raw environment: a directory flushes...
    const flushed = await env.flushDir("docs", c);
    assert.equal(flushed.ok, true, !flushed.ok ? flushed.error.message : "");
    // ...and a file is no directory (the raw environment's own answer, so the call went through).
    const notDir = await env.flushDir("docs/notes.md", c);
    assert.equal(notDir.ok, false);
    assert.equal(!notDir.ok && notDir.error.code, "not_directory");
    assert.equal(await exists(scope.paths.backupsDir), false, "a flush backs nothing up");
  } finally {
    await coop.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("durable harness: only plain read tools are callable from other tools; nested mutating calls are denied", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop-dh-f7-"));
  const scope = makeScope(tmpRoot);
  const { models, model } = makeFaux();
  const coop = await openCoopHarness({
    sessionId: "s_f7",
    scope,
    cwd: scope.allowedWriteRoots[0]!,
    models,
    model,
    storage: "memory",
  });
  try {
    const agent = await (await coop.root()).agent(coop.context);
    const offered = agent.tools.map((t) => t.name);
    const callable = agent.callable.map((t) => t.name);
    // The model is still offered everything ...
    for (const name of ["read", "write", "edit", "bash", "sqlsc_read", "sqlsc_mutate", "te_mutate"]) {
      assert.ok(offered.includes(name), `model offered ${name}`);
    }
    // ... but executeTool() / code mode resolve only among plain reads.
    for (const name of ["write", "edit", "bash", "sqlsc_mutate", "te_mutate", "pbi_report_mutate", "ask_user"]) {
      assert.ok(!callable.includes(name), `${name} must not be callable by tools`);
    }
    assert.ok(!callable.includes("schema_compare"), "schema_compare must not be callable by tools");
    for (const name of ["read", "sqlsc_read", "lineage_impact"]) {
      assert.ok(callable.includes(name), `${name} stays callable by tools`);
    }
    assert.ok(offered.includes("web_fetch"), "model offered web_fetch");
    assert.ok(!callable.includes("web_fetch"), "web_fetch must not be callable by tools (network is model-only)");

    // The hook's own rule for a call with `parent` set.
    const parent = { taskId: 1, callId: "call_1" };
    assert.match(nestedCallBlock("write", coop.registry.get("write"), parent) ?? "", /\[coop-policy:deny\].*only be called by the model/);
    assert.match(nestedCallBlock("bash", coop.registry.get("bash"), parent) ?? "", /only be called by the model/);
    assert.match(nestedCallBlock("unknown_tool", undefined, parent) ?? "", /only be called by the model/);
    assert.equal(nestedCallBlock("read", coop.registry.get("read"), parent), undefined);
    assert.equal(nestedCallBlock("write", coop.registry.get("write"), undefined), undefined, "model calls pass to the kernel");
    const opted = { name: "x", capability: "write_local" as const, replay: "unsafe" as const, callers: ["model", "tools"] as const };
    assert.equal(nestedCallBlock("x", opted, parent), undefined, "a contract may allow tools as callers");
  } finally {
    await coop.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

// --- Hardened child-process helpers (added alongside the originals, which tests may not edit) ---

/** Like runChild, but stdout is ignored (never fills a pipe) and stderr is read lazily. */
function runChildHardened(mode: "start" | "recover", workDir: string) {
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", CHILD, mode, workDir], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
  let exitInfo: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  // "close" (not "exit"): it fires after stderr is drained, so failure messages are complete.
  // "error" (spawn failed): no "close" may follow, so settle here or `finally` would wait forever.
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.on("close", (code, signal) => {
      exitInfo ??= { code, signal };
      resolve(exitInfo);
    });
    child.on("error", (error) => {
      stderr += `spawn error: ${error.message}\n`;
      exitInfo ??= { code: null, signal: null };
      resolve(exitInfo);
    });
  });
  return { child, exited, stderr: () => stderr, exitInfo: () => exitInfo };
}

/** Polls `cond`; fails fast if `child` exits first; the message is built only on failure. */
async function waitForOrExit(
  cond: () => Promise<boolean>,
  child: ReturnType<typeof runChildHardened>,
  timeoutMs: number,
  what: () => string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await cond())) {
    const exit = child.exitInfo();
    if (exit) throw new Error(`Child exited (${JSON.stringify(exit)}) before ${what()}`);
    if (Date.now() > deadline) throw new Error(`Timed out after ${timeoutMs} ms waiting for ${what()}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

function killIfRunning(c: ReturnType<typeof runChildHardened> | undefined): void {
  if (c && c.exitInfo() === undefined && c.child.exitCode === null) c.child.kill("SIGKILL");
}

test("durable harness (hardened): SIGKILL mid-call, reopen: safe tool reruns, unsafe tool interrupted, ran once", async () => {
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "coop-dh-d2-"));
  const safeCount = path.join(workDir, "probe_safe.count");
  const unsafeCount = path.join(workDir, "probe_unsafe.count");
  let first: ReturnType<typeof runChildHardened> | undefined;
  let second: ReturnType<typeof runChildHardened> | undefined;
  try {
    first = runChildHardened("start", workDir);
    const started = first;
    await waitForOrExit(
      async () => (await countLines(safeCount)) === 1 && (await countLines(unsafeCount)) === 1,
      started,
      20_000,
      () => `both probes to start (child stderr: ${started.stderr()})`,
    );
    started.child.kill("SIGKILL");
    const killed = await withTimeout(started.exited, 10_000, "killed child to exit");
    assert.ok(killed.signal === "SIGKILL" || process.platform === "win32", `child exit: ${JSON.stringify(killed)}`);

    second = runChildHardened("recover", workDir);
    const recovered = await withTimeout(second.exited, 30_000, "recovering child to finish");
    assert.equal(recovered.code, 0, `recover child failed: ${second.stderr()}`);

    const results = JSON.parse(await fs.readFile(path.join(workDir, "result.json"), "utf8")) as Array<{
      toolName: string;
      isError: boolean;
      text: string;
    }>;
    const safe = results.find((r) => r.toolName === "probe_safe");
    const unsafe = results.find((r) => r.toolName === "probe_unsafe");
    assert.equal(safe?.isError, false, JSON.stringify(safe));
    assert.equal(safe?.text, "probe_safe completed");
    assert.equal(await countLines(safeCount), 2);
    assert.equal(unsafe?.isError, true, JSON.stringify(unsafe));
    assert.match(unsafe?.text ?? "", /interrupt/i);
    assert.equal(await countLines(unsafeCount), 1, "unsafe side effect must happen exactly once");
  } finally {
    // Never leave a child holding agent.sqlite open (Windows would refuse the rm with EBUSY).
    killIfRunning(first);
    killIfRunning(second);
    await Promise.all([first?.exited, second?.exited].filter(Boolean));
    await fs.rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("GuardedDurableEnv: subprocesses never see credential-looking variables, inherited or passed", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop-dh-env-"));
  const scope = makeScope(tmpRoot);
  const repoRoot = scope.allowedWriteRoots[0]!;
  await fs.mkdir(repoRoot, { recursive: true });
  const { models, model } = makeFaux();
  const coop = await openCoopHarness({ sessionId: "s_env", scope, cwd: repoRoot, models, model, storage: "memory" });
  const before = process.env.COOP_FAKE_API_TOKEN;
  process.env.COOP_FAKE_API_TOKEN = "fake-inherited";
  try {
    const env = coop.env();
    let out = "";
    const res = await env.exec(
      'echo "inherited=${COOP_FAKE_API_TOKEN:-absent} passed=${COOP_FAKE_PASSWORD:-absent} plain=${COOP_FAKE_PLAIN:-absent}"',
      {
        env: { COOP_FAKE_PASSWORD: "fake-passed", COOP_FAKE_PLAIN: "kept" },
        onOutput: (text) => {
          out += text;
        },
      },
      coop.context,
    );
    assert.equal(res.ok, true);
    assert.equal(out.trim(), "inherited=absent passed=absent plain=kept");
  } finally {
    if (before === undefined) delete process.env.COOP_FAKE_API_TOKEN;
    else process.env.COOP_FAKE_API_TOKEN = before;
    await coop.close();
    await fs.rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("GuardedDurableEnv: a dangling symlink cannot carry a write or append outside the jail (N1)", async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop-dh-n1-"));
  const scope = makeScope(tmpRoot);
  const repoRoot = scope.allowedWriteRoots[0]!;
  const outside = path.join(tmpRoot, "outside");
  await fs.mkdir(path.join(repoRoot, "docs"), { recursive: true });
  await fs.mkdir(outside, { recursive: true });
  const { models, model } = makeFaux();
  const coop = await openCoopHarness({ sessionId: "s_n1", scope, cwd: repoRoot, models, model, storage: "memory" });
  const env = coop.env();
  const c = coop.context;
  try {
    try {
      // Relative and absolute targets, a dangling directory link, and a chain of two links.
      await fs.symlink(path.join("..", "outside", "pwned.md"), path.join(repoRoot, "link.md"), "file");
      await fs.symlink(path.join(outside, "pwned-abs.md"), path.join(repoRoot, "abs.md"), "file");
      await fs.symlink(path.join(outside, "newdir"), path.join(repoRoot, "dirlink"), "dir");
      await fs.symlink("hop2.md", path.join(repoRoot, "hop1.md"), "file");
      await fs.symlink(path.join(outside, "pwned-chain.md"), path.join(repoRoot, "hop2.md"), "file");
      await fs.symlink("loop-b.md", path.join(repoRoot, "loop-a.md"), "file");
      await fs.symlink("loop-a.md", path.join(repoRoot, "loop-b.md"), "file");
      await fs.symlink(path.join("..", "inside-new.md"), path.join(repoRoot, "docs", "inside-link.md"), "file");
    } catch {
      t.skip("no symlink support on this machine");
      return;
    }
    for (const p of ["link.md", "abs.md", "dirlink/x.md", "hop1.md", "loop-a.md"]) {
      const written = await env.writeFile(p, "pwned\n", c);
      assert.equal(written.ok, false, `writeFile(${p}) must be refused`);
      assert.equal(!written.ok && written.error.code, "permission_denied", p);
      const appended = await env.appendFile(p, "pwned\n", c);
      assert.equal(appended.ok, false, `appendFile(${p}) must be refused`);
      assert.equal(!appended.ok && appended.error.code, "permission_denied", p);
    }
    assert.deepEqual(await fs.readdir(outside), [], "nothing may be created outside the repository");

    // A dangling link whose target is inside the repository, and a plain new file, still work.
    assert.equal((await env.writeFile("docs/inside-link.md", "ok\n", c)).ok, true);
    assert.equal(await fs.readFile(path.join(repoRoot, "inside-new.md"), "utf8"), "ok\n");
    assert.equal((await env.writeFile("docs/new/fresh.md", "fresh\n", c)).ok, true);
    assert.equal(await fs.readFile(path.join(repoRoot, "docs", "new", "fresh.md"), "utf8"), "fresh\n");
  } finally {
    await coop.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("durable harness: quoted git globals and -c alias overrides cannot slip a commit past the policy hook (N2)", async () => {
  // A path with spaces, so the quoted forms are the ones a model has to use.
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop dh n2 "));
  const scope = makeScope(tmpRoot);
  const repoRoot = scope.allowedWriteRoots[0]!;
  await makeGitRepo(repoRoot);
  git(repoRoot, "add", "sql/silver/orders.sql", "docs/readme.md");

  const { faux, models, model } = makeFaux();
  const coop = await openCoopHarness({
    sessionId: "s_n2",
    scope,
    cwd: repoRoot,
    models,
    model,
    storage: "memory",
    probes: {
      getStagedFiles: async () =>
        git(repoRoot, "diff", "--cached", "--name-only")
          .split(/\r?\n/)
          .filter(Boolean),
    },
  });
  (coop.workflow as InMemoryWorkflow).approvePlan("plan_n2");
  const slash = repoRoot.replace(/\\/g, "/");
  try {
    for (const command of [
      'git -c user.name="Jane Doe" commit -q -m "docs"',
      `git --work-tree="${slash}" commit -q -m "docs"`,
      `git -C"${slash}" commit -q -m "docs"`,
    ]) {
      const seen: ToolResultMessage[] = [];
      scriptOneCall(faux, "bash", { command }, seen);
      await coop.prompt(command);
      assert.equal(seen[0]?.isError, true, `${command}: ${textOf(seen[0])}`);
      assert.match(textOf(seen[0]), /\[coop-policy:deny\].*Never commit source.*orders\.sql/, command);
      assert.throws(() => git(repoRoot, "rev-parse", "--verify", "-q", "HEAD"), `${command}: no commit may exist`);
    }
    // An alias can hide any subcommand: it needs a person's approval even under an approved PLAN.
    const alias = 'git -c alias.ci=commit ci -q -m "docs"';
    const seen: ToolResultMessage[] = [];
    scriptOneCall(faux, "bash", { command: alias }, seen);
    await coop.prompt(alias);
    assert.equal(seen[0]?.isError, true, textOf(seen[0]));
    assert.match(textOf(seen[0]), /\[coop-policy:require_approval\].*alias\.ci/);
    assert.throws(() => git(repoRoot, "rev-parse", "--verify", "-q", "HEAD"), "the aliased commit must not run");
  } finally {
    await coop.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("durable harness: a symlink's target is judged too: secret read needs approval, source edit hits the lineage gate (N3)", async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop-dh-n3-"));
  const scope = makeScope(tmpRoot);
  const repoRoot = scope.allowedWriteRoots[0]!;
  const sqlFile = path.join(repoRoot, "sql", "silver", "orders.sql");
  await fs.mkdir(path.dirname(sqlFile), { recursive: true });
  await fs.mkdir(path.join(repoRoot, "docs"), { recursive: true });
  await fs.writeFile(path.join(repoRoot, ".env"), "API_TOKEN=fake-not-a-secret\n", "utf8");
  await fs.writeFile(sqlFile, "SELECT 1;\n", "utf8");
  try {
    await fs.symlink(path.join("..", ".env"), path.join(repoRoot, "docs", "readme.txt"), "file");
    await fs.symlink(path.join("..", "sql", "silver", "orders.sql"), path.join(repoRoot, "docs", "notes.md"), "file");
  } catch {
    t.skip("no symlink support on this machine");
    await fs.rm(tmpRoot, { recursive: true, force: true });
    return;
  }

  const { faux, models, model } = makeFaux();
  const coop = await openCoopHarness({ sessionId: "s_n3", scope, cwd: repoRoot, models, model, storage: "memory" });
  try {
    const seenRead: ToolResultMessage[] = [];
    scriptOneCall(faux, "read", { path: "docs/readme.txt" }, seenRead);
    await coop.prompt("read the readme");
    assert.equal(seenRead[0]?.isError, true, textOf(seenRead[0]));
    assert.match(textOf(seenRead[0]), /\[coop-policy:require_approval\] Secret file access.*readme\.txt -> .*\.env/);
    assert.doesNotMatch(textOf(seenRead[0]), /fake-not-a-secret/);

    // Under an approved docs PLAN, editing "notes.md" is really editing orders.sql: lineage first.
    (coop.workflow as InMemoryWorkflow).approvePlan("plan_docs");
    const edit = { path: "docs/notes.md", edits: [{ oldText: "SELECT 1", newText: "SELECT 2" }] };
    const seenEdit: ToolResultMessage[] = [];
    scriptOneCall(faux, "edit", edit, seenEdit);
    await coop.prompt("edit the notes");
    assert.equal(seenEdit[0]?.isError, true, textOf(seenEdit[0]));
    assert.match(textOf(seenEdit[0]), /\[coop-policy:deny\] Lineage gate.*orders\.sql/);
    assert.equal(await fs.readFile(sqlFile, "utf8"), "SELECT 1;\n");

    // Once lineage is recorded for the real file, the same edit goes through.
    coop.workflow.recordLineage(await fs.realpath(sqlFile));
    const seenAfter: ToolResultMessage[] = [];
    scriptOneCall(faux, "edit", edit, seenAfter);
    await coop.prompt("edit the notes again");
    assert.equal(seenAfter[0]?.isError, false, textOf(seenAfter[0]));
    assert.equal(await fs.readFile(sqlFile, "utf8"), "SELECT 2;\n");
  } finally {
    await coop.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("durable harness: pbi_report_mutate cannot smuggle --host service past classifyArgs through extraArgs (N4)", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop-dh-n4-"));
  const scope = makeScope(tmpRoot);
  const repoRoot = scope.allowedWriteRoots[0]!;
  await fs.mkdir(repoRoot, { recursive: true });
  const binDir = path.join(tmpRoot, "bin");
  const log = path.join(tmpRoot, "pbi.log");
  await fs.mkdir(binDir, { recursive: true });
  const script = path.join(binDir, "powerbi-report-author");
  await fs.writeFile(script, `#!/bin/sh\necho "$@" >> "${log.replace(/\\/g, "/")}"\n`, "utf8");
  await fs.chmod(script, 0o755);
  const before = process.env.PATH;
  process.env.PATH = `${binDir}${path.delimiter}${before ?? ""}`;

  const { faux, models, model } = makeFaux();
  const coop = await openCoopHarness({ sessionId: "s_n4", scope, cwd: repoRoot, models, model, storage: "memory" });
  (coop.workflow as InMemoryWorkflow).approvePlan("plan_report");
  try {
    // Control: a local authoring call under the PLAN reaches the (fake) CLI.
    const seenOk: ToolResultMessage[] = [];
    scriptOneCall(faux, "pbi_report_mutate", { subcommand: "theme", reportPath: "reports/sales" }, seenOk);
    await coop.prompt("theme");
    assert.equal(seenOk[0]?.isError, false, textOf(seenOk[0]));
    assert.equal((await fs.readFile(log, "utf8")).trim(), "theme reports/sales");

    // The smuggled flag is refused before anything runs.
    const seen: ToolResultMessage[] = [];
    scriptOneCall(faux, "pbi_report_mutate", { subcommand: "preview", reportPath: "reports/sales", extraArgs: ["--host", "service"] }, seen);
    await coop.prompt("preview");
    assert.equal(seen[0]?.isError, true, textOf(seen[0]));
    assert.equal((await fs.readFile(log, "utf8")).trim(), "theme reports/sales", "--host service must not reach the CLI");

    // The typed host is classified as an external write and waits for a person.
    const seenSvc: ToolResultMessage[] = [];
    scriptOneCall(faux, "pbi_report_mutate", { subcommand: "preview", reportPath: "reports/sales", host: "service" }, seenSvc);
    await coop.prompt("preview in the service");
    assert.match(textOf(seenSvc[0]), /\[coop-policy:require_approval\].*live remote workspace/);
    assert.equal((await fs.readFile(log, "utf8")).trim(), "theme reports/sales");
  } finally {
    process.env.PATH = before;
    await coop.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("ApprovalLedger: the root default is the root's real conversation ID, and grants key on normalised paths (N6)", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop-dh-n6-"));
  const scope = makeScope(tmpRoot);
  const repoRoot = scope.allowedWriteRoots[0]!;
  await fs.mkdir(repoRoot, { recursive: true });
  const { faux, models, model } = makeFaux();
  const coop = await openCoopHarness({ sessionId: "s_n6", scope, cwd: repoRoot, models, model, storage: "memory" });
  try {
    const rootId = (await coop.root()).id;
    const ledger = new ApprovalLedger({ defaultCwd: repoRoot });
    const rm = { command: "rm -rf build" };
    const call = { conversationId: rootId, cwd: repoRoot, nested: false };

    // revoke() with the explicit root ID withdraws a default grant, and the other way round.
    ledger.grant("bash", rm);
    ledger.revoke("bash", rm, { conversationId: rootId });
    assert.equal(ledger.consume("bash", rm, call), false, "explicit-root revoke must withdraw a default grant");
    ledger.grant("bash", rm, { conversationId: rootId });
    ledger.revoke("bash", rm);
    assert.equal(ledger.consume("bash", rm, call), false, "default revoke must withdraw an explicit-root grant");
    ledger.grant("bash", rm);
    assert.equal(ledger.consume("bash", rm, call), true, "a default grant serves the root conversation");

    // Raw, @-prefixed and absolute (decision.targets) spellings of one path are one grant.
    ledger.grant("read", { path: ".env" });
    assert.equal(ledger.consume("read", { path: path.join(repoRoot, ".env") }, call), true);
    ledger.grant("read", { path: path.join(repoRoot, ".env") });
    ledger.revoke("read", { path: "@.env" });
    assert.equal(ledger.consume("read", { path: ".env" }, call), false);

    // End to end: a grant from the raw arguments still serves the hook, which judges normalised ones.
    await fs.writeFile(path.join(repoRoot, ".env"), "API_TOKEN=fake-not-a-secret\n", "utf8");
    coop.approvals.grant("read", { path: ".env" });
    const seen: ToolResultMessage[] = [];
    scriptOneCall(faux, "read", { path: "@.env" }, seen);
    await coop.prompt("read the env file");
    assert.equal(seen[0]?.isError, false, textOf(seen[0]));
    assert.match(textOf(seen[0]), /fake-not-a-secret/);
    const again: ToolResultMessage[] = [];
    scriptOneCall(faux, "read", { path: "@.env" }, again);
    await coop.prompt("read it again");
    assert.match(textOf(again[0]), /\[coop-policy:require_approval\]/, "still one-shot");
  } finally {
    await coop.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("GuardedDurableEnv: `..` in a dangling link's target pops the resolved path, not the link text (R1)", async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop-dh-r1-"));
  const scope = makeScope(tmpRoot);
  const repoRoot = scope.allowedWriteRoots[0]!;
  const outside = path.join(tmpRoot, "outside");
  await fs.mkdir(path.join(repoRoot, "sub"), { recursive: true });
  await fs.mkdir(path.join(outside, "sub"), { recursive: true });
  const { models, model } = makeFaux();
  const coop = await openCoopHarness({ sessionId: "s_r1", scope, cwd: repoRoot, models, model, storage: "memory" });
  const env = coop.env();
  const c = coop.context;
  try {
    try {
      // dirlink -> <outside>/sub, so dirlink/.. is <outside>, not the repository.
      await fs.symlink(path.join(outside, "sub"), path.join(repoRoot, "dirlink"), process.platform === "win32" ? "junction" : "dir");
      await fs.symlink(["dirlink", "..", "pwned.md"].join("/"), path.join(repoRoot, "evil.md"), "file");
      // Control: the same shape through a real directory stays inside.
      await fs.symlink(["sub", "..", "inside-new.md"].join("/"), path.join(repoRoot, "fine.md"), "file");
    } catch {
      t.skip("no symlink support on this machine");
      return;
    }
    const written = await env.writeFile("evil.md", "pwned\n", c);
    assert.equal(written.ok, false, "writeFile(evil.md) must be refused");
    assert.equal(!written.ok && written.error.code, "permission_denied");
    const appended = await env.appendFile("evil.md", "pwned\n", c);
    assert.equal(appended.ok, false, "appendFile(evil.md) must be refused");
    assert.equal(!appended.ok && appended.error.code, "permission_denied");
    assert.deepEqual(await fs.readdir(outside), ["sub"], "nothing may be created outside the repository");

    // A normal a/../b inside the repository still works, as a link target and as a path argument.
    assert.equal((await env.writeFile("fine.md", "ok\n", c)).ok, true);
    assert.equal(await fs.readFile(path.join(repoRoot, "inside-new.md"), "utf8"), "ok\n");
    assert.equal((await env.writeFile(path.join("sub", "..", "plain.md"), "plain\n", c)).ok, true);
    assert.equal(await fs.readFile(path.join(repoRoot, "plain.md"), "utf8"), "plain\n");
  } finally {
    await coop.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("durable harness: a path the hook cannot resolve is denied and written to the audit log (R6)", async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop-dh-r6-"));
  const scope = makeScope(tmpRoot);
  const repoRoot = scope.allowedWriteRoots[0]!;
  await fs.mkdir(repoRoot, { recursive: true });
  try {
    await fs.symlink("loop-b.md", path.join(repoRoot, "loop-a.md"), "file");
    await fs.symlink("loop-a.md", path.join(repoRoot, "loop-b.md"), "file");
  } catch {
    t.skip("no symlink support on this machine");
    await fs.rm(tmpRoot, { recursive: true, force: true });
    return;
  }
  const { faux, models, model } = makeFaux();
  const coop = await openCoopHarness({ sessionId: "s_r6", scope, cwd: repoRoot, models, model, storage: "memory" });
  try {
    const seen: ToolResultMessage[] = [];
    scriptOneCall(faux, "read", { path: "loop-a.md" }, seen);
    await coop.prompt("read the looping file");
    assert.equal(seen[0]?.isError, true, textOf(seen[0]));
    assert.match(textOf(seen[0]), /\[coop-policy:deny\] Cannot resolve the path argument/);
    const audit = (await fs.readFile(scope.paths.auditLogPath, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    const denied = audit.filter((e) => e.tool === "read" && e.decision === "deny");
    assert.equal(denied.length, 1, JSON.stringify(audit));
    assert.match(denied[0].reason, /Cannot resolve the path argument \(fail-closed\)/);
    assert.equal(denied[0].sessionId, "s_r6");
  } finally {
    await coop.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});
