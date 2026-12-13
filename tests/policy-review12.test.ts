// Round 12: a recursive grep is a read only over named subfolders or files inside the repository
// (Neon whole-slice finding 4, policy C), and the read CLI wrappers refuse a network path before
// their subprocess starts (Neon fix11 review, minor 1).
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

import { resolveScope } from "../packages/config/src/index.ts";
import { CoopToolRegistry, PolicyKernel, classifyShellCommand } from "../packages/policy/src/index.ts";
import type { ExecutionEnv, WorkflowState } from "../packages/policy/src/types.ts";
import { registerAllCoopCliTools } from "../packages/tools-coop/src/index.ts";

// A repository root that need not exist: the classifier judges text only. `path.resolve` gives it the
// host's spelling (a drive on Windows), and the absolute operands below spell it with `/`, which the
// shell classifier accepts as a plain word on every OS.
const REPO = path.resolve("/srv/acme-repo-r12");
const slashed = (p: string): string => p.split(path.sep).join("/");

function makeScope(repoRoot = REPO) {
  return resolveScope({
    repoRoot,
    clientBaseDir: path.resolve("/srv/coop-clients-r12"),
    project: { schema_version: 1, client_id: "acme", repositories: [{ name: "warehouse", path: "./sql", role: "tsql" }] },
  });
}

const workflow: WorkflowState = { phase: "discover", lineageCheckedTargets: [], activeProdPermits: [], isAtDeskSession: true };

// ---------------------------------------------------------------------------------------------
// Finding 4, policy C: recursive grep
// ---------------------------------------------------------------------------------------------

/** Every recursive spelling, as a function of its operands (a string of words, possibly empty). */
const RECURSIVE_SPELLINGS: Array<(ops: string) => string> = [
  (o) => `grep -r = ${o}`,
  (o) => `grep -R KEY ${o}`,
  (o) => `grep --recursive = ${o}`,
  (o) => `grep --dereference-recursive = ${o}`,
  (o) => `grep --rec = ${o}`, // grep accepts an unambiguous abbreviation
  (o) => `grep -d recurse = ${o}`,
  (o) => `grep -drecurse = ${o}`,
  (o) => `grep -d rec = ${o}`,
  (o) => `grep --directories=recurse = ${o}`,
  (o) => `grep --directories recurse = ${o}`,
  (o) => `grep --dir=recurse = ${o}`,
  (o) => `grep -rn = ${o}`,
  (o) => `grep -nr = ${o}`,
  (o) => `grep -Hrn = ${o}`,
  (o) => `grep -inr KEY ${o}`,
  (o) => `grep = -r ${o}`, // after the pattern
  (o) => `grep = ${o} -r`, // after the operands
  (o) => `grep -r --include=notes.md = ${o}`,
  (o) => `grep -r --exclude=notes.md = ${o}`,
  (o) => `grep --exclude-dir=build -r = ${o}`,
  (o) => `grep -r --include notes.md = ${o}`,
  (o) => `grep -r -e = ${o}`, // pattern given by -e: every remaining word is an operand
  (o) => `grep -rie KEY ${o}`,
  (o) => `grep -r --regexp=KEY ${o}`,
  (o) => `grep -r -m 5 KEY ${o}`,
  (o) => `grep -r --context=3 KEY ${o}`,
  (o) => `grep -r -- = ${o}`,
];

test("recursive grep is a read only when every operand is a named subfolder or file inside the repository (finding 4, policy C)", () => {
  const scope = makeScope();
  const cls = (cmd: string) => classifyShellCommand(cmd, scope);

  // Named subfolders and files inside the repository stay reads, for every spelling.
  const reads = ["docs", "sql/views", "docs sql/views", "./docs", "docs/", "docs/./api", "notes.md", slashed(path.join(REPO, "docs")), slashed(path.join(REPO, "sql", "views"))];
  for (const spell of RECURSIVE_SPELLINGS) {
    for (const ops of reads) {
      const cmd = spell(ops);
      assert.equal(cls(cmd).effectiveCapability, "read", `${cmd}: ${cls(cmd).reason}`);
    }
  }

  // Everything else that recurses needs a person, who is shown the command as written.
  const outside = slashed(path.resolve("/srv/other-r12"));
  const approvals = [
    ".", // the repository root
    "./",
    "", // no operand: grep -r searches the current directory, the repository root
    "''", // an empty operand
    "-", // stdin, not a path
    "..",
    "../acme-repo-r12/docs",
    "~",
    "~/docs",
    slashed(REPO), // the root, spelled absolute
    slashed(REPO) + "/",
    outside,
    "/",
    slashed(path.resolve("/etc")),
    "*",
    ".*",
    "d?cs",
    "[d]ocs",
    "docs/*",
    ".env", // secret files and directories, by the existing secret-file rules
    ".env.d",
    "config/.env",
    "config/.env.local",
    "keys/server.key",
    "keys/id_rsa",
    "credentials",
    "secrets.d/x",
    ".coop", // private areas
    ".coop/sessions",
    ".git",
    "sub/.GIT/config",
    "docs/..", // lexical traversal back to the root
    "docs/../.env",
    "docs/../..",
    "docs/../sql", // `..` is never resolved by text: on POSIX `link/..` follows the link first
    "docs .", // one bad operand is enough
    ". docs",
    "docs ..",
    "docs:stream",
    "C:docs",
    "//evilhost/share",
  ];
  for (const spell of RECURSIVE_SPELLINGS) {
    for (const ops of approvals) {
      const cmd = spell(ops);
      const res = cls(cmd);
      assert.notEqual(res.effectiveCapability, "read", `${cmd}: ${res.reason}`);
      assert.ok(res.reason.includes(cmd), `the person sees the raw command: ${res.reason}`);
    }
  }

  // GNU grep takes `--context 3` as a value and BSD grep does not, and BSD grep has long options GNU
  // grep lacks (`--include-dir x`): which word is the pattern, and whether an operand is left, is unsure.
  for (const cmd of ["grep -r --context 3 KEY", "grep -r --context 3 KEY docs", "grep -r --include-dir x KEY", "grep -r --include-dir x KEY docs", "grep -r --foo KEY docs", "grep --re KEY docs"]) {
    assert.notEqual(cls(cmd).effectiveCapability, "read", `${cmd}: ${cls(cmd).reason}`);
  }
});

test("the Neon scenario `grep -r = .` and its variants wait for a person, through the kernel (finding 4)", async () => {
  const scope = makeScope();
  const registry = new CoopToolRegistry();
  registry.register({ name: "bash", capability: "read", replay: "unsafe" });
  const kernel = new PolicyKernel(registry);
  const evaluate = (command: string) => kernel.evaluate("bash", { command }, { sessionId: "s", turnId: "t", scope, workflow });

  for (const command of ["grep -r = .", "grep -r =", "grep -R KEY", "grep -rn = ..", "grep -r = docs/..", "grep -r = docs/../.env", "grep --directories=recurse = .", "grep = -r ."]) {
    const d = await evaluate(command);
    assert.equal(d.action, "require_approval", `${command}: ${d.reason}`);
    assert.ok(d.reason.includes(command), d.reason);
  }
  for (const command of ["grep -r = docs", "grep -rn = sql/views", 'grep -rn "TODO list" docs']) {
    assert.equal((await evaluate(command)).action, "allow", command);
  }
});

test("grep that does not recurse is classified exactly as before (finding 4, policy C)", () => {
  const scope = makeScope();
  const cls = (cmd: string) => classifyShellCommand(cmd, scope).effectiveCapability;
  // Not recursive: plain greps, `-d read` / `-d skip`, and `-r` as a value or after `--` (a pattern).
  for (const cmd of [
    "grep KEY notes.txt",
    "grep = .",
    "grep KEY",
    "grep -n KEY docs",
    "grep -n KEY docs/..",
    "grep -d read KEY .",
    "grep -d skip KEY .",
    "grep --directories=skip KEY .",
    "grep -e -r KEY docs",
    "grep -- -r .",
    "grep --include=x.md KEY .",
    "grep -m 3 KEY docs",
  ]) {
    assert.equal(cls(cmd), "read", cmd);
  }
  // Literal secret names are still not reads, recursive or not; and `-m 3 -r .` recurses (`.` is its pattern).
  for (const cmd of ["grep KEY .env", "grep -r KEY .env", "cat .env", "grep -f.env x docs", "grep -m 3 -r ."]) {
    assert.notEqual(cls(cmd), "read", cmd);
  }
});

test("an absolute operand is judged against the repository root; no root known means approval (finding 4)", () => {
  const scope = makeScope();
  assert.equal(classifyShellCommand(`grep -r = ${slashed(path.join(REPO, "docs"))}`, scope).effectiveCapability, "read");
  // A sibling whose name merely starts with the root's is outside.
  assert.notEqual(classifyShellCommand(`grep -r = ${slashed(REPO)}-old/docs`, scope).effectiveCapability, "read");
  const rootless = { ...scope, allowedWriteRoots: [] };
  assert.notEqual(classifyShellCommand(`grep -r = ${slashed(path.join(REPO, "docs"))}`, rootless).effectiveCapability, "read");
  // A relative named subfolder needs no root.
  assert.equal(classifyShellCommand("grep -r = docs", rootless).effectiveCapability, "read");
});

test("a recursive grep operand component of only dots and spaces needs a person: Win32 reads it as `.` or `..` (#10 item 1)", () => {
  const scope = makeScope();
  const cls = (cmd: string) => classifyShellCommand(cmd, scope);
  // Win32 path canonicalisation strips trailing dots and spaces, so a native Win32 grep would search the
  // root or its parent for each of these.
  for (const ops of ["'. '", "'.. '", "'docs/.. '", "' '", "...", "'... '", "'.. .'", "'docs/. '", "'docs/ /api'", "docs '. '"]) {
    for (const spell of RECURSIVE_SPELLINGS) {
      const cmd = spell(ops);
      const res = cls(cmd);
      assert.notEqual(res.effectiveCapability, "read", `${cmd}: ${res.reason}`);
      assert.ok(res.reason.includes(cmd), `the person sees the raw command: ${res.reason}`);
    }
  }
  // A name that only ends in a dot or a space is still a named subfolder.
  for (const cmd of ["grep -r = 'docs. '", "grep -r = .github", "grep -r = docs/.well-known"]) {
    assert.equal(cls(cmd).effectiveCapability, "read", `${cmd}: ${cls(cmd).reason}`);
  }
});

test("a value-taking grep option after a positional word needs a person: a non-permuting grep takes its value as an operand (#10 item 2)", () => {
  const scope = makeScope();
  const cls = (cmd: string) => classifyShellCommand(cmd, scope);
  // BusyBox, OpenBSD and POSIXLY_CORRECT grep stop reading options at the first operand, so `.` below
  // is searched there, while a permuting grep takes it as the option's value.
  for (const cmd of [
    "grep -r = docs --include .",
    "grep -r = docs --exclude-dir .",
    "grep -r = docs -m .",
    "grep -r = docs -e .",
    "grep -r = docs -A .",
    "grep -r -e KEY docs -f .",
    "grep = -r docs --include .",
    "grep = docs -r --include .",
    "grep -r KEY --include notes.md docs",
  ]) {
    const res = cls(cmd);
    assert.notEqual(res.effectiveCapability, "read", `${cmd}: ${res.reason}`);
    assert.ok(res.reason.includes(cmd), `the person sees the raw command: ${res.reason}`);
  }
  // A value in the same word consumes nothing, and options before the first positional word are unchanged.
  for (const cmd of [
    "grep -r = docs --include=notes.md",
    "grep -r = docs -m5",
    "grep -r --include notes.md = docs",
    "grep -r -m 5 KEY docs",
    "grep -r = docs -n",
  ]) {
    assert.equal(cls(cmd).effectiveCapability, "read", `${cmd}: ${cls(cmd).reason}`);
  }
});

// ---------------------------------------------------------------------------------------------
// Neon fix11 minor 1: read CLI wrappers refuse a network path before the subprocess starts
// ---------------------------------------------------------------------------------------------

/** Windows spellings that are not plain local paths; tested as strings on every OS. */
const NETWORK_SPELLINGS = [
  "\\\\evilhost\\share\\m.bim",
  "//evilhost/share/m.bim",
  "/\\evilhost\\share\\m.bim",
  "\\\\?\\UNC\\evilhost\\share\\m.bim",
  "\\\\.\\pipe\\evil",
  "file://evilhost/share/m.bim",
  "C:evil\\m.bim",
];

/** Each auto-allowed read wrapper and its path-like arguments, with local values that run. */
const READ_WRAPPERS: Array<{ tool: string; base: Record<string, unknown>; keys: string[] }> = [
  { tool: "te_bpa_check", base: { modelPath: "pbi/model.bim", rulesPath: "pbi/rules.json" }, keys: ["modelPath", "rulesPath"] },
  { tool: "pbi_report_read", base: { subcommand: "validate", reportPath: "reports/sales.pbir" }, keys: ["reportPath"] },
  { tool: "data_doc", base: { subcommand: "lineage", target: "sql/silver/orders.sql" }, keys: ["target"] },
  { tool: "sqlsc_read", base: { subcommand: "diff", target: "sql/silver" }, keys: ["target"] },
  { tool: "lineage_impact", base: { object: "sql/silver/orders.sql", autoRefresh: false }, keys: ["object"] },
  { tool: "schema_compare", base: { source: "dev", target: "prod" }, keys: ["source", "target"] },
];

test("read CLI wrappers: a UNC or device path argument is refused before the CLI is launched (fix11 minor 1)", async () => {
  const scope = makeScope(path.resolve("/tmp/acme-repo-r12"));
  const registry = new CoopToolRegistry();
  const handlers = registerAllCoopCliTools(registry, { tabularEditor: { executablePath: "te" } });
  // A non-forwarding spy for the subprocess: it records each launch and runs nothing.
  const launched: string[] = [];
  const env: ExecutionEnv = {
    readFile: async () => {
      throw new Error("ENOENT");
    },
    writeFile: async () => {},
    exec: async (command) => {
      launched.push(command);
      return { exitCode: 0, stdout: "{}", stderr: "" };
    },
  };
  const ctx = { scope, env, cwd: scope.allowedWriteRoots[0]! };

  for (const { tool, base, keys } of READ_WRAPPERS) {
    assert.equal(registry.get(tool)?.capability, "read", `${tool} is auto-allowed`);
    // Control: local values reach the CLI.
    launched.length = 0;
    await handlers.get(tool)!.execute(base, ctx);
    assert.ok(launched.length > 0, `${tool}: the spy sees a launch`);

    for (const key of keys) {
      for (const spelled of NETWORK_SPELLINGS) {
        launched.length = 0;
        await assert.rejects(handlers.get(tool)!.execute({ ...base, [key]: spelled }, ctx), (error: unknown) => {
          assert.match(String(error), new RegExp(`${key} .*must be a local path`), `${tool} ${key} ${spelled}`);
          return true;
        });
        assert.deepEqual(launched, [], `${tool} ${key} ${JSON.stringify(spelled)}: the CLI was never launched`);
      }
    }
  }
});
