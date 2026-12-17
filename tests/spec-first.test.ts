/**
 * Spec-first modeling: `propose_spec` checks a structured spec against the catalog, the join map and
 * the standards, records a clean one, and the verify step holds the staged change set against it.
 * The guides reach the model when a message starts with their command. The fixture is the made-up
 * D365 catalog the codegen evals use.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";

import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";

import { loadFixture } from "../evals/codegen-eval.ts";
import {
  checkSpec,
  createProposeSpecTool,
  isSafeRepoPath,
  normalizeRepoPath,
  PROPOSE_SPEC_DESCRIPTION,
  readSpec,
  renderSpec,
  SpecStore,
  type ModelingSpec,
} from "../packages/tools-coop/src/index.ts";
import { changeSetHash, makeHop, type ChangeSet } from "../packages/runtime/src/change-set.ts";
import { specVerifier, verifyChangeSet } from "../packages/runtime/src/verify.ts";
import { COOP_TOOL_PARAMETERS } from "../packages/runtime/src/durable-adapter.ts";
import { expandGuideCommand, GUIDE_COMMANDS, MODELING_GUIDES } from "../packages/runtime/src/guides.ts";
import { filterSlashAutocomplete } from "../apps/tui/src/index.ts";
import { call, cleanup, createSession, makeFixture, openStream, opsOf, startDaemon, textOf, waitFor, type Daemon } from "./daemon-helpers.ts";

const SCRIPTED_DIR = path.join(import.meta.dirname, "..", "evals", "codegen", "scripted");
const enc = (text: string) => new TextEncoder().encode(text);

function setOf(files: Record<string, string>, root = "/repo"): ChangeSet {
  const hops = Object.entries(files).map(([rel, text]) => makeHop(path.join(root, rel), rel, false, "create", undefined, enc(text)));
  return { hops, hash: changeSetHash(hops) };
}

const CUSTOMER_FILE = "warehouse/gold/vw_dim_customer.sql";

function customerSpec(): ModelingSpec {
  return readSpec({
    kind: "dimension",
    goal: "One row per customer account per company, for slicing sales by customer.",
    object: "gold.vw_dim_customer",
    file: CUSTOMER_FILE,
    grain: "one row per customer account per company",
    keys: ["company", "customer_account"],
    sources: ["silver.custtable", "silver.dirpartytable", "silver.custgroup"],
    columns: [
      { name: "customer_key", from: "CONCAT(company, account)" },
      { name: "company", from: "custtable.dataareaid" },
      { name: "customer_account", from: "custtable.accountnum" },
      { name: "customer_name", from: "dirpartytable.name" },
      { name: "customer_group", from: "custtable.custgroup" },
      { name: "customer_group_name", from: "custgroup.name" },
      { name: "currency_code", from: "custtable.currency" },
    ],
    joins: [
      { left: "silver.custtable", right: "silver.dirpartytable", on: [{ left: "party", right: "recid" }] },
      { left: "silver.custtable", right: "silver.custgroup", type: "left", on: [{ left: "custgroup", right: "custgroup" }, { left: "dataareaid", right: "dataareaid" }] },
    ],
    standards: ["acme_sql_conventions", "acme_d365_fo_joins"],
    edgeCases: ["A customer with no group shows a blank group name."],
    doneWhen: ["The view returns one row per account per company."],
    tests: ["SELECT company, customer_account, COUNT(*) FROM gold.vw_dim_customer GROUP BY company, customer_account HAVING COUNT(*) > 1 returns no rows."],
    assumptions: ["Deleted customers are already gone from silver."],
  });
}

/** The scripted file as LF, whatever the checkout used (a Windows checkout is CRLF), so the edits below match. */
async function scripted(id: string, file: string): Promise<string> {
  return (await fs.readFile(path.join(SCRIPTED_DIR, id, file), "utf8")).replace(/\r\n/g, "\n");
}

test("spec: a clean dimension spec passes every check the fixture can make", async () => {
  const fx = await loadFixture();
  const r = checkSpec(customerSpec(), fx);
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.checked, { sources: 3, columns: 6, joins: 2, standards: 2 });
  assert.deepEqual(r.unchecked, []);
});

test("spec: wrong names, a join cut short, an unknown standard and a missing section are errors", async () => {
  const fx = await loadFixture();
  const spec = customerSpec();
  spec.sources = ["silver.custtable", "silver.dirpartytable", "silver.custgroups"];
  spec.columns![2]!.from = "custtable.acountnum";
  spec.joins![1]!.on = [{ left: "custgroup", right: "custgroup" }];
  spec.joins!.push({ left: "silver.custtable", right: "silver.vendtable", on: [{ left: "accountnum", right: "accountnum" }] });
  spec.standards = ["acme_sql_conventions", "acme_naming"];
  spec.keys = ["customer_number"];
  delete spec.grain;
  spec.file = "../outside.sql";
  const r = checkSpec(spec, fx);
  const errors = r.problems.filter((p) => p.severity === "error").map((p) => `${p.field}: ${p.message}`);
  const has = (re: RegExp) => assert.ok(errors.some((e) => re.test(e)), `expected ${re} in\n${errors.join("\n")}`);
  has(/^file: must be a path inside the repository/);
  has(/^grain: a dimension states its grain/);
  has(/^keys\[0\]: customer_number is not one of the spec's columns/);
  has(/^sources\[2\]: silver\.custgroups is not in the metadata catalog \(did you mean custgroup\b/);
  has(/^columns\[2\]\.from: silver\.custtable has no column acountnum \(did you mean accountnum/);
  has(/^joins\[2\]: silver\.vendtable is not one of the spec's sources/);
  has(/^standards\[1\]: acme_naming is not an article in the standards library/);
  assert.ok(
    r.problems.some((p) => p.severity === "warning" && p.field === "joins[1]" && /missing dataareaid: custtable -> custgroup; missing custtable\.dataareaid = custgroup\.dataareaid/.test(p.message)),
    "the company column left out of a join is flagged",
  );

  // A composite key cut short is an error, as in a staged script.
  const fact = readSpec({
    kind: "fact", goal: "Invoice lines.", object: "gold.vw_fact_invoice_line", file: "warehouse/gold/vw_fact_invoice_line.sql",
    grain: "one row per invoice line", sources: ["silver.custinvoicetrans", "silver.custinvoicejour"],
    columns: [{ name: "invoice_id", from: "custinvoicetrans.invoiceid" }],
    joins: [{ left: "silver.custinvoicetrans", right: "silver.custinvoicejour", on: [{ left: "invoiceid", right: "invoiceid" }, { left: "dataareaid", right: "dataareaid" }] }],
    standards: ["acme_d365_fo_joins"], doneWhen: ["x"], tests: ["y"],
  });
  const cut = checkSpec(fact, fx).problems.filter((p) => p.severity === "error");
  assert.equal(cut.length, 1, JSON.stringify(cut));
  assert.match(cut[0]!.message, /^incomplete join: custinvoicetrans -> custinvoicejour; missing /);
});

test("spec: what each kind needs, and what a machine without a catalog or standards leaves unchecked", () => {
  const measure = readSpec({ kind: "measure", goal: "Sales totals.", object: "_Measures", file: "model/definition/tables/_Measures.tmdl", doneWhen: [], tests: [] });
  const r = checkSpec(measure, {});
  assert.deepEqual(
    r.problems.map((p) => `${p.severity} ${p.field}`),
    ["error doneWhen", "error tests", "error measures", "warning standards"],
  );
  const bare = customerSpec();
  const r2 = checkSpec(bare, {});
  assert.deepEqual(r2.problems.filter((p) => p.severity === "error"), []);
  assert.deepEqual(r2.unchecked, ["standards ids (no standards synced on this machine)", "source tables and columns (no metadata catalog)", "joins (no join map synced on this machine)"]);
  const divides = readSpec({ ...measure, measures: [{ name: "Average Price", expression: "[Sales Amount] / [Sales Quantity]" }], doneWhen: ["x"], tests: ["y"], standards: ["s"] });
  assert.match(checkSpec(divides, {}).problems.map((p) => p.message).join("\n"), /DIVIDE/);
});

test("spec: arguments of the wrong shape are refused before any check", () => {
  assert.throws(() => readSpec({}), /kind is required/);
  assert.throws(() => readSpec({ kind: "cube", goal: "g", object: "o", file: "f" }), /kind must be one of/);
  assert.throws(() => readSpec({ kind: "fact", goal: "g", object: "o", file: "f", columns: ["a"] }), /columns must be a list of objects/);
  assert.throws(() => readSpec({ kind: "fact", goal: "g", object: "o", file: "f", joins: [{ left: "a", right: "b" }] }), /joins\[0\]\.on must list/);
  assert.throws(() => readSpec({ kind: "fact", goal: "g", object: "o", file: "f", joins: [{ left: "a", right: "b", type: "full", on: [{ left: "x", right: "y" }] }] }), /inner or left/);
  assert.equal(isSafeRepoPath("C:\\temp\\x.sql"), false);
  assert.equal(isSafeRepoPath("/etc/x.sql"), false);
  assert.equal(isSafeRepoPath("a\\..\\..\\x.sql"), false);
  assert.equal(isSafeRepoPath("./warehouse/gold/x.sql"), true);
  assert.equal(normalizeRepoPath(".\\warehouse\\gold\\x.sql"), "warehouse/gold/x.sql");
});

test("propose_spec: model-facing text stays compact", () => {
  // The committed context budget is the real guard on the full provider request.
  const MAX_DESCRIPTION_CHARS = 350;
  const MAX_TOTAL_CHARS = 2_700;
  const descriptionChars = PROPOSE_SPEC_DESCRIPTION.length;
  const totalChars = JSON.stringify({
    type: "function",
    name: "propose_spec",
    description: PROPOSE_SPEC_DESCRIPTION,
    parameters: COOP_TOOL_PARAMETERS.propose_spec,
    strict: null,
  }).length;
  assert.ok(
    descriptionChars <= MAX_DESCRIPTION_CHARS && totalChars <= MAX_TOTAL_CHARS,
    `propose_spec description: ${descriptionChars}/${MAX_DESCRIPTION_CHARS}; total: ${totalChars}/${MAX_TOTAL_CHARS}`,
  );
});

test("propose_spec: errors are not recorded; a clean spec is recorded and comes back as the plan to approve", async () => {
  const fx = await loadFixture();
  const store = new SpecStore();
  const tool = createProposeSpecTool(store, fx);
  assert.equal(tool.contract.capability, "read");
  assert.equal(tool.contract.replay, "unsafe");
  const bad = (await tool.execute({ ...customerSpec(), sources: ["silver.custtabel"] } as any, {} as any)) as any;
  assert.equal(bad.recorded, false);
  assert.equal(store.latest(), undefined);
  const good = (await tool.execute(customerSpec() as any, {} as any)) as any;
  assert.equal(good.recorded, true);
  assert.equal(good.specId, "spec-1");
  assert.equal(store.latest()?.spec.object, "gold.vw_dim_customer");
  assert.match(good.plan, /^## Spec spec-1: dimension gold\.vw_dim_customer/);
  const headings = [...good.plan.matchAll(/^### (.+)$/gm)].map((m: RegExpMatchArray) => m[1]);
  assert.deepEqual(headings, ["Goal", "Object", "Grain", "Business key", "Sources", "Columns", "Joins", "Standards", "Edge cases", "Done when", "Test and validation plan", "Assumptions"]);
  assert.match(good.message, /wait for their approval/);
  assert.match(renderSpec(store.latest()!), /LEFT JOIN silver\.custgroup to silver\.custtable on custgroup = custgroup and dataareaid = dataareaid/);
  // The model-facing schema lists the same fields the tool reads.
  const schema = COOP_TOOL_PARAMETERS.propose_spec as { properties: Record<string, unknown>; required?: string[] };
  assert.deepEqual(Object.keys(schema.properties).sort(), Object.keys({ ...customerSpec(), alsoTouches: [], measures: [] }).sort());
  assert.deepEqual([...(schema.required ?? [])].sort(), ["doneWhen", "file", "goal", "kind", "object", "tests"]);
});

test("verify: the change set is held against the latest spec", async () => {
  const store = new SpecStore();
  const verifiers = [specVerifier(store)];
  const sql = await scripted("dim-01-customer", CUSTOMER_FILE);
  assert.deepEqual((await verifyChangeSet(setOf({ [CUSTOMER_FILE]: sql }), verifiers)).checks, [], "no spec, no check");

  store.record(customerSpec());
  const pass = (await verifyChangeSet(setOf({ [CUSTOMER_FILE]: sql }), verifiers)).checks[0]!;
  assert.equal(pass.status, "pass", JSON.stringify(pass.findings));
  assert.match(pass.summary, /spec-1 \(dimension gold\.vw_dim_customer\): the change set matches/);
  const crlf = (await verifyChangeSet(setOf({ [CUSTOMER_FILE]: sql.replace(/\n/g, "\r\n") }), verifiers)).checks[0]!;
  assert.equal(crlf.status, "pass", `a CRLF script matches too: ${JSON.stringify(crlf.findings)}`);

  const drifted = sql.replace("c.currency AS currency_code", "c.currency currency_code").replace("    p.name AS customer_name,\n", "");
  const fail = (await verifyChangeSet(setOf({ [CUSTOMER_FILE]: drifted, "warehouse/gold/scratch.sql": "select 1" }), verifiers)).checks[0]!;
  assert.equal(fail.status, "fail");
  assert.deepEqual(
    fail.findings.map((f) => [f.path, f.severity, f.message]),
    [
      [CUSTOMER_FILE, "error", "the spec's column customer_name is not in the script"],
      [CUSTOMER_FILE, "warning", "column currency_code is not output with an explicit AS currency_code"],
      ["warehouse/gold/scratch.sql", "warning", "outside spec-1: the spec does not name this file"],
    ],
  );
  const elsewhere = (await verifyChangeSet(setOf({ "warehouse/gold/vw_dim_vendor.sql": sql }), verifiers)).checks[0]!;
  assert.equal(elsewhere.status, "fail");
  assert.match(elsewhere.findings[0]!.message, /builds gold\.vw_dim_customer in warehouse\/gold\/vw_dim_customer\.sql, which this change set does not touch/);

  const extraRead = sql.replace("FROM silver.custtable AS c", "FROM silver.custtable AS c\nJOIN silver.vendtable AS v ON v.party = c.party");
  const warn = (await verifyChangeSet(setOf({ [CUSTOMER_FILE]: extraRead }), verifiers)).checks[0]!;
  assert.equal(warn.status, "warn");
  assert.match(warn.findings[0]!.message, /reads silver\.vendtable, which the spec does not list/);
});

test("verify: a measure spec checks the TMDL file declares every measure", async () => {
  const store = new SpecStore();
  const file = "definition/tables/_Measures.tmdl";
  store.record(readSpec({
    kind: "measure", goal: "Sales basics.", object: "_Measures", file, doneWhen: ["x"], tests: ["y"],
    measures: [{ name: "Order Lines" }, { name: "Sales Amount" }, { name: "Net Sales" }],
  }));
  const tmdl = await scripted("measure-01-sales-basics", file);
  const check = (await verifyChangeSet(setOf({ [file]: tmdl }), [specVerifier(store)])).checks[0]!;
  assert.equal(check.status, "fail");
  assert.deepEqual(check.findings.map((f) => f.message), ["the spec's measure Net Sales is not declared in this file"]);
});

test("guides: a message that starts with a guide's command reaches the model as the guide plus the person's words", () => {
  assert.deepEqual(GUIDE_COMMANDS, ["/spec", "/new-dimension", "/new-fact", "/dax-measure"]);
  for (const g of MODELING_GUIDES) assert.match(g.text, /propose_spec/, `${g.command} builds from a spec`);
  const e = expandGuideCommand("/new-fact open sales lines by site");
  assert.equal(e.guide?.command, "/new-fact");
  assert.match(e.text, /^\[\/new-fact: New gold fact\]\n/);
  assert.match(e.text, /The person's request:\nopen sales lines by site$/);
  assert.match(expandGuideCommand("/NEW-FACT").text, /The person gave no details yet/);
  for (const plain of ["/new-factx sales", "please /new-fact", "/learn this", "new-fact"]) assert.deepEqual(expandGuideCommand(plain), { text: plain });
  assert.deepEqual(filterSlashAutocomplete("/new"), ["/new-dimension", "/new-fact"]);
});

test("daemon: a guide command expands for the model only; the transcript shows what the person typed", async () => {
  const fx = await makeFixture("coop-spec-guide-");
  let d: Daemon | undefined;
  try {
    d = await startDaemon(fx);
    await createSession(d, fx, "s_guide");
    const stream = await openStream(d, "s_guide");
    const seen: string[] = [];
    const tools: string[][] = [];
    fx.faux.setResponses([
      (context) => {
        const last = [...context.messages].reverse().find((m) => m.role === "user");
        seen.push(textOf(last?.content));
        // pi-durable offers tools in a system message's `toolsAdded`.
        const added = context.messages.flatMap((m) => ((m.role as string) === "system" ? ((m as { toolsAdded?: { name: string; parameters?: unknown }[] }).toolsAdded ?? []) : []));
        tools.push([...added, ...(context.tools ?? [])].map((t) => t.name));
        return fauxAssistantMessage(fauxText("Which site grain do you want?"));
      },
    ]);
    const typed = "/new-fact open sales lines by site";
    assert.equal((await call(d, "POST", "/v1/sessions/s_guide/turns", { requestId: "t1", text: typed })).status, 200);
    await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);
    assert.match(seen[0]!, /^\[\/new-fact: New gold fact\][\s\S]*propose_spec[\s\S]*The person's request:\nopen sales lines by site$/);
    assert.ok(tools[0]!.includes("propose_spec"), `the tool is offered: ${tools[0]!.join(", ")}`);
    const shown = opsOf(stream, "message_added").map((op) => op.message).find((m) => m.role === "user");
    assert.equal(shown?.text, typed);
  } finally {
    await cleanup(d, fx);
  }
});

test("verify S-10: a file in an unrelated directory cannot satisfy a root-level spec", async () => {
  const store = new SpecStore();
  store.record({ ...customerSpec(), file: "vw_dim_customer.sql" });
  const sql = await scripted("dim-01-customer", CUSTOMER_FILE);
  const file = "scratch/unrelated/vw_dim_customer.sql";
  const verifiers = [specVerifier(store)];
  const check = (await verifyChangeSet(setOf({ [file]: sql }), verifiers)).checks[0]!;
  assert.equal(check.status, "fail");
  assert.deepEqual(check.findings.map(({ path, severity }) => [path, severity]), [
    ["vw_dim_customer.sql", "error"], [file, "warning"],
  ]);

  store.record({ ...customerSpec(), file: "scratch/./unrelated/./vw_dim_customer.sql" });
  assert.equal((await verifyChangeSet(setOf({ [file]: sql }), verifiers)).checks[0]!.status, "pass");
});

test("propose_spec S-11: replaying the same tool call returns the same id", async () => {
  const store = new SpecStore();
  const tool = createProposeSpecTool(store, await loadFixture());
  const first = await tool.execute({ ...customerSpec() }, {} as never) as { specId: string };
  const second = await tool.execute({ ...customerSpec() }, {} as never) as { specId: string };
  assert.equal(first.specId, "spec-1");
  assert.equal(second.specId, first.specId);
  assert.equal(store.all().length, 1);

  store.record({ ...customerSpec(), goal: "A second spec" });
  const earlier = await tool.execute({ ...customerSpec() }, {} as never) as { specId: string };
  assert.equal(earlier.specId, first.specId);
  assert.equal(store.latest()?.id, first.specId);
  assert.equal(store.record({ ...customerSpec(), goal: "A second spec" }).id, "spec-2");
  assert.equal(store.latest()?.id, "spec-2");
});

test("verify: reverting to a retained spec makes its file the one to verify", async () => {
  const store = new SpecStore();
  const a = customerSpec();
  const b = { ...a, file: "warehouse/gold/vw_dim_vendor.sql", object: "gold.vw_dim_vendor" };
  assert.equal(store.record(a).id, "spec-1");
  assert.equal(store.record(b).id, "spec-2");
  assert.equal(store.record(a).id, "spec-1");
  assert.equal(store.get("spec-2")?.spec, b);

  const sql = await scripted("dim-01-customer", CUSTOMER_FILE);
  const verifiers = [specVerifier(store)];
  const pass = (await verifyChangeSet(setOf({ [a.file]: sql }), verifiers)).checks[0]!;
  assert.equal(pass.status, "pass", JSON.stringify(pass.findings));
  assert.equal(store.latest()?.id, "spec-1");
  const fail = (await verifyChangeSet(setOf({ [b.file]: sql }), verifiers)).checks[0]!;
  assert.equal(fail.status, "fail");
  assert.ok(fail.findings.some(({ path, message }) => path === b.file && message.startsWith("outside spec-1:")));
});

for (const [limit, capacity, warningText] of [
  ["count", 20, ""],
  ["UTF-8 bytes", 11, "é".repeat(90_000)],
] as const) {
  test(`SpecStore: a revert refreshes eviction order under the ${limit} cap`, () => {
    const store = new SpecStore();
    const warnings = [{ severity: "warning", field: "goal", message: warningText }] as const;
    const specs = Array.from({ length: capacity + 1 }, (_, i) => ({ ...customerSpec(), goal: `Goal ${i}` }));
    for (const spec of specs.slice(0, capacity)) store.record(spec, [...warnings]);

    assert.equal(store.record(specs[0]!).id, "spec-1");
    assert.equal(store.all().length, capacity);
    assert.equal(store.record(specs[capacity]!, [...warnings]).id, `spec-${capacity + 1}`);
    const retained = store.all();
    assert.equal(retained.length, capacity);
    assert.equal(store.get("spec-2"), undefined);
    assert.equal(retained.at(-2)?.id, "spec-1");
    assert.ok(retained.reduce((sum, entry) => sum + Buffer.byteLength(JSON.stringify(entry)), 0) <= 2 * 1024 * 1024);
  });
}

test("SpecStore S-11: retains only the latest 20 entries and keeps ids increasing", () => {
  const store = new SpecStore();
  for (let i = 1; i <= 22; i++) store.record({ ...customerSpec(), goal: `Goal ${i}` });
  assert.equal(store.all().length, 20);
  assert.equal(store.get("spec-2"), undefined);
  assert.equal(store.all()[0]?.id, "spec-3");
  assert.equal(store.latest()?.id, "spec-22");
});

test("SpecStore S-11: limits retained UTF-8 bytes, including warnings", () => {
  const store = new SpecStore();
  const text = "é".repeat(90_000);
  for (let i = 1; i <= 12; i++) {
    store.record({ ...customerSpec(), goal: `Goal ${i}` }, [{ severity: "warning", field: "goal", message: text }]);
  }
  const entries = store.all();
  assert.equal(entries.length, 11);
  assert.equal(entries[0]?.id, "spec-2");
  assert.equal(store.latest()?.id, "spec-12");
  assert.ok(entries.reduce((sum, entry) => sum + Buffer.byteLength(JSON.stringify(entry)), 0) <= 2 * 1024 * 1024);

  assert.throws(() => store.record({ ...customerSpec(), goal: text.repeat(12) }), /too large/);
  assert.equal(store.latest()?.id, "spec-12");
});

test("spec S-16: repository paths reject Windows aliases and control characters on every platform", () => {
  for (const file of ["a.sql:stream", "CON.sql", "a/NUL.txt", "a/b.sql.", "a /b.sql", "a/b.sql ", "a/x\u0000.sql", "a/x\n.sql", "a/\u007fx.sql", "a/.. /x.sql"]) {
    assert.equal(isSafeRepoPath(file), false, JSON.stringify(file));
  }
  assert.equal(isSafeRepoPath("./warehouse/./gold/vw.sql"), true);
  assert.equal(normalizeRepoPath("./warehouse\\.//gold/./vw.sql"), "warehouse/gold/vw.sql");
  assert.equal(checkSpec(readSpec({ ...customerSpec(), file: "warehouse/gold/vw.sql " }), {}).problems.some((p) => p.field === "file"), true);
  assert.equal(checkSpec(readSpec({ ...customerSpec(), alsoTouches: ["notes.md\n"] }), {}).problems.some((p) => p.field === "alsoTouches[0]"), true);
});

test("spec S-16: catalog checks join columns on bracketed table names containing punctuation", async () => {
  const { buildCatalog } = await import("../packages/config/src/index.ts");
  const catalog = buildCatalog({ columns: [
    "TABLE_SCHEMA,TABLE_NAME,COLUMN_NAME,DATA_TYPE,IS_NULLABLE,CHARACTER_MAXIMUM_LENGTH,NUMERIC_PRECISION,NUMERIC_SCALE",
    'silver,"cust, table",id,int,NO,,,',
    "silver,customer_group,id,int,NO,,,",
  ].join("\n") });
  const checked = checkSpec({
    ...customerSpec(), sources: ["silver.[cust, table]", "silver.customer_group"], columns: [{ name: "customer_key" }], keys: ["customer_key"],
    joins: [{ left: "silver.[cust, table]", right: "silver.customer_group", on: [{ left: "bogus_id", right: "id" }] }],
  }, { catalog });
  assert.ok(checked.problems.some((p) => p.field === "joins[0].on" && p.severity === "error" && p.message.includes("cust, table.bogus_id")));
});

test("guides S-18: punctuation adjoining a guide name is literal input", () => {
  assert.deepEqual(expandGuideCommand("/new-fact!"), { text: "/new-fact!" });
});

test("readSpec S-13 rejects otherwise valid spec arguments above the character limit", async () => {
  const { SPEC_MAX_CHARS } = await import("../packages/tools-coop/src/spec-tools.ts");
  const spec = { ...customerSpec(), goal: "" };
  const room = SPEC_MAX_CHARS - JSON.stringify(spec).length;
  assert.equal(readSpec({ ...spec, goal: "a".repeat(room) }).goal.length, room);
  assert.throws(() => readSpec({ ...spec, goal: "a".repeat(room + 1) }), /longer than/);
});

test("spec verifier sweep: a run of 100,000 blank lines does not stall measure scanning", async () => {
  const store = new SpecStore();
  const file = "model.tmdl";
  store.record({
    kind: "measure", goal: "Add a measure.", object: "Model", file, doneWhen: ["Declared"], tests: ["Inspect"],
    measures: [{ name: "Net Sales" }],
  });
  for (const newline of ["\n", "\r"]) {
    const set = setOf({ [file]: newline.repeat(100_000) + "!\n  measure 'Net Sales' = 1" });
    const start = performance.now();
    const check = (await verifyChangeSet(set, [specVerifier(store)])).checks[0]!;
    assert.ok(performance.now() - start < 250, "blank lines must be scanned in under 250 ms");
    assert.equal(check.status, "pass");
  }
});

test("spec sweep: many joins reuse the same source-name index", () => {
  const sources = Array.from({ length: 2_000 }, (_, i) => `source_${i}`);
  const joins = Array.from({ length: 1_900 }, () => ({ left: sources[0]!, right: sources[1]!, on: [{ left: "id", right: "id" }] }));
  const spec = { ...customerSpec(), sources, joins, columns: [{ name: "customer_key" }], keys: ["customer_key"] };
  assert.ok(JSON.stringify(spec).length >= 100_000);
  const start = performance.now();
  const result = checkSpec(spec, {});
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 250, `source membership checks took ${elapsed.toFixed(1)} ms`);
  assert.deepEqual(result.problems, []);
});

test("spec verifier sweep: many declared aliases share a single SQL scan", async () => {
  const store = new SpecStore();
  const file = "view.sql";
  const columns = Array.from({ length: 3_200 }, (_, i) => ({ name: `col_${i}` }));
  store.record({ kind: "change", goal: "Add columns.", object: "out_view", file, columns, doneWhen: ["Built"], tests: ["Inspect"] });
  const sql = "CREATE VIEW out_view AS SELECT " + columns.map(({ name }) => `1 AS [${name}]`).reverse().join(", ") + " ".repeat(100_000);
  const set = setOf({ [file]: sql });
  const start = performance.now();
  const check = (await verifyChangeSet(set, [specVerifier(store)])).checks[0]!;
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 250, `alias checks took ${elapsed.toFixed(1)} ms`);
  assert.equal(check.status, "pass");

  const missing = setOf({ [file]: "CREATE VIEW out_view AS SELECT " + "a,".repeat(50_000) + "!" });
  const secondStart = performance.now();
  const second = (await verifyChangeSet(missing, [specVerifier(store)])).checks[0]!;
  const failedElapsed = performance.now() - secondStart;
  assert.ok(failedElapsed < 250, `missing alias checks took ${failedElapsed.toFixed(1)} ms`);
  assert.equal(second.status, "fail");
});

test("propose_spec keeps model-supplied control characters and newlines inside one plan line", async () => {
  const store = new SpecStore();
  const tool = createProposeSpecTool(store, { catalogProblem: "unreadable\nsecond line" });
  const result = await tool.execute({
    kind: "change", goal: "Review\n### Forged\u0001 heading", object: "view_name", file: "view.sql",
    tests: ["inspect\r\nresult"], doneWhen: ["Done\u2028next"],
  }, {} as never) as { plan: string; unchecked: string[] };
  assert.match(result.plan, /Review ### Forged heading/);
  assert.match(result.plan, /inspect result/);
  assert.match(result.plan, /Done next/);
  assert.doesNotMatch(result.plan, /\n### Forged|[\u0001\r\u2028]/);
  assert.deepEqual(result.unchecked, ["the catalog could not be read (unreadable second line)"]);
});

test("spec parser sweep: checkSpec rejects a spec over its input limit before parsing its paths and joins", async () => {
  const { SPEC_MAX_CHARS } = await import("../packages/tools-coop/src/spec-tools.ts");
  const source = "[invented].".repeat(Math.ceil(SPEC_MAX_CHARS / 10));
  const spec = { ...customerSpec(), sources: [source] };
  const start = performance.now();
  const checked = checkSpec(spec, {});
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 250, `oversized spec took ${elapsed.toFixed(1)} ms`);
  assert.ok(checked.problems.some((problem) => problem.severity === "error" && /longer than/.test(problem.message)));
  assert.deepEqual(checked.checked, { sources: 0, columns: 0, joins: 0, standards: 0 });
});

test("spec parser sweep: an oversized repository path fails the spec input budget", async () => {
  const { SPEC_MAX_CHARS } = await import("../packages/tools-coop/src/spec-tools.ts");
  assert.equal(isSafeRepoPath("a".repeat(SPEC_MAX_CHARS)), true);
  assert.equal(isSafeRepoPath("a".repeat(SPEC_MAX_CHARS + 1)), false);
});

test("spec prompt sweep: a catalog error passed to the model has a bounded length", async () => {
  const { SPEC_MAX_CHARS } = await import("../packages/tools-coop/src/spec-tools.ts");
  const tool = createProposeSpecTool(new SpecStore(), { catalogProblem: "a".repeat(SPEC_MAX_CHARS + 1) });
  const result = await tool.execute({ ...customerSpec() }, {} as never) as { unchecked: string[] };
  const catalogError = result.unchecked.find((item) => item.startsWith("the catalog could not be read ("))!;
  assert.equal(catalogError.slice("the catalog could not be read (".length, -1).length, SPEC_MAX_CHARS);
});

test("spec parser sweep: stops serializing as soon as text alone exceeds the spec budget", () => {
  const oversized = {
    ...customerSpec(),
    goal: "a".repeat(5 * 1024 * 1024),
    get assumptions(): string[] { assert.fail("fields after an oversized value must not be visited"); },
  };
  assert.throws(() => readSpec(oversized), /longer than/);
  assert.match(checkSpec(oversized, {}).problems[0]!.message, /longer than/);
});

test("spec verifier sweep: quoted output aliases share the scan even when many are missing", async () => {
  const store = new SpecStore();
  const file = "view.sql";
  const columns = Array.from({ length: 3_200 }, (_, i) => ({ name: `column, ${i}` }));
  store.record({ kind: "change", goal: "Add columns.", object: "out_view", file, columns, doneWhen: ["Built"], tests: ["Inspect"] });
  const verifier = specVerifier(store);
  const output = columns.map(({ name }) => `1 AS [${name}]`).join(", ");
  const complete = await verifyChangeSet(setOf({ [file]: "CREATE VIEW out_view AS SELECT " + output }), [verifier]);
  assert.equal(complete.checks[0]?.status, "pass");

  for (const prefix of ["a,", "["]) {
    const set = setOf({ [file]: "CREATE VIEW out_view AS SELECT " + prefix.repeat(100_000 / prefix.length) + "!" });
    const start = performance.now();
    const missing = await verifyChangeSet(set, [verifier]);
    const elapsed = performance.now() - start;
    assert.ok(elapsed < 250, `missing quoted aliases took ${elapsed.toFixed(1)} ms`);
    assert.equal(missing.checks[0]?.status, "fail");
  }

  store.record({ kind: "change", goal: "Add an escaped alias.", object: "out_view", file,
    columns: [{ name: "a]b" }, { name: 'a"b' }], doneWhen: ["Built"], tests: ["Inspect"] });
  const escaped = await verifyChangeSet(setOf({ [file]: 'CREATE VIEW out_view AS SELECT 1 AS [a]]b], 2 AS "a""b"' }), [verifier]);
  assert.equal(escaped.checks[0]?.status, "pass");
});
