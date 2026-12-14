/**
 * A tolerant reader of the table and column names a T-SQL script refers to. It is not a parser: it
 * finds `FROM` / `JOIN` / `APPLY` / `UPDATE` / `INTO` / `MERGE` targets with their aliases, CTE
 * names, objects the script itself creates, and `alias.column` references. Whatever it cannot place
 * (a derived table's columns, dynamic SQL) it leaves unchecked rather than guessing.
 */

export interface SqlTableRef {
  /** Name parts as written, without brackets or quotes: `[dbo].[CustTable]` is `["dbo", "CustTable"]`. */
  parts: string[];
  alias?: string | undefined;
  line: number;
  /** Position in the script, to tell which reference an alias meant when a script reuses one. */
  index: number;
}

/** `a.x = b.y`, in an `ON` or a `WHERE`: a join condition between two references. */
export interface SqlEquality {
  left: { qualifier: string; column: string };
  right: { qualifier: string; column: string };
  line: number;
  index: number;
}

export interface SqlColumnRef {
  qualifier: string;
  column: string;
  line: number;
}

export interface SqlNames {
  tables: SqlTableRef[];
  columns: SqlColumnRef[];
  equalities: SqlEquality[];
  /** CTE names, derived-table aliases, temp tables and objects the script creates: not catalog tables. */
  local: Set<string>;
}

interface Token {
  kind: "ident" | "word" | "punct" | "var";
  text: string;
  line: number;
}

/** Words that end a table reference or can never be an alias. */
const RESERVED = new Set(
  (
    "select from where join inner left right full outer cross apply on and or not group by order having union all except intersect " +
    "as with into insert update delete merge using when matched then set values top distinct case else end is null like in exists " +
    "between create alter drop view table procedure proc function trigger begin go returns return declare option over partition " +
    "pivot unpivot tablesample for openjson openrowset nolock output exec execute if while"
  ).split(" "),
);

function tokenize(sql: string): Token[] {
  const tokens: Token[] = [];
  let line = 1;
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i]!;
    if (c === "\n") {
      line++;
      i++;
      continue;
    }
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === "-" && sql[i + 1] === "-") {
      while (i < n && sql[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && sql[i + 1] === "*") {
      i += 2;
      while (i < n && !(sql[i] === "*" && sql[i + 1] === "/")) {
        if (sql[i] === "\n") line++;
        i++;
      }
      i += 2;
      continue;
    }
    if (c === "'" || ((c === "N" || c === "n") && sql[i + 1] === "'")) {
      i += c === "'" ? 1 : 2;
      while (i < n) {
        if (sql[i] === "'" && sql[i + 1] === "'") i += 2;
        else if (sql[i] === "'") break;
        else {
          if (sql[i] === "\n") line++;
          i++;
        }
      }
      i++;
      tokens.push({ kind: "punct", text: "''", line });
      continue;
    }
    if (c === "[" || c === '"') {
      const close = c === "[" ? "]" : '"';
      let text = "";
      i++;
      while (i < n) {
        if (sql[i] === close && sql[i + 1] === close) {
          text += close;
          i += 2;
        } else if (sql[i] === close) break;
        else text += sql[i++];
      }
      i++;
      tokens.push({ kind: "ident", text, line });
      continue;
    }
    if (c === "@" || c === "#") {
      let text = c;
      i++;
      while (i < n && /[\w@#$]/.test(sql[i]!)) text += sql[i++];
      tokens.push({ kind: "var", text, line });
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let text = "";
      while (i < n && /[\w$]/.test(sql[i]!)) text += sql[i++];
      tokens.push({ kind: "word", text, line });
      continue;
    }
    tokens.push({ kind: "punct", text: c, line });
    i++;
  }
  return tokens;
}

const isName = (t: Token | undefined): t is Token => !!t && (t.kind === "ident" || (t.kind === "word" && !RESERVED.has(t.text.toLowerCase())));
const kw = (t: Token | undefined, ...words: string[]) => !!t && t.kind === "word" && words.includes(t.text.toLowerCase());

export function extractSqlNames(sql: string): SqlNames {
  const tk = tokenize(sql);
  const tables: SqlTableRef[] = [];
  const columns: SqlColumnRef[] = [];
  const local = new Set<string>();

  /** A dotted name at `i`: its parts and the index after it. */
  const dotted = (i: number): { parts: string[]; next: number } | undefined => {
    const first = tk[i];
    if (!first || !(first.kind === "ident" || first.kind === "word")) return undefined;
    const parts = [first.text];
    let j = i + 1;
    while (tk[j]?.text === "." && (tk[j + 1]?.kind === "ident" || tk[j + 1]?.kind === "word")) {
      parts.push(tk[j + 1]!.text);
      j += 2;
    }
    return { parts, next: j };
  };

  for (let i = 0; i < tk.length; i++) {
    const t = tk[i]!;
    // CTEs: WITH name [(cols)] AS (  and  , name AS (
    if ((kw(t, "with") || t.text === ",") && isName(tk[i + 1])) {
      let j = i + 2;
      if (tk[j]?.text === "(") {
        let depth = 0;
        for (; j < tk.length; j++) {
          if (tk[j]!.text === "(") depth++;
          else if (tk[j]!.text === ")" && --depth === 0) break;
        }
        j++;
      }
      if (kw(tk[j], "as") && tk[j + 1]?.text === "(") local.add(tk[i + 1]!.text.toLowerCase());
    }
    // Objects the script creates.
    if (kw(t, "create", "alter") && kw(tk[i + 1], "view", "table", "procedure", "proc", "function")) {
      const d = dotted(i + 2);
      if (d) local.add(d.parts.at(-1)!.toLowerCase());
    }
    if (kw(t, "into") && kw(tk[i - 1], "merge")) continue; // MERGE INTO: read at MERGE
    if (kw(t, "into")) {
      // SELECT ... INTO new_table creates it; INSERT INTO targets an existing one.
      let k = i - 1;
      let depth = 0;
      for (; k >= 0; k--) {
        if (tk[k]!.text === ")") depth++;
        else if (tk[k]!.text === "(") depth--;
        if (depth < 0 || kw(tk[k], "insert", "merge", "select")) break;
      }
      if (depth >= 0 && kw(tk[k], "select")) {
        const d = dotted(i + 1);
        if (d) local.add(d.parts.at(-1)!.toLowerCase());
        continue;
      }
    }
    // Derived tables: ) [AS] alias
    if (t.text === ")" && (kw(tk[i + 1], "as") ? isName(tk[i + 2]) : isName(tk[i + 1]))) {
      const alias = kw(tk[i + 1], "as") ? tk[i + 2]! : tk[i + 1]!;
      local.add(alias.text.toLowerCase());
    }
    if (kw(t, "from", "join", "apply", "update", "into", "merge", "using") || (t.text === "," && inFromList(tk, i))) {
      let j = i + 1;
      if (kw(t, "merge") && kw(tk[j], "into")) j++;
      if (tk[j]?.kind === "var") continue;
      const d = dotted(j);
      if (!d || !isName(tk[j])) continue;
      if (tk[d.next]?.text === "(") continue; // a function call: OPENJSON(...), a TVF
      let alias: string | undefined;
      let k = d.next;
      if (kw(tk[k], "as")) k++;
      if (isName(tk[k])) alias = tk[k]!.text;
      tables.push({ parts: d.parts, ...(alias ? { alias } : {}), line: tk[j]!.line, index: j });
    }
  }
  // alias.column references (two parts, the first an alias or a table name).
  for (let i = 0; i < tk.length; i++) {
    const t = tk[i]!;
    if (!(t.kind === "ident" || t.kind === "word") || tk[i - 1]?.text === ".") continue;
    if (tk[i + 1]?.text !== "." || !(tk[i + 2]?.kind === "ident" || tk[i + 2]?.kind === "word")) continue;
    if (tk[i + 3]?.text === "." || tk[i + 3]?.text === "(") continue; // three parts, or schema.function(
    const prev = tk[i - 1];
    if (kw(prev, "from", "join", "apply", "update", "into", "merge", "using", "view", "table", "procedure", "proc", "function", "exec", "execute")) continue;
    if (prev?.text === "," && inFromList(tk, i - 1)) continue;
    columns.push({ qualifier: t.text, column: tk[i + 2]!.text, line: t.line });
  }
  // a.x = b.y, both sides two-part names (not a.b.c, not a function call).
  const equalities: SqlEquality[] = [];
  const twoPart = (i: number) => {
    const q = tk[i];
    if (!q || !(q.kind === "ident" || q.kind === "word") || tk[i - 1]?.text === ".") return undefined;
    if (tk[i + 1]?.text !== "." || !(tk[i + 2]?.kind === "ident" || tk[i + 2]?.kind === "word")) return undefined;
    if (tk[i + 3]?.text === "." || tk[i + 3]?.text === "(") return undefined;
    return { qualifier: q.text, column: tk[i + 2]!.text };
  };
  for (let i = 0; i < tk.length; i++) {
    if (tk[i]!.text !== "=" || tk[i - 1]?.text === "<" || tk[i - 1]?.text === ">" || tk[i - 1]?.text === "!" || tk[i + 1]?.text === "=") continue;
    const left = twoPart(i - 3);
    const right = twoPart(i + 1);
    if (left && right && !inAssignment(tk, i - 3)) equalities.push({ left, right, line: tk[i]!.line, index: i });
  }
  return { tables, columns, equalities, local };
}

/** Whether the name at `i` is in a `SET` list or a select list (`SET a.x = b.y` assigns; it is no join). */
function inAssignment(tk: Token[], i: number): boolean {
  let depth = 0;
  for (let k = i - 1; k >= 0; k--) {
    const t = tk[k]!;
    if (t.text === ")") depth++;
    else if (t.text === "(") {
      if (depth === 0) return false;
      depth--;
    } else if (depth === 0 && t.kind === "word") {
      const w = t.text.toLowerCase();
      if (w === "set" || w === "select") return true;
      if (["on", "where", "and", "or", "when", "having", "not"].includes(w)) return false;
    }
  }
  return false;
}

/** Whether the comma at `i` separates tables of a FROM list (`FROM a x, b y`), not select-list items. */
function inFromList(tk: Token[], i: number): boolean {
  let depth = 0;
  for (let k = i - 1; k >= 0; k--) {
    const t = tk[k]!;
    if (t.text === ")") depth++;
    else if (t.text === "(") {
      if (depth === 0) return false;
      depth--;
    } else if (depth === 0 && t.kind === "word") {
      const w = t.text.toLowerCase();
      if (w === "from") return true;
      if (["select", "where", "group", "order", "having", "set", "values"].includes(w)) return false;
    }
  }
  return false;
}
