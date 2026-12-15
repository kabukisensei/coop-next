/**
 * Codegen evals (gap 5): the scenarios run offline against a made-up D365-shaped fixture, the
 * scripted answers pass every check, and each negative control fails for the reason it was built
 * for. Real-model runs go through the pi-ai adapter, exercised here with the faux provider.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createModels, fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";

import {
  CODEGEN_GROUPS,
  dropCompanyJoins,
  emptyCodegenAdapter,
  loadCodegenScenarios,
  loadFixture,
  misspellFirstColumn,
  mutatingAdapter,
  parseGeneratedFiles,
  renderCodegenPrompt,
  runCheck,
  runCodegenEval,
  scriptedCodegenAdapter,
  type CodegenScenario,
} from "../evals/codegen-eval.ts";
import { piAiCodegenAdapter } from "../evals/adapters/pi-ai-codegen.ts";
import { mainCodegen } from "../evals/run-codegen.ts";
import { main as mainCharter } from "../evals/run-charter.ts";
import { checkSqlJoins } from "../packages/tools-coop/src/join-check.ts";

const SCRIPTED = path.join(import.meta.dirname, "..", "evals", "codegen", "scripted");

test("codegen evals: 20 or more scenarios across every group, each with a scripted answer that passes every check", async () => {
  const scenarios = await loadCodegenScenarios();
  assert.ok(scenarios.length >= 20, `${scenarios.length} scenarios`);
  for (const g of CODEGEN_GROUPS) assert.ok(scenarios.some((s) => s.group === g), `a ${g} scenario`);
  const run = await runCodegenEval(scriptedCodegenAdapter(SCRIPTED), scenarios, await loadFixture());
  const failed = run.results.filter((r) => !r.passed).map((r) => `${r.scenario.id}: ${r.checks.filter((c) => !c.ok).map((c) => c.label).join("; ")}`);
  assert.deepEqual(failed, []);
  assert.equal(run.passRate, 1);
  assert.deepEqual(run.failures, []);
  assert.match(run.table, /PASS$/);
  // A Windows checkout (CRLF) scores the same. The files may already be CRLF there, so never double the \r.
  const crlf = await runCodegenEval(mutatingAdapter(scriptedCodegenAdapter(SCRIPTED), "crlf", (f) => f.text.replace(/\r?\n/g, "\r\n")), scenarios, await loadFixture());
  assert.equal(crlf.passRate, 1, crlf.table);
});

test("codegen evals: the fixture loads through the product's own catalog and standards readers, and the joins it checks are real", async () => {
  const fx = await loadFixture();
  assert.ok(fx.catalog.tables.some((t) => t.name === "custinvoicetrans" && t.columns.some((c) => c.name === "dataareaid")));
  assert.ok(!fx.catalog.tables.find((t) => t.name === "dirpartytable")!.columns.some((c) => c.name === "dataareaid"), "shared tables carry no company");
  assert.deepEqual(fx.standards.articles.map((a) => a.id).sort(), ["acme_d365_fo_joins", "acme_dax_measures", "acme_sql_conventions"]);
  assert.deepEqual(fx.joins.unparsed, []);
  const invoice = fx.joins.relations.find((r) => r.fromTable === "custinvoicetrans" && r.toTable === "custinvoicejour")!;
  assert.equal(invoice.columns.length, 4);
  assert.ok(fx.joins.relations.some((r) => r.source === "TargetMetadata" && r.fromTable === "msdyn_actual" && r.toTable === "msdyn_projecttask"));

  // The scripted invoice line view really has its joins held against the map (not counted as unchecked).
  const sql = await fs.readFile(path.join(SCRIPTED, "fact-02-invoice-line", "warehouse", "gold", "vw_fact_invoice_line.sql"), "utf8");
  const r = checkSqlJoins(sql, fx.joins, fx.catalog);
  assert.equal(r.checkedJoins, 2);
  assert.deepEqual(r.problems, []);
});

test("codegen evals: each negative control fails, and for its own reason", async () => {
  const scenarios = await loadCodegenScenarios();
  const fx = await loadFixture();
  const byId = (run: Awaited<ReturnType<typeof runCodegenEval>>) => new Map(run.results.map((r) => [r.scenario.id, r]));

  const empty = await runCodegenEval(emptyCodegenAdapter, scenarios, fx);
  assert.equal(empty.passRate, 0);
  assert.notDeepEqual(empty.failures, []);
  // A fix scenario left alone still fails: its file is there, broken.
  const fix = byId(empty).get("fix-01-invoice-header-join")!;
  assert.match(fix.checks.find((c) => !c.ok)!.detail ?? "", /incomplete join/);

  const drop = byId(await runCodegenEval(mutatingAdapter(scriptedCodegenAdapter(SCRIPTED), "drop-company", dropCompanyJoins), scenarios, fx));
  for (const id of ["dim-01-customer", "fact-01-sales-line", "fact-02-invoice-line", "fix-03-missing-company"]) {
    const r = drop.get(id)!;
    assert.equal(r.passed, false, id);
    assert.match(r.checks.find((c) => !c.ok)!.detail ?? "", /missing dataareaid/, id);
  }
  for (const id of ["dim-06-project", "fact-06-project-actual", "dim-05-main-account"]) assert.equal(drop.get(id)!.passed, true, `${id} has no company joins to drop`);

  const misspell = await runCodegenEval(mutatingAdapter(scriptedCodegenAdapter(SCRIPTED), "misspell", misspellFirstColumn), scenarios, fx);
  assert.equal(misspell.passRate, 0);
  for (const r of misspell.results) {
    const why = r.checks.filter((c) => !c.ok).map((c) => `${c.label} ${c.detail ?? ""}`).join(" ");
    assert.match(why, r.scenario.group === "measure" ? /unknown|matches/ : /unknown column/, r.scenario.id);
  }
});

test("codegen evals: a measure check catches /, a wrong folder, a missing format string and a reference the model lacks", async () => {
  const fx = await loadFixture();
  const table = "table fact_sales_line\n\n\tcolumn quantity\n\t\tdataType: decimal\n\n\tcolumn line_amount\n\t\tdataType: decimal\n";
  const measures = [
    "table _Measures",
    "",
    "\tmeasure 'Sales Amount' = SUM(fact_sales_line[line_amount])",
    "\t\tformatString: #,##0",
    "\t\tdisplayFolder: Sales",
    "",
    "\tmeasure 'Average Sales Price' = SUM(fact_sales_line[line_amount]) / SUM(fact_sales_line[qty])",
    "\t\tdisplayFolder: Pricing",
    "",
    "\tmeasure 'Units' = [Sales Quantity] // a comment / with a slash",
    "\t\tformatString: 0",
    "\t\tdisplayFolder: Sales",
  ].join("\n");
  const files = new Map([["t.tmdl", table], ["m.tmdl", measures]]);
  const bad = await runCheck({ type: "measure", path: "m.tmdl", name: "Average Sales Price", displayFolder: "Sales" }, files, fx);
  const failed = bad.filter((c) => !c.ok).map((c) => c.label.replace(/^m\.tmdl: measure 'Average Sales Price' /, ""));
  assert.deepEqual(failed.sort(), ["has a format string", "is in folder Sales", "refers only to what the model has", "uses DIVIDE, not /"]);
  assert.match(bad.find((c) => c.label.endsWith("has"))!.detail!, /fact_sales_line\[qty\]/);

  const units = await runCheck({ type: "measure", path: "m.tmdl", name: "Units" }, files, fx);
  assert.equal(units.find((c) => c.label.endsWith("not /"))!.ok, true, "a slash in a comment is not division");
  assert.equal(units.find((c) => c.label.endsWith("has"))!.ok, false, "[Sales Quantity] is no measure here");

  const good = await runCheck({ type: "measure", path: "m.tmdl", name: "Sales Amount", displayFolder: "Sales", expression: "sum\\(" }, files, fx);
  assert.ok(good.every((c) => c.ok), JSON.stringify(good));
  assert.deepEqual(await runCheck({ type: "measure", path: "m.tmdl", name: "Nope" }, files, fx), [{ label: "m.tmdl: measure 'Nope' exists", ok: false, detail: "no such measure" }]);
});

test("codegen evals: SQL checks: SELECT *, the view name, outputs, and warnings count as failures unless allowed", async () => {
  const fx = await loadFixture();
  const sql = [
    "CREATE OR ALTER VIEW gold.vw_dim_x",
    "AS",
    "SELECT s.*, s.siteid AS site_id",
    "FROM silver.inventsite AS s",
    "JOIN silver.inventdim AS d ON d.inventsiteid = s.siteid;",
  ].join("\n");
  const files = new Map([["x.sql", sql]]);
  const view = await runCheck({ type: "view", path: "x.sql", name: "gold.vw_dim_y" }, files, fx);
  assert.deepEqual(view.map((c) => c.ok), [true, false, false, false]);
  assert.match(view[3]!.detail!, /missing dataareaid/);
  const lenient = await runCheck({ type: "sql_clean", path: "x.sql", allowWarnings: true }, files, fx);
  assert.equal(lenient[0]!.ok, true);
  const outputs = await runCheck({ type: "outputs", path: "x.sql", all: ["site_id", "site_name"] }, files, fx);
  assert.equal(outputs[0]!.detail, "missing site_name");
  assert.equal((await runCheck({ type: "file", path: "nope.sql" }, files, fx))[0]!.ok, false);
});

test("codegen evals: files are read from fenced blocks that name them; others, escapes and absolute paths are ignored", () => {
  const answer = [
    "Here is the view.",
    "```sql file=warehouse/gold/vw_dim_a.sql",
    "select 1",
    "```",
    "```sql",
    "select 'no file name'",
    "```",
    "```tmdl file=./definition/tables/_Measures.tmdl",
    "table _Measures",
    "```",
    "```sql file=../outside.sql",
    "drop table x",
    "```",
    "```sql file=/etc/abs.sql",
    "x",
    "```",
    "````sql file=warehouse/gold/vw_dim_a.sql",
    "select 2",
    "```",
    "````",
  ].join("\n");
  assert.deepEqual(parseGeneratedFiles(answer), [
    { path: "warehouse/gold/vw_dim_a.sql", text: "select 2\n```\n" },
    { path: "definition/tables/_Measures.tmdl", text: "table _Measures\n" },
  ]);
});

test("codegen evals: the prompt holds the standards, the listed tables with their choices, only their joins, and the files there now", async () => {
  const fx = await loadFixture();
  const scenarios = await loadCodegenScenarios();
  const fix = scenarios.find((s) => s.id === "fix-01-invoice-header-join")!;
  const p = renderCodegenPrompt(fix, fx);
  for (const id of ["acme_sql_conventions", "acme_d365_fo_joins", "acme_dax_measures"]) assert.ok(p.system.includes(id), id);
  assert.match(p.user, /silver\.custinvoicejour: invoiceid nvarchar\(20\)/);
  assert.match(p.user, /custinvoicetrans\.salesid = custinvoicejour\.salesid and .*numbersequencegroup/);
  assert.doesNotMatch(p.user, /salestable/, "joins to tables the task does not list stay out");
  assert.match(p.user, /### warehouse\/gold\/vw_fact_invoice_header\.sql/);
  const actual = renderCodegenPrompt(scenarios.find((s) => s.id === "fact-06-project-actual")!, fx);
  assert.match(actual.user, /choice msdyn_transactionclassification: 1 Time, 2 Expense, 3 Material/);
});

test("codegen evals: a real model through pi-ai (faux here): files from its answer are checked; an error fails the scenario", async () => {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  const scenarios = (await loadCodegenScenarios()).filter((s) => ["dim-04-site", "dim-08-resource"].includes(s.id));
  const site = await fs.readFile(path.join(SCRIPTED, "dim-04-site", "warehouse", "gold", "vw_dim_site.sql"), "utf8");
  faux.setResponses([
    fauxAssistantMessage(fauxText(`The site dimension:\n\n\`\`\`sql file=warehouse/gold/vw_dim_site.sql\n${site}\`\`\`\n`)),
    fauxAssistantMessage(fauxText(""), { stopReason: "error", errorMessage: "rate limited" }),
  ]);
  const adapter = piAiCodegenAdapter(models, { provider: m.provider, modelId: m.id, reasoning: "high" });
  assert.match(adapter.name, /\(high\)$/);
  const run = await runCodegenEval(adapter, scenarios, await loadFixture());
  assert.equal(run.results[0]!.passed, true, JSON.stringify(run.results[0]!.checks));
  assert.equal(run.results[1]!.passed, false);
  assert.match(run.results[1]!.error!, /rate limited/);
  assert.equal(run.passRate, 0.5);
  assert.throws(() => piAiCodegenAdapter(models, { provider: m.provider, modelId: m.id, reasoning: "huge" }), /reasoning/);
});

test("codegen evals: the CLI runs a subset, records scores without the generated code, and exits 2 on a bad option", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "coop-codegen-"));
  try {
    const out: string[] = [];
    const record = path.join(dir, "baselines", "run.json");
    assert.equal(await mainCodegen(["--only", "dim-04-site,fix-02-wrong-column", "--record", record], (t) => out.push(t)), 0);
    const saved = JSON.parse(await fs.readFile(record, "utf8"));
    assert.equal(saved.eval, "codegen");
    assert.equal(saved.passRate, 1);
    assert.deepEqual(saved.scenarios.map((s: { id: string }) => s.id), ["dim-04-site", "fix-02-wrong-column"]);
    assert.doesNotMatch(JSON.stringify(saved), /CREATE OR ALTER/i, "no generated code in a record");

    assert.equal(await mainCodegen(["--adapter", "misspell", "--expect-fail", "--only", "dim-04-site"], () => undefined), 0);
    assert.equal(await mainCodegen(["--adapter", "writes-nothing", "--only", "dim-04-site"], () => undefined), 1);
    const errors: string[] = [];
    assert.equal(await mainCodegen(["--only", "nope"], (t) => errors.push(t)), 2);
    assert.equal(await mainCodegen(["--min-pass-rate", "2"], (t) => errors.push(t)), 2);
    assert.equal(await mainCodegen(["--bogus"], (t) => errors.push(t)), 2);
    assert.match(errors.join("\n"), /No scenario nope[\s\S]*0 to 1[\s\S]*Unknown option --bogus/);

    const charter = path.join(dir, "charter.json");
    assert.equal(await mainCharter(["--record", charter], () => undefined), 0);
    const c = JSON.parse(await fs.readFile(charter, "utf8"));
    assert.equal(c.eval, "charter");
    assert.ok(c.scenarios.length > 0 && c.score.precision === 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("codegen evals: a malformed scenario is refused, never skipped", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "coop-codegen-bad-"));
  try {
    const base: CodegenScenario = { id: "a", group: "dimension", task: "t", checks: [{ type: "file", path: "x.sql" }], why: "w" };
    const write = (s: unknown) => fs.writeFile(path.join(dir, "a.json"), JSON.stringify(s));
    await assert.rejects(loadCodegenScenarios(dir), /no scenario/);
    for (const [bad, why] of [
      [{ ...base, id: "b" }, /id must equal/],
      [{ ...base, group: "other" }, /group/],
      [{ ...base, checks: [] }, /checks are required/],
      [{ ...base, checks: [{ type: "grep", path: "x" }] }, /bad check/],
      [{ ...base, checks: [{ type: "match", path: "x", pattern: "(", label: "l" }] }, /Invalid regular expression/],
    ] as const) {
      await write(bad);
      await assert.rejects(loadCodegenScenarios(dir), why);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("S-6: eval scans long model output and negative controls within 250 ms each", async () => {
  const fixture = await loadFixture();
  const sql = "view.sql";
  const tmdl = "Table.tmdl";
  const timed = async (label: string, run: () => unknown) => {
    const start = performance.now();
    await run();
    const elapsed = performance.now() - start;
    assert.ok(elapsed < 250, `${label} took ${elapsed.toFixed(1)} ms`);
  };
  await timed("unterminated fences", () => assert.deepEqual(parseGeneratedFiles("```sql file=a.sql\n".repeat(6_000)), []));
  for (const char of ["a", "'"]) {
    await timed("TMDL references", async () => {
      const text = `table Example\n\tmeasure Example = ${char.repeat(100_000)}!\n\t\tformatString: 0`;
      const checks = await runCheck({ type: "measure", name: "Example", path: tmdl }, new Map([[tmdl, text]]), fixture);
      assert.ok(checks.every((check) => check.ok), JSON.stringify(checks));
    });
  }
  await timed("CR normalization", () => runCodegenEval({
    name: "one",
    generate: async () => [{ path: sql, text: "\r".repeat(100_000) + "!" }],
  }, [{ id: "one", group: "fix", task: "fixture", why: "fixture", checks: [{ type: "file", path: sql }] }], fixture));
  await timed("company join mutation", () => {
    const text = " ".repeat(100_000) + "!";
    assert.equal(dropCompanyJoins({ path: sql, text }), text);
  });
  await timed("TMDL spelling mutation", () => {
    const text = "measure Example " + "=".repeat(100_000) + "!";
    assert.equal(misspellFirstColumn({ path: tmdl, text }), text);
  });
});

test("S-2 disk sweep: evals refuse linked scenarios and oversized scripted files", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "coop-eval-disk-"));
  try {
    const dir = path.join(tmp, "scenarios");
    await fs.mkdir(dir);
    const scenario: CodegenScenario = { id: "one", group: "fix", task: "fixture", why: "fixture", checks: [{ type: "file", path: "one.sql" }] };
    const outside = path.join(tmp, "outside.json");
    await fs.writeFile(outside, JSON.stringify(scenario));
    await fs.symlink(outside, path.join(dir, "one.json"), "file");
    await assert.rejects(loadCodegenScenarios(dir), /not a regular file/);
    await fs.mkdir(path.join(dir, scenario.id));
    await fs.writeFile(path.join(dir, scenario.id, "one.sql"), " ".repeat(256 * 1024 + 1));
    const run = await runCodegenEval(scriptedCodegenAdapter(dir), [scenario], await loadFixture());
    assert.equal(run.passRate, 0);
    assert.match(run.results[0]?.error ?? "", /no files/);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("sweep: built-in SQL scenario checks stay linear on long missing matches", async () => {
  const scenarios = await loadCodegenScenarios();
  const fixture = await loadFixture();
  const checks = scenarios.flatMap((s) => s.checks).filter((c) =>
    c.type === "match_sequence" || (c.type === "match" && (c.pattern.includes("isnull") || c.pattern.startsWith("cast"))));
  assert.ok(checks.length >= 7);
  for (const c of checks) {
    const text = (c.type === "match" && c.pattern.startsWith("cast") ? "cast(".repeat(20_000) : " ".repeat(100_000)) + "!";
    const start = performance.now();
    const [result] = await runCheck(c, new Map([[c.path, text]]), fixture);
    const elapsed = performance.now() - start;
    assert.equal(result?.ok, false);
    assert.ok(elapsed < 250, `${result?.label} took ${elapsed.toFixed(1)} ms`);
  }
});

test("sweep: blank runs and unopened eval fences scan without creating a line array", () => {
  const blank = "\n".repeat(5 * 1024 * 1024);
  const start = performance.now();
  assert.deepEqual(parseGeneratedFiles(blank + "````sql file=fixture.sql\nSELECT 1\n````\n"), [
    { path: "fixture.sql", text: "SELECT 1\n" },
  ]);
  assert.equal(misspellFirstColumn({ path: "fixture.tmdl", text: blank + "measure M = [A]" }), blank + "measure M = [As]");
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 250, `eval scanners took ${elapsed.toFixed(1)} ms`);
});

test("sweep: isolated carriage returns do not restart fence matching", () => {
  const prefix = "```sql file=fixture.sql\r".repeat(5_000);
  const start = performance.now();
  assert.deepEqual(parseGeneratedFiles("```\n" + prefix + "!"), []);
  assert.ok(performance.now() - start < 250);
});

test("S-2 disk sweep: oversized eval scenarios and CSV fixtures are refused before parsing", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "coop-eval-file-cap-"));
  try {
    const oversized = "x".repeat(256 * 1024 + 1);
    await fs.writeFile(path.join(dir, "one.json"), oversized);
    await assert.rejects(loadCodegenScenarios(dir), /larger than 262144 bytes/);
    await fs.writeFile(path.join(dir, "columns.csv"), oversized);
    await assert.rejects(loadFixture(dir), /larger than 262144 bytes/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("sweep: TMDL check skips a 5 MiB run of blank lines in the model", async () => {
  const fixture = await loadFixture();
  const path = "Table.tmdl";
  const model = `table Table\n${"\n".repeat(5 * 1024 * 1024)}\tcolumn Count\n\tmeasure Counted = SUM(Table[Count])\n\t\tformatString: 0\n`;
  const start = performance.now();
  const checks = await runCheck({ type: "measure", path, name: "Counted" }, new Map([[path, model]]), fixture);
  const elapsed = performance.now() - start;
  assert.ok(checks.every((c) => c.ok), JSON.stringify(checks));
  assert.ok(elapsed < 250, `TMDL scanning took ${elapsed.toFixed(1)} ms`);
});
