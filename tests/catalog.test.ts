/**
 * The metadata catalog: a snapshot of the client's real source tables, columns, D365 lookups and
 * option sets, imported from CSV exports, read once per session, and used by `catalog_describe` and
 * `catalog_check_sql` so the agent checks a name instead of guessing it. Fixtures use standard D365
 * table names only.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";

import {
  buildCatalog,
  catalogPath,
  CatalogIndex,
  editDistance,
  loadCatalog,
  loadProjectConfig,
  parseCsv,
  resolveScope,
  saveCatalog,
  validateCatalog,
  type Catalog,
} from "../packages/config/src/index.ts";
import { checkSqlAgainstCatalog, createCatalogCheckTool, createCatalogDescribeTool, extractSqlNames } from "../packages/tools-coop/src/index.ts";
import { runCatalogImport } from "../apps/cli/src/catalog.ts";
import { call, cleanup, createSession, makeFixture, openStream, opsOf, startDaemon, waitFor, type Daemon } from "./daemon-helpers.ts";

const COLUMNS = [
  "TABLE_SCHEMA,TABLE_NAME,COLUMN_NAME,DATA_TYPE,IS_NULLABLE,CHARACTER_MAXIMUM_LENGTH,NUMERIC_PRECISION,NUMERIC_SCALE",
  "dbo,custtable,accountnum,nvarchar,NO,20,,",
  "dbo,custtable,custgroup,nvarchar,YES,10,,",
  "dbo,custtable,dataareaid,nvarchar,NO,4,,",
  "dbo,custtable,partition,bigint,NO,,19,0",
  "dbo,custinvoicejour,invoiceid,nvarchar,NO,20,,",
  "dbo,custinvoicejour,invoiceaccount,nvarchar,NO,20,,",
  "dbo,custinvoicejour,invoiceamountmst,decimal,YES,,32,6",
  "dbo,custinvoicejour,dataareaid,nvarchar,NO,4,,",
  "dbo,account,accountid,uniqueidentifier,NO,,,",
  "dbo,account,name,nvarchar,YES,-1,,",
  "dbo,account,statecode,int,YES,,10,0",
  "dbo,account,parentaccountid,uniqueidentifier,YES,,,",
  'silver,"cust, table",x,int,YES,,,',
].join("\r\n");
const TARGETS = ["EntityName,AttributeName,ReferencedEntity,ReferencedAttribute", "account,parentaccountid,account,accountid"].join("\n");
const OPTIONSETS = [
  "EntityName,OptionSetName,Option,IsUserLocalizedLabel,LocalizedLabelLanguageCode,LocalizedLabel",
  "account,statecode,1,False,1036,Inactif",
  "account,statecode,0,False,1033,Active",
  "account,statecode,1,False,1033,Inactive",
].join("\n");
const GLOBALS = [
  "OptionSetName,Option,IsUserLocalizedLabel,LocalizedLabelLanguageCode,LocalizedLabel,GlobalOptionSetName,EntityName",
  'custgroup,0,False,1033,"Retail, ""A""",CustGroupEnum,custtable',
].join("\n");

function sampleCatalog(): Catalog {
  return buildCatalog({ columns: COLUMNS, targets: TARGETS, optionSets: OPTIONSETS, globalOptionSets: GLOBALS }, { capturedAt: "2026-01-01T00:00:00.000Z" });
}

test("catalog: CSV parsing handles quotes, doubled quotes, CRLF and a BOM", () => {
  assert.deepEqual(parseCsv('﻿a,b\r\n"x, y","say ""hi"""\n\n1,'), [["a", "b"], ["x, y", 'say "hi"'], ["1", ""]]);
});

test("catalog: built from CSV exports with types, nullability, lookups and English option labels", () => {
  const c = sampleCatalog();
  assert.deepEqual(c.tables.map((t) => `${t.schema}.${t.name}`), ["dbo.account", "dbo.custinvoicejour", "dbo.custtable", "silver.cust, table"]);
  const cust = c.tables.find((t) => t.name === "custtable")!;
  assert.deepEqual(cust.columns[0], { name: "accountnum", type: "nvarchar(20)", nullable: false });
  assert.equal(c.tables.find((t) => t.name === "custinvoicejour")!.columns[2]!.type, "decimal(32,6)");
  assert.equal(c.tables.find((t) => t.name === "account")!.columns[1]!.type, "nvarchar(max)");
  assert.deepEqual(c.lookups, [{ table: "account", column: "parentaccountid", referencedTable: "account", referencedColumn: "accountid" }]);
  const state = c.optionSets.find((s) => s.column === "statecode")!;
  assert.deepEqual(state.options, [{ value: 0, label: "Active" }, { value: 1, label: "Inactive" }], "the English label wins over the first one seen");
  assert.deepEqual(c.optionSets.find((s) => s.column === "custgroup"), { table: "custtable", column: "custgroup", globalName: "CustGroupEnum", options: [{ value: 0, label: 'Retail, "A"' }] });
  assert.throws(() => buildCatalog({ columns: "TABLE_NAME,COLUMN_NAME\nx,y" }), /missing columns table_schema, data_type/);
});

test("catalog: saved under the client directory and read back; a damaged snapshot is an error, none is undefined", async () => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "coop-cat-")));
  try {
    assert.equal(await loadCatalog(dir), undefined);
    const file = await saveCatalog(dir, sampleCatalog());
    assert.equal(file, catalogPath(dir));
    assert.deepEqual(await loadCatalog(dir), sampleCatalog());
    await fs.writeFile(file, JSON.stringify({ version: 1, tables: [{ schema: "dbo" }] }), "utf8");
    await assert.rejects(() => loadCatalog(dir), /tables\[0\]\.name must be a string/);
    assert.throws(() => validateCatalog({ version: 2, tables: [] }), /version must be 1/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("catalog: suggestions come from edit distance or containment", () => {
  const idx = new CatalogIndex(sampleCatalog());
  assert.equal(editDistance("custtabel", "custtable"), 2);
  assert.deepEqual(idx.suggest("custtabel", ["custtable", "custinvoicejour", "account"]), ["custtable"]);
  assert.deepEqual(idx.suggest("invoice", ["custinvoicejour", "account"]), ["custinvoicejour"]);
  assert.equal(idx.find("CUSTTABLE").length, 1, "names compare case-insensitively");
  assert.equal(idx.find("custtable", "silver").length, 0);
});

test("sql names: tables with aliases, CTEs, derived tables, created objects, and alias.column references", () => {
  const sql = `
    -- a comment naming dbo.nothing
    CREATE VIEW gold.vw_customer AS
    WITH latest AS (SELECT invoiceaccount, MAX(invoiceid) AS last_id FROM [dbo].[custinvoicejour] GROUP BY invoiceaccount)
    SELECT c.accountnum, l.last_id, x.n, 'from dbo.fake f' AS note
    FROM dbo.custtable AS c
    LEFT JOIN latest l ON l.invoiceaccount = c.accountnum
    CROSS APPLY OPENJSON(c.custgroup) j
    JOIN (SELECT 1 AS n) x ON 1 = 1, dbo.account a
    WHERE c.dataareaid = @company;`;
  const names = extractSqlNames(sql);
  assert.deepEqual(names.tables.map((t) => [t.parts.join("."), t.alias ?? null, t.line]), [
    ["dbo.custinvoicejour", null, 4],
    ["dbo.custtable", "c", 6],
    ["latest", "l", 7],
    ["dbo.account", "a", 9],
  ]);
  assert.ok(names.local.has("latest") && names.local.has("x") && names.local.has("vw_customer"));
  assert.deepEqual(
    names.columns.map((c) => `${c.qualifier}.${c.column}`),
    ["c.accountnum", "l.last_id", "x.n", "l.invoiceaccount", "c.accountnum", "c.custgroup", "c.dataareaid"],
  );
});

test("catalog check: a wrong column and a misspelt table are errors with suggestions; unknown schemas and CTEs are left alone", () => {
  const sql = [
    "SELECT c.accountnum, c.custgroupid, i.invoiceamountmst, g.anything",
    "FROM dbo.custtable c",
    "JOIN dbo.custinvoicejor i ON i.invoiceaccount = c.accountnum AND i.dataareaid = c.dataareaid",
    "JOIN gold.dim_customer g ON g.customer_key = c.accountnum",
  ].join("\n");
  const r = checkSqlAgainstCatalog(sql, sampleCatalog());
  assert.deepEqual(r.problems, [
    { severity: "error", kind: "unknown_table", name: "dbo.custinvoicejor", line: 3, didYouMean: ["custinvoicejour"] },
    { severity: "error", kind: "unknown_column", name: "dbo.custtable.custgroupid", line: 1, didYouMean: ["custgroup"] },
  ]);
  assert.equal(r.checkedTables, 1);
  assert.ok(r.checkedColumns >= 3);
  assert.ok(r.unchecked >= 1, "gold.dim_customer is a schema the catalog does not hold");

  const clean = checkSqlAgainstCatalog(
    "WITH t AS (SELECT accountnum FROM dbo.custtable) UPDATE x SET name = t.accountnum FROM dbo.account x JOIN t ON t.accountnum = x.name",
    sampleCatalog(),
  );
  assert.deepEqual(clean.problems, [], "an UPDATE through an alias and a CTE raise nothing");
  const oneP = checkSqlAgainstCatalog("SELECT * FROM custtabel", sampleCatalog());
  assert.deepEqual(oneP.problems, [{ severity: "warning", kind: "unknown_table", name: "custtabel", line: 1, didYouMean: ["custtable"] }]);
});

test("catalog tools: describe and search answer from the snapshot; with none they answer unavailable", async () => {
  const scope = resolveScope({ repoRoot: path.join(os.tmpdir(), "acme-repo"), clientBaseDir: path.join(os.tmpdir(), "coop-clients"), project: { schema_version: 1, client_id: "acme", repositories: [] } });
  const ctx = { scope, env: undefined as never, cwd: os.tmpdir() };
  const describe = createCatalogDescribeTool(sampleCatalog());
  const res = (await describe.execute({ tables: ["dbo.account", "custtabel"], search: "invoice" }, ctx)) as any;
  assert.equal(res.capturedAt, "2026-01-01T00:00:00.000Z");
  assert.equal(res.tables[0].table, "dbo.account");
  assert.deepEqual(res.tables[0].lookups, [{ column: "parentaccountid", references: "account.accountid" }]);
  assert.deepEqual(res.tables[0].optionSets[0].options, [{ value: 0, label: "Active" }, { value: 1, label: "Inactive" }]);
  assert.deepEqual(res.notFound, [{ name: "custtabel", didYouMean: ["custtable"] }]);
  assert.deepEqual(res.search.hits.map((h: any) => h.column ?? h.table), ["dbo.custinvoicejour", "invoiceid", "invoiceaccount", "invoiceamountmst"]);
  await assert.rejects(() => describe.execute({}, ctx), /Give tables, or a search/);

  assert.equal(((await createCatalogDescribeTool(undefined).execute({ search: "x" }, ctx)) as any).unavailable, true);
  const damaged = (await createCatalogCheckTool(undefined, "bad json").execute({ sql: "select 1" }, ctx)) as any;
  assert.match(damaged.message, /could not be read \(bad json\)/);
  await assert.rejects(() => createCatalogCheckTool(sampleCatalog()).execute({ sql: "x", path: "y" }, ctx), /exactly one of sql or path/);
});

test("coop catalog import: writes the snapshot to the client's directory, never the repository", async () => {
  const fx = await makeFixture("coop-cat-import-");
  try {
    const csv = (name: string, text: string) => {
      const f = path.join(fx.tmp, name);
      return fs.writeFile(f, text, "utf8").then(() => f);
    };
    const report = await runCatalogImport({
      repoRoot: fx.repoRoot,
      columns: await csv("cols.csv", COLUMNS),
      targets: await csv("targets.csv", TARGETS),
      optionSets: await csv("os.csv", OPTIONSETS),
      clientBaseDir: fx.clientBaseDir,
      now: () => new Date("2026-02-02T00:00:00Z"),
    });
    const scope = resolveScope({ repoRoot: fx.repoRoot, clientBaseDir: fx.clientBaseDir, project: await loadProjectConfig(fx.repoRoot) });
    assert.equal(report.file, catalogPath(scope.paths.clientDir));
    assert.ok(!report.file.startsWith(fx.repoRoot));
    assert.deepEqual({ ...report, file: "" }, { file: "", tables: 4, columns: 13, lookups: 1, optionSets: 1 });
    assert.equal((await loadCatalog(scope.paths.clientDir))!.capturedAt, "2026-02-02T00:00:00.000Z");
  } finally {
    await cleanup(undefined, fx);
  }
});

test("daemon: the model's catalog_check_sql call reads a repository file and finds the wrong column", async () => {
  const fx = await makeFixture("coop-cat-daemon-");
  let d: Daemon | undefined;
  try {
    const scope = resolveScope({ repoRoot: fx.repoRoot, clientBaseDir: fx.clientBaseDir, project: await loadProjectConfig(fx.repoRoot) });
    await saveCatalog(scope.paths.clientDir, sampleCatalog());
    await fs.writeFile(path.join(fx.repoRoot, "customer.sql"), "SELECT c.accountnum, c.custgroupid\nFROM dbo.custtable c\n", "utf8");
    d = await startDaemon(fx);
    await createSession(d, fx, "s_cat");
    const stream = await openStream(d, "s_cat");
    const results: string[] = [];
    fx.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("catalog_check_sql", { path: "customer.sql" }), { stopReason: "toolUse" }),
      (context) => {
        results.push(JSON.stringify(context.messages.filter((m) => m.role === "toolResult").at(-1)?.content ?? null));
        return fauxAssistantMessage(fauxToolCall("catalog_describe", { tables: ["custtable"] }), { stopReason: "toolUse" });
      },
      (context) => {
        results.push(JSON.stringify(context.messages.filter((m) => m.role === "toolResult").at(-1)?.content ?? null));
        return fauxAssistantMessage(fauxText("Fixed."));
      },
    ]);
    assert.equal((await call(d, "POST", "/v1/sessions/s_cat/turns", { requestId: "t1", text: "Check customer.sql" })).status, 200);
    await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);
    assert.match(results[0]!, /dbo.custtable.custgroupid/, results[0]);
    assert.match(results[0]!, /\\"ok\\":false/);
    assert.match(results[1]!, /nvarchar\(20\)/, results[1]);
  } finally {
    await cleanup(d, fx);
  }
});

test("S-2 disk sweep: catalog refuses a snapshot reached through an outside junction", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "coop-catalog-jail-"));
  try {
    const client = path.join(root, "client");
    const other = path.join(root, "other");
    await fs.mkdir(client);
    await saveCatalog(other, sampleCatalog());
    await fs.symlink(path.dirname(catalogPath(other)), path.dirname(catalogPath(client)), "junction");
    await assert.rejects(loadCatalog(client), /outside the allowed roots/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("S-2 disk sweep: catalog import refuses an explicitly named CSV symlink", async () => {
  const fx = await makeFixture("coop-catalog-import-jail-");
  try {
    const exportFile = path.join(fx.tmp, "columns.csv");
    const link = path.join(fx.repoRoot, "columns.csv");
    await fs.writeFile(exportFile, COLUMNS);
    await fs.symlink(exportFile, link, "file");
    await assert.rejects(runCatalogImport({ repoRoot: fx.repoRoot, columns: link, clientBaseDir: fx.clientBaseDir }), /not a regular file/);
  } finally {
    await cleanup(undefined, fx);
  }
});

test("S-2 disk sweep: a SQL file must be regular and fit the byte budget before it is read", async () => {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "coop-catalog-script-")));
  try {
    const tool = createCatalogCheckTool(sampleCatalog());
    const ctx = {
      cwd: repo,
      scope: { allowedWriteRoots: [repo] },
      env: { readFile: (file: string) => fs.readFile(file, "utf8") },
    } as Parameters<typeof tool.execute>[1];
    const target = path.join(repo, "target.sql");
    await fs.writeFile(target, "SELECT c.accountnum FROM dbo.custtable c");
    await fs.symlink(target, path.join(repo, "link.sql"), "file");
    await assert.rejects(tool.execute({ path: "link.sql" }, ctx), /not a regular file/);
    await fs.writeFile(target, "é".repeat(500_001));
    await assert.rejects(tool.execute({ path: "target.sql" }, ctx), /larger than 1000000 bytes/);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test("S-5: SELECT, SET and nested CTE scans stay linear over wide lists", () => {
  for (const count of [4_000, 20_000]) {
    const list = Array.from({ length: count }, (_, i) => `a.c${i}`);
    const cases = [
      [`SELECT ${list.join(", ")} FROM dbo.custtable a`, count],
      [`UPDATE a SET ${list.map((col) => `${col} = b.x`).join(", ")} FROM dbo.custtable a`, count * 2],
      [`WITH q (x) AS (SELECT 1, ${"f(1,".repeat(count)}1${")".repeat(count)} FROM dbo.custtable), r AS (SELECT * FROM q) SELECT * FROM r`, 0],
    ] as const;
    for (const [sql, expectedCols] of cases) {
      const start = performance.now();
      const names = extractSqlNames(sql);
      const elapsed = performance.now() - start;
      assert.equal(names.columns.length, expectedCols);
      assert.equal(names.equalities.length, 0);
      assert.ok(names.tables.some((table) => table.parts.at(-1) === "custtable"));
      if (expectedCols === 0) {
        assert.ok(names.local.has("q"));
        assert.ok(names.local.has("r"));
      }
      assert.ok(elapsed < (sql.length <= 100_000 ? 250 : 1_000), `${sql.slice(0, 12)} with ${count} entries took ${elapsed.toFixed(1)} ms`);
    }
  }
});

test("S-5: scanner handles a 1 MiB script within its absolute budget", () => {
  const statement = "SELECT a.accountnum FROM dbo.custtable a;\n";
  const size = 1024 * 1024;
  const start = performance.now();
  const names = extractSqlNames(statement.repeat(Math.floor(size / statement.length)).padEnd(size, " "));
  const elapsed = performance.now() - start;
  assert.equal(names.columns.length, Math.floor(size / statement.length));
  assert.ok(elapsed < 2_000, `1 MiB SQL scan took ${elapsed.toFixed(1)} ms`);
});

test("S-9: catalog checks see broken staged edits and newly staged SQL files", async () => {
  const fx = await makeFixture("coop-catalog-overlay-");
  const { openCoopHarness } = await import("../packages/runtime/src/index.ts");
  let coop: Awaited<ReturnType<typeof openCoopHarness>> | undefined;
  try {
    const scope = resolveScope({ repoRoot: fx.repoRoot, clientBaseDir: fx.clientBaseDir, project: await loadProjectConfig(fx.repoRoot) });
    await saveCatalog(scope.paths.clientDir, sampleCatalog());
    const valid = "SELECT c.accountnum FROM dbo.custtable c\n";
    const existing = path.join(fx.repoRoot, "existing.sql");
    await fs.writeFile(existing, valid);
    coop = await openCoopHarness({
      sessionId: "s_catalog_overlay", scope, cwd: fx.repoRoot, models: fx.models, model: fx.model,
      stageFileEdits: true, storage: "memory",
    });
    coop.workflow.recordLineage(existing);
    coop.workflow.recordLineage(path.join(fx.repoRoot, "new.sql"));
    const results: string[] = [];
    const staged: string[] = [];
    const capture = (context: { messages: { role: string; content: unknown }[] }) => {
      results.push(JSON.stringify(context.messages.filter((m) => m.role === "toolResult").at(-1)?.content));
    };
    fx.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("edit", { path: "existing.sql", edits: [{ oldText: "accountnum", newText: "wrong_existing" }] }), { stopReason: "toolUse" }),
      (context) => {
        staged.push(JSON.stringify(context.messages.filter((m) => m.role === "toolResult").at(-1)?.content));
        return fauxAssistantMessage(fauxToolCall("catalog_check_sql", { path: "existing.sql" }), { stopReason: "toolUse" });
      },
      (context) => {
        capture(context);
        return fauxAssistantMessage(fauxToolCall("write", { path: "new.sql", content: valid.replace("accountnum", "wrong_new") }), { stopReason: "toolUse" });
      },
      (context) => {
        staged.push(JSON.stringify(context.messages.filter((m) => m.role === "toolResult").at(-1)?.content));
        return fauxAssistantMessage(fauxToolCall("catalog_check_sql", { path: "new.sql" }), { stopReason: "toolUse" });
      },
      (context) => {
        capture(context);
        return fauxAssistantMessage(fauxText("Checked."));
      },
    ]);
    assert.equal((await coop.prompt("Stage and check both scripts.")).status, "done");
    assert.equal(results.length, 2);
    assert.equal(staged.length, 2);
    for (const result of staged) assert.match(result, /change staged/, result);
    assert.match(results[0]!, /unknown_column.*wrong_existing/);
    assert.match(results[1]!, /unknown_column.*wrong_new/);
    assert.equal(await fs.readFile(existing, "utf8"), valid);
    await assert.rejects(fs.lstat(path.join(fx.repoRoot, "new.sql")), { code: "ENOENT" });
  } finally {
    await coop?.close();
    await cleanup(undefined, fx);
  }
});

test("S-14: aliases bind per statement and conflicting nested aliases are unchecked", () => {
  const catalog = buildCatalog({ columns: [
    "TABLE_SCHEMA,TABLE_NAME,COLUMN_NAME,DATA_TYPE",
    "silver,custtable,custgroup,int",
    "silver,vendtable,vendgroup,int",
  ].join("\n") });
  const first = "SELECT c.custgroup FROM silver.custtable AS c;";
  const second = "SELECT c.vendgroup FROM silver.vendtable AS c;";
  const valid = checkSqlAgainstCatalog(`${first}\n${second}`, catalog);
  assert.deepEqual(valid.problems, []);
  assert.equal(valid.checkedColumns, 2);
  const broken = checkSqlAgainstCatalog(`${first.replace("custgroup", "vendgroup")}\n${second}`, catalog);
  assert.deepEqual(broken.problems.map(({ kind, name, line }) => ({ kind, name, line })), [
    { kind: "unknown_column", name: "silver.custtable.vendgroup", line: 1 },
  ]);
  const nested = checkSqlAgainstCatalog(first.replace(";", " WHERE EXISTS (SELECT c.vendgroup FROM silver.vendtable c);"), catalog);
  assert.deepEqual(nested.problems, []);
  assert.equal(nested.unchecked, 2);
});

test("S-15: 20,000 choice options build within 250 ms and keep locale precedence", () => {
  const optionSets = [
    "EntityName,OptionSetName,Option,LocalizedLabel,LocalizedLabelLanguageCode",
    ...Array.from({ length: 20_000 }, (_, i) => `account,statecode,${i},choice ${i},1031`),
    "account,statecode,1,English choice,1033",
    "account,statecode,1,Later label,1033",
  ].join("\n");
  const start = performance.now();
  const { optionSets: sets } = buildCatalog({ columns: COLUMNS, optionSets });
  const elapsed = performance.now() - start;
  assert.equal(sets[0]?.options.length, 20_000);
  assert.deepEqual(sets[0]?.options[1], { value: 1, label: "English choice" });
  assert.ok(elapsed < 250, `option indexing took ${elapsed.toFixed(1)} ms`);
});

test("S-15: concurrent catalog saves use separate temp files and a failed rename leaves none", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "coop-catalog-atomic-"));
  try {
    const file = catalogPath(root);
    await fs.mkdir(file, { recursive: true });
    await assert.rejects(saveCatalog(root, sampleCatalog()));
    assert.deepEqual(await fs.readdir(path.dirname(file)), ["catalog.json"]);
    await fs.rmdir(file);
    await Promise.all(Array.from({ length: 8 }, (_, i) => saveCatalog(root, { ...sampleCatalog(), source: `source-${i}` })));
    assert.match((await loadCatalog(root))!.source!, /^source-[0-7]$/);
    assert.deepEqual(await fs.readdir(path.dirname(file)), ["catalog.json"]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("S-15: catalog rename succeeds after two EPERM failures", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "coop-catalog-retry-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const realRename = fs.rename;
  const busy = Object.assign(new Error("rename blocked"), { code: "EPERM" });
  const rename = t.mock.method(fs, "rename", async (from: string, to: string): Promise<void> => {
    if (rename.mock.callCount() < 2) throw busy;
    await realRename(from, to);
  });

  const catalog = sampleCatalog();
  assert.equal(await saveCatalog(root, catalog), catalogPath(root));
  assert.equal(rename.mock.callCount(), 3);
  assert.deepEqual(await loadCatalog(root), catalog);
  assert.deepEqual(await fs.readdir(path.dirname(catalogPath(root))), ["catalog.json"]);
});

test("S-15: catalog rename bounds persistent EPERM, cleans up, and fails fast for a directory", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "coop-catalog-busy-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const first = Object.assign(new Error("first rename blocked"), { code: "EPERM" });
  const later = Object.assign(new Error("later rename blocked"), { code: "EPERM" });
  const rename = t.mock.method(fs, "rename", async (): Promise<void> => {
    throw rename.mock.callCount() === 0 ? first : later;
  });

  await assert.rejects(saveCatalog(root, sampleCatalog()), (error) => error === first);
  assert.equal(rename.mock.callCount(), 8);
  assert.deepEqual(await fs.readdir(path.dirname(catalogPath(root))), []);

  const file = catalogPath(root);
  await fs.mkdir(file);
  await assert.rejects(saveCatalog(root, sampleCatalog()), (error) => error === later);
  assert.equal(rename.mock.callCount(), 9);
  assert.deepEqual(await fs.readdir(path.dirname(file)), ["catalog.json"]);
});

test("S-15: catalog rename never retries ENOENT, even after EPERM", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "coop-catalog-missing-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const missing = Object.assign(new Error("rename source missing"), { code: "ENOENT" });
  const busy = Object.assign(new Error("rename blocked"), { code: "EPERM" });
  const rename = t.mock.method(fs, "rename", async (): Promise<void> => {
    throw rename.mock.callCount() === 1 ? busy : missing;
  });

  await assert.rejects(saveCatalog(root, sampleCatalog()), (error) => error === missing);
  assert.equal(rename.mock.callCount(), 1);
  assert.deepEqual(await fs.readdir(path.dirname(catalogPath(root))), []);

  await assert.rejects(saveCatalog(root, sampleCatalog()), (error) => error === missing);
  assert.equal(rename.mock.callCount(), 3);
  assert.deepEqual(await fs.readdir(path.dirname(catalogPath(root))), []);
});

test("S-17: SQL names keep Unicode letters and numeric characters together", () => {
  const names = extractSqlNames("SELECT k.År١, k.𐐀𐒡 FROM dbo.Kunde_Änderung k");
  assert.equal(names.tables[0]?.parts.join("."), "dbo.Kunde_Änderung");
  assert.deepEqual(names.columns.map((c) => c.column), ["År١", "𐐀𐒡"]);
});

test("S-13: catalog snapshot size is rejected before parsing", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "coop-catalog-size-"));
  try {
    const { MAX_CATALOG_BYTES } = await import("../packages/config/src/catalog.ts");
    const file = await saveCatalog(root, sampleCatalog());
    await fs.truncate(file, MAX_CATALOG_BYTES + 1);
    await assert.rejects(loadCatalog(root), /larger than \d+ bytes/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("S-13: SQL path jail refuses outside, junction, and UNC paths before consulting the overlay", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "coop-sql-path-jail-")));
  try {
    const repo = path.join(root, "repo");
    const out = path.join(root, "other");
    await fs.mkdir(repo);
    await fs.mkdir(out);
    await fs.writeFile(path.join(out, "example.sql"), "SELECT 1");
    await fs.symlink(out, path.join(repo, "linked"), "junction");
    const tool = createCatalogCheckTool(sampleCatalog());
    let stagedCalls = 0;
    const ctx = {
      cwd: repo,
      scope: { allowedWriteRoots: [repo] },
      readStagedSql: async () => { stagedCalls++; return "SELECT 1"; },
    } as Parameters<typeof tool.execute>[1];
    await assert.rejects(tool.execute({ path: path.join(out, "example.sql") }, ctx), /inside the repository roots/);
    await assert.rejects(tool.execute({ path: "linked/example.sql" }, ctx), /inside the repository roots/);
    await assert.rejects(tool.execute({ path: String.raw`\\fixture.invalid\share\example.sql` }, ctx), /UNC/);
    assert.equal(stagedCalls, 0);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("S-13: inline SQL longer than the character budget is rejected", async () => {
  const tool = createCatalogCheckTool(sampleCatalog());
  const ctx = {} as Parameters<typeof tool.execute>[1];
  await assert.rejects(tool.execute({ sql: " ".repeat(1_000_001) }, ctx), /longer than 1000000 characters/);
});

test("sweep: bounded catalog edit distance avoids a full matrix for 100,000-character names", () => {
  const a = "ab".repeat(50_000);
  const b = "ba".repeat(50_000);
  const start = performance.now();
  assert.equal(editDistance(a, b, 2), 2);
  assert.equal(editDistance(a, a, 2), 0);
  assert.equal(editDistance(a, b, 0), 1);
  assert.ok(performance.now() - start < 250);
});

test("sweep: CSV scans long quoted and unquoted field runs and blank records", () => {
  for (const text of ["a".repeat(5 * 1024 * 1024), " ".repeat(5 * 1024 * 1024), "\n".repeat(5 * 1024 * 1024)]) {
    const start = performance.now();
    assert.deepEqual(parseCsv(text + "!"), [[text.startsWith("\n") ? "!" : text + "!"]]);
    assert.deepEqual(parseCsv('"' + text + '"'), [[text]]);
    assert.ok(performance.now() - start < 250);
  }
  assert.deepEqual(parseCsv('"a""b",c\r\n\r\n,d'), [['a"b', "c"], ["", "d"]]);
});

test("sweep: the SQL lexer consumes long separator and quoted runs without per-character tokens", () => {
  for (const ch of [" ", "\t", "\n", ".", ",", "`", "'"]) {
    const sql = ch.repeat(5 * 1024 * 1024) + " SELECT c.accountnum FROM dbo.custtable c";
    const start = performance.now();
    const names = extractSqlNames(sql);
    const elapsed = performance.now() - start;
    assert.equal(names.tables.length, 1);
    assert.equal(names.columns[0]?.column, "accountnum");
    assert.ok(elapsed < 250, `SQL lexer took ${elapsed.toFixed(1)} ms for ${JSON.stringify(ch)}`);
  }
});

test("sweep: checking wide catalog tables avoids scanning every column per reference", () => {
  const columns = Array.from({ length: 20_000 }, (_, i) => ({ name: `c${i}`, type: "int" }));
  const catalog: Catalog = { version: 1, tables: [{ schema: "dbo", name: "wide", columns }], lookups: [], optionSets: [] };
  const sql = `SELECT ${columns.map(({ name }) => `w.${name}`).join(",")} FROM dbo.wide w`;
  const start = performance.now();
  const r = checkSqlAgainstCatalog(sql, catalog);
  const elapsed = performance.now() - start;
  assert.equal(r.checkedColumns, columns.length);
  assert.deepEqual(r.problems, []);
  assert.ok(elapsed < (sql.length <= 100_000 ? 250 : 1_000), `wide catalog column checks took ${elapsed.toFixed(1)} ms`);
});

test("S-2 disk sweep: catalog saves refuse an outside catalog directory junction", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "coop-catalog-save-jail-"));
  try {
    const client = path.join(root, "client");
    const other = path.join(root, "other");
    await fs.mkdir(client);
    await fs.mkdir(other);
    await fs.symlink(other, path.dirname(catalogPath(client)), "junction");
    await assert.rejects(saveCatalog(client, sampleCatalog()), /regular directory inside the client root/);
    assert.deepEqual(await fs.readdir(other), []);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("catalog read tools bound catalog prompt fields and report incomplete checks", async () => {
  const catalog = sampleCatalog();
  const t = catalog.tables.find((table) => table.name === "account")!;
  t.columns[0]!.type = "type\n\u0000injected" + "x".repeat(1_000);
  const describe = createCatalogDescribeTool(catalog);
  const ctx = {} as Parameters<typeof describe.execute>[1];
  const desc = await describe.execute({ tables: ["account"] }, ctx) as { tables: { columns: { type: string }[] }[] };
  const emitted = desc.tables[0]!.columns[0]!.type;
  assert.match(emitted, /^type injected/);
  assert.equal(emitted.length <= 256, true);
  assert.doesNotMatch(emitted, /[\n\u0000]/);
  const valid = "SELECT c.accountnum FROM dbo.custtable c";
  const joins = { relations: [{ fromTable: "custtable", toTable: "account", columns: [["accountnum", "accountid"]] as [string, string][], source: "fixture" }], unparsed: [] };
  assert.equal((await createCatalogCheckTool(catalog).execute({ sql: valid }, ctx) as { ok: boolean }).ok, false);
  assert.equal((await createCatalogCheckTool(catalog, undefined, joins).execute({ sql: "SELECT 1" }, ctx) as { ok: boolean }).ok, false);
  assert.equal((await createCatalogCheckTool(catalog, undefined, joins).execute({ sql: valid }, ctx) as { ok: boolean }).ok, true);
});

test("S-5: nested CTE declarations and a catalog script at its exact limit complete within budget", async () => {
  for (const count of [4_000, 20_000]) {
    const sql = "WITH q AS (".repeat(count) + "SELECT c.accountnum FROM dbo.custtable c" + ") SELECT * FROM q".repeat(count);
    const start = performance.now();
    const names = extractSqlNames(sql);
    const elapsed = performance.now() - start;
    assert.equal(names.tables.length, count + 1);
    assert.deepEqual([...names.local], ["q"]);
    assert.ok(elapsed < (sql.length <= 100_000 ? 250 : 1_000), `nested CTE declarations took ${elapsed.toFixed(1)} ms`);
  }
  const tool = createCatalogCheckTool(sampleCatalog());
  const sql = "SELECT c.accountnum FROM dbo.custtable c".padEnd(1_000_000, " ");
  const start = performance.now();
  const result = await tool.execute({ sql }, {} as Parameters<typeof tool.execute>[1]);
  assert.equal((result as { checkedColumns: number }).checkedColumns, 1);
  assert.ok(performance.now() - start < 2_000);
});

test("S-2 disk sweep: catalog import rejects oversized CSVs before parsing", async () => {
  const fx = await makeFixture("coop-catalog-csv-cap-");
  try {
    const { MAX_CATALOG_BYTES } = await import("../packages/config/src/catalog.ts");
    const csv = path.join(fx.tmp, "columns.csv");
    await fs.writeFile(csv, COLUMNS);
    await fs.truncate(csv, MAX_CATALOG_BYTES + 1);
    await assert.rejects(runCatalogImport({ repoRoot: fx.repoRoot, columns: csv, clientBaseDir: fx.clientBaseDir }), /larger than \d+ bytes/);
  } finally {
    await cleanup(undefined, fx);
  }
});

for (const [label, open, close] of [["bracketed", "[", "]"], ["double-quoted", '"', '"']] as const) {
  test(`SQL names: count line breaks in ${label} identifiers`, () => {
    const sql = [
      `SELECT a.${open}col`,
      `name${close}, a.${open}other`,
      `name${close},`,
      "       a.before_col,",
      "       a.after_col",
      "FROM dbo.demo a",
    ].join("\n");
    const names = extractSqlNames(sql);
    assert.equal(names.columns.find(({ column }) => column === "after_col")?.line, 5);
    assert.deepEqual(names.columns.map(({ column, line }) => [column, line]), [
      ["col\nname", 1], ["other\nname", 2], ["before_col", 4], ["after_col", 5],
    ]);
    assert.equal(names.tables[0]?.line, 6);
    const quotedTable = extractSqlNames(`SELECT 1\nFROM ${open}table\nname${close}`);
    assert.equal(quotedTable.tables[0]?.line, 2);
  });
}

test("SQL names: plain scripts keep their original reference lines", () => {
  const names = extractSqlNames("SELECT a.first_col,\n       a.after_col\nFROM dbo.demo a");
  assert.deepEqual(names.columns.map(({ column, line }) => [column, line]), [
    ["first_col", 1], ["after_col", 2],
  ]);
  assert.deepEqual(names.tables.map(({ parts, line }) => [parts, line]), [[["dbo", "demo"], 3]]);
});
