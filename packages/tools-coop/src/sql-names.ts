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
  statement: number;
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
  index: number;
  statement: number;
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
  const words = /[\p{L}_][\p{L}\p{N}_$]*/uy;
  const vars = /[@#][\p{L}\p{N}_@#$]*/uy;
  const spacing = /\s+/y;
  const newlines = /\n+/g;
  const separators = /\.{2,}|,{2,}|`{2,}/y;
  const quoteRuns = { "'": /'+/y, '"': /"+/y, "]": /\]+/y };

  const countLines = (text: string) => {
    for (const match of text.matchAll(newlines)) line += match[0].length;
  };
  const quoted = (close: keyof typeof quoteRuns, identifier: boolean): string => {
    const parts: string[] = [];
    const run = quoteRuns[close];
    while (i < n) {
      const end = sql.indexOf(close, i);
      const part = sql.slice(i, end < 0 ? n : end);
      if (identifier) parts.push(part);
      countLines(part);
      if (end < 0) {
        i = n;
        break;
      }
      run.lastIndex = end;
      const count = run.exec(sql)![0].length;
      if (identifier && count > 1) parts.push(close.repeat(Math.floor(count / 2)));
      i = run.lastIndex;
      if (count % 2 === 1) break;
    }
    return parts.join("");
  };
  while (i < n) {
    const c = sql[i]!;
    if (/\s/.test(c)) {
      if (i + 1 < n && /\s/.test(sql[i + 1]!)) {
        spacing.lastIndex = i;
        countLines(spacing.exec(sql)![0]);
        i = spacing.lastIndex;
      } else {
        if (c === "\n") line++;
        i++;
      }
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
      quoted("'", false);
      tokens.push({ kind: "punct", text: "''", line });
      continue;
    }
    if (c === "[" || c === '"') {
      const startLine = line;
      i++;
      tokens.push({ kind: "ident", text: quoted(c === "[" ? "]" : '"', true), line: startLine });
      continue;
    }
    if (c === "." || c === "," || c === "`") {
      separators.lastIndex = i;
      if (separators.test(sql)) {
        tokens.push({ kind: "punct", text: c, line });
        if (c === ".") tokens.push({ kind: "punct", text: c, line });
        i = separators.lastIndex;
        continue;
      }
    }
    const run = c === "@" || c === "#" ? vars : words;
    run.lastIndex = i;
    if (run.test(sql)) {
      tokens.push({ kind: run === vars ? "var" : "word", text: sql.slice(i, run.lastIndex), line });
      i = run.lastIndex;
      continue;
    }
    tokens.push({ kind: "punct", text: c, line });
    i += sql.codePointAt(i)! > 0xffff ? 2 : 1;
  }
  return tokens;
}

const isName = (t: Token | undefined): t is Token => !!t && (t.kind === "ident" || (t.kind === "word" && !RESERVED.has(t.text.toLowerCase())));
const kw = (t: Token | undefined, ...words: string[]) => !!t && t.kind === "word" && words.includes(t.text.toLowerCase());

interface Clause {
  fromList?: boolean;
  assignment?: boolean;
  statement?: "select" | "insert" | "merge" | undefined;
  with?: boolean;
  cteColumns?: string | undefined;
}

const TABLE_START = new Set(["from", "join", "apply", "update", "into", "merge", "using"]);
const NOT_COLUMN = new Set([...TABLE_START, "view", "table", "procedure", "proc", "function", "exec", "execute"]);
const END_FROM = new Set(["select", "where", "group", "order", "having", "set", "values"]);
const END_ASSIGNMENT = new Set(["on", "where", "and", "or", "when", "having", "not"]);

function keyword(t: Token | undefined): string {
  return t?.kind === "word" ? t.text.toLowerCase() : "";
}

export function extractSqlNames(sql: string): SqlNames {
  const tk = tokenize(sql);
  const tables: SqlTableRef[] = [];
  const columns: SqlColumnRef[] = [];
  const equalities: SqlEquality[] = [];
  const local = new Set<string>();
  const clauses: Clause[] = [{}];
  const cteColumns = new Map<number, string>();
  let fromComma = false;
  let statement = 0;

  const nameToken = (i: number) => tk[i]?.kind === "ident" || tk[i]?.kind === "word";
  const dotted = (i: number): { parts: string[]; next: number } | undefined => {
    if (!nameToken(i)) return undefined;
    const parts = [tk[i]!.text];
    let j = i + 1;
    while (tk[j]?.text === "." && nameToken(j + 1)) {
      parts.push(tk[j + 1]!.text);
      j += 2;
    }
    return { parts, next: j };
  };
  const twoPart = (i: number) => {
    if (!nameToken(i) || tk[i - 1]?.text === "." || tk[i + 1]?.text !== "." || !nameToken(i + 2)) return undefined;
    if (tk[i + 3]?.text === "." || tk[i + 3]?.text === "(") return undefined;
    return { qualifier: tk[i]!.text, column: tk[i + 2]!.text };
  };

  for (let i = 0; i < tk.length; i++) {
    const t = tk[i]!;
    const word = tk[i - 1]?.text === "." ? "" : keyword(t);
    const prevFromComma = fromComma;
    const clause = clauses.at(-1)!;
    const comma = t.kind === "punct" && t.text === ",";
    fromComma = comma && !!clause.fromList;

    if (t.kind === "punct" && t.text === "(") {
      clauses.push({ cteColumns: cteColumns.get(i) });
      cteColumns.delete(i);
    } else if (t.kind === "punct" && t.text === ")") {
      if (clauses.length > 1) clauses.pop();
      if (clause.cteColumns && kw(tk[i + 1], "as") && tk[i + 2]?.text === "(") local.add(clause.cteColumns);
      const alias = kw(tk[i + 1], "as") ? tk[i + 2] : tk[i + 1];
      if (isName(alias)) local.add(alias.text.toLowerCase());
    } else if (word === "go" || (t.kind === "punct" && t.text === ";")) {
      clauses[clauses.length - 1] = {};
      if (clauses.length === 1) statement++;
    }

    if (word === "with") clause.with = true;
    if (word === "select" || word === "insert" || word === "merge") {
      clause.statement = word;
      clause.with = false;
    }
    if (word === "update" || word === "delete") clause.with = false;
    if (word === "from") clause.fromList = true;
    else if (END_FROM.has(word)) clause.fromList = false;
    if (word === "select" || word === "set") clause.assignment = true;
    else if (END_ASSIGNMENT.has(word)) clause.assignment = false;

    if ((word === "with" || (comma && clause.with)) && isName(tk[i + 1])) {
      const name = tk[i + 1]!.text.toLowerCase();
      if (tk[i + 2]?.text === "(") cteColumns.set(i + 2, name);
      else if (kw(tk[i + 2], "as") && tk[i + 3]?.text === "(") local.add(name);
    }

    if ((word === "create" || word === "alter") && kw(tk[i + 1], "view", "table", "procedure", "proc", "function")) {
      const d = dotted(i + 2);
      if (d) local.add(d.parts.at(-1)!.toLowerCase());
    }

    if (word === "into" && kw(tk[i - 1], "merge")) continue;
    if (word === "into" && clause.statement === "select") {
      const d = dotted(i + 1);
      if (d) local.add(d.parts.at(-1)!.toLowerCase());
      continue;
    }

    if (TABLE_START.has(word) || fromComma) {
      const j = word === "merge" && kw(tk[i + 1], "into") ? i + 2 : i + 1;
      if (isName(tk[j])) {
        const d = dotted(j)!;
        if (tk[d.next]?.text !== "(") {
          const alias = kw(tk[d.next], "as") ? tk[d.next + 1] : tk[d.next];
          tables.push({ parts: d.parts, ...(isName(alias) && alias.text ? { alias: alias.text } : {}), line: tk[j]!.line, index: j, statement });
        }
      }
    }

    const left = twoPart(i);
    if (!left) continue;
    if (!prevFromComma && !NOT_COLUMN.has(keyword(tk[i - 1]))) columns.push({ ...left, line: t.line, index: i, statement });
    if (!clause.assignment && tk[i + 3]?.text === "=") {
      const right = twoPart(i + 4);
      if (right) equalities.push({ left, right, line: tk[i + 3]!.line, index: i + 3 });
    }
  }
  return { tables, columns, equalities, local };
}
