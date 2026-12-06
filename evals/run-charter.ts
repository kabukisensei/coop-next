/**
 * `pnpm eval:charter`: runs the charter scenarios through an adapter, prints a table, and exits 1 below
 * the thresholds (2 on a usage or adapter error).
 *
 *   --adapter scripted        (default) plays back evals/charter-scripted.json: proves plumbing and scoring
 *   --adapter over-asker      negative control: asks on everything (must FAIL)
 *   --adapter under-asker     negative control: never asks (must FAIL)
 *   --adapter wrong-kind      negative control: asks right, wrong kind (must FAIL)
 *   --adapter pi-ai --provider <id> --model <id>
 *                             a real model through pi-ai's built-in providers; the key comes from the
 *                             provider's usual environment variable. Costs money; never in CI.
 *   --adapter ./my-adapter.ts a module whose default export is a CharterEvalAdapter
 *   --min-precision 0.9 --min-recall 0.9 --min-kind 0.9 --max-approval-asks 0
 *   --scenarios <dir>         default evals/charter
 *   --expect-fail             exit 0 only if the thresholds are missed (for the negative controls)
 */
import { realpathSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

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

const HERE = path.dirname(fileURLToPath(import.meta.url));

export interface CliOptions {
  adapter: string;
  provider?: string;
  model?: string;
  scenarios: string;
  thresholds: CharterThresholds;
  expectFail: boolean;
}

export function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = { adapter: "scripted", scenarios: path.join(HERE, "charter"), thresholds: { ...DEFAULT_THRESHOLDS }, expectFail: false };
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
      case "--scenarios": opts.scenarios = path.resolve(value()); break;
      case "--min-precision": opts.thresholds.minPrecision = num(flag, argv[++i]); break;
      case "--min-recall": opts.thresholds.minRecall = num(flag, argv[++i]); break;
      case "--min-kind": opts.thresholds.minKind = num(flag, argv[++i]); break;
      case "--max-approval-asks": opts.thresholds.maxApprovalAsks = num(flag, argv[++i]); break;
      case "--expect-fail": opts.expectFail = true; break;
      default: throw new Error(`Unknown option ${flag}.`);
    }
  }
  return opts;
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
      const { builtinModels } = await import("@earendil-works/pi-ai/providers/all");
      const { piAiAdapter } = await import("./adapters/pi-ai.ts");
      return piAiAdapter(builtinModels(), { provider: opts.provider, modelId: opts.model });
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
    const run = await runCharterEval(adapter, await loadScenarios(opts.scenarios), opts.thresholds);
    print(run.table);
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

/**
 * Whether this module is the script being run (`argv1` is `process.argv[1]`): "run"; imported by
 * another script: "imported"; or a script of this file's name was run but its path does not match
 * (fix round 1): "unrecognised", which must never pass as an empty run. Paths are compared after
 * following links and, on win32, ignoring case (a drive letter typed `c:` against `C:`, a directory
 * typed in another case).
 */
export function scriptEntry(argv1: string | undefined, moduleUrl: string, platform: NodeJS.Platform = process.platform): "run" | "imported" | "unrecognised" {
  if (!argv1) return "imported";
  const win = platform === "win32";
  const paths = win ? path.win32 : path.posix;
  const real = (p: string) => {
    try {
      return realpathSync.native(p);
    } catch {
      return p;
    }
  };
  const fold = (p: string) => (win ? p.toLowerCase() : p);
  const self = fileURLToPath(moduleUrl, { windows: win });
  const ran = paths.resolve(argv1);
  if (fold(real(ran)) === fold(real(self))) return "run";
  return fold(paths.basename(ran)) === fold(paths.basename(self)) ? "unrecognised" : "imported";
}

const entry = scriptEntry(process.argv[1], import.meta.url);
if (entry === "run") {
  process.exitCode = await main(process.argv.slice(2));
} else if (entry === "unrecognised") {
  console.error(`charter eval: ${process.argv[1]} looks like this script, but its path does not match the module; nothing was run.`);
  process.exitCode = 2;
}
