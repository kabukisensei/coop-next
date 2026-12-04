import { runCli } from "./subprocess.ts";
import type { RegisteredCoopTool } from "./types.ts";
import { cliArg, oneOf, optCliArg } from "./validate.ts";

export const PBI_REPORT_READ_SUBCOMMANDS = ["doctor", "catalog", "validate", "preview-status"] as const;
export const PBI_REPORT_MUTATE_SUBCOMMANDS = [
  "scaffold",
  "formatting",
  "expr",
  "theme",
  "text",
  "pack",
  "unpack",
  "preview",
] as const;
export const PBI_REPORT_HOSTS = ["desktop", "service"] as const;

export interface PbiReportReadArgs {
  subcommand: (typeof PBI_REPORT_READ_SUBCOMMANDS)[number];
  reportPath?: string;
}

export interface PbiReportMutateArgs {
  subcommand: (typeof PBI_REPORT_MUTATE_SUBCOMMANDS)[number];
  reportPath: string;
  host?: (typeof PBI_REPORT_HOSTS)[number];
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
      const cliArgs: string[] = [oneOf(args.subcommand, PBI_REPORT_READ_SUBCOMMANDS, "subcommand")];
      const reportPath = optCliArg(args.reportPath, "reportPath");
      if (reportPath) cliArgs.push(reportPath);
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
      const cliArgs: string[] = [
        oneOf(args.subcommand, PBI_REPORT_MUTATE_SUBCOMMANDS, "subcommand"),
        cliArg(args.reportPath, "reportPath"),
      ];
      if (args.host !== undefined) cliArgs.push("--host", oneOf(args.host, PBI_REPORT_HOSTS, "host"));
      if (args.extraArgs !== undefined) {
        if (!Array.isArray(args.extraArgs) || args.extraArgs.some((a) => typeof a !== "string")) {
          throw new TypeError("extraArgs must be an array of strings.");
        }
        cliArgs.push(...args.extraArgs);
      }
      const { stdout } = await runCli(ctx.env, "powerbi-report-author", cliArgs, ctx.cwd);
      return { stdout };
    },
  };
}
