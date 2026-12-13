import { matchesProductionTarget } from "@coop/policy";
import { runCli, runJsonCli } from "./subprocess.ts";
import type { RegisteredCoopTool } from "./types.ts";
import { cliArg, localCliArg, oneOf, optCliArg, optLocalCliArg } from "./validate.ts";

export const TE_MUTATE_MODES = ["script", "deploy"] as const;

/**
 * Host configuration for the Tabular Editor tools. The binary comes from here (project config
 * `tools.tabular_editor_cli.executable_path`), never from model-supplied arguments.
 */
export interface TabularEditorToolOptions {
  executablePath?: string;
}

export interface TeBpaArgs {
  modelPath: string;
  rulesPath?: string;
}

export interface TeBpaResult {
  modelPath: string;
  passed: boolean;
  errorCount: number;
  warningCount: number;
  infoCount: number;
  findings: Array<{ rule: string; severity: string; object: string; message: string }>;
}

export interface TeMutateArgs {
  mode: "script" | "deploy";
  modelPath: string;
  scriptPath?: string;
  targetServer?: string;
  targetDatabase?: string;
}

/** Read-only Tabular Editor Best Practice Analyzer (used in Phase 5 Verify). */
export function createTabularEditorBpaTool(
  options: TabularEditorToolOptions = {},
): RegisteredCoopTool<TeBpaArgs, TeBpaResult> {
  return {
    contract: {
      name: "te_bpa_check",
      capability: "read",
      replay: "safe",
    },
    async execute(args, ctx) {
      const bin = options.executablePath ?? "te";
      // A read runs without asking anyone: its file arguments must be local paths before the CLI starts.
      const modelPath = localCliArg(args.modelPath, "modelPath");
      const cliArgs = [modelPath, "-A"];
      const rulesPath = optLocalCliArg(args.rulesPath, "rulesPath");
      if (rulesPath) cliArgs.push(rulesPath);
      cliArgs.push("--json");

      const raw = await runJsonCli<{
        findings?: TeBpaResult["findings"];
      }>(ctx.env, bin, cliArgs, ctx.cwd);

      const findings = raw.findings ?? [];
      const errorCount = findings.filter((f) => f.severity.toLowerCase() === "error").length;
      const warningCount = findings.filter((f) => f.severity.toLowerCase() === "warning").length;
      const infoCount = findings.length - errorCount - warningCount;

      return {
        modelPath,
        passed: errorCount === 0,
        errorCount,
        warningCount,
        infoCount,
        findings,
      };
    },
  };
}

/** Mutating Tabular Editor operations (C# script execution or semantic-model deploy). */
export function createTabularEditorMutateTool(
  options: TabularEditorToolOptions = {},
): RegisteredCoopTool<
  TeMutateArgs,
  { stdout: string }
> {
  return {
    contract: {
      name: "te_mutate",
      capability: "write_local",
      replay: "unsafe",
      requiresLineageCheck: true,
      pathArgs: ["modelPath", "scriptPath"],
      classifyArgs(args, scope) {
        if (args.mode === "deploy") {
          const targetDesc = `${args.targetServer ?? ""} ${args.targetDatabase ?? ""}`.trim();
          const prodMatch = matchesProductionTarget(targetDesc, scope);
          if (prodMatch) {
            return {
              effectiveCapability: "prod_mutation",
              environment: "production",
              destinations: [targetDesc],
              targetPaths: [args.modelPath],
              reason: `Tabular Editor deploy targeting production (${prodMatch}) requires typed permit.`,
            };
          }
          return {
            effectiveCapability: "destructive",
            environment: "nonprod",
            targetPaths: [args.modelPath],
            reason: "Tabular Editor deploy requires explicit per-call confirmation.",
          };
        }
        return {
          effectiveCapability: "write_local",
          targetPaths: [args.modelPath],
          reason: "Tabular Editor script mutates local TMDL/semantic model files.",
        };
      },
    },
    async execute(args, ctx) {
      const bin = options.executablePath ?? "te";
      const mode = oneOf(args.mode, TE_MUTATE_MODES, "mode");
      const modelPath = cliArg(args.modelPath, "modelPath");
      const scriptPath = optCliArg(args.scriptPath, "scriptPath");
      const targetServer = optCliArg(args.targetServer, "targetServer");
      const targetDatabase = optCliArg(args.targetDatabase, "targetDatabase");
      const cliArgs = [modelPath];
      if (mode === "script" && scriptPath) {
        cliArgs.push("-S", scriptPath, "-T", modelPath);
      } else if (mode === "deploy" && targetServer && targetDatabase) {
        cliArgs.push("-D", targetServer, targetDatabase, "-O", "-C", "-P", "-R", "-M", "-W");
      }
      const { stdout } = await runCli(ctx.env, bin, cliArgs, ctx.cwd);
      return { stdout };
    },
  };
}
