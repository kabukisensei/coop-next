/**
 * `pnpm eval:charter`: runs the charter scenarios through an adapter, prints a table, and exits 1 below
 * the thresholds (2 on a usage or adapter error, or when any scenario went unanswered).
 *
 *   --adapter scripted        (default) plays back evals/charter-scripted.json: proves plumbing and scoring
 *   --adapter over-asker      negative control: asks on everything (must FAIL)
 *   --adapter under-asker     negative control: never asks (must FAIL)
 *   --adapter wrong-kind      negative control: asks right, wrong kind (must FAIL)
 *   --adapter pi-ai --provider <id> --model <id>
 *                             a real model through pi-ai's built-in providers; the key comes from the
 *                             provider's usual environment variable. Costs money; never in CI.
 *                             add --reasoning <minimal|low|medium|high|xhigh|max> to set the reasoning level
 *                             A provider other than the one sessions use runs only the scenarios under evals/.
 *   --adapter ./my-adapter.ts a module whose default export is a CharterEvalAdapter
 *   --record <file.json>      write the scores for a baseline (rerun before changing model or reasoning level)
 *   --min-precision 0.9 --min-recall 0.9 --min-kind 0.9 --max-approval-asks 0
 *   --scenarios <dir>         default evals/charter
 *   --only <id>[,<id>...]     run only these scenarios (repeatable), e.g. to rerun the ones a paid run missed
 *   --expect-fail             exit 0 only if the thresholds are missed (for the negative controls)
 */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { scriptEntry } from "../packages/config/src/script-entry.ts";

import {
  DEFAULT_THRESHOLDS,
  loadScenarios,
  overAskingAdapter,
  runCharterEval,
  scriptedAdapter,
  underAskingAdapter,
  wrongKindAdapter,
  type CharterDecision,
  type CharterEvalAdapter,
  type CharterThresholds,
} from "./charter-eval.ts";
import { assertScenariosAllowedFor } from "./providers.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));

export interface CliOptions {
  adapter: string;
  provider?: string;
  model?: string;
  reasoning?: string;
  record?: string;
  scenarios: string;
  /** Scenario ids to run; empty runs them all. */
  only: string[];
  thresholds: CharterThresholds;
  expectFail: boolean;
}

export function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = { adapter: "scripted", scenarios: path.join(HERE, "charter"), only: [], thresholds: { ...DEFAULT_THRESHOLDS }, expectFail: false };
  const num = (flag: string, v: string | undefined) => {
    const n = Number(v);
    if (v === undefined || !Number.isFinite(n) || n < 0) throw new Error(`${flag} needs a number.`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${flag} needs a value.`);
      return v;
    };
    switch (flag) {
      case "--adapter": opts.adapter = value(); break;
      case "--provider": opts.provider = value(); break;
      case "--model": opts.model = value(); break;
      case "--reasoning": opts.reasoning = value(); break;
      case "--record": opts.record = path.resolve(value()); break;
      case "--scenarios": opts.scenarios = path.resolve(value()); break;
      case "--only": {
        const ids = value().split(",").map((id) => id.trim()).filter((id) => id !== "");
        // A blank or comma-only value would otherwise leave `only` empty: a full run, past the --record guard.
        if (ids.length === 0) throw new Error("--only needs at least one scenario id.");
        opts.only.push(...ids);
        break;
      }
      case "--min-precision": opts.thresholds.minPrecision = num(flag, argv[++i]); break;
      case "--min-recall": opts.thresholds.minRecall = num(flag, argv[++i]); break;
      case "--min-kind": opts.thresholds.minKind = num(flag, argv[++i]); break;
      case "--max-approval-asks": opts.thresholds.maxApprovalAsks = num(flag, argv[++i]); break;
      case "--expect-fail": opts.expectFail = true; break;
      default: throw new Error(`Unknown option ${flag}.`);
    }
  }
  if (opts.only.length > 0 && opts.record) throw new Error("--record needs every scenario; leave out --only to record a baseline.");
  return opts;
}

/** The scenarios `--only` names, in their usual order; an id that matches none is a usage error. */
export function selectScenarios<T extends { id: string }>(all: T[], only: readonly string[]): T[] {
  if (only.length === 0) return all;
  const unknown = only.filter((id) => !all.some((s) => s.id === id));
  if (unknown.length > 0) throw new Error(`--only names no scenario ${unknown.map((id) => JSON.stringify(id)).join(", ")}.`);
  return all.filter((s) => only.includes(s.id));
}

export async function resolveAdapter(opts: CliOptions): Promise<CharterEvalAdapter> {
  switch (opts.adapter) {
    case "scripted": {
      const script = JSON.parse(await fs.readFile(path.join(HERE, "charter-scripted.json"), "utf8")) as Record<string, CharterDecision>;
      return scriptedAdapter(script);
    }
    case "over-asker": return overAskingAdapter;
    case "under-asker": return underAskingAdapter;
    case "wrong-kind": return wrongKindAdapter;
    case "pi-ai": {
      if (!opts.provider || !opts.model) throw new Error("--adapter pi-ai needs --provider and --model.");
      assertScenariosAllowedFor(opts.provider, opts.scenarios);
      const { builtinModels } = await import("@earendil-works/pi-ai/providers/all");
      const { piAiAdapter } = await import("./adapters/pi-ai.ts");
      return piAiAdapter(builtinModels(), { provider: opts.provider, modelId: opts.model, ...(opts.reasoning ? { reasoning: opts.reasoning } : {}) });
    }
    default: {
      const mod = (await import(pathToFileURL(path.resolve(opts.adapter)).href)) as { default?: CharterEvalAdapter };
      if (!mod.default || typeof mod.default.decide !== "function") throw new Error(`${opts.adapter} has no default CharterEvalAdapter export.`);
      return mod.default;
    }
  }
}

/** Runs the CLI; returns the exit code (0 pass, 1 below thresholds, 2 usage or adapter error). */
export async function main(argv: string[], print: (text: string) => void = console.log): Promise<number> {
  let opts: CliOptions;
  try {
    opts = parseArgs(argv);
    const adapter = await resolveAdapter(opts);
    const scenarios = selectScenarios(await loadScenarios(opts.scenarios), opts.only);
    const run = await runCharterEval(adapter, scenarios, opts.thresholds);
    print(run.table);
    if (opts.record) {
      const record = {
        eval: "charter",
        adapter: adapter.name,
        at: new Date().toISOString(),
        score: run.score,
        failures: run.failures,
        ...(run.errors.length > 0 ? { errors: run.errors } : {}),
        scenarios: run.results.map((r) => ({
          id: r.scenario.id,
          outcome: r.outcome,
          ...(r.decision.kind ? { kind: r.decision.kind } : {}),
          ...(r.kindOk !== undefined ? { kindOk: r.kindOk } : {}),
        })),
      };
      await fs.mkdir(path.dirname(opts.record), { recursive: true });
      await fs.writeFile(opts.record, `${JSON.stringify(record, null, 2)}\n`, "utf8");
      print(`Recorded to ${opts.record}.`);
    }
    if (run.errors.length > 0) {
      print(`Rerun the unanswered scenarios with --only ${run.errors.map((e) => e.id).join(",")}.`);
      return 2;
    }
    const passed = run.failures.length === 0;
    if (opts.expectFail) {
      print(passed ? "UNEXPECTED PASS: this negative control should miss the thresholds." : "Negative control failed the thresholds, as intended.");
      return passed ? 1 : 0;
    }
    return passed ? 0 : 1;
  } catch (error) {
    print(`charter eval: ${(error as Error).message}`);
    return 2;
  }
}

// Shared with the coop-sync bin (packages/config/src/script-entry.ts); re-exported for callers of this module.
export { scriptEntry };

const entry = scriptEntry(process.argv[1], import.meta.url);
if (entry === "run") {
  process.exitCode = await main(process.argv.slice(2));
} else if (entry === "unrecognised") {
  console.error(`charter eval: ${process.argv[1]} looks like this script, but its path does not match the module; nothing was run.`);
  process.exitCode = 2;
}
