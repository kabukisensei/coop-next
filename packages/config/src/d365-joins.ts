import type { CatalogLookup } from "./catalog.ts";
import type { StandardsLibrary } from "./standards.ts";

/**
 * Known joins between source tables, read from the team's join-map articles (coop-standards
 * `artifact: join_map`, the From/To tables) and from the D365 lookups in a client's catalog
 * (`TargetMetadata`). A join a script makes between two tables can then be checked against them.
 */

export interface JoinRelation {
  fromTable: string;
  toTable: string;
  /** Column pairs, `[fromColumn, toColumn]`, all lower case. */
  columns: [string, string][];
  /** Where it came from: an article id, or `TargetMetadata`. */
  source: string;
}

export interface JoinMap {
  relations: JoinRelation[];
  /** Table cells the reader could not turn into columns, as written (for the person to read). */
  unparsed: string[];
}

interface Side {
  table: string;
  columns: string[];
}

// One malformed table row can name thousands of tables on each side.
const MAX_JOIN_ARTICLE_EXPANSION = 10_000;
const NAME = String.raw`[A-Za-z_][\w$]*`;
const SIMPLE = new RegExp(String.raw`^\x60(${NAME})\.(${NAME})\x60(?:\s*\([^)]*\))?$`);
const COMPOSITE = new RegExp(String.raw`^\x60(${NAME})\x60\s*\(\s*(\x60${NAME}\x60(?:\s*(?:,\s*)?\x60${NAME}\x60)*)\s*,?\)$`);
const COLUMN_ON = new RegExp(String.raw`^\x60(${NAME})\x60 on (.+)$`);
const SAME_COLUMNS = /^same (?:\w+ )?columns$/i;
const BACKTICKED = new RegExp(String.raw`\x60(${NAME})\x60`, "g");

/** Splits a cell at commas outside parentheses. */
function items(cell: string): string[] {
  if (!cell.includes(",")) return cell ? [cell] : [];
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (const { 0: mark, index } of cell.matchAll(/[()]|,+/g)) {
    if (mark === "(") depth++;
    else if (mark === ")") depth--;
    else if (depth === 0) {
      out.push(cell.slice(start, index).trim());
      if (mark.length > 1) out.push(""); // A run has an empty separator, reported as a partial cell.
      start = index + mark.length;
    }
  }
  const rest = cell.slice(start).trim();
  if (rest) out.push(rest);
  return out;
}

/** The sides one cell names; `undefined` for a cell the reader cannot place. */
function parseCell(cell: string, skipped: string[], fromSides?: Side[]): Side[] | undefined {
  const text = cell.trim();
  const on = COLUMN_ON.exec(text);
  if (on) {
    const tables = [...on[2]!.matchAll(BACKTICKED)].map((m) => m[1]!.toLowerCase());
    if (tables.length === 0) return undefined;
    return tables.map((table) => ({ table, columns: [on[1]!.toLowerCase()] }));
  }
  const sides: Side[] = [];
  for (const item of items(text)) {
    const simple = SIMPLE.exec(item);
    if (simple) {
      sides.push({ table: simple[1]!.toLowerCase(), columns: [simple[2]!.toLowerCase()] });
      continue;
    }
    const composite = item.endsWith(")") ? COMPOSITE.exec(item) : null;
    if (composite) {
      const columns = [...composite[2]!.matchAll(BACKTICKED)].map((m) => m[1]!.toLowerCase());
      sides.push({ table: composite[1]!.toLowerCase(), columns });
      continue;
    }
    // `custinvoicejour`, same four columns: the bare table takes the From side's columns.
    const bare = new RegExp(String.raw`^\x60(${NAME})\x60$`).exec(item);
    if (bare && fromSides?.length === 1) {
      sides.push({ table: bare[1]!.toLowerCase(), columns: [] });
      continue;
    }
    if (SAME_COLUMNS.test(item) && fromSides?.length === 1 && sides.length > 0) {
      const last = sides.at(-1)!;
      if (last.columns.length === 0) last.columns = fromSides[0]!.columns;
      continue;
    }
    // Prose items ("order line `inventdimid`", "one row per `languageid`") are left for the person to read.
    skipped.push(item);
  }
  if (sides.length === 0 || sides.some((s) => s.columns.length === 0)) return undefined;
  return sides;
}

/** The relations in one article's From/To tables. */
export function parseJoinArticle(id: string, body: string): JoinMap {
  const relations: JoinRelation[] = [];
  const unparsed: string[] = [];
  let inTable = false;
  let remaining = MAX_JOIN_ARTICLE_EXPANSION;
  for (const { 0: raw } of body.matchAll(/[^\n]+|\n{2,}/g)) {
    const line = raw.trim();
    if (!line.startsWith("|")) {
      inTable = false;
      continue;
    }
    const cells = line.slice(1, line.endsWith("|") ? -1 : undefined).split("|").map((c) => c.trim());
    if (cells.length !== 2) continue;
    if (/^from$/i.test(cells[0]!) && /^to$/i.test(cells[1]!)) {
      inTable = true;
      continue;
    }
    if (!inTable || /^-+$/.test(cells[0]!.replace(/:/g, ""))) continue;
    const skipped: string[] = [];
    const from = parseCell(cells[0]!, skipped);
    const to = from && parseCell(cells[1]!, [], from);
    // A To item that is prose may only qualify the target ("one row per `languageid`"); a From item
    // that is prose names a table this reader cannot place, so the row is read in part.
    if (from && to && skipped.length) unparsed.push(`${cells[0]} -> ${cells[1]} (read in part)`);
    if (!from || !to) {
      unparsed.push(`${cells[0]} -> ${cells[1]}`);
      continue;
    }
    for (const f of from) {
      for (const t of to) {
        const sameArity = f.columns.length === t.columns.length;
        remaining -= sameArity ? f.columns.length : 1;
        if (remaining < 0) {
          unparsed.push(`Stopped reading join-map pairs after the ${MAX_JOIN_ARTICLE_EXPANSION}-pair expansion budget.`);
          return { relations, unparsed };
        }
        if (!sameArity) {
          unparsed.push(`${cells[0]} -> ${cells[1]}`);
          continue;
        }
        relations.push({ fromTable: f.table, toTable: t.table, columns: f.columns.map((c, i) => [c, t.columns[i]!]), source: id });
      }
    }
  }
  return { relations, unparsed };
}

/** Every relation in the library's join-map articles, plus the catalog's lookups. */
export function buildJoinMap(library: StandardsLibrary | undefined, lookups: readonly CatalogLookup[] = []): JoinMap {
  const relations: JoinRelation[] = [];
  const unparsed: string[] = [];
  for (const a of library?.articles ?? []) {
    if (a.artifact !== "join_map") continue;
    const m = parseJoinArticle(a.id, a.body);
    relations.push(...m.relations);
    unparsed.push(...m.unparsed.map((u) => `${a.id}: ${u}`));
  }
  for (const l of lookups) {
    relations.push({
      fromTable: l.table.toLowerCase(),
      toTable: l.referencedTable.toLowerCase(),
      columns: [[l.column.toLowerCase(), l.referencedColumn.toLowerCase()]],
      source: "TargetMetadata",
    });
  }
  return { relations, unparsed };
}
