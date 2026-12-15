import { createHash } from "node:crypto";
import path from "node:path";

import { CatalogIndex, localPathProblem, sanitizeField, type Catalog, type CatalogTable, type JoinMap, type StandardsLibrary } from "@coop/config";
import { checkSqlAgainstCatalog } from "./catalog-tools.ts";
import { checkSqlJoins } from "./join-check.ts";
import type { RegisteredCoopTool } from "./types.ts";

/**
 * Spec-first modeling: before the agent builds a gold dimension, fact, measure or a change to one,
 * it writes down what it will build as a structured spec. `propose_spec` checks the spec against
 * what the session knows for sure (the catalog, the join map, the standards library) and records a
 * clean one, so the verify step can hold the staged change set against it.
 */

export const SPEC_KINDS = ["dimension", "fact", "measure", "change"] as const;
export type SpecKind = (typeof SPEC_KINDS)[number];

export interface SpecColumn {
  name: string;
  /** Where the value comes from: `table.column`, `schema.table.column`, or an expression in words or SQL. */
  from?: string | undefined;
  type?: string | undefined;
  description?: string | undefined;
}

export interface SpecJoin {
  /** Source tables, optionally schema-qualified. */
  left: string;
  right: string;
  /** Column pairs, left table's column first. */
  on: { left: string; right: string }[];
  type?: "inner" | "left" | undefined;
}

export interface SpecMeasure {
  name: string;
  expression?: string | undefined;
  formatString?: string | undefined;
  displayFolder?: string | undefined;
  description?: string | undefined;
}

export interface ModelingSpec {
  kind: SpecKind;
  /** What it is for, in a sentence. */
  goal: string;
  /** The object built or changed: a view, table or procedure name, or a measure's home table. */
  object: string;
  /** The repository file the work goes in. */
  file: string;
  /** Other files the work may touch (a test query, the model's table file). */
  alsoTouches?: string[] | undefined;
  /** One row per what (dimensions and facts). */
  grain?: string | undefined;
  /** The business key a dimension is unique on. */
  keys?: string[] | undefined;
  sources?: string[] | undefined;
  columns?: SpecColumn[] | undefined;
  joins?: SpecJoin[] | undefined;
  measures?: SpecMeasure[] | undefined;
  /** Ids of the standards articles the work follows. */
  standards?: string[] | undefined;
  edgeCases?: string[] | undefined;
  doneWhen: string[];
  tests: string[];
  assumptions?: string[] | undefined;
}

export interface SpecProblem {
  severity: "error" | "warning";
  field: string;
  message: string;
}

export interface RecordedSpec {
  id: string;
  /** sha256 of the spec as recorded, first 16 hex characters. */
  hash: string;
  at: string;
  spec: ModelingSpec;
  /** Warnings the check left standing when the spec was recorded. */
  warnings: SpecProblem[];
}

const SPEC_HISTORY_COUNT = 20;
const SPEC_HISTORY_BYTES = 2 * 1024 * 1024;

/**
 * The specs one session recorded, newest last. In memory only: a restarted session starts with
 * none, and the agent proposes the spec again.
 */
export class SpecStore {
  private readonly specs: { entry: RecordedSpec; digest: string; bytes: number }[] = [];
  private nextId = 1;
  private bytes = 0;

  record(spec: ModelingSpec, warnings: SpecProblem[] = [], at = new Date().toISOString()): RecordedSpec {
    const digest = createHash("sha256").update(JSON.stringify(spec)).digest("hex");
    const index = this.specs.findIndex((s) => s.digest === digest);
    if (index !== -1) {
      const [existing] = this.specs.splice(index, 1);
      this.specs.push(existing!);
      return existing!.entry;
    }
    const entry: RecordedSpec = { id: `spec-${this.nextId}`, hash: digest.slice(0, 16), at, spec, warnings };
    const bytes = Buffer.byteLength(JSON.stringify(entry));
    if (bytes > SPEC_HISTORY_BYTES) throw new Error("The spec and its warnings are too large to record.");
    this.nextId++;
    this.specs.push({ entry, digest, bytes });
    this.bytes += bytes;
    while (this.specs.length > SPEC_HISTORY_COUNT || this.bytes > SPEC_HISTORY_BYTES) {
      this.bytes -= this.specs.shift()!.bytes;
    }
    return entry;
  }

  latest(): RecordedSpec | undefined {
    return this.specs.at(-1)?.entry;
  }

  get(id: string): RecordedSpec | undefined {
    return this.specs.find((s) => s.entry.id === id)?.entry;
  }

  all(): readonly RecordedSpec[] {
    return this.specs.map((s) => s.entry);
  }
}

// --- reading the arguments ------------------------------------------------------------------

/** Largest spec, as JSON, the tool reads. */
export const SPEC_MAX_CHARS = 200_000;

/** JSON escaping can only increase the size of a string value. Stop before encoding known excess. */
function exceedsSpecBudget(value: unknown): boolean {
  let remaining = SPEC_MAX_CHARS;
  const overBudget = new Error("spec character budget");
  try {
    return JSON.stringify(value, (_key, field: unknown) => {
      if (typeof field === "string") {
        remaining -= field.length;
        if (remaining < 0) throw overBudget;
      }
      return field;
    }).length > SPEC_MAX_CHARS;
  } catch (error) {
    if (error === overBudget) return true;
    throw error;
  }
}

function str(raw: unknown, field: string, required: boolean, preserve = false): string | undefined {
  if (raw === undefined || raw === null) {
    if (required) throw new Error(`${field} is required.`);
    return undefined;
  }
  if (typeof raw !== "string") throw new Error(`${field} must be a string.`);
  const text = raw.trim();
  if (required && text === "") throw new Error(`${field} must not be empty.`);
  return text === "" ? undefined : preserve ? raw : text;
}

function strList(raw: unknown, field: string, preserve = false): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.some((v) => typeof v !== "string")) throw new Error(`${field} must be a list of strings.`);
  const values = raw as string[];
  const list = preserve ? values : values.map((v) => v.trim()).filter(Boolean);
  return list.length ? list : undefined;
}

function objList(raw: unknown, field: string): Record<string, unknown>[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.some((v) => !v || typeof v !== "object" || Array.isArray(v))) throw new Error(`${field} must be a list of objects.`);
  return raw.length ? (raw as Record<string, unknown>[]) : undefined;
}

function defined<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

/** Reads a spec from tool arguments; throws on a wrong shape (the checks on content come after). */
export function readSpec(args: unknown): ModelingSpec {
  const raw = (args ?? {}) as Record<string, unknown>;
  if (exceedsSpecBudget(raw)) throw new Error(`The spec is longer than ${SPEC_MAX_CHARS} characters.`);
  const kind = str(raw.kind, "kind", true)!;
  if (!(SPEC_KINDS as readonly string[]).includes(kind)) throw new Error(`kind must be one of ${SPEC_KINDS.join(", ")}.`);
  return defined<ModelingSpec>({
    kind: kind as SpecKind,
    goal: str(raw.goal, "goal", true)!,
    object: str(raw.object, "object", true)!,
    file: str(raw.file, "file", true, true)!,
    alsoTouches: strList(raw.alsoTouches, "alsoTouches", true),
    grain: str(raw.grain, "grain", false),
    keys: strList(raw.keys, "keys"),
    sources: strList(raw.sources, "sources"),
    columns: objList(raw.columns, "columns")?.map((c, i) =>
      defined<SpecColumn>({
        name: str(c.name, `columns[${i}].name`, true)!,
        from: str(c.from, `columns[${i}].from`, false),
        type: str(c.type, `columns[${i}].type`, false),
        description: str(c.description, `columns[${i}].description`, false),
      }),
    ),
    joins: objList(raw.joins, "joins")?.map((j, i) => {
      const on = objList(j.on, `joins[${i}].on`);
      if (!on) throw new Error(`joins[${i}].on must list at least one column pair.`);
      const type = str(j.type, `joins[${i}].type`, false);
      if (type !== undefined && type !== "inner" && type !== "left") throw new Error(`joins[${i}].type must be inner or left.`);
      return defined<SpecJoin>({
        left: str(j.left, `joins[${i}].left`, true)!,
        right: str(j.right, `joins[${i}].right`, true)!,
        on: on.map((p, k) => ({ left: str(p.left, `joins[${i}].on[${k}].left`, true)!, right: str(p.right, `joins[${i}].on[${k}].right`, true)! })),
        type: type as SpecJoin["type"],
      });
    }),
    measures: objList(raw.measures, "measures")?.map((m, i) =>
      defined<SpecMeasure>({
        name: str(m.name, `measures[${i}].name`, true)!,
        expression: str(m.expression, `measures[${i}].expression`, false),
        formatString: str(m.formatString, `measures[${i}].formatString`, false),
        displayFolder: str(m.displayFolder, `measures[${i}].displayFolder`, false),
        description: str(m.description, `measures[${i}].description`, false),
      }),
    ),
    standards: strList(raw.standards, "standards"),
    edgeCases: strList(raw.edgeCases, "edgeCases"),
    doneWhen: strList(raw.doneWhen, "doneWhen") ?? [],
    tests: strList(raw.tests, "tests") ?? [],
    assumptions: strList(raw.assumptions, "assumptions"),
  });
}

// --- checking the content -------------------------------------------------------------------

/** A repository-relative path with no way out of the repository. */
export function isSafeRepoPath(p: string): boolean {
  if (p === "" || p.length > SPEC_MAX_CHARS || localPathProblem(p) || path.isAbsolute(p) || path.win32.isAbsolute(p) || /[\x00-\x1f\x7f-\x9f]/.test(p)) return false;
  return !p.split(/[\\/]/).some((part) => part !== "." && /[. ]$/.test(part));
}

/** `a/b.sql`, `./a/b.sql` and `a\b.sql` are the same file. */
export function normalizeRepoPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/(^|\/)(?:\.\/)+/g, "$1").replace(/(?:^|\/)\.$/, "");
}

const plainName = (n: string) => n.replace(/[[\]"]/g, "").trim();

function tableParts(name: string): string[] {
  const parts: string[] = [];
  const part = /(?:\s*\[((?:[^\]]|\]\])*)\]\s*|\s*"((?:[^"]|"")*)"\s*|([^.[\]"]+))(?:\.|$)/gy;
  while (part.lastIndex < name.length) {
    const match = part.exec(name);
    if (!match) return plainName(name).split(".").map((p) => p.trim()).filter(Boolean);
    parts.push(match[1]?.replace(/\]\]/g, "]") ?? match[2]?.replace(/""/g, '"') ?? match[3]!.trim());
  }
  return parts;
}

function splitTable(name: string): { schema?: string; table: string } {
  const parts = tableParts(name);
  return parts.length >= 2 ? { schema: parts.at(-2)!, table: parts.at(-1)! } : { table: parts[0] ?? "" };
}

const quoteTable = (name: string) => tableParts(name).map((part) => `[${part.replaceAll("]", "]]")}]`).join(".");

const IDENT = /^[A-Za-z_][\w$]*$/;

export interface SpecCheckInput {
  catalog?: Catalog | undefined;
  joins?: JoinMap | undefined;
  standards?: StandardsLibrary | undefined;
}

export interface SpecCheckResult {
  problems: SpecProblem[];
  /** What could be held against a source of truth, and what could not. */
  checked: { sources: number; columns: number; joins: number; standards: number };
  unchecked: string[];
}

/** Checks a spec's content: what each kind needs, and every name the session can check for sure. */
export function checkSpec(spec: ModelingSpec, input: SpecCheckInput): SpecCheckResult {
  const problems: SpecProblem[] = [];
  const unchecked: string[] = [];
  const checked = { sources: 0, columns: 0, joins: 0, standards: 0 };
  if (exceedsSpecBudget(spec)) {
    problems.push({ severity: "error", field: "spec", message: `The spec is longer than ${SPEC_MAX_CHARS} characters.` });
    return { problems, checked, unchecked };
  }
  const err = (field: string, message: string) => problems.push({ severity: "error", field, message });
  const warn = (field: string, message: string) => problems.push({ severity: "warning", field, message });

  // What each kind needs.
  if (!isSafeRepoPath(spec.file)) err("file", "must be a path inside the repository (relative, no `..`).");
  for (const [i, p] of (spec.alsoTouches ?? []).entries()) if (!isSafeRepoPath(p)) err(`alsoTouches[${i}]`, "must be a path inside the repository (relative, no `..`).");
  if (spec.doneWhen.length === 0) err("doneWhen", "say how the person will know it is done (at least one line).");
  if (spec.tests.length === 0) err("tests", "give the test or validation plan (at least one query or check).");
  const table = spec.kind === "dimension" || spec.kind === "fact";
  if (table) {
    if (!spec.grain) err("grain", `a ${spec.kind} states its grain: one row per what.`);
    if (!spec.sources?.length) err("sources", `a ${spec.kind} lists the source tables it reads.`);
    if (!spec.columns?.length) err("columns", `a ${spec.kind} lists every output column.`);
  }
  if (spec.kind === "dimension" && !spec.keys?.length) err("keys", "a dimension names the business key it is unique on.");
  if (spec.kind === "measure" && !spec.measures?.length) err("measures", "a measure spec lists each measure with its name.");
  if (spec.kind !== "measure" && spec.measures?.length && spec.kind !== "change") warn("measures", `measures belong in a measure spec, not a ${spec.kind} spec.`);
  if (!spec.standards?.length) warn("standards", "names no standards article; list the ids the work follows (standards_lookup finds them).");

  // Names repeated within the spec.
  const seen = new Set<string>();
  for (const [i, c] of (spec.columns ?? []).entries()) {
    const n = c.name.toLowerCase();
    if (seen.has(n)) err(`columns[${i}].name`, `${c.name} is listed twice.`);
    seen.add(n);
  }
  for (const [i, k] of (spec.keys ?? []).entries()) {
    if (spec.columns?.length && !seen.has(k.toLowerCase())) err(`keys[${i}]`, `${k} is not one of the spec's columns.`);
  }
  const measureNames = new Set<string>();
  for (const [i, m] of (spec.measures ?? []).entries()) {
    const n = m.name.toLowerCase();
    if (measureNames.has(n)) err(`measures[${i}].name`, `${m.name} is listed twice.`);
    measureNames.add(n);
    if (m.expression) {
      const code = m.expression.replace(/"(?:[^"]|"")*"/g, '""').replace(/\/\/[^\n]*|--[^\n]*/g, "");
      if (code.includes("/")) warn(`measures[${i}].expression`, "divides with `/`; the DAX standards use DIVIDE.");
    }
  }

  // Standards ids against the library.
  if (spec.standards?.length) {
    if (!input.standards) unchecked.push("standards ids (no standards synced on this machine)");
    else {
      const ids = new Map(input.standards.articles.map((a) => [a.id.toLowerCase(), a.id]));
      for (const [i, id] of spec.standards.entries()) {
        if (ids.has(id.toLowerCase())) checked.standards++;
        else err(`standards[${i}]`, `${id} is not an article in the standards library.`);
      }
    }
  }

  // Sources and columns against the catalog.
  const catalog = input.catalog;
  const index = catalog ? new CatalogIndex(catalog) : undefined;
  const resolved = new Map<string, CatalogTable>();
  if ((spec.sources?.length || spec.joins?.length) && !index) unchecked.push("source tables and columns (no metadata catalog)");
  if (index) {
    for (const [i, source] of (spec.sources ?? []).entries()) {
      const { schema, table: name } = splitTable(source);
      const found = index.find(name, schema);
      if (found.length === 1) {
        checked.sources++;
        resolved.set(name.toLowerCase(), found[0]!);
      } else if (found.length > 1) {
        warn(`sources[${i}]`, `${source} is in more than one schema (${found.map((t) => t.schema).join(", ")}); qualify it.`);
      } else {
        const hint = index.suggest(name, catalog!.tables.map((t) => t.name));
        err(`sources[${i}]`, `${source} is not in the metadata catalog${hint.length ? ` (did you mean ${hint.join(", ")}?)` : ""}.`);
      }
    }
    for (const [i, c] of (spec.columns ?? []).entries()) {
      if (!c.from) continue;
      const parts = plainName(c.from).split(".");
      if (parts.length < 2 || parts.length > 3 || !parts.every((p) => IDENT.test(p))) continue; // an expression
      const tableName = parts.at(-2)!.toLowerCase();
      const colName = parts.at(-1)!;
      const t = resolved.get(tableName);
      if (!t) {
        if (spec.sources?.length) err(`columns[${i}].from`, `${c.from} reads ${parts.at(-2)}, which is not one of the spec's sources.`);
        continue;
      }
      if (index.column(t, colName)) checked.columns++;
      else {
        const hint = index.suggest(colName, t.columns.map((col) => col.name));
        err(`columns[${i}].from`, `${t.schema}.${t.name} has no column ${colName}${hint.length ? ` (did you mean ${hint.join(", ")}?)` : ""}.`);
      }
    }
  }

  // Joins: written out as SQL and put through the same checks as a staged script.
  const hasJoinMap = !!input.joins && input.joins.relations.length > 0;
  if (spec.joins?.length && !hasJoinMap) unchecked.push("joins (no join map synced on this machine)");
  const sources = new Set((spec.sources ?? []).map((s) => splitTable(s).table.toLowerCase()));
  for (const [i, j] of (spec.joins ?? []).entries()) {
    for (const side of [j.left, j.right]) {
      if (sources.size && !sources.has(splitTable(side).table.toLowerCase())) err(`joins[${i}]`, `${side} is not one of the spec's sources.`);
    }
    if (!j.on.every((p) => IDENT.test(plainName(p.left)) && IDENT.test(plainName(p.right)))) {
      err(`joins[${i}].on`, "each pair names one column on each side (a plain name, no expression).");
      continue;
    }
    const sql = `SELECT 1\nFROM ${quoteTable(j.left)} AS l\nJOIN ${quoteTable(j.right)} AS r ON ${j.on.map((p) => `l.${plainName(p.left)} = r.${plainName(p.right)}`).join(" AND ")};`;
    if (catalog) {
      for (const p of checkSqlAgainstCatalog(sql, catalog).problems) {
        if (p.kind !== "unknown_column") continue; // tables are already checked under sources
        const hint = p.didYouMean?.length ? ` (did you mean ${p.didYouMean.join(", ")}?)` : "";
        problems.push({ severity: p.severity, field: `joins[${i}].on`, message: `${p.kind.replace(/_/g, " ")}: ${p.name}${hint}` });
      }
    }
    if (hasJoinMap) {
      const r = checkSqlJoins(sql, input.joins!, catalog);
      checked.joins += r.checkedJoins;
      for (const p of r.problems) {
        const detail = p.missing?.length ? `; missing ${p.missing.join(" and ")}` : p.expected?.length ? `; the map lists ${p.expected.join(" or ")}` : "";
        problems.push({ severity: p.severity, field: `joins[${i}]`, message: `${p.kind.replace(/_/g, " ")}: ${p.name}${detail}` });
      }
    }
  }
  return { problems, checked, unchecked };
}

// --- what the person reads ------------------------------------------------------------------

const promptText = (value: string | undefined) => sanitizeField(value, SPEC_MAX_CHARS) ?? "";

function promptProblem(problem: SpecProblem): SpecProblem {
  return { ...problem, field: promptText(problem.field), message: promptText(problem.message) };
}

/** The spec as the plan the person approves: Markdown, sections in a fixed order. */
export function renderSpec(entry: RecordedSpec): string {
  const s = entry.spec;
  const optional = (prefix: string, value: string | undefined, suffix = "") => value ? prefix + promptText(value) + suffix : "";
  const list = (items: string[] | undefined) => (items ?? []).map((i) => `- ${promptText(i)}`).join("\n");
  const sections: [string, string][] = [
    ["Goal", promptText(s.goal)],
    ["Object", `${promptText(s.object)} in \`${promptText(s.file)}\`${s.alsoTouches?.length ? `; also ${s.alsoTouches.map((p) => `\`${promptText(p)}\``).join(", ")}` : ""}`],
    ["Grain", promptText(s.grain)],
    ["Business key", (s.keys ?? []).map(promptText).join(", ")],
    ["Sources", list(s.sources)],
    ["Columns", (s.columns ?? []).map((c) => `- ${promptText(c.name)}${optional(" (", c.type, ")")}${optional(" from ", c.from)}${optional(": ", c.description)}`).join("\n")],
    ["Joins", (s.joins ?? []).map((j) => `- ${j.type === "left" ? "LEFT JOIN" : "JOIN"} ${promptText(j.right)} to ${promptText(j.left)} on ${j.on.map((p) => `${promptText(p.left)} = ${promptText(p.right)}`).join(" and ")}`).join("\n")],
    ["Measures", (s.measures ?? []).map((m) => `- ${promptText(m.name)}${optional(" (folder ", m.displayFolder, ")")}${optional(", format ", m.formatString)}${optional(": \`", m.expression, "\`")}`).join("\n")],
    ["Standards", list(s.standards)],
    ["Edge cases", list(s.edgeCases)],
    ["Done when", list(s.doneWhen)],
    ["Test and validation plan", list(s.tests)],
    ["Assumptions", list(s.assumptions)],
  ];
  return [
    `## Spec ${entry.id}: ${s.kind} ${promptText(s.object)}`,
    ...sections.filter(([, body]) => body !== "").map(([title, body]) => `### ${title}\n${body}`),
    ...(entry.warnings.length ? [`### Warnings\n${entry.warnings.map(promptProblem).map((w) => `- ${w.field}: ${w.message}`).join("\n")}`] : []),
  ].join("\n\n");
}

export const PROPOSE_SPEC_DESCRIPTION =
  "Writes down what you will build before you build it: a gold dimension, a fact, a measure, or a change to one. Give the goal, the object and its file, the grain and business key, the source tables, every output column with where it comes from, the joins as column pairs, the measures, the standards article ids you follow, edge cases, how the person will know it is done, the test plan and your assumptions. The tool checks the sources and columns against the metadata catalog, the joins against the team's join map and the ids against the standards library. Fix every error and propose again. A clean spec is recorded and returned as a plan: show it to the person and wait for their approval (ask_user, kind decision) before you write or stage any file for it. Then build exactly that spec; the review card holds the change set against it.";

export function createProposeSpecTool(store: SpecStore, input: SpecCheckInput & { catalogProblem?: string | undefined }): RegisteredCoopTool<Record<string, unknown>, unknown> {
  return {
    // Records only in this session's memory: nothing in the repository or the warehouse changes.
    contract: { name: "propose_spec", capability: "read", replay: "unsafe" },
    description: PROPOSE_SPEC_DESCRIPTION,
    async execute(args) {
      const spec = readSpec(args);
      const result = checkSpec(spec, input);
      const errors = result.problems.filter((p) => p.severity === "error");
      const warnings = result.problems.filter((p) => p.severity === "warning").map(promptProblem);
      const unchecked = [...result.unchecked, ...(input.catalogProblem ? [`the catalog could not be read (${promptText(input.catalogProblem)})`] : [])];
      if (errors.length > 0) {
        return {
          recorded: false,
          problems: result.problems.map(promptProblem),
          checked: result.checked,
          ...(unchecked.length ? { unchecked } : {}),
          message: "The spec has errors and was not recorded. Fix them (look names up with catalog_describe and standards_lookup) and propose it again.",
        };
      }
      const entry = store.record(spec, warnings);
      return {
        recorded: true,
        specId: entry.id,
        hash: entry.hash,
        problems: warnings,
        checked: result.checked,
        ...(unchecked.length ? { unchecked } : {}),
        plan: renderSpec(entry),
        message: "Recorded. Show the plan to the person and wait for their approval before you write or stage any file for it. Name what you could not check.",
      };
    },
  };
}
