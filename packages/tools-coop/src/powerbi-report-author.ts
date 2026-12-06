import { runCli } from "./subprocess.ts";
import type { RegisteredCoopTool } from "./types.ts";
import { cliArg, CoopToolArgsError, oneOf, optLocalCliArg } from "./validate.ts";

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
  /** Where the command runs; `service` is a live remote workspace (write_external, any subcommand). */
  host?: (typeof PBI_REPORT_HOSTS)[number];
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
      // A read runs without asking anyone: its file argument must be a local path before the CLI starts.
      const reportPath = optLocalCliArg(args.reportPath, "reportPath");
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
      pathArgs: ["reportPath"],
      classifyArgs(args) {
        // Whatever the subcommand, `--host service` reaches a live remote workspace.
        if (args.host === "service") {
          return {
            effectiveCapability: "write_external",
            targetPaths: [args.reportPath],
            reason: `powerbi-report-author ${args.subcommand} --host service interacts with a live remote workspace.`,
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
      // No free-form flags: an extra `--host service` would reach a live workspace while
      // classifyArgs, which only sees the typed `host`, judged a local write.
      if ("extraArgs" in args) {
        throw new CoopToolArgsError("pbi_report_mutate takes no extraArgs; use the typed parameters.");
      }
      const { stdout } = await runCli(ctx.env, "powerbi-report-author", cliArgs, ctx.cwd);
      return { stdout };
    },
  };
}
