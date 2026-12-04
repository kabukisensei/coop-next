import { matchesProductionTarget } from "@coop/policy";
import { runJsonCli } from "./subprocess.ts";
import type { RegisteredCoopTool } from "./types.ts";
import { optCliArg, oneOf } from "./validate.ts";

export const SQLSC_READ_SUBCOMMANDS = ["status", "diff"] as const;
export const SQLSC_MUTATE_SUBCOMMANDS = ["checkout", "checkin", "commit", "data-add", "deploy"] as const;

export interface SqlscReadArgs {
  subcommand: (typeof SQLSC_READ_SUBCOMMANDS)[number];
  target?: string;
}

export interface SqlscMutateArgs {
  subcommand: (typeof SQLSC_MUTATE_SUBCOMMANDS)[number];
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
      const cliArgs: string[] = [oneOf(args.subcommand, SQLSC_READ_SUBCOMMANDS, "subcommand"), "--json"];
      const target = optCliArg(args.target, "target");
      if (target) cliArgs.push(target);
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
      const subcommand = oneOf(args.subcommand, SQLSC_MUTATE_SUBCOMMANDS, "subcommand");
      const cliArgs: string[] =
        subcommand === "data-add" ? ["data", "add", "--json"] : [subcommand, "--json"];
      const target = optCliArg(args.target, "target");
      const environment = optCliArg(args.environment, "environment");
      if (target) cliArgs.push(target);
      if (environment) cliArgs.push("--env", environment);
      if (args.message !== undefined) {
        if (typeof args.message !== "string") throw new TypeError("message must be a string.");
        cliArgs.push("-m", args.message);
      }
      return runJsonCli(ctx.env, "sqlsc", cliArgs, ctx.cwd);
    },
  };
}
