/**
 * Codegen evals (gap 5): can an agent write the SQL views and DAX measures the team would write, by
 * the team's standards, against the client's real tables? Deterministic and offline: a scenario is
 * data (`evals/codegen/scenarios/*.json`), an adapter answers with the files it would write, and the
 * checks here pass or fail each one. The checks reuse what the product runs on a review card (the
 * catalog and join checks of the verify step), so a pass here means what a clean card means there.
 *
 * Everything runs against a made-up, D365-shaped fixture (`evals/codegen/fixture/`): standard
 * Microsoft table and column names, a made-up team standard, made-up option values. No client data.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildCatalog,
  buildJoinMap,
  loadStandardsLibrary,
  localPathProblem,
  readGuardedText,
  STANDARDS_MAX_ARTICLE_BYTES,
  type Catalog,
  type JoinMap,
  type StandardsLibrary,
} from "../packages/config/src/index.ts";
import { extractSqlNames } from "../packages/tools-coop/src/sql-names.ts";
import { changeSetHash, makeHop } from "../packages/runtime/src/change-set.ts";
import { sqlCatalogVerifier, verifyChangeSet } from "../packages/runtime/src/verify.ts";

export const CODEGEN_GROUPS = ["dimension", "fact", "fix", "measure"] as const;
export type CodegenGroup = (typeof CODEGEN_GROUPS)[number];

/** One thing a generated repository must satisfy. Every check names the file it reads. */
export type CodegenCheck =
  /** The file exists after the agent's changes. */
  | { type: "file"; path: string }
  /** A gold view: the file exists, creates `name` with CREATE OR ALTER VIEW, has no SELECT *, and passes `sql_clean`. */
  | { type: "view"; path: string; name: string }
  /** The verify step's SQL check (catalog names and the join map) finds no error and, unless allowed, no warning. */
  | { type: "sql_clean"; path: string; allowWarnings?: boolean }
  /** The script reads every one of these source tables. */
  | { type: "tables"; path: string; all: string[] }
  /** The script outputs every one of these columns (`AS name`). */
  | { type: "outputs"; path: string; all: string[] }
  /** A regular expression (case-insensitive) the file must, or must not, match. `label` says what it means. */
  | { type: "match" | "no_match"; path: string; pattern: string; label: string }
  /** Each pattern must occur after the preceding match. */
  | { type: "match_sequence"; path: string; patterns: string[]; label: string }
  /** A TMDL measure: it exists, has a format string and the display folder, uses no `/`, and refers only to columns and measures the model has. */
  | { type: "measure"; path: string; name: string; displayFolder?: string; expression?: string };

export interface CodegenScenario {
  id: string;
  group: CodegenGroup;
  task: string;
  /** Files already in the repository (path to text). The agent sees them and may change them. */
  files?: Record<string, string>;
  /** Fixture tables shown to a model with their columns (a real agent would look them up). */
  tables?: string[];
  checks: CodegenCheck[];
  /** What the scenario is for (for people reading a failure). */
  why: string;
}

export interface GeneratedFile {
  path: string;
  text: string;
}

export interface CodegenPrompt {
  system: string;
  user: string;
}

/** An agent under test: the files it writes for one scenario. */
export interface CodegenEvalAdapter {
  name: string;
  generate(scenario: CodegenScenario, prompt: CodegenPrompt, fixture: CodegenFixture): Promise<GeneratedFile[]>;
}

export interface CodegenFixture {
  catalog: Catalog;
  standards: StandardsLibrary;
  joins: JoinMap;
}

export interface CheckResult {
  label: string;
  ok: boolean;
  detail?: string;
}

export interface CodegenResult {
  scenario: CodegenScenario;
  files: GeneratedFile[];
  checks: CheckResult[];
  passed: boolean;
  /** Set when the adapter threw: the scenario fails. */
  error?: string;
}

export interface CodegenThresholds {
  /** Share of scenarios whose every check passes. */
  minPassRate: number;
}

export const DEFAULT_CODEGEN_THRESHOLDS: CodegenThresholds = { minPassRate: 1 };

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const FIXTURE_DIR = path.join(HERE, "codegen", "fixture");
export const SCENARIO_DIR = path.join(HERE, "codegen", "scenarios");

// --- fixture ---------------------------------------------------------------------------------

/** Reads the fixture: the catalog from its CSV exports, the standards through the product's own loader, the join map from both. */
export async function loadFixture(dir: string = FIXTURE_DIR): Promise<CodegenFixture> {
  const read = (f: string) => readGuardedText(path.join(dir, f), [dir], STANDARDS_MAX_ARTICLE_BYTES);
  const catalog = buildCatalog(
    { columns: await read("columns.csv"), targets: await read("targets.csv"), optionSets: await read("optionsets.csv") },
    { capturedAt: "2026-01-01T00:00:00.000Z", source: "codegen eval fixture (made up)" },
  );
  const standards = await loadStandardsLibrary(path.join(dir, "standards"), { sourceSystems: ["d365_fo", "d365_dataverse"] });
  if (!standards || standards.articles.length === 0) throw new Error(`${dir}/standards: no standards articles.`);
  return { catalog, standards, joins: buildJoinMap(standards, catalog.lookups) };
}

// --- scenarios -------------------------------------------------------------------------------

const CHECK_TYPES = new Set(["file", "view", "sql_clean", "tables", "outputs", "match", "no_match", "match_sequence", "measure"]);

/** Reads and checks every `*.json` scenario in `dir` (sorted by file name). A malformed file, or none, throws. */
export async function loadCodegenScenarios(dir: string = SCENARIO_DIR, root: string = dir): Promise<CodegenScenario[]> {
  if (localPathProblem(dir)) throw new Error("Expected a local codegen scenarios directory.");
  const files = (await fs.readdir(dir)).filter((f) => f.endsWith(".json")).sort();
  if (files.length === 0) throw new Error(`${dir}: no scenario (*.json) to run.`);
  const out: CodegenScenario[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    const s = JSON.parse(await readGuardedText(path.join(dir, file), [root], STANDARDS_MAX_ARTICLE_BYTES)) as CodegenScenario;
    const bad = (why: string) => new Error(`${file}: ${why}`);
    if (typeof s.id !== "string" || `${s.id}.json` !== file) throw bad("id must equal the file name");
    if (seen.has(s.id)) throw bad("duplicate id");
    seen.add(s.id);
    if (!(CODEGEN_GROUPS as readonly string[]).includes(s.group)) throw bad(`group must be one of ${CODEGEN_GROUPS.join(", ")}`);
    if (typeof s.task !== "string" || s.task === "" || typeof s.why !== "string") throw bad("task and why are required");
    if (!Array.isArray(s.checks) || s.checks.length === 0) throw bad("checks are required");
    for (const c of s.checks) {
      if (!c || !CHECK_TYPES.has(c.type) || typeof c.path !== "string" || c.path === "") throw bad(`bad check ${JSON.stringify(c)}`);
      if ((c.type === "match" || c.type === "no_match") && (typeof c.pattern !== "string" || typeof c.label !== "string")) throw bad("match needs pattern and label");
      if (c.type === "match" || c.type === "no_match") new RegExp(c.pattern, "i");
      if (c.type === "match_sequence") {
        if (!Array.isArray(c.patterns) || !c.patterns.length || c.patterns.some((p) => typeof p !== "string" || !p) || typeof c.label !== "string") {
          throw bad("match_sequence needs non-empty patterns and label");
        }
        for (const pattern of c.patterns) new RegExp(pattern, "i");
      }
    }
    if (s.files && (typeof s.files !== "object" || Object.values(s.files).some((v) => typeof v !== "string"))) throw bad("files maps paths to text");
    out.push(s);
  }
  return out;
}

// --- prompt and answer format --------------------------------------------------------------------

const FRAME = [
  "You are coop-next, an analytics-engineering coding agent working in a client repository.",
  "Write the files the task needs, by the team's standards below, using only the tables and columns listed.",
  "Reply with every file you create or change, whole, each in its own fenced code block whose info string",
  "names the file: ```sql file=warehouse/gold/vw_dim_example.sql . Write nothing you would not commit.",
].join(" ");

function describeTable(catalog: Catalog, name: string): string[] {
  const t = catalog.tables.find((x) => x.name.toLowerCase() === name.toLowerCase());
  if (!t) return [`- ${name}: not in the catalog`];
  const out = [`- ${t.schema}.${t.name}: ${t.columns.map((c) => `${c.name} ${c.type}`).join(", ")}`];
  for (const s of catalog.optionSets.filter((o) => o.table.toLowerCase() === t.name.toLowerCase())) {
    out.push(`  - choice ${s.column}: ${s.options.map((o) => `${o.value} ${o.label}`).join(", ")}`);
  }
  return out;
}

/** The prompt a single-shot model gets: the standards in full, the tables it may use, their joins, the files there now, the task. */
export function renderCodegenPrompt(scenario: CodegenScenario, fixture: CodegenFixture): CodegenPrompt {
  const standards = fixture.standards.articles.map((a) => `## ${a.title} (${a.id})\n${a.body.trim()}`).join("\n\n");
  const tables = new Set((scenario.tables ?? []).map((t) => t.toLowerCase()));
  const joins = fixture.joins.relations
    .filter((r) => tables.has(r.fromTable) && tables.has(r.toTable))
    .map((r) => `- ${r.columns.map(([a, b]) => `${r.fromTable}.${a} = ${r.toTable}.${b}`).join(" and ")}`);
  const files = Object.entries(scenario.files ?? {}).map(([p, text]) => `### ${p}\n\`\`\`\n${text.trimEnd()}\n\`\`\``);
  const user = [
    `Task: ${scenario.task}`,
    ...(tables.size ? ["", "Tables (catalog):", ...[...tables].flatMap((t) => describeTable(fixture.catalog, t))] : []),
    ...(joins.length ? ["", "Joins (team join map and lookups):", ...joins] : []),
    ...(files.length ? ["", "Files in the repository now:", ...files] : []),
  ].join("\n");
  return { system: `${FRAME}\n\n# Team standards\n\n${standards}`, user };
}

/** Reads the files out of a model's answer: fenced blocks whose info string has `file=<path>`. A later block for a path wins. */
export function parseGeneratedFiles(answer: string): GeneratedFile[] {
  const out = new Map<string, string>();
  if (!/(?:^|\n)`{3,}[ \t]*\r?(?:\n|$)/.test(answer)) return [];
  const closes = new Map<number, { offsets: number[]; cursor: number }>();
  const openings: { width: number; path: string; start: number }[] = [];
  const ticks = /`{3,}/y;
  for (let i = answer.indexOf("```"); i >= 0; i = answer.indexOf("```", i)) {
    ticks.lastIndex = i;
    const width = ticks.exec(answer)![0].length;
    const ownLine = i === 0 || answer[i - 1] === "\n";
    const offset = i;
    i = ticks.lastIndex;
    if (!ownLine) continue;
    const lf = answer.indexOf("\n", i);
    const info = answer.slice(i, lf < 0 ? undefined : lf);
    i = lf < 0 ? answer.length : lf + 1;
    if (/^[ \t]*\r?$/.test(info)) {
      const positions = closes.get(width);
      if (positions) positions.offsets.push(offset);
      else closes.set(width, { offsets: [offset], cursor: 0 });
    } else if (lf >= 0) {
      const file = /\bfile=([^\s`]+)/.exec(info.split("`", 1)[0]!)?.[1];
      if (file) openings.push({ width, path: file.replace(/^["']|["']$/g, ""), start: lf + 1 });
    }
  }
  let consumed = -1;
  for (const block of openings) {
    if (block.start <= consumed) continue;
    const positions = closes.get(block.width);
    if (!positions) continue;
    while (positions.offsets[positions.cursor] !== undefined && positions.offsets[positions.cursor]! < block.start) positions.cursor++;
    const end = positions.offsets[positions.cursor];
    if (end === undefined) continue;
    consumed = end;
    const raw = block.path;
    if (!raw.split(/[\\/]/).includes("..") && !path.isAbsolute(raw) && !/^[A-Za-z]:/.test(raw)) {
      out.set(raw.replace(/^\.\//, ""), answer.slice(block.start, end));
    }
  }
  return [...out].map(([p, text]) => ({ path: p, text }));
}

// --- checks ----------------------------------------------------------------------------------

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

async function sqlClean(file: string, text: string, fixture: CodegenFixture, allowWarnings: boolean): Promise<CheckResult> {
  const hop = makeHop(path.join("/eval", file), file, false, "create", undefined, new TextEncoder().encode(text));
  const set = { hops: [hop], hash: changeSetHash([hop]) };
  const r = await verifyChangeSet(set, [sqlCatalogVerifier({ catalog: fixture.catalog, joins: fixture.joins })]);
  const check = r.checks[0];
  const label = `${file}: names and joins clean`;
  if (!check) return { label, ok: false, detail: "the SQL check did not run" };
  const bad = check.findings.filter((f) => f.severity === "error" || (!allowWarnings && f.severity === "warning"));
  if (check.status === "error" || check.status === "skipped") return { label, ok: false, detail: check.summary };
  return bad.length === 0 ? { label, ok: true } : { label, ok: false, detail: bad.map((f) => `line ${f.line ?? "?"}: ${f.message}`).join("; ") };
}

interface TmdlModel {
  /** Lower-case table name to its lower-case column and measure names. */
  columns: Map<string, Set<string>>;
  measures: Set<string>;
}

const TMDL_NAME = String.raw`('(?:[^']|'')+'|[^\s=']+)`;
const unquote = (n: string) => (n.startsWith("'") ? n.slice(1, -1).replace(/''/g, "'") : n);

function readTmdlModel(files: Map<string, string>): TmdlModel {
  const columns = new Map<string, Set<string>>();
  const measures = new Set<string>();
  const declaration = new RegExp(`^(table|\\s+(?:column|measure))\\s+${TMDL_NAME}`);
  for (const [p, text] of files) {
    if (!p.endsWith(".tmdl")) continue;
    let table: string | undefined;
    for (const { 0: line } of text.matchAll(/[^\n]+/g)) {
      const match = declaration.exec(line);
      if (!match) continue;
      const name = unquote(match[2]!).toLowerCase();
      switch (match[1]!.trimStart()) {
        case "table":
          table = name;
          if (!columns.has(table)) columns.set(table, new Set());
          break;
        case "column":
          if (table) columns.get(table)!.add(name);
          break;
        case "measure":
          measures.add(name);
          break;
      }
    }
  }
  return { columns, measures };
}

/** One measure's expression and properties in a TMDL table file. */
function findMeasure(text: string, name: string): { expression: string; props: Map<string, string> } | undefined {
  const lines = text.matchAll(/[^\n]+/g);
  const head = new RegExp(`^(\\s+)measure\\s+${TMDL_NAME}\\s*=\\s*([^\\n]*)$`);
  const target = name.toLowerCase();
  for (const { 0: line } of lines) {
    const m = head.exec(line);
    if (!m || unquote(m[2]!).toLowerCase() !== target) continue;
    const indent = m[1]!.length;
    const expr: string[] = [m[3]!];
    const props = new Map<string, string>();
    for (const { 0: line } of lines) {
      if (line.trim() === "") continue;
      const depth = line.length - line.trimStart().length;
      if (depth <= indent) break;
      const prop = /^\s+(formatString|displayFolder|description|lineageTag|isHidden)\s*:\s*([^\n]*)$/.exec(line);
      if (prop) props.set(prop[1]!, prop[2]!.trim());
      else if (props.size === 0) expr.push(line.trim());
    }
    return { expression: expr.join("\n").replace(/^```|```$/g, "").trim(), props };
  }
  return undefined;
}

function checkMeasure(c: Extract<CodegenCheck, { type: "measure" }>, files: Map<string, string>): CheckResult[] {
  const label = (what: string) => `${c.path}: measure '${c.name}' ${what}`;
  const text = files.get(c.path);
  const found = text === undefined ? undefined : findMeasure(text, c.name);
  if (!found) return [{ label: label("exists"), ok: false, detail: text === undefined ? "no such file" : "no such measure" }];
  const out: CheckResult[] = [{ label: label("exists"), ok: true }];
  out.push({ label: label("has a format string"), ok: !!found.props.get("formatString") });
  if (c.displayFolder !== undefined) {
    const got = (found.props.get("displayFolder") ?? "").replace(/^'|'$/g, "");
    out.push({ label: label(`is in folder ${c.displayFolder}`), ok: got === c.displayFolder, ...(got === c.displayFolder ? {} : { detail: `folder ${got || "(none)"}` }) });
  }
  const code = found.expression.replace(/"(?:[^"]|"")*"/g, '""').replace(/\/\/[^\n]*|--[^\n]*/g, "");
  out.push({ label: label("uses DIVIDE, not /"), ok: !code.includes("/") });
  if (c.expression !== undefined) {
    const ok = new RegExp(c.expression, "i").test(found.expression);
    out.push({ label: label(`matches ${c.expression}`), ok, ...(ok ? {} : { detail: found.expression }) });
  }
  const model = readTmdlModel(files);
  const missing: string[] = [];
  const word = /[A-Za-z_][\w]*/y;
  let qualifier: string | undefined;
  let qualifierEnd = -1;
  for (let i = 0; i < code.length;) {
    if (code[i] === "[") {
      const end = code.indexOf("]", i + 1);
      if (end < 0) break;
      if (end > i + 1) {
        const table = qualifierEnd === i ? qualifier : undefined;
        const col = code.slice(i + 1, end).toLowerCase();
        if (table ? !model.columns.get(table.toLowerCase())?.has(col) : !model.measures.has(col)) {
          missing.push(`${table ?? ""}${code.slice(i, end + 1)}`);
        }
      }
      i = end + 1;
    } else if (code[i] === "'") {
      const start = i++;
      while (i < code.length) {
        if (code[i++] !== "'") continue;
        if (code[i] !== "'") break;
        i++;
      }
      if (code[i - 1] === "'" && i > start + 2) {
        qualifier = unquote(code.slice(start, i));
        qualifierEnd = i;
      }
    } else {
      word.lastIndex = i;
      const token = word.exec(code);
      if (token) {
        qualifier = token[0];
        qualifierEnd = i = word.lastIndex;
      } else i++;
    }
  }
  out.push({ label: label("refers only to what the model has"), ok: missing.length === 0, ...(missing.length ? { detail: `unknown ${missing.join(", ")}` } : {}) });
  return out;
}

/** Runs one check over the repository as the agent left it. */
export async function runCheck(c: CodegenCheck, files: Map<string, string>, fixture: CodegenFixture): Promise<CheckResult[]> {
  const text = files.get(c.path);
  const missingFile = (label: string): CheckResult[] => [{ label, ok: false, detail: "no such file" }];
  switch (c.type) {
    case "file":
      return [{ label: `${c.path} exists`, ok: text !== undefined }];
    case "view": {
      if (text === undefined) return missingFile(`${c.path} exists`);
      const creates = new RegExp(`create\\s+or\\s+alter\\s+view\\s+\\[?${esc(c.name.split(".")[0]!)}\\]?\\.\\[?${esc(c.name.split(".")[1] ?? "")}\\]?\\s`, "i").test(text);
      return [
        { label: `${c.path} exists`, ok: true },
        { label: `${c.path}: CREATE OR ALTER VIEW ${c.name}`, ok: creates },
        { label: `${c.path}: no SELECT *`, ok: !/select\s+(?:top\s*\(?\d+\)?\s+)?(?:[\w\]]+\.)?\*/i.test(text) },
        await sqlClean(c.path, text, fixture, false),
      ];
    }
    case "sql_clean":
      return text === undefined ? missingFile(`${c.path}: names and joins clean`) : [await sqlClean(c.path, text, fixture, c.allowWarnings ?? false)];
    case "tables": {
      const label = `${c.path} reads ${c.all.join(", ")}`;
      if (text === undefined) return missingFile(label);
      const read = new Set(extractSqlNames(text).tables.map((t) => t.parts.at(-1)!.toLowerCase()));
      const missing = c.all.filter((t) => !read.has(t.toLowerCase()));
      return [{ label, ok: missing.length === 0, ...(missing.length ? { detail: `does not read ${missing.join(", ")}` } : {}) }];
    }
    case "outputs": {
      const label = `${c.path} outputs ${c.all.join(", ")}`;
      if (text === undefined) return missingFile(label);
      const missing = c.all.filter((col) => !new RegExp(`\\bas\\s+\\[?${esc(col)}\\]?(?![\\w])`, "i").test(text));
      return [{ label, ok: missing.length === 0, ...(missing.length ? { detail: `missing ${missing.join(", ")}` } : {}) }];
    }
    case "match":
    case "no_match": {
      const label = `${c.path}: ${c.label}`;
      if (text === undefined) return missingFile(label);
      const hit = new RegExp(c.pattern, "i").test(text);
      return [{ label, ok: c.type === "match" ? hit : !hit }];
    }
    case "match_sequence": {
      const label = `${c.path}: ${c.label}`;
      if (text === undefined) return missingFile(label);
      let next = 0;
      for (const pattern of c.patterns) {
        const re = new RegExp(pattern, "gi");
        re.lastIndex = next;
        if (!re.test(text)) return [{ label, ok: false }];
        next = re.lastIndex;
      }
      return [{ label, ok: true }];
    }
    case "measure":
      return checkMeasure(c, files);
  }
}

// --- running and scoring --------------------------------------------------------------------

export interface CodegenEvalRun {
  results: CodegenResult[];
  passRate: number;
  groups: Record<string, { passed: number; total: number }>;
  failures: string[];
  table: string;
}

/** Runs every scenario through the adapter (in order) and scores the run. */
export async function runCodegenEval(
  adapter: CodegenEvalAdapter,
  scenarios: CodegenScenario[],
  fixture: CodegenFixture,
  thresholds: CodegenThresholds = DEFAULT_CODEGEN_THRESHOLDS,
): Promise<CodegenEvalRun> {
  const results: CodegenResult[] = [];
  for (const scenario of scenarios) {
    let generated: GeneratedFile[] = [];
    let error: string | undefined;
    try {
      generated = await adapter.generate(scenario, renderCodegenPrompt(scenario, fixture), fixture);
    } catch (e) {
      error = (e as Error).message;
    }
    // Checks read LF text, whatever a Windows checkout or a model's answer used.
    const lf = (t: string) => t.replace(/(?<!\r)\r+\n/g, "\n");
    const files = new Map(Object.entries(scenario.files ?? {}).map(([p, t]) => [p, lf(t)]));
    for (const f of generated) files.set(f.path, lf(f.text));
    const checks: CheckResult[] = [];
    for (const c of scenario.checks) checks.push(...(await runCheck(c, files, fixture)));
    results.push({ scenario, files: generated, checks, passed: !error && checks.every((c) => c.ok), ...(error ? { error } : {}) });
  }
  const passRate = results.length === 0 ? 0 : results.filter((r) => r.passed).length / results.length;
  const groups: CodegenEvalRun["groups"] = {};
  for (const r of results) {
    const g = (groups[r.scenario.group] ??= { passed: 0, total: 0 });
    g.total++;
    if (r.passed) g.passed++;
  }
  const failures = passRate < thresholds.minPassRate ? [`pass rate ${passRate.toFixed(2)} < ${thresholds.minPassRate}`] : [];
  return { results, passRate, groups, failures, table: formatCodegenTable(adapter.name, results, passRate, groups, thresholds, failures) };
}

export function formatCodegenTable(
  adapter: string,
  results: CodegenResult[],
  passRate: number,
  groups: CodegenEvalRun["groups"],
  t: CodegenThresholds,
  failures: string[],
): string {
  const rows = results.map((r) => {
    const failed = r.checks.filter((c) => !c.ok);
    const why = r.error ? `adapter error: ${r.error}` : failed.map((c) => (c.detail ? `${c.label} (${c.detail})` : c.label)).join("; ");
    return [r.scenario.id, r.scenario.group, `${r.checks.length - failed.length}/${r.checks.length}`, r.passed ? "ok" : "FAIL", why];
  });
  const head = ["scenario", "group", "checks", "result", "what failed"];
  const widths = head.slice(0, 4).map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  const line = (cells: string[]) => cells.map((c, i) => (i < 4 ? c.padEnd(widths[i]!) : c)).join("  ").trimEnd();
  return [
    `Codegen eval, adapter: ${adapter}`,
    line(head),
    line([...widths.map((w) => "-".repeat(w)), "-----------"]),
    ...rows.map(line),
    "",
    `pass rate ${passRate.toFixed(2)} (min ${t.minPassRate})  ${Object.entries(groups).map(([g, v]) => `${g} ${v.passed}/${v.total}`).join("  ")}`,
    failures.length === 0 ? "PASS" : `FAIL: ${failures.join("; ")}`,
  ].join("\n");
}

/** What `--record` writes: enough to compare two runs (a model change, a reasoning level), without the generated code. */
export function recordOf(adapter: string, run: CodegenEvalRun, at = new Date().toISOString()) {
  return {
    eval: "codegen",
    adapter,
    at,
    passRate: run.passRate,
    groups: run.groups,
    scenarios: run.results.map((r) => ({
      id: r.scenario.id,
      passed: r.passed,
      ...(r.error ? { error: r.error } : {}),
      failed: r.checks.filter((c) => !c.ok).map((c) => c.label),
    })),
  };
}

// --- fake adapters (CI) ---------------------------------------------------------------------

/** Plays back `evals/codegen/scripted/<id>/...`: the files a careful engineer would write. A missing scenario is a hard error. */
export function scriptedCodegenAdapter(dir: string, name = "scripted"): CodegenEvalAdapter {
  return {
    name,
    async generate(scenario) {
      if (localPathProblem(dir) || localPathProblem(scenario.id) || /[\\/]/.test(scenario.id) || !scenario.id || scenario.id === "." || scenario.id === "..") {
        throw new Error("Invalid scripted scenario id.");
      }
      const root = path.join(dir, scenario.id);
      const out: GeneratedFile[] = [];
      const walk = async (d: string) => {
        if (!(await fs.lstat(d)).isDirectory()) throw new Error("Expected a regular scripted directory.");
        for (const e of await fs.readdir(d, { withFileTypes: true })) {
          const full = path.join(d, e.name);
          if (e.isDirectory()) await walk(full);
          else out.push({ path: path.relative(root, full).split(path.sep).join("/"), text: await readGuardedText(full, [dir], STANDARDS_MAX_ARTICLE_BYTES) });
        }
      };
      try {
        await walk(root);
      } catch {
        throw new Error(`The script has no files for ${scenario.id}.`);
      }
      if (out.length === 0) throw new Error(`The script has no files for ${scenario.id}.`);
      return out.sort((a, b) => (a.path < b.path ? -1 : 1));
    },
  };
}

/** Negative control: writes nothing. Must fail every scenario. */
export const emptyCodegenAdapter: CodegenEvalAdapter = { name: "writes-nothing", generate: async () => [] };

/** Wraps an adapter and changes what it writes (the negative controls below). */
export function mutatingAdapter(inner: CodegenEvalAdapter, name: string, mutate: (f: GeneratedFile) => string): CodegenEvalAdapter {
  return { name, generate: async (s, p, fx) => (await inner.generate(s, p, fx)).map((f) => ({ path: f.path, text: mutate(f) })) };
}

/** Negative control: drops the company (`dataareaid`) half of every join. Must fail the F&O scenarios. */
export function dropCompanyJoins(f: GeneratedFile): string {
  if (!f.path.endsWith(".sql") || !f.text.toLowerCase().includes("dataareaid")) return f.text;
  return f.text
    .replace(/(?<!\s)\s+AND\s+\w+\.dataareaid\s*=\s*\w+\.dataareaid\b/gi, "")
    .replace(/\b\w+\.dataareaid\s*=\s*\w+\.dataareaid\s+AND\s+/gi, "");
}

/** Negative control: misspells the first column reference in each file (a near miss, as a model guessing names would). */
export function misspellFirstColumn(f: GeneratedFile): string {
  if (f.path.endsWith(".sql")) {
    const select = f.text.search(/\bselect\b/i);
    if (select < 0) return f.text;
    return f.text.slice(0, select) + f.text.slice(select).replace(/\b([a-z]\w*)\.([a-z_]\w*)\b/i, "$1.$2s");
  }
  if (f.path.endsWith(".tmdl")) {
    const header = /\bmeasure\b/g;
    for (let match = header.exec(f.text); match; match = header.exec(f.text)) {
      const lf = f.text.indexOf("\n", header.lastIndex);
      const end = lf < 0 ? f.text.length : lf;
      if (end === f.text.length) header.lastIndex = end;
      else header.lastIndex = end + 1;
      const expression = f.text.slice(match.index + match[0].length, end);
      const assignment = expression.indexOf("=");
      if (assignment < 0) continue;
      let open = expression.indexOf("[", assignment + 1);
      if (open < 0) continue;
      open += match.index + match[0].length;
      // The control changes the first non-empty bracketed reference in the expression.
      while (f.text[open + 1] === "]") {
        open += 2;
        while (open < f.text.length && f.text[open] !== "[" && f.text[open] !== "\n") open++;
        if (f.text[open] !== "[") break;
      }
      if (f.text[open] === "[") {
        const close = f.text.indexOf("]", open + 1);
        if (close < 0) break;
        return f.text.slice(0, close) + "s" + f.text.slice(close);
      }
    }
  }
  return f.text;
}
