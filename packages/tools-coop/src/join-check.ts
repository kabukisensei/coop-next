import { CatalogIndex, type Catalog, type JoinMap, type JoinRelation } from "@coop/config";
import { extractSqlNames, type SqlNames, type SqlTableRef } from "./sql-names.ts";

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
function resolve(names: SqlNames, qualifier: string, at: number): SqlTableRef | undefined {
  const q = qualifier.toLowerCase();
  const refs = names.tables.filter((r) => (r.alias ?? r.parts.at(-1)!).toLowerCase() === q);
  if (refs.length === 0) return undefined;
  const before = refs.filter((r) => r.index < at);
  return before.at(-1) ?? refs[0];
}

/**
 * Holds each join a T-SQL script makes between two source tables against the team's join map:
 * a join that uses only part of a listed key (a composite key cut short) is an error; a join
 * between two mapped tables on columns the map does not list is a warning; and, given a catalog,
 * a join between two company-specific tables without `dataareaid` is a warning.
 */
export function checkSqlJoins(sql: string, map: JoinMap, catalog?: Catalog): JoinCheckResult {
  const names = extractSqlNames(sql);
  const index = catalog ? new CatalogIndex(catalog) : undefined;
  const mapped = new Set<string>();
  for (const r of map.relations) {
    mapped.add(r.fromTable);
    mapped.add(r.toTable);
  }

  // Group the equalities by the pair of references they join.
  interface Join {
    a: SqlTableRef;
    b: SqlTableRef;
    pairs: [string, string][]; // a.column, b.column
    line: number;
  }
  const joins = new Map<string, Join>();
  let uncheckedJoins = 0;
  for (const eq of names.equalities) {
    let a = resolve(names, eq.left.qualifier, eq.index);
    let b = resolve(names, eq.right.qualifier, eq.index);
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
    const join = joins.get(key) ?? { a, b, pairs: [], line: eq.line };
    join.pairs.push(pair);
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
    const has = new Set(j.pairs.map(([x, y]) => `${x}|${y}`));
    const name = `${ta} -> ${tb}`;
    // Each listed relation for the pair, oriented to the script's order (a, b).
    const candidates = map.relations
      .filter((r) => (r.fromTable === ta && r.toTable === tb) || (r.fromTable === tb && r.toTable === ta))
      .map((r) => {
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
      const scoped = j.pairs.some(([x, y]) => x.endsWith("dataareaid") && y.endsWith("dataareaid"));
      if (companyA && companyB && !scoped) {
        problems.push({ severity: "warning", kind: "missing_dataareaid", name, line: j.line, missing: [`${ta}.dataareaid = ${tb}.dataareaid`] });
      }
    }
  }
  return { problems, checkedJoins, uncheckedJoins };
}
