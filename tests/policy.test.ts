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
  simpleWords,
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

test("CoopToolRegistry refuses a second tool under a name already registered", () => {
  const registry = new CoopToolRegistry();
  registry.register({ name: "fabric_sql_query", capability: "read", replay: "safe" });
  // A bridged tool that happens to reuse the name must not replace the first contract's capability.
  assert.throws(
    () => registry.register({ name: "fabric_sql_query", capability: "write_external", replay: "unsafe" }),
    (e: unknown) => e instanceof ToolContractError && /already registered/.test(e.message),
  );
  assert.equal(registry.get("fabric_sql_query")?.capability, "read", "the first contract stays");
  assert.equal(registry.list().length, 1);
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
    ]) {
      assert.equal(classifyShellCommand(cmd, scope).effectiveCapability, "write_local", cmd);
    }
    // A commit behind a wrapper or shell syntax is not a plain commit: it needs a person (and the kernel's
    // staged-file check still sees it, below).
    const wrappedCommits = [
      'cd "/my repo" && git -c user.name="Jane Doe" commit -m x',
      'bash -c \'git -c user.name="Jane Doe" commit -m x\'',
      'echo "$(git -c user.name="Jane Doe" commit -m x)"',
      "git 2>/dev/null commit -m x",
    ];
    for (const cmd of wrappedCommits) {
      assert.equal(classifyShellCommand(cmd, scope).effectiveCapability, "destructive", cmd);
    }
    // Destructive forms behind quoted globals, and overrides that can redefine the subcommand or run code.
    for (const cmd of [
      'git -c user.name="Jane Doe" push --force',
      'git --work-tree="/my repo" reset --hard',
      "git push origin +main",
      "git push origin main",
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
      'git -C . log --format="%an commit"',
      "git --exec-path",
    ]) {
      assert.equal(classifyShellCommand(cmd, scope).effectiveCapability, "read", cmd);
    }
    // The kernel's staged-file probe uses the same parser.
    const registry = new CoopToolRegistry();
    registry.register({ name: "bash", capability: "read", replay: "unsafe" });
    const kernel = new PolicyKernel(registry);
    for (const command of ['git -c user.name="Jane Doe" commit -m x', ...wrappedCommits]) {
      const decision = await kernel.evaluate("bash", { command }, {
        sessionId: "s",
        turnId: "t",
        scope,
        workflow: { phase: "execute", approvedPlanId: "p", lineageCheckedTargets: [], activeProdPermits: [], isAtDeskSession: true },
        probes: { getStagedFiles: async () => ["sql/silver/orders.sql"] },
      });
      assert.equal(decision.action, "deny", command);
      assert.match(decision.reason, /Never commit source/, command);
    }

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

test("classifyShellCommand is an allowlist: only a single simple read-only command is a read (R2/R3/R4)", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop-shell-allow-"));
  try {
    const scope = makeTempScope(tmpRoot);
    const cls = (cmd: string) => classifyShellCommand(cmd, scope).effectiveCapability;
    const registry = new CoopToolRegistry();
    registry.register({ name: "bash", capability: "read", replay: "unsafe" });
    const kernel = new PolicyKernel(registry);
    const evaluate = (command: string) =>
      kernel.evaluate("bash", { command }, {
        sessionId: "s",
        turnId: "t",
        scope,
        workflow: baseWorkflow({ phase: "execute", approvedPlanId: "p" }),
        probes: { getStagedFiles: async () => ["sql/silver/orders.sql"] },
      });

    // The reproductions from the round-3 review: none is a read, and none runs without a person.
    const commits = [
      'git -C "$(pwd)" commit -m docs',
      "git $(true) commit -m docs",
      "# step 1 ->\ngit commit -m docs",
      "cat <(git commit -m docs)",
    ];
    const others = [`export GIT_CONFIG_PARAMETERS="'alias.ci=commit'" && git ci -q -m docs`, 'git -C "$(pwd)" push --force'];
    // Quoting and whitespace tricks around a commit.
    const tricks = ['git "commit" -m x', 'g""it commit -m x', "git comm''it -m x", "\\git commit -m x", "git\tcommit -m x", "\tgit commit -m x", "\rgit commit -m x", "git co\\\nmmit -m x"];
    for (const cmd of [...commits, ...others, ...tricks]) {
      assert.notEqual(cls(cmd), "read", JSON.stringify(cmd));
    }
    // Any of them that may commit meets the staged-file check, which blocks the staged source file.
    for (const cmd of [...commits, ...tricks]) {
      const d = await evaluate(cmd);
      assert.equal(d.action, "deny", `${JSON.stringify(cmd)}: ${d.reason}`);
      assert.match(d.reason, /Never commit source/, JSON.stringify(cmd));
    }
    // The rest wait for a person, who is shown the command exactly as written.
    for (const cmd of others) {
      const d = await evaluate(cmd);
      assert.equal(d.action, "require_approval", `${cmd}: ${d.reason}`);
      assert.ok(d.reason.includes(cmd), d.reason);
    }

    // Simple commands on the read allowlist are reads.
    for (const cmd of [
      "git status",
      "git diff --stat",
      "git log --oneline -5",
      "git show HEAD",
      "git rev-parse HEAD",
      "git ls-files",
      "git branch --list",
      'git -C "." status',
      "ls -la docs",
      "cat docs/readme.md",
      "head -n 5 docs/readme.md",
      "tail -n 5 docs/readme.md",
      "wc -l docs/readme.md",
      'grep -rn "TODO list" docs',
      "pwd",
      "echo hello",
      "which git",
    ]) {
      assert.equal(cls(cmd), "read", cmd);
    }
    // Writes hidden in options of allowlisted programs, other programs, and shell expansion are not.
    for (const cmd of [
      "git diff --output=/tmp/x",
      "git branch -D main",
      "git push origin :main",
      "git push --delete origin main",
      "git -c core.pager=x log",
      "find . -delete",
      "rg --pre ./x foo",
      "cat ~/.ssh/id_rsa",
      "ls *",
      "GIT_DIR=.git git status",
      "env git commit",
      "",
    ]) {
      assert.notEqual(cls(cmd), "read", JSON.stringify(cmd));
    }

    // Property: whatever the input, a read contains no shell metacharacter and starts with an allowlisted program.
    const metas = ["$", "`", "\\", "!", "\n", ";", "&", "|", "<", ">", "(", ")", "{", "}", "#", "\t", "\r"];
    const programs = new Set(["git", "cat", "echo", "grep", "head", "ls", "pwd", "tail", "wc", "which"]);
    const pieces = [
      ...metas, "'", '"', " ", " ", " ", "*", "~", "=", "$(", "<(", "&&", "||", "\\\n",
      "git", "git", "commit", "status", "log", "push", "origin", "main", "-C", "-c", ".", "color.ui=never",
      "alias.ci=commit", "ci", "--force", "export", "GIT_DIR=.git", "eval", "sh", "cat", "ls", "echo", "rm", "x",
    ];
    let seed = 0x5eed;
    const random = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    let reads = 0;
    for (let n = 0; n < 5000; n++) {
      const parts: string[] = [];
      const len = 1 + Math.floor(random() * 8);
      for (let k = 0; k < len; k++) parts.push(pieces[Math.floor(random() * pieces.length)]!, random() < 0.6 ? " " : "");
      const cmd = parts.join("");
      if (cls(cmd) !== "read") continue;
      reads++;
      for (const m of metas) assert.ok(!cmd.includes(m), `read ${JSON.stringify(cmd)} contains ${JSON.stringify(m)}`);
      const program = cmd.replace(/['"]/g, "").trim().split(" ")[0]!;
      assert.ok(programs.has(program), `read ${JSON.stringify(cmd)} runs ${JSON.stringify(program)}`);
    }
    assert.ok(reads > 50, `the generator must produce reads too (got ${reads})`);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("GuardedEnv.writeFile judges `..` in a dangling link's target after following the link before it (R1)", async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop-r1-"));
  try {
    const scope = makeTempScope(tmpRoot);
    const repoRoot = scope.allowedWriteRoots[0]!;
    const outside = path.join(tmpRoot, "outside");
    await fs.mkdir(path.join(repoRoot, "sub"), { recursive: true });
    await fs.mkdir(path.join(outside, "sub"), { recursive: true });
    try {
      await fs.symlink(path.join(outside, "sub"), path.join(repoRoot, "dirlink"), process.platform === "win32" ? "junction" : "dir");
      await fs.symlink("dirlink/../pwned.md", path.join(repoRoot, "evil.md"), "file");
      await fs.symlink("sub/../inside-new.md", path.join(repoRoot, "fine.md"), "file");
    } catch {
      t.skip("no symlink support on this machine");
      return;
    }
    const inner: ExecutionEnv = {
      readFile: (p) => fs.readFile(p, "utf8"),
      writeFile: (p, c) => fs.writeFile(p, c, "utf8"),
      exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    };
    const guarded = new GuardedEnv(inner, scope);
    await assert.rejects(() => guarded.writeFile(path.join(repoRoot, "evil.md"), "pwned\n"), GuardedEnvError);
    assert.deepEqual(await fs.readdir(outside), ["sub"], "nothing may be created outside the repository");
    // a/../b inside the repository is still allowed, through a link and as a plain path.
    await guarded.writeFile(path.join(repoRoot, "fine.md"), "ok\n");
    assert.equal(await fs.readFile(path.join(repoRoot, "inside-new.md"), "utf8"), "ok\n");
    await guarded.writeFile(path.join(repoRoot, "sub", "..", "plain.md"), "plain\n");
    assert.equal(await fs.readFile(path.join(repoRoot, "plain.md"), "utf8"), "plain\n");
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("Power BI reload/preview is judged by the program and subcommand words only; arguments never relabel a command (N4-1)", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop-pbi-words-"));
  try {
    const scope = makeTempScope(tmpRoot);
    const cls = (cmd: string) => classifyShellCommand(cmd, scope);
    // The review's reproductions: a quoted "powerbi-desktop reload" argument must not turn these into write_local.
    assert.equal(cls('git clean -fd "powerbi-desktop reload"').effectiveCapability, "destructive");
    const prod = cls('sqlsc deploy Acme-Prod -m "powerbi-desktop reload"');
    assert.equal(prod.effectiveCapability, "prod_mutation");
    assert.equal(prod.environment, "production");
    assert.equal(cls('git -c alias.ci=commit ci -m "powerbi-desktop reload"').effectiveCapability, "destructive");
    assert.equal(cls('echo "powerbi-report-author preview"').effectiveCapability, "read");
    // The real commands keep their own rule; --host service and a prod target escalate them.
    assert.equal(cls("powerbi-desktop reload").effectiveCapability, "write_local");
    assert.equal(cls("powerbi-report-author preview reports/sales --host desktop").effectiveCapability, "write_local");
    assert.equal(cls("powerbi-report-author preview reports/sales --host service").effectiveCapability, "write_external");
    assert.equal(cls("powerbi-report-author preview reports/sales --host=Service").effectiveCapability, "write_external");
    assert.equal(cls("powerbi-desktop reload Acme-Prod").effectiveCapability, "prod_mutation");

    // Through the kernel with a verified Desktop and an approved PLAN: only the real reload is allowed unasked.
    const registry = new CoopToolRegistry();
    registry.register({ name: "bash", capability: "read", replay: "unsafe" });
    const kernel = new PolicyKernel(registry);
    const evaluate = (command: string) =>
      kernel.evaluate("bash", { command }, {
        sessionId: "s",
        turnId: "t",
        scope,
        workflow: baseWorkflow({ phase: "execute", approvedPlanId: "p" }),
        probes: { getPowerBiDesktopStatus: async () => ({ verified: true, headless: false, hasUnsavedChanges: false }) },
      });
    assert.equal((await evaluate("powerbi-desktop reload")).action, "allow");
    for (const cmd of [
      'git clean -fd "powerbi-desktop reload"',
      'sh ./script.sh "powerbi-desktop reload"',
      "powerbi-report-author preview reports/sales --host service",
    ]) {
      const d = await evaluate(cmd);
      assert.equal(d.action, "require_approval", `${cmd}: ${d.reason}`);
    }
    assert.equal((await evaluate('sqlsc deploy Acme-Prod -m "powerbi-desktop reload"')).action, "require_prod_permit");
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("a commit word without a git program is not a commit, and a production classification is never relaxed by the commit path (N4-2)", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop-commit-prod-"));
  try {
    const scope = makeTempScope(tmpRoot);
    const cls = (cmd: string) => classifyShellCommand(cmd, scope);
    // The review's reproduction and variants: a flag or word `commit` on a non-git command keeps prod_mutation.
    for (const cmd of [
      "bash -c 'sqlsc deploy Acme-Prod --commit'",
      "sqlsc deploy Acme-Prod --commit",
      "deploy-script --target Acme-Prod commit",
      "sqlsc deploy Acme-Prod ; echo commit",
      "git push Acme-Prod main ; git commit -m x",
      'git commit -m "release to Acme-Prod"',
    ]) {
      const res = cls(cmd);
      assert.equal(res.effectiveCapability, "prod_mutation", `${cmd}: ${res.reason}`);
      assert.equal(res.environment, "production", cmd);
    }

    const registry = new CoopToolRegistry();
    registry.register({ name: "bash", capability: "read", replay: "unsafe" });
    const kernel = new PolicyKernel(registry);
    const evaluate = (command: string, isAtDeskSession: boolean, staged: string[]) =>
      kernel.evaluate("bash", { command }, {
        sessionId: "s",
        turnId: "t",
        scope,
        workflow: baseWorkflow({ phase: "execute", approvedPlanId: "p", isAtDeskSession }),
        probes: { getStagedFiles: async () => staged },
      });
    // Docs-only staged: the prod gate still decides (typed permit at the desk, deny headless).
    for (const cmd of [
      "bash -c 'sqlsc deploy Acme-Prod --commit'",
      "rm -rf Acme-Prod && git commit -m x",
      "az rest --method delete https://example.invalid/Acme-Prod/items/1 ; git commit -m x",
      'git commit -m "release to Acme-Prod"',
    ]) {
      const desk = await evaluate(cmd, true, ["docs/readme.md"]);
      assert.equal(desk.action, "require_prod_permit", `${cmd}: ${desk.reason}`);
      const headless = await evaluate(cmd, false, ["docs/readme.md"]);
      assert.equal(headless.action, "deny", `${cmd}: ${headless.reason}`);
      assert.match(headless.reason, /Production mutations are never allowed headless/, cmd);
    }
    // The stricter deny branches still win over the prod path.
    const source = await evaluate("rm -rf Acme-Prod && git commit -m x", true, ["sql/silver/orders.sql"]);
    assert.equal(source.action, "deny");
    assert.match(source.reason, /Never commit source/);
    // A non-git `commit` flag no longer meets the staged-file probe at all.
    const noGit = await evaluate("az rest --method post https://example.invalid/dev/items?x=1 --commit", true, []);
    assert.equal(noGit.action, "require_approval", noGit.reason);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("git push is never a read: a plain push needs a person, a push to a production target meets the prod gate (N4-3)", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop-push-"));
  try {
    const scope = makeTempScope(tmpRoot);
    const cls = (cmd: string) => classifyShellCommand(cmd, scope);
    for (const cmd of ["git push origin main", "git -C . push origin main", "git push sub/../../outside.git main"]) {
      assert.equal(cls(cmd).effectiveCapability, "destructive", cmd);
    }
    assert.equal(cls("git push Acme-Prod main").effectiveCapability, "prod_mutation");
    assert.equal(cls("git push Acme-Prod main").environment, "production");

    const registry = new CoopToolRegistry();
    registry.register({ name: "bash", capability: "read", replay: "unsafe" });
    const kernel = new PolicyKernel(registry);
    const evaluate = (command: string, isAtDeskSession: boolean) =>
      kernel.evaluate("bash", { command }, {
        sessionId: "s",
        turnId: "t",
        scope,
        workflow: baseWorkflow({ phase: "execute", approvedPlanId: "p", isAtDeskSession }),
      });
    assert.equal((await evaluate("git push origin main", true)).action, "require_approval");
    assert.equal((await evaluate("git push Acme-Prod main", true)).action, "require_prod_permit");
    assert.equal((await evaluate("git push Acme-Prod main", false)).action, "deny");
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("git reads stay in this repository and never run an external diff, textconv or output file (N4-4)", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop-git-c-"));
  try {
    const scope = makeTempScope(tmpRoot);
    const cls = (cmd: string) => classifyShellCommand(cmd, scope).effectiveCapability;
    // Another directory's repository config can run core.fsmonitor / diff.external / a pager.
    for (const cmd of [
      "git -C /tmp/untrusted status",
      'git -C "/my repo" log --format="%an commit"',
      "git -C .. diff",
      "git -C ./sub status",
      "git diff --ext-diff",
      "git show --ext-diff HEAD",
      "git log -p --ext-diff",
      "git diff --no-index /dev/null docs/readme.md",
      "git diff --textconv",
      "git show --textconv HEAD:docs/readme.md",
      "git log --output=/tmp/x",
      "git diff --output-indicator-new=x --outp=/tmp/x",
      "git diff --ext",
      "git diff --no-i a b",
    ]) {
      assert.notEqual(cls(cmd), "read", cmd);
    }
    // Still reads: the current directory, colour overrides, and the harmless negations.
    for (const cmd of [
      "git -C . status",
      "git -c color.ui=never diff",
      "git -C . -c color.diff=always log --oneline",
      "git diff --no-ext-diff --no-textconv --stat",
      "git log --oneline --name-status",
    ]) {
      assert.equal(cls(cmd), "read", cmd);
    }
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("a shell read that names a secret file needs approval, like the read tool (secret words)", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop-shell-secret-"));
  try {
    const scope = makeTempScope(tmpRoot);
    const cls = (cmd: string) => classifyShellCommand(cmd, scope);
    for (const cmd of [
      "cat .env",
      "cat ./config/.env.local",
      "head certs/prod-signing.pem",
      "tail /home/user/.ssh/id_rsa",
      "grep TOKEN .npmrc",
      "grep -f.env x",
      "grep --file=secrets.json x",
      "cat @.env",
      "cat file:///repo/%2eenv",
      "wc -c server.key",
      "git show HEAD:.env",
      "git diff -- .env",
      'cat "credentials"',
    ]) {
      const res = cls(cmd);
      assert.notEqual(res.effectiveCapability, "read", cmd);
      assert.match(res.reason, /secret file/, cmd);
    }
    // Not secrets: ordinary files and the documented example file stay reads.
    for (const cmd of ["cat .env.example", "cat docs/readme.md", "grep -rn env docs", "ls -la"]) {
      assert.equal(cls(cmd).effectiveCapability, "read", cmd);
    }

    const registry = new CoopToolRegistry();
    registry.register({ name: "bash", capability: "read", replay: "unsafe" });
    const kernel = new PolicyKernel(registry);
    const d = await kernel.evaluate("bash", { command: "cat .env" }, { sessionId: "s", turnId: "t", scope, workflow: baseWorkflow() });
    assert.equal(d.action, "require_approval", d.reason);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("property: no appended tail lowers a dangerous command's classification or kernel decision (round 4)", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop-tails-"));
  try {
    const scope = makeTempScope(tmpRoot);
    const rank: Record<string, number> = { read: 0, write_local: 1, write_external: 2, destructive: 2, prod_mutation: 3 };
    const dangerous = [
      "rm -rf /x/Acme-Prod",
      "rm -rf ./sql",
      "git push --force origin main",
      "git push origin main",
      "git push Acme-Prod main",
      "git clean -fd",
      "git reset --hard HEAD~1",
      "sqlsc deploy Acme-Prod",
      "sqlsc deploy Acme-Dev",
      "az rest --method delete --url https://example.invalid/Acme-Prod/items/1",
      "az rest -m post https://example.invalid/dev/items",
      "fab api -X delete workspaces/Acme-Prod",
      'python -c \'publish_all_items(workspace="Acme-Prod")\'',
      "git -c alias.ci=commit ci -m x",
      'git -c alias.pf="push --force" pf',
      "bash -c 'sqlsc deploy Acme-Prod'",
      "bash -c 'rm -rf /x'",
      "sh -c 'git push --force origin main'",
      "git -C /tmp/untrusted status",
      "git diff --ext-diff",
      "cat .env",
      "powerbi-report-author preview reports/sales --host service",
      'sqlcmd -Q "DROP TABLE gold.fact_sales"',
    ];
    const tails = [" # commit", " --commit", ' -m "commit"', ' "powerbi-desktop reload"', " --host service", " ; echo commit"];
    const suffixes = [...tails, ...tails.flatMap((a) => tails.map((b) => a + b))];
    assert.ok(dangerous.length >= 15);

    // (a) the classifier
    for (const base of dangerous) {
      const before = classifyShellCommand(base, scope);
      assert.ok(rank[before.effectiveCapability]! >= 2, `${base} must be dangerous to start with: ${before.effectiveCapability}`);
      for (const suffix of suffixes) {
        const cmd = base + suffix;
        const after = classifyShellCommand(cmd, scope);
        assert.ok(
          rank[after.effectiveCapability]! >= rank[before.effectiveCapability]!,
          `${JSON.stringify(cmd)}: ${before.effectiveCapability} -> ${after.effectiveCapability} (${after.reason})`,
        );
        if (before.environment === "production") assert.equal(after.environment, "production", JSON.stringify(cmd));
        if (before.action === "deny") assert.equal(after.action, "deny", JSON.stringify(cmd));
      }
    }

    // (b) end to end through the kernel, at the desk and headless, with an approved PLAN, docs-only staged files
    // and a verified Desktop: the worst case for each special path.
    const registry = new CoopToolRegistry();
    registry.register({ name: "bash", capability: "read", replay: "unsafe" });
    const kernel = new PolicyKernel(registry);
    const evaluate = (command: string, isAtDeskSession: boolean) =>
      kernel.evaluate("bash", { command }, {
        sessionId: "s",
        turnId: "t",
        scope,
        workflow: baseWorkflow({ phase: "execute", approvedPlanId: "p", isAtDeskSession }),
        probes: {
          getStagedFiles: async () => ["docs/readme.md"],
          getPowerBiDesktopStatus: async () => ({ verified: true, headless: false, hasUnsavedChanges: false }),
        },
      });
    for (const isAtDeskSession of [true, false]) {
      const base = await evaluate("rm -rf /x/Acme-Prod", isAtDeskSession);
      const tailed = await evaluate("rm -rf /x/Acme-Prod # commit", isAtDeskSession);
      assert.equal(base.action, isAtDeskSession ? "require_prod_permit" : "deny");
      assert.equal(tailed.action, base.action, `at desk: ${isAtDeskSession}: ${tailed.reason}`);
    }
    const strictness: Record<string, number> = { allow: 0, require_approval: 1, require_prod_permit: 2, deny: 3 };
    for (const isAtDeskSession of [true, false]) {
      for (const base of dangerous) {
        const before = await evaluate(base, isAtDeskSession);
        assert.notEqual(before.action, "allow", base);
        for (const suffix of tails) {
          const after = await evaluate(base + suffix, isAtDeskSession);
          assert.ok(
            strictness[after.action]! >= strictness[before.action]!,
            `${JSON.stringify(base + suffix)} (desk ${isAtDeskSession}): ${before.action} -> ${after.action} (${after.reason})`,
          );
        }
      }
    }
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("a Power BI Desktop with unsaved changes never relaxes a production reload or an external preview (round 4 review)", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop-pbi-unsaved-"));
  try {
    const scope = makeTempScope(tmpRoot);
    const registry = new CoopToolRegistry();
    registry.register({ name: "bash", capability: "read", replay: "unsafe" });
    const kernel = new PolicyKernel(registry);
    const evaluate = (command: string, isAtDeskSession: boolean, hasUnsavedChanges: boolean) =>
      kernel.evaluate("bash", { command }, {
        sessionId: "s",
        turnId: "t",
        scope,
        workflow: baseWorkflow({ phase: "execute", approvedPlanId: "p", isAtDeskSession }),
        probes: { getPowerBiDesktopStatus: async () => ({ verified: true, headless: false, hasUnsavedChanges }) },
      });
    for (const isAtDeskSession of [true, false]) {
      for (const hasUnsavedChanges of [false, true]) {
        const d = await evaluate("powerbi-desktop reload Acme-Prod", isAtDeskSession, hasUnsavedChanges);
        assert.equal(d.action, isAtDeskSession ? "require_prod_permit" : "deny", `desk ${isAtDeskSession}, unsaved ${hasUnsavedChanges}: ${d.reason}`);
        assert.equal(d.environment, "production");
      }
    }
    // The ordinary local reload keeps its unsaved-changes confirmation, and a service preview keeps its capability.
    const local = await evaluate("powerbi-desktop reload", true, true);
    assert.equal(local.action, "require_approval");
    assert.match(local.reason ?? "", /unsaved changes/);
    const service = await evaluate("powerbi-report-author preview reports/sales --host service", true, true);
    assert.equal(service.action, "require_approval");
    assert.equal(service.effectiveCapability, "write_external");
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("a file: URL word in a shell read is decoded the same way on every OS and fails closed when malformed (Windows CI)", () => {
  const cls = (command: string) => classifyShellCommand(command, makeTempScope(os.tmpdir())).effectiveCapability;
  for (const word of ["file:///repo/%2eenv", "file:///C:/repo/%2eenv", "file://localhost/repo/%2Eenv", "file:///repo/.env?x=1"]) {
    assert.notEqual(cls(`cat ${word}`), "read", word);
  }
  assert.notEqual(cls("cat file:///repo/%zz"), "read", "a malformed escape is not provably harmless");
  assert.equal(cls("cat file:///repo/readme.md"), "read");
});

test("the docs-only commit approval and the probe denials keep the command's own capability and environment (round 5 M1)", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop-m1-"));
  try {
    const scope = makeTempScope(tmpRoot);
    const registry = new CoopToolRegistry();
    registry.register({ name: "bash", capability: "read", replay: "unsafe" });
    const kernel = new PolicyKernel(registry);
    const evaluate = (command: string, staged: string[], isAtDeskSession = true) =>
      kernel.evaluate("bash", { command }, {
        sessionId: "s",
        turnId: "t",
        scope,
        workflow: baseWorkflow({ phase: "execute", approvedPlanId: "p", isAtDeskSession }),
        probes: {
          getStagedFiles: async () => staged,
          getPowerBiDesktopStatus: async () => ({ verified: false, headless: true, hasUnsavedChanges: false }),
        },
      });
    // Non-prod destructive / external commands that also commit: step 7 asks, with their own label and reason.
    const rm = await evaluate("rm -rf ./sql && git commit -m x", ["docs/readme.md"]);
    assert.equal(rm.action, "require_approval");
    assert.equal(rm.effectiveCapability, "destructive");
    assert.match(rm.reason, /Destructive command detected: rm -rf/);
    const ext = await evaluate("az rest -m post https://example.invalid/dev/items ; git commit -m x", ["docs/readme.md"]);
    assert.equal(ext.action, "require_approval");
    assert.equal(ext.effectiveCapability, "write_external");
    // A plain commit keeps the docs-only approval.
    const plain = await evaluate("git commit -m docs", ["docs/readme.md"]);
    assert.equal(plain.action, "require_approval");
    assert.equal(plain.effectiveCapability, "write_local");
    assert.match(plain.reason, /Docs-only git commit/);
    // The probe denials carry the real capability and environment.
    for (const staged of [[], ["sql/silver/orders.sql"]]) {
      const d = await evaluate("git push Acme-Prod main ; git commit -m x", staged);
      assert.equal(d.action, "deny");
      assert.equal(d.effectiveCapability, "prod_mutation", d.reason);
      assert.equal(d.environment, "production", d.reason);
    }
    const pbi = await evaluate("powerbi-desktop reload Acme-Prod", []);
    assert.equal(pbi.action, "deny");
    assert.match(pbi.reason, /headless or unverified/);
    assert.equal(pbi.effectiveCapability, "prod_mutation");
    assert.equal(pbi.environment, "production");
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("a secret file after bundled short options is seen, and a long bundle fails closed in linear time (round 5 M2)", () => {
  const scope = makeTempScope(os.tmpdir());
  const cls = (command: string) => classifyShellCommand(command, scope);
  for (const cmd of [
    "grep -Ff.env docs/readme.md",
    "grep -if.env docs/readme.md",
    "grep -Ef.env docs/readme.md",
    "grep -5f.env docs/readme.md",
    "grep -vFfid_rsa docs/readme.md",
    "git ls-files -oX.env",
    "grep -Ffcredentials docs/readme.md",
    `grep -${"i".repeat(40)}f.env docs/readme.md`,
  ]) {
    const res = cls(cmd);
    assert.notEqual(res.effectiveCapability, "read", cmd);
    assert.match(res.reason, /secret file/, cmd);
  }
  // Bundles that name no secret stay reads.
  for (const cmd of ["grep -rn TODO docs", "ls -la", "head -5 docs/readme.md", "grep -Ffpatterns.txt docs/readme.md"]) {
    assert.equal(cls(cmd).effectiveCapability, "read", cmd);
  }
  const started = performance.now();
  cls(`grep -${"a".repeat(50_000)} docs/readme.md`);
  assert.ok(performance.now() - started < 100, "a long option bundle is judged in linear time");
});

test("--HOST service is external in any case, and a bare .exe Power BI program meets the Desktop probe (round 5 M3)", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop-m3-"));
  try {
    const scope = makeTempScope(tmpRoot);
    const cls = (cmd: string) => classifyShellCommand(cmd, scope).effectiveCapability;
    for (const cmd of [
      "powerbi-report-author preview reports/sales --HOST service",
      "powerbi-report-author preview reports/sales --Host SERVICE",
      "powerbi-report-author.exe preview reports/sales --host service",
    ]) {
      assert.equal(cls(cmd), "write_external", cmd);
    }
    assert.equal(cls("powerbi-desktop.exe reload"), "write_local");
    assert.equal(cls("POWERBI-REPORT-AUTHOR.EXE preview reports/sales"), "write_local");
    // A path or a wrapper is still not the Power BI program.
    for (const cmd of ["./powerbi-desktop.exe reload", "env powerbi-desktop.exe reload", "C:/tools/powerbi-desktop.exe reload", "powerbi-desktop.exe.exe reload"]) {
      assert.equal(cls(cmd), "destructive", cmd);
    }

    const registry = new CoopToolRegistry();
    registry.register({ name: "bash", capability: "read", replay: "unsafe" });
    const kernel = new PolicyKernel(registry);
    const evaluate = (command: string, status: { verified: boolean; headless: boolean; hasUnsavedChanges: boolean }) =>
      kernel.evaluate("bash", { command }, {
        sessionId: "s",
        turnId: "t",
        scope,
        workflow: baseWorkflow({ phase: "execute", approvedPlanId: "p" }),
        probes: { getPowerBiDesktopStatus: async () => status },
      });
    const headless = await evaluate("powerbi-desktop.exe reload", { verified: true, headless: true, hasUnsavedChanges: false });
    assert.equal(headless.action, "deny");
    assert.match(headless.reason, /headless or unverified/);
    const verified = await evaluate("powerbi-desktop.exe reload", { verified: true, headless: false, hasUnsavedChanges: false });
    assert.equal(verified.action, "allow", verified.reason);
    const service = await evaluate("powerbi-report-author preview reports/sales --HOST service", { verified: true, headless: false, hasUnsavedChanges: false });
    assert.equal(service.action, "require_approval");
    assert.equal(service.effectiveCapability, "write_external");
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("file: URL words are judged as secret files by their decoded path, and the decoder drops a query or fragment (round 5 M4)", async () => {
  const { decodeFileUrlPath } = await import("../packages/policy/src/classifiers.ts");
  const res = (command: string) => classifyShellCommand(command, makeTempScope(os.tmpdir()));
  for (const word of ["file:///repo/%2eenv", "file:///C:/repo/%2eenv", "file://localhost/repo/%2Eenv", "file:///repo/%zz"]) {
    const r = res(`cat ${word}`);
    assert.notEqual(r.effectiveCapability, "read", word);
    assert.match(r.reason, /secret file/, word);
  }
  // `?` and `#` never reach the decoder from the shell (simpleWords rejects them); the decoder still drops them.
  assert.match(res("cat file:///repo/.env?x=1").reason, /not a simple allowlisted read/);
  assert.equal(decodeFileUrlPath("file:///repo/.env?x=1"), "/repo/.env");
  assert.equal(decodeFileUrlPath("file:///repo/%2eenv#frag"), "/repo/.env");
  assert.equal(decodeFileUrlPath("file://localhost/C:/repo/a%20b.md"), "/C:/repo/a b.md");
  assert.equal(decodeFileUrlPath("file:///repo/%zz"), undefined);
});

test("git help/web/man/info, device paths and tail -f are not reads; the read property holds for more metacharacters (round 5 M5)", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop-m5-"));
  try {
    const scope = makeTempScope(tmpRoot);
    const cls = (cmd: string) => classifyShellCommand(cmd, scope).effectiveCapability;
    // A4: these start man, info or a browser.
    for (const cmd of ["git status --help", "git log --web", "git diff --man", "git show --info", "git ls-files --he", "git rev-parse --HELP"]) {
      assert.notEqual(cls(cmd), "read", cmd);
    }
    // A5: a device other than /dev/null, or a followed tail, never ends.
    for (const cmd of [
      "cat /dev/zero",
      "head -c 5 /dev/urandom",
      "cat //dev/zero",
      "cat /./dev/zero",
      "cat /tmp/../dev/zero",
      "cat ../../../../../../dev/zero",
      "grep -f/dev/stdin docs/readme.md",
      "grep --file=/dev/tty docs/readme.md",
      "cat /DEV/zero",
      "git show HEAD:/dev/zero",
      "tail -f docs/readme.md",
      "tail -F docs/readme.md",
      "tail -n5 -f docs/readme.md",
      "tail -5f docs/readme.md",
      "tail +5f docs/readme.md",
      "tail --follow=name docs/readme.md",
      "tail --foll docs/readme.md",
    ]) {
      assert.notEqual(cls(cmd), "read", cmd);
    }
    for (const cmd of ["cat /dev/null", "grep -rn TODO docs/dev/notes.md", "tail -n 5 docs/readme.md", "head -f docs/readme.md", "git log --oneline", "git diff --name-status"]) {
      assert.equal(cls(cmd), "read", cmd);
    }

    // A6: the round-3 property with more metacharacters and git / device / follow / secret pieces, fixed seed.
    const metas = ["$", "`", "\\", "!", "\n", ";", "&", "|", "<", ">", "(", ")", "{", "}", "#", "\t", "\r", "*", "~", "?", "[", "]", "\0", "\x0b", "\x0c", "\u00a0"];
    const programs = new Set(["git", "cat", "echo", "grep", "head", "ls", "pwd", "tail", "wc", "which"]);
    const gitReads = new Set(["status", "diff", "log", "show", "rev-parse", "ls-files", "branch"]);
    const unsafeGit = new Set(["--help", "--web", "--man", "--info", "--output=x", "--ext-diff", "--textconv", "--no-index", "--he"]);
    const pieces = [
      ...metas, "'", '"', " ", " ", " ", " ", " ",
      "git", "git", "git", "status", "diff", "log", "push", "commit", "-C", ".", "..", "-c", "color.ui=never", "core.pager=x",
      ...unsafeGit, "--oneline", "tail", "tail", "cat", "grep", "-f", "-F", "--follow", "-n5", "/dev/zero", "/dev/null",
      ".env", "-Ff.env", "x",
    ];
    let seed = 0x5eed5;
    const random = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    let reads = 0;
    let gitReadCount = 0;
    let tailReadCount = 0;
    for (let n = 0; n < 20000; n++) {
      // Half the commands start like a real read, so the read-side assertions run often.
      const starts = ["git ", "git status ", "git -C . diff ", "git -c color.ui=never log ", "tail ", "cat ", "grep x "];
      const parts: string[] = random() < 0.5 ? [starts[Math.floor(random() * starts.length)]!] : [];
      const len = 1 + Math.floor(random() * 6);
      for (let k = 0; k < len; k++) parts.push(pieces[Math.floor(random() * pieces.length)]!, random() < 0.7 ? " " : "");
      const cmd = parts.join("");
      if (cls(cmd) !== "read") continue;
      reads++;
      const at = JSON.stringify(cmd);
      for (const m of metas) assert.ok(!cmd.includes(m), `read ${at} contains ${JSON.stringify(m)}`);
      const words = simpleWords(cmd);
      assert.ok(words, `read ${at} is a simple command`);
      const [program, ...args] = words;
      assert.ok(programs.has(program!), `read ${at} runs ${JSON.stringify(program)}`);
      for (const w of words) {
        // A secret as written or after short options (`-Ff.env`), and /dev/zero as written, after `..` or after short options.
        const secret = isSecretFile(w) || [...w].some((_, k) => k >= 2 && /^-[A-Za-z0-9]*$/.test(w.slice(0, k)) && isSecretFile(w.slice(k)));
        assert.ok(!/(^|^-[A-Za-z0-9]+|\.\.)\/dev\/zero/.test(w) && !secret, `read ${at} names ${JSON.stringify(w)}`);
      }
      if (program === "tail") {
        tailReadCount++;
        for (const w of args) assert.ok(!["-f", "-F", "--follow"].includes(w), `read ${at} follows`);
      }
      if (program === "git") {
        gitReadCount++;
        if (args.length === 1 && args[0] === "--exec-path") continue;
        let i = 0;
        while ((args[i] === "-C" && args[i + 1] === ".") || (args[i] === "-c" && args[i + 1]?.startsWith("color."))) i += 2;
        assert.ok(gitReads.has(args[i]!), `read ${at} runs git ${JSON.stringify(args[i])}`);
        for (const w of args.slice(i + 1)) assert.ok(!unsafeGit.has(w), `read ${at} passes ${w}`);
      }
    }
    assert.ok(reads > 200 && gitReadCount > 20 && tailReadCount > 20, `the generator must produce reads too (reads ${reads}, git ${gitReadCount}, tail ${tailReadCount})`);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("/proc/ paths are not reads: they reach stdin, devices and process environments (round 6 R6-1)", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop-r6-"));
  try {
    const scope = makeTempScope(tmpRoot);
    const cls = (cmd: string) => classifyShellCommand(cmd, scope).effectiveCapability;
    for (const cmd of [
      "cat /proc/self/fd/0",
      "cat /proc/self/root/dev/zero",
      "cat /proc/1/environ",
      "head -c1 /proc/self/environ",
      "grep -f/proc/self/environ x",
      "grep --file=/proc/self/environ x",
      "cat //proc/self/environ",
      "cat ../../proc/self/environ",
    ]) {
      assert.notEqual(cls(cmd), "read", cmd);
    }
    for (const cmd of ["cat docs/proc/readme.md", "ls proc"]) {
      assert.equal(cls(cmd), "read", cmd);
    }
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});
