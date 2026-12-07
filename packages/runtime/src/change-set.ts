import { createHash } from "node:crypto";
import path from "node:path";

export const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_CHANGE_SET_BYTES = 10 * 1024 * 1024;
export const MAX_CHANGE_SET_HOPS = 100;
export const MAX_DIFF_LINES = 20_000;
export const MAX_DIFF_WORK = 1_000_000;
/** Lines of approximate stretches one hop lists in full; past it a stretch lists only its edges. */
export const MAX_APPROXIMATE_LINES = 250_000;
/** Lines listed at the start and at the end of each side of an approximate stretch past the limit. */
export const APPROXIMATE_EDGE_LINES = 100;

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
  /**
   * Lines of an approximate stretch that are counted (in the line counts and line numbers) but not
   * listed, once a hop has listed MAX_APPROXIMATE_LINES approximate lines. Each gap sits just before
   * `lines[at]` and stands for `count` consecutive deleted or added lines. The bytes are in `afterBytes`.
   */
  omitted?: HunkGap[];
}

export interface HunkGap {
  at: number;
  op: "del" | "add";
  count: number;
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
function middleOps(before: number[], after: number[], budget: { left: number }): Op[] | undefined {
  if (!before.length) return Array<Op>(after.length).fill("add");
  if (!after.length) return Array<Op>(before.length).fill("del");

  // Frontier d stores the furthest old offset at diagonals -d, -d+2, …, d.
  const trace: Int32Array[] = [];
  const limit = Math.min(MAX_DIFF_WORK, budget.left);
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
      if (++work > limit) {
        budget.left -= work;
        return undefined;
      }
      let x = 0;
      if (previous) {
        x = fromAddition(previous, distance, diagonal)
          ? previousX(previous, distance - 1, diagonal + 1)
          : previousX(previous, distance - 1, diagonal - 1) + 1;
      }
      let y = x - diagonal;
      while (x < before.length && y < after.length) {
        if (++work > limit) {
          budget.left -= work;
          return undefined;
        }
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
      budget.left -= work;
      return reversed.reverse();
    }
    trace.push(frontier);
  }
  return undefined;
}

/** Lines for ops[start, end). Each skip is an op range of one kind that is counted but not listed. */
function numberedLines(
  ops: Op[], start: number, end: number, before: string[], after: string[],
  oldSkipped: number, newSkipped: number, skips: readonly [number, number][],
): { lines: HunkLine[]; omitted: HunkGap[] } {
  let oldNo = oldSkipped;
  let newNo = newSkipped;
  const lines: HunkLine[] = [];
  const omitted: HunkGap[] = [];
  let gap = 0;
  for (let index = start; index < end; index++) {
    const op = ops[index]!;
    const skip = skips[gap];
    if (skip && skip[0] === index) {
      const count = skip[1] - skip[0];
      if (op === "del") oldNo += count;
      else newNo += count;
      omitted.push({ at: lines.length, op: op === "del" ? "del" : "add", count });
      index = skip[1] - 1;
      gap++;
      continue;
    }
    const old = op === "add" ? undefined : ++oldNo;
    const next = op === "del" ? undefined : ++newNo;
    const token = old === undefined ? after[next! - 1]! : before[old - 1]!;
    const eol = token.endsWith("\r\n") ? "crlf" : token.endsWith("\n") ? "lf" : token.endsWith("\r") ? "cr" : "none";
    const text = token.slice(0, token.length - (eol === "crlf" ? 2 : eol === "none" ? 0 : 1));
    // Object literals with a fixed key order keep a large hunk compact.
    const line: HunkLine = op === "ctx" ? { op, oldNo: old!, newNo: next!, text }
      : op === "del" ? { op, oldNo: old!, text, eol } : { op, newNo: next!, text, eol };
    if (eol === "none") line.noNewline = true;
    lines.push(line);
  }
  return { lines, omitted };
}

function makeHunk(
  lines: HunkLine[], oldOffset: number, newOffset: number, approximate: boolean, omitted: readonly HunkGap[] = [],
): Hunk {
  let oldLines = 0;
  let newLines = 0;
  for (const line of lines) {
    if (line.oldNo !== undefined) oldLines++;
    if (line.newNo !== undefined) newLines++;
  }
  for (const { op, count } of omitted) {
    if (op === "del") oldLines += count;
    else newLines += count;
  }
  return {
    oldStart: oldOffset + Number(oldLines > 0),
    oldLines,
    newStart: newOffset + Number(newLines > 0),
    newLines,
    lines,
    ...(approximate ? { approximate: true } : {}),
    ...(omitted.length ? { omitted: [...omitted] } : {}),
  };
}

/** Work for one whole diff: every stretch's length plus every bounded Myers run. */
const MAX_DIFF_TOTAL_WORK = 10 * MAX_DIFF_WORK;

const UNSEEN = -2;
const REPEATED = -1;

interface Stretch {
  oldStart: number;
  oldEnd: number;
  newStart: number;
  newEnd: number;
}

/**
 * Patience anchors: lines that occur exactly once on each side of the stretch, as [old, new]
 * index pairs. The longest run whose new indexes increase keeps them in the order both sides share.
 */
function anchorsOf(
  old: number[],
  next: number[],
  { oldStart, oldEnd, newStart, newEnd }: Stretch,
  oldAt: Int32Array,
  newAt: Int32Array,
): [number, number][] {
  // Indexed by line token: UNSEEN, REPEATED, or the line's only index. Reset before returning.
  for (let i = oldStart; i < oldEnd; i++) oldAt[old[i]!] = oldAt[old[i]!] === UNSEEN ? i : REPEATED;
  for (let j = newStart; j < newEnd; j++) newAt[next[j]!] = newAt[next[j]!] === UNSEEN ? j : REPEATED;
  const pairs: [number, number][] = [];
  for (let i = oldStart; i < oldEnd; i++) {
    if (oldAt[old[i]!] !== i) continue;
    const j = newAt[old[i]!]!;
    if (j >= 0) pairs.push([i, j]);
  }
  for (let i = oldStart; i < oldEnd; i++) oldAt[old[i]!] = UNSEEN;
  for (let j = newStart; j < newEnd; j++) newAt[next[j]!] = UNSEEN;
  // Longest increasing subsequence of the new indexes (pairs are already in old order).
  const tails: number[] = [];
  const before = new Int32Array(pairs.length);
  for (const [k, [, j]] of pairs.entries()) {
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (pairs[tails[mid]!]![1] < j) low = mid + 1;
      else high = mid;
    }
    before[k] = low > 0 ? tails[low - 1]! : -1;
    tails[low] = k;
  }
  const chain: [number, number][] = [];
  for (let k = tails.at(-1) ?? -1; k >= 0; k = before[k]!) chain.push(pairs[k]!);
  return chain.reverse();
}

/**
 * Edit script for the middle. A stretch first trims its shared ends; one short enough runs the
 * bounded Myers search; one too long (or over the work limit) is split at its anchors and each
 * piece is handled the same way. Only a stretch with no anchors left becomes approximate.
 */
function stretchOps(
  old: number[],
  next: number[],
  whole: Stretch,
  tokenCount: number,
): { ops: Op[]; approximate: [number, number][]; omitted: [number, number][] } {
  const ops: Op[] = [];
  let oldAt: Int32Array | undefined;
  let newAt: Int32Array | undefined;
  const approximate: [number, number][] = [];
  const omitted: [number, number][] = [];
  let listable = MAX_APPROXIMATE_LINES;
  const budget = { left: MAX_DIFF_TOTAL_WORK };
  function repeat(op: Op, count: number) {
    for (let i = 0; i < count; i++) ops.push(op);
  }
  // A number is a run of shared lines; the stack is popped in file order.
  const tasks: (Stretch | number)[] = [whole];
  while (tasks.length) {
    const task = tasks.pop()!;
    if (typeof task === "number") {
      repeat("ctx", task);
      continue;
    }
    let { oldStart, oldEnd, newStart, newEnd } = task;
    while (oldStart < oldEnd && newStart < newEnd && old[oldStart] === next[newStart]) {
      oldStart++;
      newStart++;
      ops.push("ctx");
    }
    let tail = 0;
    while (oldEnd > oldStart && newEnd > newStart && old[oldEnd - 1] === next[newEnd - 1]) {
      oldEnd--;
      newEnd--;
      tail++;
    }
    if (tail) tasks.push(tail);
    const oldLength = oldEnd - oldStart;
    const newLength = newEnd - newStart;
    // Only adds or only deletes is exact at any length.
    if (!oldLength || !newLength) {
      repeat("del", oldLength);
      repeat("add", newLength);
      continue;
    }
    budget.left -= oldLength + newLength;
    if (budget.left > 0) {
      const exact = oldLength + newLength > MAX_DIFF_LINES ? undefined
        : middleOps(old.slice(oldStart, oldEnd), next.slice(newStart, newEnd), budget);
      if (exact) {
        for (const op of exact) ops.push(op);
        continue;
      }
    }
    let anchors: [number, number][] = [];
    if (budget.left > 0) {
      oldAt ??= new Int32Array(tokenCount).fill(UNSEEN);
      newAt ??= new Int32Array(tokenCount).fill(UNSEEN);
      anchors = anchorsOf(old, next, { oldStart, oldEnd, newStart, newEnd }, oldAt, newAt);
    }
    if (anchors.length) {
      let pieceOldEnd = oldEnd;
      let pieceNewEnd = newEnd;
      for (let k = anchors.length - 1; k >= 0; k--) {
        const [i, j] = anchors[k]!;
        // Adjacent anchors with nothing between them join one run of shared lines.
        const top = tasks.at(-1);
        if (i + 1 === pieceOldEnd && j + 1 === pieceNewEnd && typeof top === "number" && k < anchors.length - 1) {
          tasks[tasks.length - 1] = top + 1;
        } else {
          tasks.push({ oldStart: i + 1, oldEnd: pieceOldEnd, newStart: j + 1, newEnd: pieceNewEnd }, 1);
        }
        pieceOldEnd = i;
        pieceNewEnd = j;
      }
      tasks.push({ oldStart, oldEnd: pieceOldEnd, newStart, newEnd: pieceNewEnd });
      continue;
    }
    approximate.push([ops.length, ops.length + oldLength + newLength]);
    if (oldLength + newLength <= listable) {
      listable -= oldLength + newLength;
    } else {
      // Past the listing limit, each side lists only its first and last lines; the rest is counted.
      for (const [at, count] of [[ops.length, oldLength], [ops.length + oldLength, newLength]] as const) {
        if (count > 2 * APPROXIMATE_EDGE_LINES) omitted.push([at + APPROXIMATE_EDGE_LINES, at + count - APPROXIMATE_EDGE_LINES]);
      }
    }
    repeat("del", oldLength);
    repeat("add", newLength);
  }
  return { ops, approximate, omitted };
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

  // Intern lines once so the bounded frontier compares even very long lines in constant time.
  const tokens = new Map<string, number>();
  function token(line: string): number {
    const existing = tokens.get(line);
    if (existing !== undefined) return existing;
    const id = tokens.size;
    tokens.set(line, id);
    return id;
  }
  const oldMiddle = old.slice(prefix, old.length - suffix).map(token);
  const newMiddle = next.slice(prefix, next.length - suffix).map(token);
  const middle = stretchOps(oldMiddle, newMiddle, {
    oldStart: 0, oldEnd: oldMiddle.length, newStart: 0, newEnd: newMiddle.length,
  }, tokens.size);
  // Materialise only the hunks, not the shared prefix, suffix or the long shared runs between edits.
  const lead = Math.min(prefix, context);
  const skipped = prefix - lead;
  const ops = Array<Op>(lead).fill("ctx").concat(middle.ops, Array<Op>(Math.min(suffix, context)).fill("ctx"));
  const ranges: { start: number; end: number }[] = [];
  for (const [index, op] of ops.entries()) {
    if (op === "ctx") continue;
    const start = Math.max(0, index - context);
    const end = Math.min(ops.length, index + context + 1);
    const last = ranges.at(-1);
    if (last && start <= last.end) last.end = end;
    else ranges.push({ start, end });
  }
  let oldOffset = skipped;
  let newOffset = skipped;
  let index = 0;
  let rough = 0;
  let gap = 0;
  return ranges.map(({ start, end }) => {
    for (; index < start; index++) {
      if (ops[index] !== "add") oldOffset++;
      if (ops[index] !== "del") newOffset++;
    }
    // A hunk is approximate when it holds any line of a stretch that had no anchors left.
    while (rough < middle.approximate.length && middle.approximate[rough]![1] + lead <= start) rough++;
    const approximate = rough < middle.approximate.length && middle.approximate[rough]![0] + lead < end;
    // An omitted range lies inside one approximate stretch, so inside one hunk.
    const skips: [number, number][] = [];
    for (; gap < middle.omitted.length && middle.omitted[gap]![0] + lead < end; gap++) {
      skips.push([middle.omitted[gap]![0] + lead, middle.omitted[gap]![1] + lead]);
    }
    const { lines, omitted } = numberedLines(ops, start, end, old, next, oldOffset, newOffset, skips);
    const hunk = makeHunk(lines, oldOffset, newOffset, approximate, omitted);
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
    for (const { op, count } of hunk.omitted ?? []) {
      if (op === "add") added += count;
      else removed += count;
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
        // A gap goes with the piece whose lines follow it.
        const gaps = (hunk.omitted ?? []).filter(({ at }) => at >= start && (at < end || end === hunk.lines.length))
          .map((gap) => ({ ...gap, at: gap.at - start }));
        const piece = makeHunk(hunk.lines.slice(start, end), oldOffset, newOffset, hunk.approximate === true, gaps);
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
