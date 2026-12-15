import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { GuardedReadError, readGuardedText } from "./guarded-read.ts";

/**
 * The client's metadata catalog: the tables and columns that really exist in the source warehouse or
 * lakehouse, with the D365 lookups (`TargetMetadata`) and option sets (`OptionsetMetadata`,
 * `GlobalOptionsetMetadata`) Synapse Link / Fabric Link export beside them. It lets the agent check
 * a name before it writes it, instead of guessing. The snapshot is client metadata, so it lives in
 * the client directory on this machine (`<clientDir>/catalog/catalog.json`), never in a repository.
 */

export const CATALOG_VERSION = 1;
/** Largest snapshot read (a full D365 lakehouse is a few tens of MiB as JSON). */
export const MAX_CATALOG_BYTES = 128 * 1024 * 1024;

export interface CatalogColumn {
  name: string;
  /** The SQL type as the source reports it: `nvarchar(100)`, `decimal(32,6)`, `bigint`. */
  type: string;
  nullable?: boolean | undefined;
}

export interface CatalogTable {
  schema: string;
  name: string;
  columns: CatalogColumn[];
}

/** A lookup column and the table it points at (`TargetMetadata`). */
export interface CatalogLookup {
  table: string;
  column: string;
  referencedTable: string;
  referencedColumn: string;
}

export interface CatalogOption {
  value: number;
  label: string;
}

/** The values of a choice/enum column (`OptionsetMetadata` and `GlobalOptionsetMetadata`). */
export interface CatalogOptionSet {
  table: string;
  column: string;
  globalName?: string | undefined;
  options: CatalogOption[];
}

export interface Catalog {
  version: typeof CATALOG_VERSION;
  /** When the snapshot was taken (ISO time), and a free-text note on where from. */
  capturedAt?: string | undefined;
  source?: string | undefined;
  tables: CatalogTable[];
  lookups: CatalogLookup[];
  optionSets: CatalogOptionSet[];
}

/** Where the snapshot of a client lives. */
export function catalogPath(clientDir: string): string {
  return path.join(clientDir, "catalog", "catalog.json");
}

// --- CSV ----------------------------------------------------------------------------------------

/** RFC 4180 CSV: quoted fields, doubled quotes, CRLF or LF, a BOM. Answers rows of strings. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const unquotedRun = /[^,\r\n]+/y;
  const quoteRun = /"+/y;
  const lineRun = /[\r\n]+/y;
  const commas = /,+/y;
  while (i < text.length) {
    const c = text[i]!;
    if (quoted) {
      const quote = text.indexOf('"', i);
      if (quote < 0) {
        field += text.slice(i);
        break;
      }
      field += text.slice(i, quote);
      quoteRun.lastIndex = quote;
      const count = quoteRun.exec(text)![0].length;
      field += '"'.repeat(Math.floor(count / 2));
      quoted = count % 2 === 0;
      i = quoteRun.lastIndex;
    } else if (c === '"' && field === "") {
      quoted = true;
      i++;
    } else if (c === ",") {
      row.push(field);
      field = "";
      i++;
      if (text[i] === ",") {
        commas.lastIndex = i;
        commas.exec(text);
        const from = row.length;
        row.length += commas.lastIndex - i;
        row.fill("", from);
        i = commas.lastIndex;
      }
    } else if (c === "\n" || c === "\r") {
      if (row.length || field !== "") {
        row.push(field);
        rows.push(row);
        row = [];
        field = "";
      }
      lineRun.lastIndex = i;
      lineRun.exec(text);
      i = lineRun.lastIndex;
    } else {
      unquotedRun.lastIndex = i;
      field += unquotedRun.exec(text)![0];
      i = unquotedRun.lastIndex;
    }
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

export class CatalogImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CatalogImportError";
  }
}

/** Rows of a CSV as records keyed by lower-case header. */
function records(text: string, file: string, required: readonly string[]): Record<string, string>[] {
  const rows = parseCsv(text);
  const header = (rows.shift() ?? []).map((h) => h.trim().toLowerCase());
  const missing = required.filter((r) => !header.includes(r));
  if (missing.length > 0) throw new CatalogImportError(`${file}: missing column${missing.length > 1 ? "s" : ""} ${missing.join(", ")}`);
  return rows.map((r) => Object.fromEntries(header.map((h, i) => [h, (r[i] ?? "").trim()])));
}

function sqlType(r: Record<string, string>): string {
  const t = (r.data_type ?? "").toLowerCase();
  const len = r.character_maximum_length;
  if (len && /^-?\d+$/.test(len) && /char|binary/.test(t)) return `${t}(${len === "-1" ? "max" : len})`;
  if ((t === "decimal" || t === "numeric") && r.numeric_precision) return `${t}(${r.numeric_precision},${r.numeric_scale || "0"})`;
  return t;
}

export interface CatalogImportFiles {
  /** `INFORMATION_SCHEMA.COLUMNS` as CSV: TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, DATA_TYPE (+ IS_NULLABLE, lengths). */
  columns: string;
  /** `TargetMetadata`: EntityName, AttributeName, ReferencedEntity, ReferencedAttribute. */
  targets?: string | undefined;
  /** `OptionsetMetadata`: EntityName, OptionSetName, Option, LocalizedLabel (+ LocalizedLabelLanguageCode). */
  optionSets?: string | undefined;
  /** `GlobalOptionsetMetadata`: EntityName, OptionSetName, GlobalOptionSetName, Option, LocalizedLabel. */
  globalOptionSets?: string | undefined;
}

/**
 * Builds a catalog from CSV exports. Where a label exists in several languages, the one with
 * `languageCode` (default 1033, English) wins. Names keep the source's spelling.
 */
export function buildCatalog(files: CatalogImportFiles, meta: { capturedAt?: string; source?: string; languageCode?: string } = {}): Catalog {
  const tables = new Map<string, CatalogTable>();
  for (const r of records(files.columns, "columns", ["table_schema", "table_name", "column_name", "data_type"])) {
    if (!r.table_name || !r.column_name) continue;
    const key = `${r.table_schema}.${r.table_name}`.toLowerCase();
    let t = tables.get(key);
    if (!t) tables.set(key, (t = { schema: r.table_schema!, name: r.table_name, columns: [] }));
    const nullable = r.is_nullable ? r.is_nullable.toUpperCase() === "YES" : undefined;
    t.columns.push({ name: r.column_name, type: sqlType(r), ...(nullable !== undefined ? { nullable } : {}) });
  }
  const lookups: CatalogLookup[] = files.targets
    ? records(files.targets, "targets", ["entityname", "attributename", "referencedentity", "referencedattribute"])
        .filter((r) => r.entityname && r.attributename && r.referencedentity)
        .map((r) => ({ table: r.entityname!, column: r.attributename!, referencedTable: r.referencedentity!, referencedColumn: r.referencedattribute! }))
    : [];
  const lang = meta.languageCode ?? "1033";
  const sets = new Map<string, Omit<CatalogOptionSet, "options"> & { options: Map<number, CatalogOption & { language: string }> }>();
  const addOptions = (text: string, file: string, global: boolean) => {
    for (const r of records(text, file, ["entityname", "optionsetname", "option", "localizedlabel"])) {
      const value = Number(r.option);
      if (!r.entityname || !r.optionsetname || !Number.isInteger(value)) continue;
      const key = `${r.entityname}.${r.optionsetname}`.toLowerCase();
      let s = sets.get(key);
      if (!s) {
        s = { table: r.entityname, column: r.optionsetname, options: new Map() };
        if (global && r.globaloptionsetname) s.globalName = r.globaloptionsetname;
        sets.set(key, s);
      }
      const code = r.localizedlabellanguagecode ?? "";
      const existing = s.options.get(value);
      if (!existing || (code === lang && existing.language !== lang)) {
        s.options.set(value, { value, label: r.localizedlabel ?? "", language: code });
      }
    }
  };
  if (files.optionSets) addOptions(files.optionSets, "optionSets", false);
  if (files.globalOptionSets) addOptions(files.globalOptionSets, "globalOptionSets", true);
  const optionSets = [...sets.values()].map(({ options, ...s }) => ({
    ...s,
    options: [...options.values()].sort((a, b) => a.value - b.value).map(({ value, label }) => ({ value, label })),
  }));
  return {
    version: CATALOG_VERSION,
    ...(meta.capturedAt ? { capturedAt: meta.capturedAt } : {}),
    ...(meta.source ? { source: meta.source } : {}),
    tables: [...tables.values()].sort((a, b) => (a.schema + "." + a.name).localeCompare(b.schema + "." + b.name)),
    lookups,
    optionSets,
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Checks a parsed snapshot's shape; a wrong shape is an error, never half-read. */
export function validateCatalog(raw: unknown): Catalog {
  const bad = (what: string) => new CatalogImportError(`catalog.json: ${what}`);
  if (!isRecord(raw) || raw.version !== CATALOG_VERSION) throw bad(`version must be ${CATALOG_VERSION}`);
  const list = (v: unknown, name: string) => {
    if (!Array.isArray(v)) throw bad(`${name} must be a list`);
    return v as unknown[];
  };
  const str = (v: unknown, name: string) => {
    if (typeof v !== "string") throw bad(`${name} must be a string`);
    return v;
  };
  const tables = list(raw.tables, "tables").map((t, i) => {
    if (!isRecord(t)) throw bad(`tables[${i}] must be a mapping`);
    return {
      schema: str(t.schema, `tables[${i}].schema`),
      name: str(t.name, `tables[${i}].name`),
      columns: list(t.columns, `tables[${i}].columns`).map((c, j) => {
        if (!isRecord(c)) throw bad(`tables[${i}].columns[${j}] must be a mapping`);
        return { name: str(c.name, "column name"), type: str(c.type, "column type"), ...(typeof c.nullable === "boolean" ? { nullable: c.nullable } : {}) };
      }),
    };
  });
  const lookups = list(raw.lookups ?? [], "lookups").map((l, i) => {
    if (!isRecord(l)) throw bad(`lookups[${i}] must be a mapping`);
    return { table: str(l.table, "lookup table"), column: str(l.column, "lookup column"), referencedTable: str(l.referencedTable, "referencedTable"), referencedColumn: str(l.referencedColumn, "referencedColumn") };
  });
  const optionSets = list(raw.optionSets ?? [], "optionSets").map((s, i) => {
    if (!isRecord(s)) throw bad(`optionSets[${i}] must be a mapping`);
    return {
      table: str(s.table, "option set table"),
      column: str(s.column, "option set column"),
      ...(typeof s.globalName === "string" ? { globalName: s.globalName } : {}),
      options: list(s.options, "options").map((o) => {
        if (!isRecord(o) || typeof o.value !== "number") throw bad("an option needs a numeric value");
        return { value: o.value, label: typeof o.label === "string" ? o.label : "" };
      }),
    };
  });
  return {
    version: CATALOG_VERSION,
    ...(typeof raw.capturedAt === "string" ? { capturedAt: raw.capturedAt } : {}),
    ...(typeof raw.source === "string" ? { source: raw.source } : {}),
    tables,
    lookups,
    optionSets,
  };
}

/** Reads a client's snapshot. Answers `undefined` when there is none; a damaged one is an error. */
export async function loadCatalog(clientDir: string): Promise<Catalog | undefined> {
  const file = catalogPath(clientDir);
  try {
    return validateCatalog(JSON.parse(await readGuardedText(file, [clientDir], MAX_CATALOG_BYTES)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    if (error instanceof GuardedReadError) throw new CatalogImportError(`catalog.json: ${error.message}`);
    throw error;
  }
}

/** Writes a client's snapshot (atomically: a temp file renamed into place). */
export async function saveCatalog(clientDir: string, catalog: Catalog): Promise<string> {
  await fs.mkdir(clientDir, { recursive: true });
  const root = await fs.realpath(clientDir);
  const file = catalogPath(root);
  const dir = path.dirname(file);
  await fs.mkdir(dir, { recursive: true });
  if (!(await fs.lstat(dir)).isDirectory() || await fs.realpath(dir) !== dir) {
    throw new CatalogImportError("catalog directory must be a regular directory inside the client root");
  }
  const tmp = `${file}.${randomUUID()}.tmp`;
  const handle = await fs.open(tmp, "wx");
  try {
    try {
      await handle.writeFile(`${JSON.stringify(catalog)}\n`, "utf8");
    } finally {
      await handle.close();
    }
    let firstError: unknown;
    for (let attempt = 1; ; attempt++) {
      try {
        await fs.rename(tmp, file);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY") throw error;
        firstError ??= error;
        if (attempt === 8) throw firstError;
        // Windows can report a permission error for both a busy file and an existing directory.
        if ((await fs.lstat(file).catch(() => undefined))?.isDirectory()) throw error;
        await wait(Math.min(attempt * 10, 50) + Math.floor(Math.random() * 10));
      }
    }
  } catch (error) {
    await fs.unlink(tmp).catch(() => undefined);
    throw error;
  }
  return catalogPath(clientDir);
}

// --- lookups ------------------------------------------------------------------------------------

/** A catalog indexed for name lookups (case-insensitive, as SQL Server's default collation is). */
export class CatalogIndex {
  readonly catalog: Catalog;
  private readonly byQualified = new Map<string, CatalogTable>();
  private readonly byName = new Map<string, CatalogTable[]>();
  private readonly byColumn = new WeakMap<CatalogTable, Map<string, CatalogColumn>>();
  readonly schemas: ReadonlySet<string>;

  constructor(catalog: Catalog) {
    this.catalog = catalog;
    const schemas = new Set<string>();
    for (const t of catalog.tables) {
      schemas.add(t.schema.toLowerCase());
      this.byQualified.set(`${t.schema}.${t.name}`.toLowerCase(), t);
      const list = this.byName.get(t.name.toLowerCase()) ?? [];
      list.push(t);
      this.byName.set(t.name.toLowerCase(), list);
    }
    this.schemas = schemas;
  }

  /** The table a one- or two-part name means (a one-part name: every schema's table of that name). */
  find(name: string, schema?: string): CatalogTable[] {
    if (schema) {
      const t = this.byQualified.get(`${schema}.${name}`.toLowerCase());
      return t ? [t] : [];
    }
    return this.byName.get(name.toLowerCase()) ?? [];
  }

  column(table: CatalogTable, name: string): CatalogColumn | undefined {
    let columns = this.byColumn.get(table);
    if (!columns) {
      columns = new Map();
      for (const col of table.columns) {
        const key = col.name.toLowerCase();
        if (!columns.has(key)) columns.set(key, col);
      }
      this.byColumn.set(table, columns);
    }
    return columns.get(name.toLowerCase());
  }

  lookupsOf(table: CatalogTable): CatalogLookup[] {
    const n = table.name.toLowerCase();
    return this.catalog.lookups.filter((l) => l.table.toLowerCase() === n);
  }

  optionSetsOf(table: CatalogTable): CatalogOptionSet[] {
    const n = table.name.toLowerCase();
    return this.catalog.optionSets.filter((s) => s.table.toLowerCase() === n);
  }

  /** Up to `max` names closest to `name` (by edit distance, at most 2, or by containing it). */
  suggest(name: string, candidates: readonly string[], max = 3): string[] {
    const n = name.toLowerCase();
    const scored: [number, string][] = [];
    for (const c of candidates) {
      const l = c.toLowerCase();
      const d = editDistance(n, l, 2);
      if (d <= 2) scored.push([d, c]);
      else if (n.length >= 4 && (l.includes(n) || n.includes(l))) scored.push([3, c]);
    }
    return scored.sort((a, b) => a[0] - b[0] || a[1].localeCompare(b[1])).slice(0, max).map(([, c]) => c);
  }

  tableNames(): string[] {
    return this.catalog.tables.map((t) => `${t.schema}.${t.name}`);
  }
}

/** Levenshtein distance, stopping early once it is over `limit` (answers `limit + 1` then). */
export function editDistance(a: string, b: string, limit = Infinity): number {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let aEnd = a.length;
  let bEnd = b.length;
  while (aEnd > start && bEnd > start && a[aEnd - 1] === b[bEnd - 1]) {
    aEnd--;
    bEnd--;
  }
  const rows = aEnd - start;
  const cols = bEnd - start;
  if (!rows || !cols) return rows + cols;

  const band = Math.floor(limit);
  let prev = Array.from({ length: Math.min(cols, band) + 1 }, (_, j) => j);
  let cur: number[] = [];
  prev.push(Infinity);
  for (let i = 1; i <= rows; i++) {
    const lo = Math.max(1, i - band);
    const hi = Math.min(cols, i + band);
    cur[lo - 1] = lo === 1 ? i : Infinity;
    cur[hi + 1] = Infinity;
    let rowMin = cur[lo - 1]!;
    for (let j = lo; j <= hi; j++) {
      const v = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[start + i - 1] === b[start + j - 1] ? 0 : 1));
      cur[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > limit) return limit + 1;
    [prev, cur] = [cur, prev];
  }
  return Math.min(prev[cols]!, limit + 1);
}
