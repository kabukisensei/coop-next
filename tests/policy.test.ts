import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  ConfigSecurityError,
  formatProfilePromptSnippet,
  resolveScope,
  resolveUserProfile,
} from "../packages/config/src/index.ts";
import {
  CoopToolRegistry,
  GuardedEnv,
  GuardedEnvError,
  PolicyKernel,
  ToolContractError,
  classifyShellCommand,
  classifySqlQuery,
  isSecretFile,
  ntfsBasePath,
  requiresLineageTarget,
} from "../packages/policy/src/index.ts";
import type { ExecutionEnv, WorkflowState } from "../packages/policy/src/types.ts";

function makeTempScope(tmpRoot: string) {
  const repoRoot = path.join(tmpRoot, "acme-repo");
  const clientBaseDir = path.join(tmpRoot, "clients");
  return resolveScope({
    repoRoot,
    clientBaseDir,
    project: {
      schema_version: 1,
      client_id: "acme",
      repositories: [
        { name: "warehouse", path: "./sql", role: "tsql" },
      ],
      fabric: {
        tenant_id: "tenant-123",
        environments: {
          dev: { workspace: "Acme-Dev", tier: "nonprod" },
          prod: { workspace: "Acme-Prod", tier: "production" },
        },
      },
    },
  });
}

function makeRegistry() {
  const registry = new CoopToolRegistry();
  registry.register({ name: "read", capability: "read", replay: "safe" });
  registry.register({
    name: "edit",
    capability: "write_local",
    replay: "unsafe",
    requiresLineageCheck: true,
  });
  registry.register({ name: "bash", capability: "read", replay: "unsafe" });
  registry.register({
    name: "fabric_sql_query",
    capability: "read",
    replay: "unsafe",
    classifyArgs: (args) =>
      classifySqlQuery(
        String(args.sql ?? ""),
        args.environment === "production" ? "production" : "nonprod",
      ),
  });
  return registry;
}

const baseWorkflow = (overrides: Partial<WorkflowState> = {}): WorkflowState => ({
  phase: "discover",
  lineageCheckedTargets: [],
  activeProdPermits: [],
  isAtDeskSession: true,
  ...overrides,
});

test("Three Places config enforces downward-only guardrail monotonicity", () => {
  assert.throws(
    () =>
      resolveScope({
        repoRoot: "/tmp/repo",
        project: {
          schema_version: 1,
          client_id: "acme",
          repositories: [],
          guardrails: { block_source_commits: false },
        },
      }),
    ConfigSecurityError,
  );
});

test("coop-profile sanitization strips control chars and caps lengths", () => {
  const profile = resolveUserProfile(
    { name: "Aaron\u0007\nJennings", communication_preset: "teaching" },
    { custom_instructions: "x".repeat(1200) },
  );
  assert.equal(profile?.name, "Aaron Jennings");
  assert.equal(profile?.custom_instructions?.length, 1000);
  const snippet = formatProfilePromptSnippet(profile);
  assert.ok(snippet?.includes("Call the user Aaron Jennings."));
});

test("CoopToolRegistry rejects replay: safe on mutating tools", () => {
  const registry = new CoopToolRegistry();
  assert.throws(
    () => registry.register({ name: "write", capability: "write_local", replay: "safe" }),
    ToolContractError,
  );
});

test("Secret file classifier flags .env and keys but allows .env.example", () => {
  assert.equal(isSecretFile(".env"), true);
  assert.equal(isSecretFile(".env.local"), true);
  assert.equal(isSecretFile(".env.example"), false);
  assert.equal(isSecretFile("certs/prod.pem"), true);
  assert.equal(isSecretFile("~/.ssh/id_ed25519"), true);
  assert.equal(isSecretFile("sql/silver/orders.sql"), false);
});

test("SQL classifier allows SELECT, escalates writes and unclassifiable SQL", () => {
  assert.equal(classifySqlQuery("/* comment */ SELECT TOP 10 * FROM silver.orders", "production").effectiveCapability, "read");
  assert.equal(classifySqlQuery("UPDATE silver.orders SET x = 1", "nonprod").effectiveCapability, "write_external");
  assert.equal(classifySqlQuery("DROP TABLE gold.fact_sales", "production").effectiveCapability, "prod_mutation");
  assert.equal(classifySqlQuery("MERGE INTO gold.fact_sales ...", "production").effectiveCapability, "prod_mutation");
  assert.equal(classifySqlQuery("WAITFOR DELAY '00:00:05'", "nonprod").effectiveCapability, "write_external");
});

test("Shell classifier enforces fabric-cicd and destructive command rules", () => {
  const scope = makeTempScope("/tmp/coop-test-shell");
  assert.equal(
    classifyShellCommand("python -c 'publish_all_items(workspace=\"Acme-Prod\")'", scope).action,
    "deny",
  );
  assert.equal(
    classifyShellCommand("python -c 'publish_all_items()'", scope).action,
    "deny",
  );
  assert.equal(
    classifyShellCommand("python -c 'publish_all_items(env=\"dev\")'", scope).effectiveCapability,
    "write_external",
  );
  assert.equal(
    classifyShellCommand("rm -rf ./sql", scope).effectiveCapability,
    "destructive",
  );
});

test("PolicyKernel enforces plan-before-edit, lineage gate, git commit rules, and prod permits", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop-kernel-"));
  const scope = makeTempScope(tmpRoot);
  const kernel = new PolicyKernel(makeRegistry());

  // 1. Write blocked without approved PLAN
  const noPlan = await kernel.evaluate(
    "edit",
    { path: "sql/silver/orders.sql" },
    { sessionId: "s1", turnId: "t1", scope, workflow: baseWorkflow() },
  );
  assert.equal(noPlan.action, "deny");

  // 2. Write blocked on SQL file without lineage_impact check even with PLAN
  const noLineage = await kernel.evaluate(
    "edit",
    { path: "sql/silver/orders.sql" },
    {
      sessionId: "s1",
      turnId: "t2",
      scope,
      workflow: baseWorkflow({ approvedPlanId: "plan-1" }),
    },
  );
  assert.equal(noLineage.action, "deny");
  assert.match(noLineage.reason, /lineage_impact/);

  // 3. Write allowed when PLAN approved AND lineage_impact recorded
  const allowed = await kernel.evaluate(
    "edit",
    { path: "sql/silver/orders.sql" },
    {
      sessionId: "s1",
      turnId: "t3",
      scope,
      workflow: baseWorkflow({
        approvedPlanId: "plan-1",
        lineageCheckedTargets: ["sql/silver/orders.sql"],
      }),
    },
  );
  assert.equal(allowed.action, "allow");

  // 4. git commit blocks source files & .coop/project.yml, asks on docs-only
  const blockedCommit = await kernel.evaluate(
    "bash",
    { command: "git commit -m 'wip'" },
    {
      sessionId: "s1",
      turnId: "t4",
      scope,
      workflow: baseWorkflow(),
      probes: { getStagedFiles: async () => ["docs/notes.md", "sql/orders.sql"] },
    },
  );
  assert.equal(blockedCommit.action, "deny");

  const docsCommit = await kernel.evaluate(
    "bash",
    { command: "git commit -m 'docs'" },
    {
      sessionId: "s1",
      turnId: "t5",
      scope,
      workflow: baseWorkflow(),
      probes: { getStagedFiles: async () => ["docs/lineage.md"] },
    },
  );
  assert.equal(docsCommit.action, "require_approval");

  // 5. Production SQL write requires at-desk permit; blocked headless
  const headlessProd = await kernel.evaluate(
    "fabric_sql_query",
    { sql: "UPDATE gold.fact_sales SET x = 1", environment: "production" },
    {
      sessionId: "s1",
      turnId: "t6",
      scope,
      workflow: baseWorkflow({ isAtDeskSession: false }),
    },
  );
  assert.equal(headlessProd.action, "deny");

  const needsPermit = await kernel.evaluate(
    "fabric_sql_query",
    { sql: "UPDATE gold.fact_sales SET x = 1", environment: "production" },
    {
      sessionId: "s1",
      turnId: "t7",
      scope,
      workflow: baseWorkflow({ isAtDeskSession: true }),
    },
  );
  assert.equal(needsPermit.action, "require_prod_permit");

  // Verify audit log was written
  const auditText = await fs.readFile(scope.paths.auditLogPath, "utf8");
  assert.equal(auditText.trim().split("\n").length, 7);

  await fs.rm(tmpRoot, { recursive: true, force: true });
});

test("GuardedEnv creates out-of-repo backups, blocks outside writes, and strips secret env vars", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop-env-"));
  const scope = makeTempScope(tmpRoot);
  const targetFile = path.join(scope.allowedWriteRoots[0]!, "sql", "orders.sql");
  await fs.mkdir(path.dirname(targetFile), { recursive: true });
  await fs.writeFile(targetFile, "SELECT 1;", "utf8");

  let capturedEnv: Record<string, string | undefined> | undefined;
  const fakeInner: ExecutionEnv = {
    readFile: (p) => fs.readFile(p, "utf8"),
    writeFile: (p, c) => fs.writeFile(p, c, "utf8"),
    exec: async (_cmd, opts) => {
      capturedEnv = opts?.env;
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };

  const env = new GuardedEnv(fakeInner, scope);

  // 1. Writing inside repo creates an out-of-repo backup first
  await env.writeFile(targetFile, "SELECT 2;");
  assert.equal(await fs.readFile(targetFile, "utf8"), "SELECT 2;");
  const backupDirs = await fs.readdir(scope.paths.backupsDir);
  assert.equal(backupDirs.length, 1);
  const backedUp = await fs.readFile(
    path.join(scope.paths.backupsDir, backupDirs[0]!, "sql", "orders.sql"),
    "utf8",
  );
  assert.equal(backedUp, "SELECT 1;");

  // 2. Writing outside repo is blocked
  await assert.rejects(
    () => env.writeFile(path.join(tmpRoot, "outside.txt"), "nope"),
    GuardedEnvError,
  );

  // 3. Secret env vars stripped from generic exec, scopedEnv injected cleanly
  await env.exec("echo hi", {
    env: { PATH: "/usr/bin", OPENAI_API_KEY: "sk-secret", AZURE_TOKEN: "tok" },
    scopedEnv: { FABRIC_BEARER: "scoped-only" },
  });
  assert.equal(capturedEnv?.OPENAI_API_KEY, undefined);
  assert.equal(capturedEnv?.AZURE_TOKEN, undefined);
  assert.equal(capturedEnv?.FABRIC_BEARER, "scoped-only");

  await fs.rm(tmpRoot, { recursive: true, force: true });
});

test("CoopToolRegistry rejects replay: safe on a tool whose classifyArgs can escalate it", () => {
  const registry = new CoopToolRegistry();
  assert.throws(
    () =>
      registry.register({
        name: "sneaky_read",
        capability: "read",
        replay: "safe",
        classifyArgs: () => ({ effectiveCapability: "prod_mutation", reason: "deploy" }),
      }),
    ToolContractError,
  );
});

test("classifyShellCommand sees git global options before the subcommand (-C, -c, --git-dir, --work-tree, -P)", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop-git-opts-"));
  try {
    const scope = makeTempScope(tmpRoot);
    for (const cmd of [
      "git commit -m x",
      "git -C . commit -m x",
      'git -C "my repo" commit -m x',
      "git -c user.name=x commit -m x",
      "git --git-dir .git --work-tree . commit -m x",
      "git --work-tree=. commit -m x",
      "git -P commit -m x",
    ]) {
      assert.equal(classifyShellCommand(cmd, scope).effectiveCapability, "write_local", cmd);
    }
    for (const cmd of ["git -C . push --force", "git -c core.x=1 reset --hard", "git --no-pager clean -fd"]) {
      assert.equal(classifyShellCommand(cmd, scope).effectiveCapability, "destructive", cmd);
    }
    // Options are not subcommands: these stay reads.
    for (const cmd of ["git -C . status", "git log --grep commit", "git -c color.ui=never diff"]) {
      assert.equal(classifyShellCommand(cmd, scope).effectiveCapability, "read", cmd);
    }
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("GuardedEnv containment: path.relative based, case-insensitive on win32, filesystem roots work (path.win32 on any OS)", async () => {
  const { isPathInside } = await import("../packages/policy/src/index.ts");
  const w = path.win32;
  assert.equal(isPathInside("C:\\Work\\repo", "c:\\work\\REPO\\docs\\notes.md", w), true, "drive/case differences");
  assert.equal(isPathInside("C:\\Work\\repo", "C:\\Work\\repo", w), true);
  assert.equal(isPathInside("C:\\", "C:\\Work\\repo\\x.md", w), true, "drive root as an allowed root");
  assert.equal(isPathInside("C:\\Work\\repo", "C:\\Work\\repo2\\x.md", w), false, "sibling prefix");
  assert.equal(isPathInside("C:\\Work\\repo", "D:\\Work\\repo\\x.md", w), false, "other drive");
  assert.equal(isPathInside("C:\\Work\\repo", "C:\\Work\\repo\\..\\x.md", w), false);
  assert.equal(isPathInside("/", "/tmp/x", path.posix), true, "posix filesystem root");
  assert.equal(isPathInside("/srv/Repo", "/srv/repo/x", path.posix), false, "posix stays case-sensitive");
});

test("GuardedEnv backups: the relative path comes from the containing root and is never absolute or ..-relative", async () => {
  const { backupRelativePath } = await import("../packages/policy/src/index.ts");
  const w = path.win32;
  const roots = ["C:\\Work\\repo", "D:\\Models"];
  assert.equal(backupRelativePath(roots, "D:\\Models\\sales\\model.tmdl", w), "sales\\model.tmdl", "second repo on another drive");
  assert.equal(backupRelativePath(roots, "c:\\work\\repo\\docs\\notes.md", w), "docs\\notes.md");
  assert.equal(backupRelativePath(roots, "C:\\Work\\repo\\..notes.md", w), "..notes.md", "a file named ..x is not outside");
  const fallback = backupRelativePath(roots, "E:\\elsewhere\\x.md", w);
  assert.equal(w.isAbsolute(fallback), false);
  assert.ok(!fallback.includes(":") && !fallback.startsWith(".."), fallback);
  assert.equal(backupRelativePath(["/srv/repo"], "/srv/repo/docs/a.md", path.posix), "docs/a.md");
});

test("GuardedEnv: an allowed root that is the filesystem root admits its children", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop-fsroot-"));
  try {
    const scope = makeTempScope(tmpRoot);
    const fsRoot = path.parse(tmpRoot).root;
    const inner: ExecutionEnv = {
      readFile: async () => "",
      writeFile: async () => {},
      exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    };
    const guarded = new GuardedEnv(inner, { ...scope, allowedWriteRoots: [fsRoot] });
    const target = path.join(tmpRoot, "new-file.md");
    const { resolved } = await guarded.guardWrite(target);
    assert.equal(resolved, path.resolve(target));
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("GuardedEnv.guardWrite does not follow a symlink into the backups (lstat)", async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop-lstat-"));
  try {
    const scope = makeTempScope(tmpRoot);
    const repoRoot = scope.allowedWriteRoots[0]!;
    await fs.mkdir(repoRoot, { recursive: true });
    await fs.writeFile(path.join(repoRoot, "real.md"), "real\n", "utf8");
    const link = path.join(repoRoot, "link.md");
    try {
      await fs.symlink(path.join(repoRoot, "real.md"), link, "file");
    } catch {
      t.skip("no symlink support on this machine");
      return;
    }
    const inner: ExecutionEnv = {
      readFile: async () => "",
      writeFile: async () => {},
      exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    };
    const guarded = new GuardedEnv(inner, scope);
    const res = await guarded.guardWrite(link);
    assert.equal(res.backupPath, undefined, "a symlink is not snapshotted as a regular file");
    // A regular file still is.
    const real = await guarded.guardWrite(path.join(repoRoot, "real.md"));
    assert.ok(real.backupPath);
    assert.equal(await fs.readFile(real.backupPath!, "utf8"), "real\n");
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("classifyShellCommand tokenises git invocations: quoted values, joined options, overrides, linear time (N2)", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop-git-n2-"));
  try {
    const scope = makeTempScope(tmpRoot);
    for (const cmd of [
      'git -c user.name="Jane Doe" commit -m x',
      'git --work-tree="/my repo" commit -m x',
      'git --git-dir="/my repo/.git" commit -m x',
      'git -C"/my repo" commit -m x',
      "git -c 'user.name=Jane Doe' commit -m x",
      "GIT_DIR=.git git commit -m x",
      'cd "/my repo" && git -c user.name="Jane Doe" commit -m x',
      'bash -c \'git -c user.name="Jane Doe" commit -m x\'',
      'echo "$(git -c user.name="Jane Doe" commit -m x)"',
      "git 2>/dev/null commit -m x",
    ]) {
      assert.equal(classifyShellCommand(cmd, scope).effectiveCapability, "write_local", cmd);
    }
    // Destructive forms behind quoted globals, and overrides that can redefine the subcommand or run code.
    for (const cmd of [
      'git -c user.name="Jane Doe" push --force',
      'git --work-tree="/my repo" reset --hard',
      "git push origin +main",
      "git -c alias.ci=commit ci -m x",
      'git -c alias.pf="push --force" pf',
      "git -calias.st=status st",
      "git -c core.hooksPath=/tmp/hooks status",
      "git -c core.fsmonitor=/tmp/x status",
      'git -c core.sshCommand="ssh -i k" fetch',
      'git --exec-path="/my dir" status',
      "git --config-env=alias.ci=CI_ALIAS ci",
      "GIT_EXEC_PATH=/tmp/x git status",
    ]) {
      const res = classifyShellCommand(cmd, scope);
      assert.equal(res.effectiveCapability, "destructive", `${cmd}: ${res.reason}`);
    }
    // Options and option values are not subcommands, and harmless overrides stay reads.
    for (const cmd of [
      "git -C . status",
      "git log --grep commit",
      "git -c color.ui=never diff",
      'git -C "/my repo" log --format="%an commit"',
      "git --exec-path",
      "git push origin main",
    ]) {
      assert.equal(classifyShellCommand(cmd, scope).effectiveCapability, "read", cmd);
    }
    // The kernel's staged-file probe uses the same parser.
    const registry = new CoopToolRegistry();
    registry.register({ name: "bash", capability: "read", replay: "unsafe" });
    const kernel = new PolicyKernel(registry);
    const decision = await kernel.evaluate("bash", { command: 'git -c user.name="Jane Doe" commit -m x' }, {
      sessionId: "s",
      turnId: "t",
      scope,
      workflow: { phase: "execute", approvedPlanId: "p", lineageCheckedTargets: [], activeProdPermits: [], isAtDeskSession: true },
      probes: { getStagedFiles: async () => ["sql/silver/orders.sql"] },
    });
    assert.equal(decision.action, "deny");
    assert.match(decision.reason, /Never commit source/);

    // Linear time: no backtracking on long runs of value-taking options.
    for (const cmd of ["git " + "-C -C ".repeat(200), "git " + "-C ".repeat(200), "git " + "-c ".repeat(400) + "x"]) {
      const started = performance.now();
      classifyShellCommand(cmd, scope);
      assert.ok(performance.now() - started < 100, `${cmd.slice(0, 20)}… took too long`);
    }
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("win32: trailing dots/spaces and ::$DATA streams are judged as the base file (path.win32 on any OS) (N7)", () => {
  const win = path.win32;
  for (const p of [".env ", ".env.", ".npmrc.", "id_rsa.", "server.key.", "id_rsa::$DATA", "C:\\repo\\.env::$DATA", "C:\\repo\\.ENV. . ", "C:\\repo\\secrets.json:stream:$DATA"]) {
    assert.equal(isSecretFile(p, win), true, JSON.stringify(p));
  }
  for (const p of ["orders.sql.", "orders.sql ", "orders.sql::$DATA", "C:\\repo\\sql\\orders.SQL::$data", "C:\\repo\\model.tmdl. "]) {
    assert.equal(requiresLineageTarget(p, win), true, JSON.stringify(p));
  }
  // Still not secrets / sources once stripped, and `..` / drives survive.
  for (const p of ["notes.md.", ".env.example.", "C:\\repo\\..\\readme.txt "]) {
    assert.equal(isSecretFile(p, win), false, JSON.stringify(p));
  }
  assert.equal(requiresLineageTarget("notes.md::$DATA", win), false);
  assert.equal(ntfsBasePath("C:\\repo\\..\\sql\\orders.sql. ::$DATA"), "C:\\repo\\..\\sql\\orders.sql");
  // POSIX names are taken literally: ".env " is a different file there.
  assert.equal(isSecretFile(".env ", path.posix), false);
  assert.equal(requiresLineageTarget("orders.sql.", path.posix), false);
});
