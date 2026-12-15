import { CatalogIndex, type Catalog, type JoinMap, type JoinRelation } from "@coop/config";
import { extractSqlNames, type SqlTableRef } from "./sql-names.ts";

export type JoinProblemKind = "incomplete_join" | "unlisted_join" | "missing_dataareaid";

export interface JoinProblem {
  severity: "error" | "warning";
  kind: JoinProblemKind;
  /** The two tables, as `from -> to`. */
  name: string;
  line: number;
  /** The keys the join map lists for this pair, as `a.x = b.y and ...`. */
  expected?: string[] | undefined;
  /** For `incomplete_join`: the column pairs the script leaves out. */
  missing?: string[] | undefined;
  /** The article (or `TargetMetadata`) that lists the relation. */
  source?: string | undefined;
}

export interface JoinCheckResult {
  problems: JoinProblem[];
  /** Joins between two tables the map knows, each held against it. */
  checkedJoins: number;
  /** Joins the check could not place: a table outside the map, an alias it could not resolve. */
  uncheckedJoins: number;
}

/** Columns that scope a row to a company or a partition, not to a parent row. */
const COMPANY_COLUMNS = new Set(["dataareaid", "partition"]);
const isCompanyPair = ([a, b]: [string, string]) => COMPANY_COLUMNS.has(a) && COMPANY_COLUMNS.has(b);
const describe = (r: JoinRelation, cols = r.columns) => cols.map(([a, b]) => `${r.fromTable}.${a} = ${r.toTable}.${b}`).join(" and ");

/** The table reference an alias (or an unaliased table name) means at a point in the script. */
function resolve(byName: Map<string, SqlTableRef[]>, qualifier: string, at: number): SqlTableRef | undefined {
  const refs = byName.get(qualifier.toLowerCase());
  if (!refs) return undefined;
  let lo = 0;
  let hi = refs.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (refs[mid]!.index < at) lo = mid + 1;
    else hi = mid;
  }
  return refs[Math.max(0, lo - 1)];
}

const relationKey = (a: string, b: string) => JSON.stringify(a <= b ? [a, b] : [b, a]);

/**
 * Holds each join a T-SQL script makes between two source tables against the team's join map:
 * a join that uses only part of a listed key (a composite key cut short) is an error; a join
 * between two mapped tables on columns the map does not list is a warning; and, given a catalog,
 * a join between two company-specific tables without `dataareaid` is a warning.
 */
export function checkSqlJoins(sql: string, map: JoinMap, catalog?: Catalog): JoinCheckResult {
  if (!sql.includes("=") || !sql.includes(".")) return { problems: [], checkedJoins: 0, uncheckedJoins: 0 };
  const names = extractSqlNames(sql);
  const index = catalog ? new CatalogIndex(catalog) : undefined;
  const byName = new Map<string, SqlTableRef[]>();
  const usedTables = new Set<string>();
  for (const ref of names.tables) {
    const table = ref.parts.at(-1)!.toLowerCase();
    usedTables.add(table);
    const key = ref.alias?.toLowerCase() ?? table;
    const known = byName.get(key);
    if (known) known.push(ref);
    else byName.set(key, [ref]);
  }
  for (const refs of byName.values()) refs.sort((a, b) => a.index - b.index);
  const mapped = new Set<string>();
  const byPair = new Map<string, JoinRelation[]>();
  for (const r of map.relations) {
    const hasFrom = usedTables.has(r.fromTable);
    const hasTo = usedTables.has(r.toTable);
    if (hasFrom) mapped.add(r.fromTable);
    if (hasTo) mapped.add(r.toTable);
    if (!hasFrom || !hasTo) continue;
    const key = relationKey(r.fromTable, r.toTable);
    const known = byPair.get(key);
    if (known) known.push(r);
    else byPair.set(key, [r]);
  }

  // Group the equalities by the pair of references they join.
  interface Join {
    a: SqlTableRef;
    b: SqlTableRef;
    pairs: Set<string>; // a.column, b.column
    companyScoped: boolean;
    line: number;
  }
  const joins = new Map<string, Join>();
  let uncheckedJoins = 0;
  for (const eq of names.equalities) {
    let a = resolve(byName, eq.left.qualifier, eq.index);
    let b = resolve(byName, eq.right.qualifier, eq.index);
    if (!a || !b) {
      uncheckedJoins++;
      continue;
    }
    if (a === b) continue; // a.x = a.y compares two columns of one row; no join
    let pair: [string, string] = [eq.left.column.toLowerCase(), eq.right.column.toLowerCase()];
    if (a.index > b.index) {
      [a, b] = [b, a];
      pair = [pair[1], pair[0]];
    }
    const key = `${a.index}|${b.index}`;
    const join = joins.get(key) ?? { a, b, pairs: new Set<string>(), companyScoped: false, line: eq.line };
    join.pairs.add(`${pair[0]}|${pair[1]}`);
    join.companyScoped ||= pair[0].endsWith("dataareaid") && pair[1].endsWith("dataareaid");
    joins.set(key, join);
  }

  const problems: JoinProblem[] = [];
  let checkedJoins = 0;
  for (const j of joins.values()) {
    const ta = j.a.parts.at(-1)!.toLowerCase();
    const tb = j.b.parts.at(-1)!.toLowerCase();
    if (names.local.has(ta) || names.local.has(tb) || !mapped.has(ta) || !mapped.has(tb)) {
      uncheckedJoins++;
      continue;
    }
    checkedJoins++;
    const has = j.pairs;
    const name = `${ta} -> ${tb}`;
    // Each listed relation for the pair, oriented to the script's order (a, b).
    const candidates = (byPair.get(relationKey(ta, tb)) ?? []).map((r) => {
      const forward = r.fromTable === ta;
      const cols = r.columns.filter((c) => !isCompanyPair(c)).map(([x, y]) => (forward ? `${x}|${y}` : `${y}|${x}`));
      // A self-join (a task and its parent task) can be written either way round.
      const reverse = ta === tb ? r.columns.filter((c) => !isCompanyPair(c)).map(([x, y]) => `${y}|${x}`) : undefined;
      return { r, cols, reverse };
    });
    const present = (cols: string[]) => cols.filter((c) => has.has(c)).length;
    const full = candidates.find((c) => present(c.cols) === c.cols.length || (c.reverse && present(c.reverse) === c.reverse.length));
    if (!full) {
      const partial = candidates
        .map((c) => ({ c, n: Math.max(present(c.cols), c.reverse ? present(c.reverse) : 0) }))
        .filter((x) => x.n > 0)
        .sort((x, y) => y.n - x.n)[0];
      if (partial) {
        const { r } = partial.c;
        const missingCols = r.columns.filter((c) => !isCompanyPair(c)).filter(([x, y]) => {
          const k = r.fromTable === ta ? `${x}|${y}` : `${y}|${x}`;
          return !has.has(k);
        });
        problems.push({
          severity: "error",
          kind: "incomplete_join",
          name,
          line: j.line,
          expected: [describe(r)],
          missing: missingCols.map(([x, y]) => `${r.fromTable}.${x} = ${r.toTable}.${y}`),
          source: r.source,
        });
      } else {
        problems.push({
          severity: "warning",
          kind: "unlisted_join",
          name,
          line: j.line,
          ...(candidates.length ? { expected: candidates.map((c) => describe(c.r)), source: candidates[0]!.r.source } : {}),
        });
      }
    }
    // dataareaid: both tables company-specific in the catalog, and nothing in the join scopes the company.
    if (index && ta !== tb) {
      const tableA = index.find(ta, j.a.parts.length >= 2 ? j.a.parts.at(-2) : undefined);
      const tableB = index.find(tb, j.b.parts.length >= 2 ? j.b.parts.at(-2) : undefined);
      const companyA = tableA.length === 1 && !!index.column(tableA[0]!, "dataareaid");
      const companyB = tableB.length === 1 && !!index.column(tableB[0]!, "dataareaid");
      if (companyA && companyB && !j.companyScoped) {
        problems.push({ severity: "warning", kind: "missing_dataareaid", name, line: j.line, missing: [`${ta}.dataareaid = ${tb}.dataareaid`] });
      }
    }
  }
  return { problems, checkedJoins, uncheckedJoins };
}
