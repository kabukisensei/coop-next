/**
 * `pnpm eval:codegen`: runs the codegen scenarios through an adapter, prints a table, and exits 1 below
 * the pass rate (2 on a usage or adapter-loading error).
 *
 *   --adapter scripted        (default) plays back evals/codegen/scripted/: proves the checks pass good work
 *   --adapter writes-nothing  negative control (must FAIL)
 *   --adapter drop-company    negative control: the scripted work without its dataareaid joins (must FAIL)
 *   --adapter misspell        negative control: the scripted work with one column name off by a letter (must FAIL)
 *   --adapter pi-ai --provider <id> --model <id> [--reasoning <level>]
 *                             a real model through pi-ai's built-in providers; the key comes from the
 *                             provider's usual environment variable. Costs money; never in CI.
 *                             A provider other than the one sessions use runs only the scenarios under evals/.
 *   --adapter ./my-adapter.ts a module whose default export is a CodegenEvalAdapter
 *   --min-pass-rate 1         share of scenarios that must pass every check
 *   --only <id,id>            run only these scenarios
 *   --record <file.json>      write the scores (not the generated code) for a baseline
 *   --scenarios <dir>         default evals/codegen/scenarios
 *   --expect-fail             exit 0 only if the pass rate is missed (for the negative controls)
 */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { scriptEntry } from "../packages/config/src/script-entry.ts";

import {
  DEFAULT_CODEGEN_THRESHOLDS,
  SCENARIO_DIR,
  dropCompanyJoins,
  emptyCodegenAdapter,
  loadCodegenScenarios,
  loadFixture,
  misspellFirstColumn,
  mutatingAdapter,
  recordOf,
  runCodegenEval,
  scriptedCodegenAdapter,
  type CodegenEvalAdapter,
  type CodegenThresholds,
} from "./codegen-eval.ts";
import { assertScenariosAllowedFor, EVALS_DIR, SESSION_PROVIDER_ID } from "./providers.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTED = path.join(HERE, "codegen", "scripted");

export interface CodegenCliOptions {
  adapter: string;
  provider?: string;
  model?: string;
  reasoning?: string;
  scenarios: string;
  only?: string[];
  record?: string;
  thresholds: CodegenThresholds;
  expectFail: boolean;
}

export function parseCodegenArgs(argv: string[]): CodegenCliOptions {
  const opts: CodegenCliOptions = { adapter: "scripted", scenarios: SCENARIO_DIR, thresholds: { ...DEFAULT_CODEGEN_THRESHOLDS }, expectFail: false };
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
      case "--scenarios": opts.scenarios = path.resolve(value()); break;
      case "--only": opts.only = value().split(",").map((s) => s.trim()).filter(Boolean); break;
      case "--record": opts.record = path.resolve(value()); break;
      case "--min-pass-rate": {
        const n = Number(value());
        if (!Number.isFinite(n) || n < 0 || n > 1) throw new Error("--min-pass-rate needs a number from 0 to 1.");
        opts.thresholds.minPassRate = n;
        break;
      }
      case "--expect-fail": opts.expectFail = true; break;
      default: throw new Error(`Unknown option ${flag}.`);
    }
  }
  return opts;
}

export async function resolveCodegenAdapter(opts: CodegenCliOptions): Promise<CodegenEvalAdapter> {
  switch (opts.adapter) {
    case "scripted": return scriptedCodegenAdapter(SCRIPTED);
    case "writes-nothing": return emptyCodegenAdapter;
    case "drop-company": return mutatingAdapter(scriptedCodegenAdapter(SCRIPTED), "drop-company", dropCompanyJoins);
    case "misspell": return mutatingAdapter(scriptedCodegenAdapter(SCRIPTED), "misspell", misspellFirstColumn);
    case "pi-ai": {
      if (!opts.provider || !opts.model) throw new Error("--adapter pi-ai needs --provider and --model.");
      assertScenariosAllowedFor(opts.provider, opts.scenarios);
      const { builtinModels } = await import("@earendil-works/pi-ai/providers/all");
      const { piAiCodegenAdapter } = await import("./adapters/pi-ai-codegen.ts");
      return piAiCodegenAdapter(builtinModels(), { provider: opts.provider, modelId: opts.model, ...(opts.reasoning ? { reasoning: opts.reasoning } : {}) });
    }
    default: {
      const mod = (await import(pathToFileURL(path.resolve(opts.adapter)).href)) as { default?: CodegenEvalAdapter };
      if (!mod.default || typeof mod.default.generate !== "function") throw new Error(`${opts.adapter} has no default CodegenEvalAdapter export.`);
      return mod.default;
    }
  }
}

/** Runs the CLI; returns the exit code (0 pass, 1 below the pass rate, 2 usage or setup error). */
export async function mainCodegen(argv: string[], print: (text: string) => void = console.log): Promise<number> {
  let opts: CodegenCliOptions;
  try {
    opts = parseCodegenArgs(argv);
    const adapter = await resolveCodegenAdapter(opts);
    const root = opts.adapter === "pi-ai" && opts.provider !== SESSION_PROVIDER_ID ? EVALS_DIR : opts.scenarios;
    let scenarios = await loadCodegenScenarios(opts.scenarios, root);
    if (opts.only) {
      const unknown = opts.only.filter((id) => !scenarios.some((s) => s.id === id));
      if (unknown.length) throw new Error(`No scenario ${unknown.join(", ")}.`);
      scenarios = scenarios.filter((s) => opts.only!.includes(s.id));
    }
    const run = await runCodegenEval(adapter, scenarios, await loadFixture(), opts.thresholds);
    print(run.table);
    if (opts.record) {
      await fs.mkdir(path.dirname(opts.record), { recursive: true });
      await fs.writeFile(opts.record, `${JSON.stringify(recordOf(adapter.name, run), null, 2)}\n`, "utf8");
      print(`Recorded to ${opts.record}.`);
    }
    const passed = run.failures.length === 0;
    if (opts.expectFail) {
      print(passed ? "UNEXPECTED PASS: this negative control should miss the pass rate." : "Negative control missed the pass rate, as intended.");
      return passed ? 1 : 0;
    }
    return passed ? 0 : 1;
  } catch (error) {
    print(`codegen eval: ${(error as Error).message}`);
    return 2;
  }
}

const entry = scriptEntry(process.argv[1], import.meta.url);
if (entry === "run") {
  process.exitCode = await mainCodegen(process.argv.slice(2));
} else if (entry === "unrecognised") {
  console.error(`codegen eval: ${process.argv[1]} looks like this script, but its path does not match the module; nothing was run.`);
  process.exitCode = 2;
}
