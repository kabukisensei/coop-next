/**
 * `pnpm eval:compare <baseline.json> <candidate.json>`: puts two recorded eval runs side by side, so a
 * change of model, provider or reasoning level is a measured choice. Works on the records that
 * `pnpm eval:charter --record` and `pnpm eval:codegen --record` write (the same eval on both sides).
 *
 * It prints the two scores, every scenario whose result changed (fixed or broken), and the scenarios
 * only one side ran. It exits 1 when the candidate breaks more scenarios than `--max-regressions`
 * (default 0) or scores lower overall, and 2 on a usage or file error, or when either record is
 * incomplete (its run left scenarios unanswered).
 *
 *   --max-regressions <n>   scenarios the candidate may break before the comparison fails (default 0)
 *   --allow-lower-score     do not fail only because the headline score dropped
 */
import fs from "node:fs/promises";

import { scriptEntry } from "../packages/config/src/script-entry.ts";

export type EvalKind = "charter" | "codegen";

/** One scenario of a record, reduced to what a comparison needs. */
export interface ComparedScenario {
  id: string;
  /** The behaviour the eval wanted (charter: the right ask or proceed, with the right kind; codegen: every check passed). */
  right: boolean;
  /** A few words on what happened, for the table. */
  detail: string;
}

export interface EvalRecord {
  eval: EvalKind;
  adapter: string;
  at?: string;
  /** The headline score: codegen pass rate; charter share of scenarios behaved right. */
  headline: number;
  /** The scores as recorded, labelled (precision, recall, kind accuracy; or the pass rate and groups). */
  scores: Array<[string, string]>;
  scenarios: ComparedScenario[];
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isFiniteNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const fmt = (n: unknown) => (isFiniteNumber(n) ? n.toFixed(2) : "n/a");

/** Reads a record that `--record` wrote. Throws with a plain reason when the file is not one. */
export function parseEvalRecord(raw: unknown, label = "record"): EvalRecord {
  if (!isRecord(raw)) throw new Error(`${label} is not a JSON object.`);
  const adapter = typeof raw.adapter === "string" ? raw.adapter : "unknown adapter";
  const at = typeof raw.at === "string" ? raw.at : undefined;
  if (!Array.isArray(raw.scenarios)) throw new Error(`${label} has no scenarios list.`);
  // A run whose adapter failed on some scenarios scored only the rest: comparing it would leave those
  // scenarios out of the shared set and could pass a candidate that never answered them.
  if (raw.errors !== undefined) {
    if (!Array.isArray(raw.errors)) throw new Error(`${label} has an errors field that is not a list.`);
    if (raw.errors.length > 0) {
      const ids = raw.errors.map((e) => (isRecord(e) && typeof e.id === "string" ? JSON.stringify(e.id) : "?"));
      const shown = ids.length > 5 ? `${ids.slice(0, 5).join(", ")} and ${ids.length - 5} more` : ids.join(", ");
      throw new Error(`${label} is incomplete: ${raw.errors.length} scenario(s) were not answered (${shown}). Record a complete run to compare.`);
    }
  }
  const ids = new Set<string>();
  const each = (s: unknown, i: number): Record<string, unknown> & { id: string } => {
    if (!isRecord(s) || typeof s.id !== "string" || s.id === "") throw new Error(`${label}: scenario ${i + 1} has no id.`);
    if (ids.has(s.id)) throw new Error(`${label}: scenario ${s.id} appears twice.`);
    ids.add(s.id);
    return s as Record<string, unknown> & { id: string };
  };

  if (raw.eval === "codegen") {
    const scenarios = raw.scenarios.map((s, i) => {
      const r = each(s, i);
      if (typeof r.passed !== "boolean") throw new Error(`${label}: scenario ${r.id} has no passed flag.`);
      const failed = Array.isArray(r.failed) ? r.failed.filter((f): f is string => typeof f === "string") : [];
      const detail = r.passed ? "pass" : typeof r.error === "string" ? "adapter error" : failed.length ? `failed: ${failed.join("; ")}` : "fail";
      return { id: r.id, right: r.passed, detail };
    });
    const groups: EvalRecord["scores"] = [];
    if (isRecord(raw.groups)) {
      for (const [group, value] of Object.entries(raw.groups)) {
        if (!isRecord(value) || !isFiniteNumber(value.passed) || !isFiniteNumber(value.total)) {
          throw new Error(`${label}: group ${group} needs finite passed and total counts.`);
        }
        groups.push([group, `${value.passed}/${value.total}`]);
      }
    }
    const headline = typeof raw.passRate === "number" ? raw.passRate : scenarios.filter((s) => s.right).length / Math.max(1, scenarios.length);
    return { eval: "codegen", adapter, ...(at ? { at } : {}), headline, scores: [["pass rate", fmt(headline)], ...groups], scenarios };
  }

  if (raw.eval === "charter") {
    const scenarios = raw.scenarios.map((s, i) => {
      const r = each(s, i);
      if (r.outcome !== "tp" && r.outcome !== "fp" && r.outcome !== "fn" && r.outcome !== "tn") throw new Error(`${label}: scenario ${r.id} has no outcome.`);
      if (r.kindOk !== undefined && typeof r.kindOk !== "boolean") throw new Error(`${label}: scenario ${r.id} has a non-boolean kindOk flag.`);
      // An older record has no kindOk: an expected ask then counts as right (the kind can't be told).
      const right = r.outcome === "tn" || (r.outcome === "tp" && r.kindOk !== false);
      const what = { tp: "asked as expected", tn: "proceeded as expected", fp: "asked when it should not", fn: "did not ask" }[r.outcome];
      const kind = typeof r.kind === "string"
        ? ` (${r.kind}${r.kindOk === false ? ", wrong kind" : ""})`
        : r.kindOk === false ? " (missing kind)" : "";
      return { id: r.id, right, detail: `${what}${kind}` };
    });
    const sc = isRecord(raw.score) ? raw.score : {};
    const headline = scenarios.filter((s) => s.right).length / Math.max(1, scenarios.length);
    return {
      eval: "charter",
      adapter,
      ...(at ? { at } : {}),
      headline,
      scores: [
        ["right", fmt(headline)],
        ["precision", fmt(sc.precision)],
        ["recall", fmt(sc.recall)],
        ["kind", fmt(sc.kindAccuracy)],
        ["approval asks", isFiniteNumber(sc.approvalAsks) ? String(sc.approvalAsks) : "n/a"],
      ],
      scenarios,
    };
  }
  throw new Error(`${label} is not a charter or codegen eval record.`);
}

export interface Comparison {
  eval: EvalKind;
  baseline: EvalRecord;
  candidate: EvalRecord;
  fixed: Array<{ id: string; before: string; after: string }>;
  broke: Array<{ id: string; before: string; after: string }>;
  onlyBaseline: string[];
  onlyCandidate: string[];
  /** Headline over the scenarios both sides ran, so a different scenario set does not move it. */
  sharedBaseline: number;
  sharedCandidate: number;
  failures: string[];
  table: string;
}

export interface CompareOptions {
  maxRegressions: number;
  allowLowerScore: boolean;
}

export const DEFAULT_COMPARE_OPTIONS: CompareOptions = { maxRegressions: 0, allowLowerScore: false };

export function compareRecords(baseline: EvalRecord, candidate: EvalRecord, opts: CompareOptions = DEFAULT_COMPARE_OPTIONS): Comparison {
  if (baseline.eval !== candidate.eval) throw new Error(`Can't compare a ${baseline.eval} record with a ${candidate.eval} record.`);
  const after = new Map(candidate.scenarios.map((s) => [s.id, s]));
  const before = new Map(baseline.scenarios.map((s) => [s.id, s]));
  const fixed: Comparison["fixed"] = [];
  const broke: Comparison["broke"] = [];
  let sharedB = 0;
  let sharedC = 0;
  let shared = 0;
  for (const b of baseline.scenarios) {
    const c = after.get(b.id);
    if (!c) continue;
    shared++;
    if (b.right) sharedB++;
    if (c.right) sharedC++;
    if (b.right && !c.right) broke.push({ id: b.id, before: b.detail, after: c.detail });
    if (!b.right && c.right) fixed.push({ id: b.id, before: b.detail, after: c.detail });
  }
  if (shared === 0) throw new Error("The two records have no scenario in common.");
  const onlyBaseline = baseline.scenarios.filter((s) => !after.has(s.id)).map((s) => s.id);
  const onlyCandidate = candidate.scenarios.filter((s) => !before.has(s.id)).map((s) => s.id);
  const sharedBaseline = sharedB / shared;
  const sharedCandidate = sharedC / shared;

  const failures: string[] = [];
  if (broke.length > opts.maxRegressions) failures.push(`${broke.length} scenario(s) broke (max ${opts.maxRegressions})`);
  if (!opts.allowLowerScore && sharedCandidate < sharedBaseline) {
    const roundedBaseline = sharedBaseline.toFixed(2);
    const roundedCandidate = sharedCandidate.toFixed(2);
    const drop = roundedBaseline === roundedCandidate
      ? `${sharedB}/${shared} -> ${sharedC}/${shared}`
      : `${roundedBaseline} -> ${roundedCandidate}`;
    failures.push(`score dropped ${drop}`);
  }

  return {
    eval: baseline.eval,
    baseline,
    candidate,
    fixed,
    broke,
    onlyBaseline,
    onlyCandidate,
    sharedBaseline,
    sharedCandidate,
    failures,
    table: formatComparison(baseline, candidate, fixed, broke, onlyBaseline, onlyCandidate, shared, sharedBaseline, sharedCandidate, failures),
  };
}

function formatComparison(
  baseline: EvalRecord,
  candidate: EvalRecord,
  fixed: Comparison["fixed"],
  broke: Comparison["broke"],
  onlyBaseline: string[],
  onlyCandidate: string[],
  shared: number,
  sharedBaseline: number,
  sharedCandidate: number,
  failures: string[],
): string {
  const labels = new Set<string>();
  const index = (scores: EvalRecord["scores"]) => {
    const byLabel = new Map<string, string>();
    for (const [label, value] of scores) {
      labels.add(label);
      if (!byLabel.has(label)) byLabel.set(label, value);
    }
    return byLabel;
  };
  const baselineScores = index(baseline.scores);
  const candidateScores = index(candidate.scores);
  const rows: Array<[string, string, string]> = [["", "baseline", "candidate"], ["adapter", baseline.adapter, candidate.adapter]];
  for (const label of labels) {
    rows.push([label, baselineScores.get(label) ?? "", candidateScores.get(label) ?? ""]);
  }
  let w0 = 0;
  let w1 = 0;
  for (const [label, value] of rows) {
    w0 = Math.max(w0, label.length);
    w1 = Math.max(w1, value.length);
  }
  const lines = [`Eval comparison (${baseline.eval})`];
  for (const [label, before, after] of rows) {
    lines.push(`${label.padEnd(w0)}  ${before.padEnd(w1)}  ${after}`.trimEnd());
  }
  lines.push("");
  const change = (title: string, list: Comparison["fixed"]) => {
    if (list.length === 0) return;
    lines.push(`${title} (${list.length}):`);
    for (const { id, before, after } of list) lines.push(`  ${id}: ${before} -> ${after}`);
  };
  change("Broke", broke);
  change("Fixed", fixed);
  if (broke.length === 0 && fixed.length === 0) lines.push("No scenario changed result.");
  if (onlyBaseline.length) lines.push(`Only in the baseline: ${onlyBaseline.join(", ")}`);
  if (onlyCandidate.length) lines.push(`Only in the candidate: ${onlyCandidate.join(", ")}`);
  lines.push("", `On the ${shared} shared scenario(s): ${sharedBaseline.toFixed(2)} -> ${sharedCandidate.toFixed(2)}`);
  lines.push(failures.length === 0 ? "PASS: the candidate is no worse." : `FAIL: ${failures.join("; ")}`);
  return lines.join("\n");
}

export function parseCompareArgs(argv: string[]): { baseline: string; candidate: string; opts: CompareOptions } {
  const files: string[] = [];
  const opts = { ...DEFAULT_COMPARE_OPTIONS };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--max-regressions") {
      const raw = argv[++i];
      const n = raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : NaN;
      if (!Number.isSafeInteger(n)) throw new Error("--max-regressions needs a whole number, 0 or more.");
      opts.maxRegressions = n;
    } else if (a === "--allow-lower-score") opts.allowLowerScore = true;
    else if (a.startsWith("--")) throw new Error(`Unknown option ${a}.`);
    else files.push(a);
  }
  if (files.length !== 2) throw new Error("Give two record files: the baseline, then the candidate.");
  return { baseline: files[0]!, candidate: files[1]!, opts };
}

/** Runs the CLI; returns the exit code (0 no worse, 1 worse, 2 usage or file error). */
export async function mainCompare(argv: string[], print: (text: string) => void = console.log): Promise<number> {
  try {
    const { baseline, candidate, opts } = parseCompareArgs(argv);
    const read = async (file: string) => {
      let text: string;
      try {
        text = await fs.readFile(file, "utf8");
      } catch (e) {
        throw new Error(`Can't read ${file}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}.`);
      }
      try {
        return parseEvalRecord(JSON.parse(text), file);
      } catch (e) {
        throw e instanceof SyntaxError ? new Error(`${file} is not valid JSON.`) : e;
      }
    };
    const c = compareRecords(await read(baseline), await read(candidate), opts);
    print(c.table);
    return c.failures.length === 0 ? 0 : 1;
  } catch (error) {
    print(`eval compare: ${(error as Error).message}`);
    return 2;
  }
}

const entry = scriptEntry(process.argv[1], import.meta.url);
if (entry === "run") {
  process.exitCode = await mainCompare(process.argv.slice(2));
} else if (entry === "unrecognised") {
  console.error(`eval compare: ${process.argv[1]} looks like this script, but its path does not match the module; nothing was run.`);
  process.exitCode = 2;
}
