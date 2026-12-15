/**
 * The verify step: deterministic checks run on every staged change set before its review card is
 * shown, and the card carries what they found. Fixtures use standard D365 table names only.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";

import { buildCatalog, loadProjectConfig, parseJoinArticle, resolveScope, saveCatalog, type Catalog } from "../packages/config/src/index.ts";
import { changeSetHash, makeHop, type ChangeSet } from "../packages/runtime/src/change-set.ts";
import {
  MAX_CHECK_FINDINGS,
  sqlCatalogVerifier,
  tabularEditorBpaVerifier,
  verifyChangeSet,
  type ChangeSetVerifier,
} from "../packages/runtime/src/verify.ts";
import { previewChangeSet } from "../packages/daemon/src/change-set-preview.ts";
import { checkRows } from "../apps/desktop/src/renderer/change-set-card.ts";
import { call, cleanup, createSession, makeFixture, openStream, opsOf, startDaemon, waitFor, type Daemon } from "./daemon-helpers.ts";

const enc = (text: string) => new TextEncoder().encode(text);

function setOf(files: Record<string, string>, root = "/repo"): ChangeSet {
  const hops = Object.entries(files).map(([rel, text]) => makeHop(path.join(root, rel), rel, false, "create", undefined, enc(text)));
  return { hops, hash: changeSetHash(hops) };
}

function catalog(): Catalog {
  const rows = [
    "TABLE_SCHEMA,TABLE_NAME,COLUMN_NAME,DATA_TYPE,IS_NULLABLE,CHARACTER_MAXIMUM_LENGTH,NUMERIC_PRECISION,NUMERIC_SCALE",
    ...["invoiceid", "invoicedate", "salesid", "numbersequencegroup", "dataareaid"].map((c) => `dbo,custinvoicetrans,${c},nvarchar,NO,20,,`),
    ...["invoiceid", "invoicedate", "salesid", "numbersequencegroup", "dataareaid", "invoiceamountmst"].map((c) => `dbo,custinvoicejour,${c},nvarchar,NO,20,,`),
  ].join("\n");
  return buildCatalog({ columns: rows }, { capturedAt: "2026-01-01T00:00:00.000Z" });
}

const JOINS = parseJoinArticle(
  "source_d365_fo_joins",
  "| From | To |\n|---|---|\n| `custinvoicetrans` (`salesid`, `invoiceid`, `invoicedate`, `numbersequencegroup`) | `custinvoicejour`, same four columns |\n",
);

const BAD_SQL = "SELECT j.invoiceamount\nFROM dbo.custinvoicetrans t\nJOIN dbo.custinvoicejour j ON j.invoiceid = t.invoiceid AND j.dataareaid = t.dataareaid\n";

test("verify: each check runs on the files it applies to; a throw or a timeout is an error check, not a failed turn", async () => {
  const set = setOf({ "a.sql": "select 1", "b.tmdl": "table x", "c.md": "# notes" });
  const seen: string[] = [];
  const verifiers: ChangeSetVerifier[] = [
    { id: "sql", label: "SQL", applies: (h) => h.path.endsWith(".sql"), run: async (hops) => (seen.push(...hops.map((h) => h.display)), { summary: "ok", findings: [] }) },
    { id: "none", label: "None", applies: () => false, run: async () => ({ summary: "never", findings: [] }) },
    { id: "boom", label: "Boom", applies: () => true, run: async () => { throw new Error("no analyzer"); } },
    { id: "slow", label: "Slow", applies: () => true, run: () => new Promise(() => undefined) },
    {
      id: "many", label: "Many", applies: () => true,
      run: async () => ({ summary: "lots", findings: Array.from({ length: MAX_CHECK_FINDINGS + 5 }, (_, i) => ({ path: "a.sql", line: i, severity: "warning" as const, message: "w" })) }),
    },
  ];
  const r = await verifyChangeSet(set, verifiers, { timeoutMs: 50 });
  assert.equal(r.hash, set.hash);
  assert.deepEqual(seen, ["a.sql"]);
  assert.deepEqual(r.checks.map((c) => [c.id, c.status]), [["sql", "pass"], ["boom", "error"], ["slow", "error"], ["many", "warn"]], "a check that applies to nothing is left out");
  assert.match(r.checks[1]!.summary, /could not run: no analyzer/);
  assert.match(r.checks[2]!.summary, /did not finish/);
  assert.equal(r.checks[3]!.findings.length, MAX_CHECK_FINDINGS);
  assert.equal(r.checks[3]!.omittedFindings, 5);
});

test("verify: the SQL check finds a wrong column and a cut-short key in a staged file; with nothing to check against it is skipped", async () => {
  const set = setOf({ "gold/invoices.sql": BAD_SQL, "notes.md": "x" });
  const [check] = (await verifyChangeSet(set, [sqlCatalogVerifier({ catalog: catalog(), joins: JOINS })])).checks;
  assert.equal(check!.status, "fail");
  assert.deepEqual(check!.findings.map((f) => [f.path, f.line, f.severity, f.message.split(":")[0]]), [
    ["gold/invoices.sql", 1, "error", "unknown column"],
    ["gold/invoices.sql", 3, "error", "incomplete join"],
  ]);
  assert.match(check!.findings[0]!.message, /did you mean invoiceamountmst/);
  assert.match(check!.findings[1]!.message, /missing custinvoicetrans.salesid = custinvoicejour.salesid/);
  assert.match(check!.summary, /^1 file: 2 errors, 0 warnings; 2 tables, \d+ columns and 1 join checked\.$/);

  const namesOnly = (await verifyChangeSet(set, [sqlCatalogVerifier({ catalog: catalog() })])).checks[0]!;
  assert.match(namesOnly.summary, /no join map, so joins were not checked/);
  const nothing = (await verifyChangeSet(set, [sqlCatalogVerifier({ catalogProblem: "bad JSON" })])).checks[0]!;
  assert.equal(nothing.status, "error");
  assert.match(nothing.summary, /could not be read \(bad JSON\)/);
});

test("verify: the analyzer sees the staged model in a scratch copy; the repository is never written", async () => {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "coop-bpa-repo-")));
  try {
    const model = path.join(repo, "Sales.SemanticModel");
    await fs.mkdir(path.join(model, "definition", "tables"), { recursive: true });
    await fs.writeFile(path.join(model, "definition.pbism"), "{}");
    await fs.writeFile(path.join(model, "definition", "model.tmdl"), "model Model\n");
    const table = path.join(model, "definition", "tables", "Sales.tmdl");
    await fs.writeFile(table, "table Sales\n");
    const after = "table Sales\n\tmeasure Total = SUM(Sales[Amount])\n";
    const hop = makeHop(table, "Sales.SemanticModel/definition/tables/Sales.tmdl", false, "edit", enc("table Sales\n"), enc(after));
    const loose = makeHop(path.join(repo, "loose.tmdl"), "loose.tmdl", false, "create", undefined, enc("table X\n"));
    const set = { hops: [hop, loose], hash: changeSetHash([hop, loose]) };
    let scratch = "";
    const calls: string[][] = [];
    const verifier = tabularEditorBpaVerifier({
      executablePath: "te",
      repoRoot: repo,
      run: async (bin, args, cwd) => {
        calls.push([bin, ...args]);
        scratch = cwd;
        assert.equal(await fs.readFile(path.join(args[0]!, "tables", "Sales.tmdl"), "utf8"), after, "the staged text is laid over the copy");
        assert.equal(await fs.readFile(path.join(args[0]!, "model.tmdl"), "utf8"), "model Model\n", "the rest of the model is copied");
        return { stdout: JSON.stringify({ findings: [{ rule: "Use DIVIDE", severity: "Warning", object: "Sales[Total]", message: "Avoid /" }, { rule: "Format string", severity: "Error", object: "Sales[Total]", message: "Missing" }] }) };
      },
    });
    const [check] = (await verifyChangeSet(set, [verifier])).checks;
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]!.slice(2), ["-A", "--json"]);
    assert.ok(calls[0]![1]!.endsWith(path.join("Sales.SemanticModel", "definition")));
    assert.equal(check!.status, "fail");
    assert.deepEqual(check!.findings.map((f) => [f.path, f.severity]), [["loose.tmdl", "info"], ["Sales.SemanticModel", "warning"], ["Sales.SemanticModel", "error"]]);
    assert.equal(check!.summary, "1 model analyzed: 1 error, 1 warning.");
    assert.equal(await fs.readFile(table, "utf8"), "table Sales\n", "the repository file is unchanged");
    await assert.rejects(fs.access(scratch), "the scratch copy is removed");
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test("review card: checks travel as wire text with the preview; another set's checks are dropped; the desktop card lists them", async () => {
  const set = setOf({ "gold/invoices.sql": BAD_SQL });
  const checks = await verifyChangeSet(set, [sqlCatalogVerifier({ catalog: catalog(), joins: JOINS })]);
  checks.checks[0]!.findings[0]!.message += "‮";
  const preview = previewChangeSet(set, checks);
  assert.equal(preview.checks?.[0]?.status, "fail");
  assert.match(preview.checks![0]!.findings[0]!.message.text, /<U\+202E>$/, "hidden characters are written out");
  assert.equal(previewChangeSet(set, { ...checks, hash: "other" }).checks, undefined);
  assert.equal(previewChangeSet(set).checks, undefined);

  const rows = checkRows(preview);
  assert.equal(rows[0]!.heading, "SQL names and joins: failed");
  assert.deepEqual(rows[0]!.findings.map((f) => f.where), ["gold/invoices.sql:1", "gold/invoices.sql:3"]);
});

test("daemon: the review card for a staged change set carries the checks, run before the card is shown; the SQL check is built in", async () => {
  const fx = await makeFixture("coop-verify-daemon-");
  let d: Daemon | undefined;
  try {
    const scope = resolveScope({ repoRoot: fx.repoRoot, clientBaseDir: fx.clientBaseDir, project: await loadProjectConfig(fx.repoRoot) });
    await saveCatalog(scope.paths.clientDir, catalog());
    const docsCheck: ChangeSetVerifier = {
      id: "docs_style",
      label: "Docs style",
      applies: (hop) => hop.path.endsWith(".md"),
      run: async (hops) => ({ summary: `${hops.length} file read`, findings: [{ path: hops[0]!.display, line: 1, severity: "warning", message: "headings are sentence case" }] }),
    };
    d = await startDaemon(fx, { hub: { stageFileEdits: true, verifiers: () => [docsCheck] } });
    await createSession(d, fx, "s_verify");
    const stream = await openStream(d, "s_verify");
    fx.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("write", { path: "docs/notes.md", content: "# Invoice Notes\n" }), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("Staged.")),
    ]);
    assert.equal((await call(d, "POST", "/v1/sessions/s_verify/turns", { requestId: "t1", text: "Write the notes" })).status, 200);
    const approval = await waitFor("approval", () => opsOf(stream, "approval_requested")[0]?.approval);
    assert.deepEqual(approval.changeSet?.checks?.map((c) => [c.id, c.status, c.findings[0]?.message.text]), [["docs_style", "warn", "headings are sentence case"]]);
    assert.equal(d.hub.getSnapshot("s_verify")?.pendingApprovals[0]?.changeSet?.checks?.[0]?.id, "docs_style", "a reconnect sees the same checks");

    // The built-in check is the session's own, reading the catalog the session opened with.
    const coop = (d.hub as any).sessions.get("s_verify").coop;
    const sqlSet = setOf({ "gold/invoices.sql": BAD_SQL }, fx.repoRoot);
    const checks = await coop.verifyChangeSet(sqlSet);
    const sql = checks.checks.find((c: any) => c.id === "sql_catalog");
    assert.equal(sql?.status, "fail");
    assert.match(sql.findings[0].message, /unknown column: dbo.custinvoicejour.invoiceamount/);
    assert.match(sql.summary, /no join map, so joins were not checked/, "nothing is synced here, so only the catalog half runs");
  } finally {
    await cleanup(d, fx);
  }
});

test("verify S-8: damaged catalog reports its error even when a join map is available", async () => {
  const set = setOf({ "view.sql": "SELECT j.bogus FROM dbo.custinvoicejour j" });
  const check = (await verifyChangeSet(set, [sqlCatalogVerifier({ catalogProblem: "bad JSON", joins: JOINS })])).checks[0]!;
  assert.equal(check.status, "error");
  assert.match(check.summary, /bad JSON/);
});

test("verify S-8: catalog-only or join-map-only coverage names the half that could not run", async () => {
  const names = BAD_SQL.replace("j.invoiceamount", "j.invoiceamountmst");
  const completeJoin = names.trimEnd() + " AND j.salesid=t.salesid AND j.invoicedate=t.invoicedate AND j.numbersequencegroup=t.numbersequencegroup";
  const namesOnly = (await verifyChangeSet(setOf({ "view.sql": names }), [sqlCatalogVerifier({ catalog: catalog() })])).checks[0]!;
  assert.equal(namesOnly.status, "warn");
  assert.match(namesOnly.summary, /joins were not checked/);
  const joinsOnly = (await verifyChangeSet(setOf({ "view.sql": completeJoin }), [sqlCatalogVerifier({ joins: JOINS })])).checks[0]!;
  assert.equal(joinsOnly.status, "warn");
  assert.match(joinsOnly.summary, /names were not checked/);
});

test("verify S-8: dynamic SQL is unchecked and empty static SQL checks are skipped", async () => {
  const verifier = sqlCatalogVerifier({ catalog: catalog(), joins: JOINS });
  const dynamic = (await verifyChangeSet(setOf({ "view.sql": "EXEC(N'SELECT c.bogus FROM dbo.custinvoicejour c')" }), [verifier])).checks[0]!;
  assert.equal(dynamic.status, "warn");
  assert.match(dynamic.summary, /dynamic SQL.*unchecked/i);
  const empty = (await verifyChangeSet(setOf({ "view.sql": "SELECT 1" }), [verifier])).checks[0]!;
  assert.equal(empty.status, "skipped");
});

test("verify S-8: no model found is skipped", async () => {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "coop-bpa-loose-")));
  try {
    const verifier = tabularEditorBpaVerifier({ executablePath: "te", repoRoot: repo, run: async () => assert.fail("loose TMDL has no model") });
    const result = await verifyChangeSet(setOf({ "loose.tmdl": "table X" }, repo), [verifier]);
    assert.equal(result.checks[0]?.status, "skipped");
    assert.match(result.checks[0]!.summary, /0 models analyzed/);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test("BPA S-12: a model in a directory sharing the repository prefix is outside the jail", async () => {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "coop-bpa-sibling-")));
  try {
    const repo = path.join(base, "repo");
    const sibling = path.join(base, "repo-sibling");
    await fs.mkdir(repo);
    await fs.mkdir(path.join(sibling, "sub"), { recursive: true });
    await fs.writeFile(path.join(sibling, "definition.pbism"), "{}");
    let calls = 0;
    const bpa = tabularEditorBpaVerifier({
      executablePath: "te", repoRoot: repo,
      run: async () => { calls++; return { stdout: "{}" }; },
    });
    const check = (await verifyChangeSet(setOf({ "sub/x.tmdl": "table X" }, sibling), [bpa])).checks[0]!;
    assert.equal(calls, 0);
    assert.equal(check.status, "skipped");
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test("BPA S-12: a root BIM is analyzed alone, with no repository files copied alongside it", async () => {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "coop-bpa-bim-")));
  try {
    await fs.mkdir(path.join(repo, ".git"));
    await fs.writeFile(path.join(repo, ".git", "config"), "# fake");
    await fs.writeFile(path.join(repo, ".env"), "FAKE=placeholder");
    await fs.writeFile(path.join(repo, "model.bim"), "{}");
    await fs.writeFile(path.join(repo, "notes.txt"), "unrelated");
    const bpa = tabularEditorBpaVerifier({
      executablePath: "te", repoRoot: repo,
      run: async (_bin, [model], cwd) => {
        assert.deepEqual(await fs.readdir(cwd, { recursive: true }).then((names) => names.sort()), ["model.bim"]);
        assert.equal(await fs.readFile(model!, "utf8"), '{"staged":true}');
        return { stdout: "{}" };
      },
    });
    const check = (await verifyChangeSet(setOf({ "model.bim": '{"staged":true}' }, repo), [bpa])).checks[0]!;
    assert.equal(check.status, "pass", check.summary);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test("BPA S-12: a folder model skips reserved directories and secret filenames", async () => {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "coop-bpa-tree-")));
  try {
    const model = path.join(repo, "Demo.SemanticModel");
    for (const name of [".git", ".coop", "node_modules"]) {
      await fs.mkdir(path.join(model, name), { recursive: true });
      await fs.writeFile(path.join(model, name, "fake.txt"), "placeholder");
    }
    await fs.writeFile(path.join(model, ".env"), "FAKE=placeholder");
    const bpa = tabularEditorBpaVerifier({
      executablePath: "te", repoRoot: repo,
      run: async (_bin, [model]) => {
        assert.deepEqual(await fs.readdir(model!), ["table.tmdl"]);
        return { stdout: "{}" };
      },
    });
    const check = (await verifyChangeSet(setOf({ "Demo.SemanticModel/table.tmdl": "table X" }, repo), [bpa])).checks[0]!;
    assert.equal(check.status, "pass", check.summary);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test("BPA S-12: a deeply nested model exceeds the directory depth limit", async () => {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "coop-bpa-depth-")));
  try {
    await fs.mkdir(path.join(repo, "Demo.SemanticModel", ...Array<string>(33).fill("a")), { recursive: true });
    const bpa = tabularEditorBpaVerifier({
      executablePath: "te", repoRoot: repo,
      run: async () => ({ stdout: "{}" }),
    });
    const check = (await verifyChangeSet(setOf({ "Demo.SemanticModel/table.tmdl": "table X" }, repo), [bpa])).checks[0]!;
    assert.equal(check.status, "error");
    assert.match(check.summary, /too deeply nested/);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

for (const stage of ["first", "replacement"] as const) {
  test(`daemon S-18: abort signals the ${stage} check and waits for verifier cleanup`, { timeout: 15_000 }, async () => {
    const fx = await makeFixture("coop-verify-abort-");
    let d: Daemon | undefined;
    const gate = Promise.withResolvers<void>();
    let calls = 0;
    let checking = false;
    let signaled = false;
    let finished = false;
    try {
      const verifier: ChangeSetVerifier = {
        id: "slow",
        label: "Slow",
        applies: () => true,
        async run(_hops, _set, signal?: AbortSignal) {
          calls++;
          if (calls === (stage === "first" ? 1 : 2)) {
            checking = true;
            signal?.addEventListener("abort", () => { signaled = true; }, { once: true });
            await gate.promise;
          }
          return { summary: "Finished", findings: [] };
        },
      };
      d = await startDaemon(fx, { hub: { stageFileEdits: true, verifiers: () => [verifier] } });
      await createSession(d, fx, "s_abort_check");
      const stream = await openStream(d, "s_abort_check");
      fx.faux.setResponses([
        fauxAssistantMessage(fauxToolCall("write", { path: "docs/a.md", content: "# A\n" }), { stopReason: "toolUse" }),
        fauxAssistantMessage(fauxToolCall("write", { path: "docs/b.md", content: "# B\n" }), { stopReason: "toolUse" }),
        fauxAssistantMessage(fauxText("Staged.")),
      ]);
      const route = "/v1/sessions/s_abort_check";
      assert.equal((await call(d, "POST", route + "/turns", { requestId: "t1", text: "Write notes" })).status, 200);
      let decision: ReturnType<typeof call> | undefined;
      if (stage === "replacement") {
        const approval = await waitFor("approval", () => opsOf(stream, "approval_requested")[0]?.approval);
        assert.equal(approval.changeSet?.hops.length, 2);
        decision = call(d, "POST", route + "/approvals/" + approval.approvalId, {
          approved: true, changeSetHash: approval.changeSet!.hash, rejectedHopIds: [approval.changeSet!.hops[0]!.id],
        });
      }
      await waitFor("checks started", () => checking);
      const abort = d.hub.abortTurn("s_abort_check").then((result) => { finished = true; return result; });
      try {
        await waitFor("check signaled or abort returned", () => signaled || finished, 1_000);
        assert.equal(signaled, true);
        assert.equal(finished, false);
        const { setTimeout: delay } = await import("node:timers/promises");
        const stillChecking = await Promise.race([abort.then(() => false), delay(100, true)]);
        assert.equal(stillChecking, true, "abort waits until the signaled verifier releases its resources");
      } finally {
        gate.resolve();
        await abort;
        await decision;
      }
      assert.deepEqual(await abort, { ok: true, aborted: true });
      assert.equal((await waitFor("turn ended", () => opsOf(stream, "turn_ended")[0])).reason, "aborted");
      assert.equal(opsOf(stream, "approval_requested").length, stage === "first" ? 0 : 1);
    } finally {
      gate.resolve();
      await cleanup(d, fx);
    }
  });
}

test("BPA S-13: the model copy skips links even when they point within the model", async (t) => {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "coop-bpa-link-")));
  try {
    const model = path.join(repo, "Demo.SemanticModel");
    const definition = path.join(model, "definition");
    await fs.mkdir(definition, { recursive: true });
    await fs.writeFile(path.join(definition, "model.tmdl"), "model Demo");
    try {
      await fs.symlink(definition, path.join(model, "linked"), process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
      return t.skip("directory links are unavailable");
    }
    const verifier = tabularEditorBpaVerifier({
      executablePath: "te", repoRoot: repo,
      run: async (_bin, [modelPath]) => {
        assert.deepEqual((await fs.readdir(path.dirname(modelPath!))).sort(), ["definition"]);
        return { stdout: "{}" };
      },
    });
    const check = (await verifyChangeSet(setOf({ "Demo.SemanticModel/definition/model.tmdl": "model Demo" }, repo), [verifier])).checks[0]!;
    assert.equal(check.status, "pass", check.summary);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

for (const resource of ["files", "bytes"] as const) {
  test(`BPA S-13: refuses a scratch copy over the ${resource} budget before calling TE`, async () => {
    const { BPA_MAX_MODEL_FILES, BPA_MAX_MODEL_BYTES } = await import("../packages/runtime/src/verify.ts");
    const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "coop-bpa-budget-")));
    try {
      const model = path.join(repo, "Demo.SemanticModel");
      await fs.mkdir(model);
      if (resource === "files") {
        for (let i = 0; i <= BPA_MAX_MODEL_FILES; i += 100) {
          await Promise.all(Array.from({ length: Math.min(100, BPA_MAX_MODEL_FILES + 1 - i) },
            (_, offset) => fs.writeFile(path.join(model, `item-${i + offset}.tmdl`), "")));
        }
      } else {
        const file = path.join(model, "large.tmdl");
        await fs.writeFile(file, "");
        await fs.truncate(file, BPA_MAX_MODEL_BYTES + 1);
      }
      let calls = 0;
      const verifier = tabularEditorBpaVerifier({
        executablePath: "te", repoRoot: repo, run: async () => { calls++; return { stdout: "{}" }; },
      });
      const check = (await verifyChangeSet(setOf({ "Demo.SemanticModel/model.tmdl": "model Demo" }, repo), [verifier])).checks[0]!;
      assert.equal(calls, 0);
      assert.equal(check.status, "error");
      assert.match(check.summary, /too large to copy/);
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  });
}

test("verify protocol audit: the number of verifier calls and emitted rows is bounded", async () => {
  let calls = 0;
  const verifiers = Array.from({ length: 40 }, (_, i): ChangeSetVerifier => ({
    id: `check_${i}`, label: "Check", applies: () => true,
    run: async () => { calls++; return { summary: "OK", findings: [] }; },
  }));
  const result = await verifyChangeSet(setOf({ "view.sql": "SELECT 1" }), verifiers);
  assert.equal(calls, 15);
  assert.equal(result.checks.length, 16);
  assert.equal(result.checks.at(-1)?.status, "error");
  assert.match(result.checks.at(-1)!.summary, /25 checks were omitted/);
});

test("verify protocol audit: check IDs are bounded wire text and stale results still drop", () => {
  const set = setOf({ "view.sql": "SELECT 1" });
  const checks = { hash: set.hash, checks: [{
    id: "\n" + "a".repeat(2_000), label: "Check", status: "warn" as const, summary: "OK", findings: [],
  }] };
  const wire = previewChangeSet(set, checks).checks![0]!;
  assert.equal(wire.id.length, 2_000);
  assert.match(wire.id, /^<U\+000A>/);
  assert.equal(previewChangeSet(set, { ...checks, hash: "stale" }).checks, undefined);
});

test("BPA audit: analyzer rules must be a bounded regular file inside the repository", async () => {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "coop-bpa-rules-")));
  try {
    const { BPA_MAX_MODEL_BYTES } = await import("../packages/runtime/src/verify.ts");
    const repo = path.join(base, "repo");
    await fs.mkdir(repo);
    await fs.writeFile(path.join(base, "outside.json"), "{}");
    const rules = path.join(repo, "large.json");
    await fs.writeFile(rules, "");
    await fs.truncate(rules, BPA_MAX_MODEL_BYTES + 1);
    await fs.mkdir(path.join(repo, "directory.json"));
    await fs.writeFile(path.join(repo, "rules.json"), "{}");

    const set = setOf({ "model.bim": "{}" }, repo);
    const seen: string[][] = [];
    const run = async (_bin: string, args: string[]) => { seen.push(args); return { stdout: "{}" }; };
    for (const rulesPath of ["../outside.json", "large.json", "directory.json"]) {
      const verifier = tabularEditorBpaVerifier({ executablePath: "te", repoRoot: repo, rulesPath, run });
      const check = (await verifyChangeSet(set, [verifier])).checks[0]!;
      assert.equal(check.status, "error");
      assert.match(check.summary, /rules file/);
    }
    assert.deepEqual(seen, []);
    const verifier = tabularEditorBpaVerifier({ executablePath: "te", repoRoot: repo, rulesPath: "rules.json", run });
    assert.equal((await verifyChangeSet(set, [verifier])).checks[0]!.status, "pass");
    assert.equal(seen[0]![2], path.join(repo, "rules.json"));
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test("BPA rules: refuse physical paths outside the repository and excluded paths", async (t) => {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "coop-bpa-physical-rules-")));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const repo = path.join(base, "repo");
  const outside = path.join(base, "outside");
  await fs.mkdir(repo);
  await fs.mkdir(outside);
  const outsideRules = path.join(outside, "rules.json");
  await fs.writeFile(outsideRules, "{}");

  const set = setOf({ "model.bim": "{}" }, repo);
  const expectRefusal = async (rulesPath: string) => {
    let calls = 0;
    const verifier = tabularEditorBpaVerifier({
      executablePath: "te", repoRoot: repo, rulesPath,
      run: async () => { calls++; return { stdout: "{}" }; },
    });
    const check = (await verifyChangeSet(set, [verifier])).checks[0]!;
    assert.equal(check.status, "error", rulesPath);
    assert.match(check.summary, /the analyzer's rules file is outside the repository or is excluded/, rulesPath);
    assert.equal(calls, 0, rulesPath);
  };

  await t.test("linked rules file resolves outside the repository", async (t) => {
    const link = path.join(repo, "linked-rules.json");
    try {
      await fs.symlink(outsideRules, link, "file");
    } catch (error) {
      if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
      return t.skip("file symlinks require privileges on this Windows host");
    }
    await expectRefusal("linked-rules.json");
  });

  await t.test("rules in a linked directory resolve outside the repository", async () => {
    await fs.symlink(outside, path.join(repo, "linked"), process.platform === "win32" ? "junction" : "dir");
    await expectRefusal("linked/rules.json");
  });

  for (const name of [".env", ".git/config", ".coop/rules.json"]) {
    await t.test(name, async () => {
      const file = path.join(repo, name);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, "{}");
      await expectRefusal(name);
    });
  }
});

test("verify parser sweep: input above the staging file cap never reaches a verifier", async () => {
  const { MAX_FILE_BYTES } = await import("../packages/runtime/src/change-set.ts");
  const set = setOf({ "view.sql": " ".repeat(MAX_FILE_BYTES + 1) });
  let calls = 0;
  const verifier: ChangeSetVerifier = {
    id: "bounded", label: "Bounded", applies: () => true,
    run: async () => { calls++; return { summary: "Scanned", findings: [] }; },
  };
  const check = (await verifyChangeSet(set, [verifier])).checks[0]!;
  assert.equal(calls, 0);
  assert.equal(check.status, "error");
  assert.match(check.summary, /staging file size limit/);
});

test("BPA audit: does not copy names that acquire a different spelling on Windows", { skip: process.platform === "win32" }, async () => {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "coop-bpa-win-names-")));
  try {
    const model = path.join(repo, "Demo.SemanticModel");
    await fs.mkdir(model);
    for (const name of ["fake.txt.", "fake.txt ", "CON.txt", "extra.txt:stream"]) await fs.writeFile(path.join(model, name), "placeholder");
    const verifier = tabularEditorBpaVerifier({
      executablePath: "te", repoRoot: repo,
      run: async (_bin, [modelPath]) => {
        assert.deepEqual(await fs.readdir(modelPath!), ["model.tmdl"]);
        return { stdout: "{}" };
      },
    });
    const check = (await verifyChangeSet(setOf({ "Demo.SemanticModel/model.tmdl": "model Demo" }, repo), [verifier])).checks[0]!;
    assert.equal(check.status, "pass", check.summary);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});
