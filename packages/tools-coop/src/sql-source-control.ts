import { matchesProductionTarget } from "@coop/policy";
import { runJsonCli } from "./subprocess.ts";
import type { RegisteredCoopTool } from "./types.ts";

export interface SqlscReadArgs {
  subcommand: "status" | "diff";
  target?: string;
}

export interface SqlscMutateArgs {
  subcommand: "checkout" | "checkin" | "commit" | "data-add" | "deploy";
  target?: string;
  environment?: string;
  message?: string;
}

/** Read-only sqlsc commands (replay-safe). */
export function createSqlscReadTool(): RegisteredCoopTool<SqlscReadArgs, unknown> {
  return {
    contract: {
      name: "sqlsc_read",
      capability: "read",
      replay: "safe",
    },
    async execute(args, ctx) {
      const cliArgs = [args.subcommand, "--json"];
      if (args.target) cliArgs.push(args.target);
      return runJsonCli(ctx.env, "sqlsc", cliArgs, ctx.cwd);
    },
  };
}

/** Mutating sqlsc commands (always replay: unsafe; deploy escalates on prod). */
export function createSqlscMutateTool(): RegisteredCoopTool<SqlscMutateArgs, unknown> {
  return {
    contract: {
      name: "sqlsc_mutate",
      capability: "write_local",
      replay: "unsafe",
      requiresLineageCheck: true,
      classifyArgs(args, scope) {
        if (args.subcommand === "deploy") {
          const envText = args.environment ?? args.target ?? "";
          const prodMatch = matchesProductionTarget(envText, scope);
          if (prodMatch) {
            return {
              effectiveCapability: "prod_mutation",
              environment: "production",
              reason: `sqlsc deploy targeting production (${prodMatch}) requires typed permit.`,
            };
          }
          return {
            effectiveCapability: "write_external",
            environment: "nonprod",
            reason: "sqlsc deploy targeting non-prod environment requires approval.",
          };
        }
        return {
          effectiveCapability: "write_local",
          ...(args.target ? { targetPaths: [args.target] } : {}),
          reason: `sqlsc ${args.subcommand} modifies local SQL source-control state.`,
        };
      },
    },
    async execute(args, ctx) {
      const cliArgs =
        args.subcommand === "data-add"
          ? ["data", "add", "--json"]
          : [args.subcommand, "--json"];
      if (args.target) cliArgs.push(args.target);
      if (args.environment) cliArgs.push("--env", args.environment);
      if (args.message) cliArgs.push("-m", args.message);
      return runJsonCli(ctx.env, "sqlsc", cliArgs, ctx.cwd);
    },
  };
}
