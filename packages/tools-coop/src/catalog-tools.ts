import { readGuardedText, CatalogIndex, type Catalog, type CatalogTable, type JoinMap } from "@coop/config";
import { checkSqlJoins } from "./join-check.ts";
import { extractSqlNames } from "./sql-names.ts";
import type { RegisteredCoopTool } from "./types.ts";
import { dirWithinRoots } from "./validate.ts";

function unavailable(problem: string | undefined) {
  return {
    unavailable: true as const,
    message: problem
      ? `The client's metadata catalog could not be read (${catalogText(problem)}). Tell the person; do not guess table or column names.`
      : "No metadata catalog for this client on this machine (`coop catalog import` makes one from the warehouse's column list and the D365 metadata tables). Tell the person; do not guess table or column names.",
  };
}

/** Most tables `catalog_describe` returns whole in one call, and most search hits. */
export const CATALOG_DESCRIBE_MAX_TABLES = 10;
export const CATALOG_SEARCH_MAX_HITS = 50;
/** Most option values shown per option set. */
export const CATALOG_MAX_OPTIONS = 200;
/** Largest script `catalog_check_sql` reads. */
export const CATALOG_CHECK_MAX_CHARS = 1_000_000;

export interface CatalogDescribeArgs {
  tables?: string[] | undefined;
  search?: string | undefined;
}

function splitName(name: string): { schema?: string; table: string } {
  const parts = name.replace(/[[\]"]/g, "").split(".").map((p) => p.trim()).filter(Boolean);
  const table = parts.at(-1) ?? "";
  return parts.length >= 2 ? { schema: parts.at(-2)!, table } : { table };
}

function catalogText(value: string): string {
  return value.slice(0, 256).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ");
}

function describeTable(index: CatalogIndex, t: CatalogTable) {
  return {
    table: catalogText(`${t.schema}.${t.name}`),
    columns: t.columns.map((c) => ({ name: catalogText(c.name), type: catalogText(c.type), ...(c.nullable !== undefined ? { nullable: c.nullable } : {}) })),
    lookups: index.lookupsOf(t).map((l) => ({ column: catalogText(l.column), references: catalogText(`${l.referencedTable}.${l.referencedColumn}`) })),
    optionSets: index.optionSetsOf(t).map((s) => ({
      column: catalogText(s.column),
      ...(s.globalName ? { globalName: catalogText(s.globalName) } : {}),
      options: s.options.slice(0, CATALOG_MAX_OPTIONS).map(({ value, label }) => ({ value, label: catalogText(label) })),
      ...(s.options.length > CATALOG_MAX_OPTIONS ? { moreOptions: s.options.length - CATALOG_MAX_OPTIONS } : {}),
    })),
  };
}

/** `catalog_describe`: the real columns, types, lookups and option sets of named tables, or a name search. */
export function createCatalogDescribeTool(catalog: Catalog | undefined, problem?: string): RegisteredCoopTool<CatalogDescribeArgs, unknown> {
  const index = catalog ? new CatalogIndex(catalog) : undefined;
  return {
    contract: { name: "catalog_describe", capability: "read", replay: "safe" },
    description:
      "Looks up the client's real source tables in the metadata catalog: give `tables` (names, optionally schema-qualified) for their columns, SQL types, D365 lookups (which table a lookup column points at) and option-set values, or `search` (part of a table or column name) to find names. Check every source table and column here before you write SQL against it.",
    async execute(args) {
      const raw = (args ?? {}) as Record<string, unknown>;
      if (raw.tables !== undefined && (!Array.isArray(raw.tables) || raw.tables.some((t) => typeof t !== "string"))) throw new Error("tables must be a list of strings");
      if (raw.search !== undefined && typeof raw.search !== "string") throw new Error("search must be a string");
      const names = (raw.tables as string[] | undefined) ?? [];
      const search = (raw.search as string | undefined)?.trim().toLowerCase();
      if (names.length === 0 && !search) throw new Error("Give tables, or a search.");
      if (!index || !catalog) return unavailable(problem);
      const out: Record<string, unknown> = { ...(catalog.capturedAt ? { capturedAt: catalogText(catalog.capturedAt) } : {}) };
      if (names.length > 0) {
        const found: unknown[] = [];
        const notFound: { name: string; didYouMean: string[] }[] = [];
        for (const name of names.slice(0, CATALOG_DESCRIBE_MAX_TABLES)) {
          const { schema, table } = splitName(name);
          const hits = index.find(table, schema);
          if (hits.length === 0) notFound.push({ name: catalogText(name), didYouMean: index.suggest(table, catalog.tables.map((t) => t.name)).map(catalogText) });
          for (const t of hits) found.push(describeTable(index, t));
        }
        out.tables = found;
        if (notFound.length) out.notFound = notFound;
        if (names.length > CATALOG_DESCRIBE_MAX_TABLES) out.omitted = names.slice(CATALOG_DESCRIBE_MAX_TABLES).map(catalogText);
      }
      if (search) {
        const hits: { table: string; column?: string; type?: string }[] = [];
        let more = 0;
        for (const t of catalog.tables) {
          const qualified = catalogText(`${t.schema}.${t.name}`);
          if (t.name.toLowerCase().includes(search)) {
            if (hits.length < CATALOG_SEARCH_MAX_HITS) hits.push({ table: qualified });
            else more++;
          }
          for (const c of t.columns) {
            if (!c.name.toLowerCase().includes(search)) continue;
            if (hits.length < CATALOG_SEARCH_MAX_HITS) hits.push({ table: qualified, column: catalogText(c.name), type: catalogText(c.type) });
            else more++;
          }
        }
        out.search = { hits, ...(more ? { more } : {}) };
      }
      return out;
    },
  };
}

export interface CatalogCheckArgs {
  sql?: string | undefined;
  path?: string | undefined;
}

export interface CatalogProblem {
  severity: "error" | "warning";
  kind: "unknown_table" | "unknown_column" | "ambiguous_table";
  name: string;
  line: number;
  didYouMean?: string[] | undefined;
}

/**
 * Checks the source names a T-SQL script uses against the catalog. Errors are sure (a column a
 * catalog table does not have; a table missing from a schema the catalog holds); warnings are
 * likely (a one-part name in no schema; a name in several). What the reader cannot place it counts
 * as unchecked, never as fine.
 */
export function checkSqlAgainstCatalog(sql: string, catalog: Catalog): { problems: CatalogProblem[]; checkedTables: number; checkedColumns: number; unchecked: number } {
  const index = new CatalogIndex(catalog);
  const names = extractSqlNames(sql);
  const problems: CatalogProblem[] = [];
  const bindings = new Map<number, Map<string, CatalogTable | null>>();
  const allNames = catalog.tables.map((t) => t.name);
  const aliasNames = new Set(names.tables.flatMap((r) => r.alias ? [`${r.statement}:${r.alias.toLowerCase()}`] : []));
  let checkedTables = 0;
  let unchecked = 0;

  for (const ref of names.tables) {
    const table = ref.parts.at(-1)!;
    const schema = ref.parts.length >= 2 ? ref.parts.at(-2)! : undefined;
    const key = table.toLowerCase();
    let aliases = bindings.get(ref.statement);
    if (!aliases) bindings.set(ref.statement, (aliases = new Map()));
    const put = (name: string, t: CatalogTable | null) => {
      // An alias shadowed by a nested query is ambiguous in this statement.
      aliases.set(name, aliases.has(name) && aliases.get(name) !== t ? null : t);
    };
    const bind = (t: CatalogTable | null) => {
      put(key, t);
      if (ref.alias) put(ref.alias.toLowerCase(), t);
    };
    if (!schema && !ref.alias && aliasNames.has(`${ref.statement}:${key}`)) continue;
    if (ref.parts.length > 3 || (!schema && names.local.has(key))) {
      bind(null);
      if (ref.parts.length > 3) unchecked++;
      continue;
    }
    const hits = index.find(table, schema);
    if (hits.length === 1) {
      checkedTables++;
      bind(hits[0]!);
      continue;
    }
    bind(null);
    if (hits.length > 1) {
      problems.push({ severity: "warning", kind: "ambiguous_table", name: table, line: ref.line, didYouMean: hits.map((t) => `${t.schema}.${t.name}`) });
      continue;
    }
    if (schema && !index.schemas.has(schema.toLowerCase())) {
      unchecked++; // a schema the catalog does not hold (Gold, a staging schema): not ours to judge
      continue;
    }
    if (names.local.has(key)) continue;
    const didYouMean = index.suggest(table, allNames);
    problems.push({ severity: schema ? "error" : "warning", kind: "unknown_table", name: ref.parts.join("."), line: ref.line, ...(didYouMean.length ? { didYouMean } : {}) });
  }

  let checkedColumns = 0;
  for (const col of names.columns) {
    const q = col.qualifier.toLowerCase();
    const aliases = bindings.get(col.statement);
    if (!aliases?.has(q)) continue; // not a table or alias of this script (a schema-qualified call, a variable)
    const t = aliases.get(q);
    if (!t) {
      unchecked++;
      continue;
    }
    if (index.column(t, col.column)) {
      checkedColumns++;
      continue;
    }
    const didYouMean = index.suggest(col.column, t.columns.map((c) => c.name));
    problems.push({ severity: "error", kind: "unknown_column", name: `${t.schema}.${t.name}.${col.column}`, line: col.line, ...(didYouMean.length ? { didYouMean } : {}) });
  }
  for (const p of problems) {
    p.name = catalogText(p.name);
    if (p.didYouMean) p.didYouMean = p.didYouMean.map(catalogText);
  }
  return { problems, checkedTables, checkedColumns, unchecked };
}

/**
 * `catalog_check_sql`: the catalog check and the join check over a script given as text or as a
 * file in the repository. Either half runs alone when only its source exists: the catalog from
 * `coop catalog import`, the join map from the team's standards (and the catalog's lookups).
 */
export function createCatalogCheckTool(catalog: Catalog | undefined, problem?: string, joins?: JoinMap): RegisteredCoopTool<CatalogCheckArgs, unknown> {
  const hasJoins = !!joins && joins.relations.length > 0;
  return {
    contract: { name: "catalog_check_sql", capability: "read", replay: "safe" },
    description:
      "Checks a T-SQL script, by `sql` text or a repository file `path`: the source tables and columns it names against the client's metadata catalog, and each join between two source tables against the team's D365 join map (a composite key cut short, a key the map does not list, a missing `dataareaid`). Run it on every SQL file you write or change before you hand it back, and fix each error. Errors are names the catalog does not have and keys cut short; warnings are what it cannot place for sure.",
    async execute(args, ctx) {
      const raw = (args ?? {}) as Record<string, unknown>;
      if (raw.sql !== undefined && typeof raw.sql !== "string") throw new Error("sql must be a string");
      if ((raw.sql === undefined) === (raw.path === undefined)) throw new Error("Give exactly one of sql or path.");
      let sql: string;
      if (raw.path !== undefined) {
        const file = await dirWithinRoots(raw.path, ctx.cwd, ctx.scope.allowedWriteRoots, "path", ctx.scope.writeAuthority);
        sql = await ctx.readStagedSql?.(file, CATALOG_CHECK_MAX_CHARS) ?? await readGuardedText(file, ctx.scope.writeAuthority ? [ctx.scope.writeAuthority.path] : ctx.scope.allowedWriteRoots, CATALOG_CHECK_MAX_CHARS);
      } else sql = raw.sql as string;
      if (sql.length > CATALOG_CHECK_MAX_CHARS) throw new Error(`The script is longer than ${CATALOG_CHECK_MAX_CHARS} characters.`);
      if (!catalog && !hasJoins) return unavailable(problem);
      const names = catalog ? checkSqlAgainstCatalog(sql, catalog) : undefined;
      const joinResult = hasJoins ? checkSqlJoins(sql, joins!, catalog) : undefined;
      const joinProblems = joinResult?.problems.map((p) => ({
        ...p, name: catalogText(p.name),
        ...(p.expected ? { expected: p.expected.map(catalogText) } : {}),
        ...(p.missing ? { missing: p.missing.map(catalogText) } : {}),
        ...(p.source ? { source: catalogText(p.source) } : {}),
      }));
      const problems = [...(names?.problems ?? []), ...(joinProblems ?? [])].sort((a, b) => a.line - b.line);
      const complete = names && joinResult && names.checkedTables + names.checkedColumns > 0 &&
        names.unchecked === 0 && joinResult.uncheckedJoins === 0;
      return {
        ...(catalog?.capturedAt ? { capturedAt: catalogText(catalog.capturedAt) } : {}),
        ok: !!complete && !problems.some((p) => p.severity === "error"),
        problems,
        ...(names ? { checkedTables: names.checkedTables, checkedColumns: names.checkedColumns, unchecked: names.unchecked } : { catalog: unavailable(problem).message }),
        ...(joinResult ? { checkedJoins: joinResult.checkedJoins, uncheckedJoins: joinResult.uncheckedJoins } : { joins: "No join map: the team's join-map standards are not on this machine." }),
      };
    },
  };
}
