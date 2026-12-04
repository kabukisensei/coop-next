import { runCli } from "./subprocess.ts";
import type { RegisteredCoopTool } from "./types.ts";

export interface PbiReportReadArgs {
  subcommand: "doctor" | "catalog" | "validate" | "preview-status";
  reportPath?: string;
}

export interface PbiReportMutateArgs {
  subcommand:
    | "scaffold"
    | "formatting"
    | "expr"
    | "theme"
    | "text"
    | "pack"
    | "unpack"
    | "preview";
  reportPath: string;
  host?: "desktop" | "service";
  extraArgs?: string[];
}

/** Read-only PBIR validation & catalog inspection via @microsoft/powerbi-report-authoring-cli. */
export function createPbiReportReadTool(): RegisteredCoopTool<
  PbiReportReadArgs,
  { stdout: string }
> {
  return {
    contract: {
      name: "pbi_report_read",
      capability: "read",
      replay: "safe",
    },
    async execute(args, ctx) {
      const cliArgs: string[] = [args.subcommand];
      if (args.reportPath) cliArgs.push(args.reportPath);
      const { stdout } = await runCli(ctx.env, "powerbi-report-author", cliArgs, ctx.cwd);
      return { stdout };
    },
  };
}

/** Mutating PBIR report authoring & Desktop/Service preview via @microsoft/powerbi-report-authoring-cli. */
export function createPbiReportMutateTool(): RegisteredCoopTool<
  PbiReportMutateArgs,
  { stdout: string }
> {
  return {
    contract: {
      name: "pbi_report_mutate",
      capability: "write_local",
      replay: "unsafe",
      classifyArgs(args) {
        if (args.subcommand === "preview" && args.host === "service") {
          return {
            effectiveCapability: "write_external",
            targetPaths: [args.reportPath],
            reason: "Power BI Service preview interacts with a live remote workspace.",
          };
        }
        return {
          effectiveCapability: "write_local",
          targetPaths: [args.reportPath],
          reason: `powerbi-report-author ${args.subcommand} modifies local PBIR report files or Desktop preview.`,
        };
      },
    },
    async execute(args, ctx) {
      const cliArgs = [args.subcommand, args.reportPath];
      if (args.host) cliArgs.push("--host", args.host);
      if (args.extraArgs?.length) cliArgs.push(...args.extraArgs);
      const { stdout } = await runCli(ctx.env, "powerbi-report-author", cliArgs, ctx.cwd);
      return { stdout };
    },
  };
}
