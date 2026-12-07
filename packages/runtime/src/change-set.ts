import { createHash } from "node:crypto";
import path from "node:path";

export const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_CHANGE_SET_BYTES = 10 * 1024 * 1024;
export const MAX_CHANGE_SET_HOPS = 100;
export const MAX_DIFF_LINES = 20_000;
export const MAX_DIFF_WORK = 1_000_000;

export interface ChangeSet {
  hops: Hop[];
  hash: string;
}

export interface Hop {
  path: string;
  display: string;
  /** Windows paths are folded by default. Other case-insensitive volumes are detected at staging. */
  ignorePathCase?: true;
  kind: "create" | "edit" | "overwrite" | "binary";
  baseHash: string | null;
  afterHash: string;
  beforeSize: number;
  afterSize: number;
  before?: string;
  after?: string;
  beforeFormat?: TextFormat;
  afterFormat?: TextFormat;
  /** The exact payload for replay, including for binary hops. */
  afterBytes: Uint8Array;
  hunks: Hunk[];
  formatChange: string[];
  added: number;
  removed: number;
}

export interface TextFormat {
  bom: boolean;
  lineEnding: "\n" | "\r\n" | "\r" | null;
}

export interface Hunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  approximate?: true;
  lines: HunkLine[];
}

export interface HunkLine {
  op: "ctx" | "add" | "del";
  oldNo?: number;
  newNo?: number;
  text: string;
  eol?: "crlf" | "lf" | "cr" | "none";
  noNewline?: true;
}

export function hashBytes(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function changePathKey(p: string, ignoreCase = process.platform === "win32"): string {
  const normalized = path.normalize(p);
  return ignoreCase ? normalized.toLowerCase() : normalized;
}

/** Binds the case-preserved path: ReadMe.md and README.md are different approvals on any volume. */
export function changeSetHash(hops: readonly Pick<Hop, "path" | "ignorePathCase" | "kind" | "baseHash" | "afterHash">[]): string {
  return hashBytes(JSON.stringify(hops.map(({ path: p, ignorePathCase, kind, baseHash, afterHash }) =>
    [path.normalize(p), Boolean(ignorePathCase), kind, baseHash, afterHash])));
}

type Op = HunkLine["op"];

function lineTokens(text: string): string[] {
  // Retain raw terminators so an ending-only edit changes the line token.
  return text.replace(/^\uFEFF/, "").match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+/g) ?? [];
}

/** Myers shortest edit script. Stop after a bounded number of frontier steps and token comparisons. */
function middleOps(before: number[], after: number[]): Op[] | undefined {
  if (!before.length) return Array<Op>(after.length).fill("add");
  if (!after.length) return Array<Op>(before.length).fill("del");

  // Frontier d stores the furthest old offset at diagonals -d, -d+2, …, d.
  const trace: Int32Array[] = [];
  let work = 0;
  function previousX(frontier: Int32Array, distance: number, diagonal: number): number {
    return frontier[(diagonal + distance) / 2] ?? -1;
  }
  function fromAddition(frontier: Int32Array, distance: number, diagonal: number): boolean {
    return diagonal === -distance || (diagonal !== distance &&
      previousX(frontier, distance - 1, diagonal - 1) < previousX(frontier, distance - 1, diagonal + 1));
  }

  for (let distance = 0; distance <= before.length + after.length; distance++) {
    const frontier = new Int32Array(distance + 1);
    const previous = trace[distance - 1];
    for (let diagonal = -distance; diagonal <= distance; diagonal += 2) {
      if (++work > MAX_DIFF_WORK) return undefined;
      let x = 0;
      if (previous) {
        x = fromAddition(previous, distance, diagonal)
          ? previousX(previous, distance - 1, diagonal + 1)
          : previousX(previous, distance - 1, diagonal - 1) + 1;
      }
      let y = x - diagonal;
      while (x < before.length && y < after.length) {
        if (++work > MAX_DIFF_WORK) return undefined;
        if (before[x] !== after[y]) break;
        x++;
        y++;
      }
      frontier[(diagonal + distance) / 2] = x;
      if (x < before.length || y < after.length) continue;

      const reversed: Op[] = [];
      for (let d = distance; d > 0; d--) {
        const prior = trace[d - 1]!;
        const k = x - y;
        const add = fromAddition(prior, d, k);
        const priorK = add ? k + 1 : k - 1;
        const priorX = previousX(prior, d - 1, priorK);
        const priorY = priorX - priorK;
        while (x > priorX && y > priorY) {
          reversed.push("ctx");
          x--;
          y--;
        }
        reversed.push(add ? "add" : "del");
        x = priorX;
        y = priorY;
      }
      while (x-- > 0) reversed.push("ctx");
      return reversed.reverse();
    }
    trace.push(frontier);
  }
  return undefined;
}

function numberedLines(ops: Op[], before: string[], after: string[], skipped: number): HunkLine[] {
  let oldNo = skipped;
  let newNo = skipped;
  return ops.map((op) => {
    const old = op === "add" ? undefined : ++oldNo;
    const next = op === "del" ? undefined : ++newNo;
    const token = old === undefined ? after[next! - 1]! : before[old - 1]!;
    const eol = token.endsWith("\r\n") ? "crlf" : token.endsWith("\n") ? "lf" : token.endsWith("\r") ? "cr" : "none";
    const text = token.slice(0, token.length - (eol === "crlf" ? 2 : eol === "none" ? 0 : 1));
    // Object literals with a fixed key order keep a large hunk compact.
    const line: HunkLine = op === "ctx" ? { op, oldNo: old!, newNo: next!, text }
      : op === "del" ? { op, oldNo: old!, text, eol } : { op, newNo: next!, text, eol };
    if (eol === "none") line.noNewline = true;
    return line;
  });
}

function makeHunk(lines: HunkLine[], oldOffset: number, newOffset: number, approximate: boolean): Hunk {
  let oldLines = 0;
  let newLines = 0;
  for (const line of lines) {
    if (line.oldNo !== undefined) oldLines++;
    if (line.newNo !== undefined) newLines++;
  }
  return {
    oldStart: oldOffset + Number(oldLines > 0),
    oldLines,
    newStart: newOffset + Number(newLines > 0),
    newLines,
    lines,
    ...(approximate ? { approximate: true } : {}),
  };
}

export function diffLines(before: string, after: string, context = 3): Hunk[] {
  if (!Number.isSafeInteger(context) || context < 0) throw new RangeError("Diff context must be a non-negative integer");
  const old = lineTokens(before);
  const next = lineTokens(after);
  const shorter = Math.min(old.length, next.length);
  let prefix = 0;
  while (prefix < shorter && old[prefix] === next[prefix]) prefix++;
  if (prefix === old.length && prefix === next.length) return [];
  let suffix = 0;
  while (prefix + suffix < shorter && old[old.length - suffix - 1] === next[next.length - suffix - 1]) suffix++;

  const oldMiddle = old.slice(prefix, old.length - suffix);
  const newMiddle = next.slice(prefix, next.length - suffix);
  // A middle that only adds or only deletes is exact at any length. Otherwise bound the search.
  const tooLong = oldMiddle.length > 0 && newMiddle.length > 0 && oldMiddle.length + newMiddle.length > MAX_DIFF_LINES;
  // Intern lines once so the bounded frontier compares even very long lines in constant time.
  const tokens = new Map<string, number>();
  function token(line: string): number {
    const existing = tokens.get(line);
    if (existing !== undefined) return existing;
    const id = tokens.size;
    tokens.set(line, id);
    return id;
  }
  const exact = tooLong ? undefined : middleOps(oldMiddle.map(token), newMiddle.map(token));
  const middle = exact ?? [...Array<Op>(oldMiddle.length).fill("del"), ...Array<Op>(newMiddle.length).fill("add")];
  // Materialise only the changed middle and the context around it, not the shared prefix and suffix.
  const lead = Math.min(prefix, context);
  const skipped = prefix - lead;
  const ops = [...Array<Op>(lead).fill("ctx"), ...middle, ...Array<Op>(Math.min(suffix, context)).fill("ctx")];
  const lines = numberedLines(ops, old, next, skipped);
  const ranges: { start: number; end: number }[] = [];
  for (const [index, op] of ops.entries()) {
    if (op === "ctx") continue;
    const start = Math.max(0, index - context);
    const end = Math.min(lines.length, index + context + 1);
    const last = ranges.at(-1);
    if (last && start <= last.end) last.end = end;
    else ranges.push({ start, end });
  }
  let oldOffset = skipped;
  let newOffset = skipped;
  let index = 0;
  return ranges.map(({ start, end }) => {
    while (index < start) {
      const line = lines[index++]!;
      if (line.oldNo !== undefined) oldOffset++;
      if (line.newNo !== undefined) newOffset++;
    }
    const hunk = makeHunk(lines.slice(start, end), oldOffset, newOffset, exact === undefined);
    oldOffset += hunk.oldLines;
    newOffset += hunk.newLines;
    index = end;
    return hunk;
  });
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function decodeText(bytes: Uint8Array): string | undefined {
  if (bytes.includes(0)) return undefined;
  try {
    return utf8.decode(bytes);
  } catch {
    return undefined;
  }
}

function textFormat(text: string): TextFormat {
  const ending = /\r\n|\r|\n/.exec(text)?.[0] as TextFormat["lineEnding"] | undefined;
  return { bom: text.startsWith("\uFEFF"), lineEnding: ending ?? null };
}

export function makeHop(
  p: string,
  display: string,
  ignoreCase: boolean,
  kind: "create" | "edit" | "overwrite",
  base: Uint8Array | undefined,
  bytes: Uint8Array,
): Hop {
  const before = base === undefined ? "" : decodeText(base);
  const after = decodeText(bytes);
  const binary = before === undefined || after === undefined;
  const hunks = binary ? [] : diffLines(before, after);
  const baseHash = base === undefined ? null : hashBytes(base);
  const afterHash = hashBytes(bytes);
  const formatChange: string[] = [];
  if (!binary && before.startsWith("\uFEFF") !== after.startsWith("\uFEFF")) {
    formatChange.push(after.startsWith("\uFEFF") ? "BOM added" : "BOM removed");
  }
  if (!hunks.length && !formatChange.length && (baseHash === null ? bytes.byteLength > 0 : baseHash !== afterHash)) {
    formatChange.push(binary ? "Binary bytes changed" : "File bytes changed");
  }
  let added = 0;
  let removed = 0;
  for (const hunk of hunks) {
    for (const { op } of hunk.lines) {
      if (op === "add") added++;
      if (op === "del") removed++;
    }
  }
  return {
    path: p,
    display,
    ...(ignoreCase ? { ignorePathCase: true } : {}),
    kind: binary ? "binary" : kind,
    baseHash,
    afterHash,
    beforeSize: base?.byteLength ?? 0,
    afterSize: bytes.byteLength,
    afterBytes: bytes,
    ...(binary ? {} : {
      ...(base === undefined ? {} : { before, beforeFormat: textFormat(before) }),
      after,
      afterFormat: textFormat(after),
    }),
    hunks,
    formatChange,
    added,
    removed,
  };
}

export interface ChangeSetPart {
  hopIndexes: number[];
  hunks: { hopIndex: number; hunk: Hunk }[];
  continued?: true;
}

export function partsOf(set: ChangeSet, soft = 200, hard = 400): ChangeSetPart[] {
  if (!Number.isSafeInteger(soft) || !Number.isSafeInteger(hard) || soft < 1 || soft > hard) {
    throw new RangeError("Presentation limits must satisfy 1 <= soft <= hard");
  }
  const parts: ChangeSetPart[] = [];
  let part: ChangeSetPart = { hopIndexes: [], hunks: [] };
  let changes = 0;
  function flush() {
    if (part.hopIndexes.length) parts.push(part);
    part = { hopIndexes: [], hunks: [] };
    changes = 0;
  }

  for (const [hopIndex, hop] of set.hops.entries()) {
    if (!hop.hunks.length) {
      const count = Number(hop.formatChange.length > 0);
      if (changes + count > soft) flush();
      part.hopIndexes.push(hopIndex);
      changes += count;
    }
    for (const hunk of hop.hunks) {
      const count = hunk.lines.filter(({ op }) => op !== "ctx").length;
      if (changes + count > soft) flush();
      if (count <= hard) {
        if (part.hopIndexes.at(-1) !== hopIndex) part.hopIndexes.push(hopIndex);
        part.hunks.push({ hopIndex, hunk });
        changes += count;
        continue;
      }

      let oldOffset = hunk.oldStart - Number(hunk.oldLines > 0);
      let newOffset = hunk.newStart - Number(hunk.newLines > 0);
      let start = 0;
      let changed = 0;
      function emit(end: number) {
        const piece = makeHunk(hunk.lines.slice(start, end), oldOffset, newOffset, hunk.approximate === true);
        parts.push({ hopIndexes: [hopIndex], hunks: [{ hopIndex, hunk: piece }], continued: true });
        oldOffset += piece.oldLines;
        newOffset += piece.newLines;
        start = end;
        changed = 0;
      }
      for (const [index, { op }] of hunk.lines.entries()) {
        if (op === "ctx") continue;
        if (changed === hard) emit(index);
        changed++;
      }
      emit(hunk.lines.length);
    }
  }
  flush();
  return parts;
}
