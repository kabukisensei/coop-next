/**
 * Checkable D365 joins: the team's join-map articles (From/To tables in coop-standards) read into
 * relations, merged with the catalog's lookups, and held against every join a script makes, so a
 * composite key cut short or a join on a column the map does not list is caught before review.
 * Fixtures use standard Microsoft D365 table and column names only.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";

import { buildCatalog, buildJoinMap, loadStandardsLibrary, parseJoinArticle, upstreamCheckoutDir, type Catalog } from "../packages/config/src/index.ts";
import type { JoinMap } from "../packages/config/src/index.ts";
import { checkSqlJoins, createCatalogCheckTool, extractSqlNames } from "../packages/tools-coop/src/index.ts";
import { STANDARDS_SOURCE_ID } from "../packages/runtime/src/index.ts";
import { call, cleanup, createSession, makeFixture, openStream, opsOf, startDaemon, waitFor, type Daemon } from "./daemon-helpers.ts";

const FO_JOINS = `# D365 Finance and Operations Table Joins

- Add \`dataareaid\` to every join between two company-specific tables.

## Sales

| From | To |
|---|---|
| \`salesline.salesid\` | \`salestable.salesid\` |
| \`salestable.custaccount\`, \`salestable.invoiceaccount\` | \`custtable.accountnum\` |
| \`custinvoicetrans\` (\`salesid\`, \`invoiceid\`, \`invoicedate\`, \`numbersequencegroup\`) | \`custinvoicejour\`, same four columns |
| \`custtransopen.refrecid\` (recid) | \`custtrans.recid\` |

## Product

| From | To |
|---|---|
| \`inventitemgroupitem\` (\`itemid\`, \`itemdataareaid\`) | \`inventtable\` (\`itemid\`, \`dataareaid\`) |
| \`inventtrans.inventdimid\`, order line \`inventdimid\` | \`inventdim.inventdimid\` |
| \`categoryid\` on \`projcosttrans\`, \`projemptrans\` | \`projcategory.categoryid\` |
| A subledger row such as \`custtrans\` | Something else |
`;

const SHA = "0123456789abcdef0123456789abcdef01234567";

async function writeJoinLibrary(root: string): Promise<void> {
  await fs.mkdir(path.join(root, ".git"), { recursive: true });
  await fs.writeFile(path.join(root, ".git", "HEAD"), `${SHA}\n`, "utf8");
  await fs.mkdir(path.join(root, "Source Systems"), { recursive: true });
  await fs.writeFile(
    path.join(root, "Source Systems", "FO Joins.md"),
    `---\nid: source_d365_fo_joins\ntitle: FO joins\ndomain: source\nlayer: agnostic\nartifact: join_map\ntechnology: d365_fo\nstatus: active\n---\n\n${FO_JOINS}`,
    "utf8",
  );
}

function catalog(): Catalog {
  const rows = [
    "TABLE_SCHEMA,TABLE_NAME,COLUMN_NAME,DATA_TYPE,IS_NULLABLE,CHARACTER_MAXIMUM_LENGTH,NUMERIC_PRECISION,NUMERIC_SCALE",
    ...["salesid", "dataareaid", "itemid"].map((c) => `dbo,salesline,${c},nvarchar,NO,20,,`),
    ...["salesid", "custaccount", "invoiceaccount", "dataareaid"].map((c) => `dbo,salestable,${c},nvarchar,NO,20,,`),
    ...["accountnum", "dataareaid"].map((c) => `dbo,custtable,${c},nvarchar,NO,20,,`),
    ...["salesid", "invoiceid", "invoicedate", "numbersequencegroup", "dataareaid"].map((c) => `dbo,custinvoicetrans,${c},nvarchar,NO,20,,`),
    ...["salesid", "invoiceid", "invoicedate", "numbersequencegroup", "dataareaid"].map((c) => `dbo,custinvoicejour,${c},nvarchar,NO,20,,`),
    ...["msdyn_projectid", "msdyn_customer"].map((c) => `dbo,msdyn_project,${c},uniqueidentifier,NO,,,`),
    ...["accountid", "name"].map((c) => `dbo,account,${c},uniqueidentifier,NO,,,`),
  ].join("\n");
  const targets = ["EntityName,AttributeName,ReferencedEntity,ReferencedAttribute", "msdyn_project,msdyn_customer,account,accountid"].join("\n");
  return buildCatalog({ columns: rows, targets }, { capturedAt: "2026-01-01T00:00:00.000Z" });
}

test("join map: From/To tables become relations; comma lists, composite keys, recid notes and 'same N columns' are read", () => {
  const m = parseJoinArticle("source_d365_fo_joins", FO_JOINS);
  const show = m.relations.map((r) => `${r.fromTable}->${r.toTable} ${r.columns.map((c) => c.join("=")).join(",")}`);
  assert.deepEqual(show, [
    "salesline->salestable salesid=salesid",
    "salestable->custtable custaccount=accountnum",
    "salestable->custtable invoiceaccount=accountnum",
    "custinvoicetrans->custinvoicejour salesid=salesid,invoiceid=invoiceid,invoicedate=invoicedate,numbersequencegroup=numbersequencegroup",
    "custtransopen->custtrans refrecid=recid",
    "inventitemgroupitem->inventtable itemid=itemid,itemdataareaid=dataareaid",
    "inventtrans->inventdim inventdimid=inventdimid",
    "projcosttrans->projcategory categoryid=categoryid",
    "projemptrans->projcategory categoryid=categoryid",
  ]);
  assert.ok(m.relations.every((r) => r.source === "source_d365_fo_joins"));
  assert.equal(m.unparsed.length, 2, "a row read in part and a row of prose are kept for the person to read");
  assert.match(m.unparsed[0]!, /order line .*read in part/);
  assert.match(m.unparsed[1]!, /A subledger row/);
});

test("join map: built from the library's join_map articles only, plus the catalog's lookups", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "coop-joins-lib-")));
  try {
    await writeJoinLibrary(root);
    await fs.writeFile(
      path.join(root, "Source Systems", "Not a map.md"),
      `---\nid: other\ntitle: Other\ndomain: source\nlayer: agnostic\nartifact: source_table\ntechnology: d365_fo\nstatus: active\n---\n\n| From | To |\n|---|---|\n| \`a.x\` | \`b.y\` |\n`,
      "utf8",
    );
    const lib = await loadStandardsLibrary(root);
    const map = buildJoinMap(lib, catalog().lookups);
    assert.ok(!map.relations.some((r) => r.fromTable === "a"), "only join_map articles are read");
    assert.ok(map.relations.some((r) => r.fromTable === "msdyn_project" && r.toTable === "account" && r.source === "TargetMetadata"));
    assert.ok(map.unparsed.every((u) => u.startsWith("source_d365_fo_joins: ")));
    assert.deepEqual(buildJoinMap(undefined), { relations: [], unparsed: [] });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("sql names: a.x = b.y in ON and WHERE are join conditions; SET assignments and one-row comparisons are not", () => {
  const names = extractSqlNames(
    [
      "UPDATE s SET s.salesid = l.salesid FROM salestable s JOIN salesline l ON l.salesid = s.salesid AND l.dataareaid = s.dataareaid",
      "SELECT j.invoiceid FROM custinvoicejour j, custinvoicetrans t WHERE t.invoiceid = j.invoiceid AND t.invoicedate >= j.invoicedate",
    ].join("\n"),
  );
  assert.deepEqual(
    names.equalities.map((e) => `${e.left.qualifier}.${e.left.column}=${e.right.qualifier}.${e.right.column}@${e.line}`),
    ["l.salesid=s.salesid@1", "l.dataareaid=s.dataareaid@1", "t.invoiceid=j.invoiceid@2"],
  );
});

test("join check: a listed key passes; a composite key cut short is an error; an unlisted key and a missing dataareaid are warnings", () => {
  const map = parseJoinArticle("source_d365_fo_joins", FO_JOINS);
  const cat = catalog();
  const good = checkSqlJoins(
    "SELECT l.salesid FROM dbo.salesline l JOIN dbo.salestable s ON s.salesid = l.salesid AND s.dataareaid = l.dataareaid\n" +
      "JOIN dbo.custtable c ON c.accountnum = s.invoiceaccount AND c.dataareaid = s.dataareaid",
    map,
    cat,
  );
  assert.deepEqual(good.problems, [], "either listed account key is fine, written either way round");
  assert.equal(good.checkedJoins, 2);

  const cut = checkSqlJoins(
    "SELECT t.invoiceid\nFROM custinvoicetrans t\nJOIN custinvoicejour j ON j.invoiceid = t.invoiceid AND j.salesid = t.salesid AND j.dataareaid = t.dataareaid",
    map,
    cat,
  );
  assert.equal(cut.problems.length, 1);
  assert.equal(cut.problems[0]!.kind, "incomplete_join");
  assert.equal(cut.problems[0]!.severity, "error");
  assert.equal(cut.problems[0]!.line, 3);
  assert.deepEqual(cut.problems[0]!.missing, ["custinvoicetrans.invoicedate = custinvoicejour.invoicedate", "custinvoicetrans.numbersequencegroup = custinvoicejour.numbersequencegroup"]);
  assert.equal(cut.problems[0]!.source, "source_d365_fo_joins");

  const odd = checkSqlJoins("SELECT 1 FROM salestable s JOIN custtable c ON c.accountnum = s.salesid", map, cat);
  assert.deepEqual(
    odd.problems.map((p) => [p.kind, p.severity]),
    [["unlisted_join", "warning"], ["missing_dataareaid", "warning"]],
  );
  assert.deepEqual(odd.problems[0]!.expected, ["salestable.custaccount = custtable.accountnum", "salestable.invoiceaccount = custtable.accountnum"]);

  const noCatalog = checkSqlJoins("SELECT 1 FROM salestable s JOIN custtable c ON c.accountnum = s.custaccount", map);
  assert.deepEqual(noCatalog.problems, [], "without a catalog nothing says which tables are company-specific");

  const outside = checkSqlJoins("WITH x AS (SELECT salesid FROM salesline) SELECT 1 FROM x JOIN salestable s ON s.salesid = x.salesid JOIN gold.dim_customer d ON d.salesid = s.salesid", map, cat);
  assert.deepEqual(outside.problems, []);
  assert.equal(outside.checkedJoins, 0);
  assert.equal(outside.uncheckedJoins, 2, "a CTE and a table outside the map are counted, not passed");
});

test("T-3 comma-separated FROM tables are joined by a WHERE equality", () => {
  const map = parseJoinArticle("source_d365_fo_joins", FO_JOINS);
  const result = checkSqlJoins(
    "SELECT a.salesid FROM salesline a, salestable b WHERE a.salesid = b.salesid",
    map,
  );
  assert.deepEqual(result, { problems: [], checkedJoins: 1, uncheckedJoins: 0 });
});

test("T-3 equality between columns of one row counts as no join", () => {
  const map = parseJoinArticle("source_d365_fo_joins", FO_JOINS);
  const result = checkSqlJoins("SELECT a.salesid FROM salesline a WHERE a.salesid = a.itemid", map);
  assert.deepEqual(result, { problems: [], checkedJoins: 0, uncheckedJoins: 0 });
});

test("T-3 a task and its parent can be joined in either table order", () => {
  const map: JoinMap = {
    relations: [{ fromTable: "task", toTable: "task", columns: [["parent_id", "task_id"]], source: "demo" }],
    unparsed: [],
  };
  for (const from of [
    "task child JOIN task parent ON child.parent_id = parent.task_id",
    "task parent JOIN task child ON child.parent_id = parent.task_id",
  ]) {
    const result = checkSqlJoins("SELECT child.task_id FROM " + from, map);
    assert.deepEqual(result, { problems: [], checkedJoins: 1, uncheckedJoins: 0 }, from);
  }
});

test("catalog_check_sql: join problems sit beside name problems; the join half runs without a catalog", async () => {
  const map = parseJoinArticle("source_d365_fo_joins", FO_JOINS);
  const ctx = { cwd: "/", scope: { allowedWriteRoots: [], writeAuthority: "none" } } as any;
  const sql = "SELECT t.invoiceid, t.wrongcol\nFROM dbo.custinvoicetrans t\nJOIN dbo.custinvoicejour j ON j.invoiceid = t.invoiceid AND j.dataareaid = t.dataareaid";
  const both = (await createCatalogCheckTool(catalog(), undefined, map).execute({ sql }, ctx)) as any;
  assert.equal(both.ok, false);
  assert.deepEqual(both.problems.map((p: any) => p.kind), ["unknown_column", "incomplete_join"]);
  assert.equal(both.checkedJoins, 1);

  const joinsOnly = (await createCatalogCheckTool(undefined, undefined, map).execute({ sql }, ctx)) as any;
  assert.deepEqual(joinsOnly.problems.map((p: any) => p.kind), ["incomplete_join"]);
  assert.match(joinsOnly.catalog, /No metadata catalog/);

  const neither = (await createCatalogCheckTool(undefined, undefined, { relations: [], unparsed: [] }).execute({ sql }, ctx)) as any;
  assert.equal(neither.unavailable, true);
});

test("daemon: catalog_check_sql holds a script's joins against the synced join map", async () => {
  const fx = await makeFixture("coop-joins-daemon-");
  let d: Daemon | undefined;
  try {
    await writeJoinLibrary(upstreamCheckoutDir(path.join(fx.tmp, "machine"), STANDARDS_SOURCE_ID));
    await fs.writeFile(path.join(fx.repoRoot, "invoices.sql"), "SELECT t.invoiceid\nFROM custinvoicetrans t\nJOIN custinvoicejour j ON j.invoiceid = t.invoiceid\n", "utf8");
    d = await startDaemon(fx);
    await createSession(d, fx, "s_join");
    const stream = await openStream(d, "s_join");
    let result = "";
    fx.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("catalog_check_sql", { path: "invoices.sql" }), { stopReason: "toolUse" }),
      (context) => {
        result = JSON.stringify(context.messages.filter((m) => m.role === "toolResult").at(-1)?.content ?? null);
        return fauxAssistantMessage(fauxText("Fixed."));
      },
    ]);
    assert.equal((await call(d, "POST", "/v1/sessions/s_join/turns", { requestId: "t1", text: "Check invoices.sql" })).status, 200);
    await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);
    assert.match(result, /incomplete_join/, result.slice(0, 400));
    assert.match(result, /custinvoicetrans.numbersequencegroup = custinvoicejour.numbersequencegroup/);
    assert.match(result, /\\"ok\\":false/);
  } finally {
    await cleanup(d, fx);
  }
});

test("S-3: composite cells preserve optional separators and reject malformed input in linear time", () => {
  const header = "| From | To |\n|---|---|\n";
  const valid = parseJoinArticle("fixture", header + "| `t` (`a``b` ,\t`c` ,) | `u`, same three columns |");
  assert.deepEqual(valid.relations[0]?.columns, [["a", "a"], ["b", "b"], ["c", "c"]]);
  const bad = header + "| `t` (" + "`a`  ".repeat(100_000) + "! | `u.c` |";
  const start = performance.now();
  const parsed = parseJoinArticle("fixture", bad);
  const elapsed = performance.now() - start;
  assert.equal(parsed.unparsed.length, 1);
  assert.ok(elapsed < 250, `composite parse took ${elapsed.toFixed(1)} ms`);
});

test("sweep: join checks avoid rescanning all table references per equality", () => {
  const statement = "SELECT a.x FROM a JOIN b ON a.x = b.x;\n";
  const count = Math.ceil(100_000 / statement.length);
  const map = parseJoinArticle("fixture", "| From | To |\n| `a.x` | `b.x` |");
  const start = performance.now();
  const result = checkSqlJoins(statement.repeat(count), map);
  const time = performance.now() - start;
  assert.deepEqual(result.problems, []);
  assert.equal(result.checkedJoins, count);
  assert.ok(time < 250, `join checking took ${time.toFixed(1)} ms`);
});

test("sweep: repeated empty join-map separators and blank rows do not multiply work", () => {
  const header = "| From | To |\n";
  const body = header + "| `a.x`" + ",".repeat(5 * 1024 * 1024) + " | `b.y` |\n";
  const start = performance.now();
  const result = parseJoinArticle("fixture", body + "\n".repeat(5 * 1024 * 1024) + "| `c.x` | `d.y` |");
  assert.equal(result.relations.length, 1);
  assert.match(result.unparsed[0] ?? "", /read in part/);
  assert.ok(performance.now() - start < 250);
});

test("sweep: join-map expansion has a per-article pair budget with a partial-read note", () => {
  const from = Array.from({ length: 2_000 }, (_, i) => "`a" + i + ".x`").join(", ");
  const to = Array.from({ length: 2_000 }, (_, i) => "`b" + i + ".y`").join(", ");
  const start = performance.now();
  const result = parseJoinArticle("fixture", `| From | To |\n| ${from} | ${to} |`);
  assert.equal(result.relations.length, 10_000);
  assert.match(result.unparsed[0] ?? "", /expansion budget/);
  assert.ok(performance.now() - start < 250);
});

test("join checker sweep: 100,000 SQL characters with many reused aliases stay under 250 ms", () => {
  const statement = "SELECT 1 FROM dbo.salesline a JOIN dbo.salestable b ON a.salesid=b.salesid;\n";
  const sql = statement.repeat(Math.floor(100_000 / statement.length)).padEnd(100_000);
  const map = parseJoinArticle("source_d365_fo_joins", FO_JOINS);
  const start = performance.now();
  const checked = checkSqlJoins(sql, map);
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 250, `alias and relation lookup took ${elapsed.toFixed(1)} ms`);
  assert.equal(checked.checkedJoins, Math.floor(100_000 / statement.length));
  assert.deepEqual(checked.problems, []);
});

test("join checker sweep: a large relation map is indexed once for an entire script", () => {
  const statement = "SELECT 1 FROM dbo.salesline a JOIN dbo.salestable b ON a.salesid=b.salesid;\n";
  const sql = statement.repeat(Math.floor(100_000 / statement.length)).padEnd(100_000);
  const map = parseJoinArticle("source_d365_fo_joins", FO_JOINS);
  for (let i = 0; i < 40_000; i++) {
    map.relations.push({ ...map.relations[0]!, fromTable: `fake_from_${i}`, toTable: `fake_to_${i}` });
  }
  const start = performance.now();
  const checked = checkSqlJoins(sql, map);
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 250, `relation lookup took ${elapsed.toFixed(1)} ms`);
  assert.equal(checked.checkedJoins, Math.floor(100_000 / statement.length));
  assert.deepEqual(checked.problems, []);
});

test("join checker sweep: long scripts without any qualified equality skip join extraction", () => {
  const map = parseJoinArticle("source_d365_fo_joins", FO_JOINS);
  for (const sql of [",".repeat(99_999) + "!", ".".repeat(99_999) + "!", "=".repeat(99_999) + "!"]) {
    const start = performance.now();
    assert.deepEqual(checkSqlJoins(sql, map), { problems: [], checkedJoins: 0, uncheckedJoins: 0 });
    assert.ok(performance.now() - start < 250, "a script without a possible qualified equality should be cheap");
  }
});
