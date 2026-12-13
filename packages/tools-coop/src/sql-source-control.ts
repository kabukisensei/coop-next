import { matchesProductionTarget } from "@coop/policy";
import { runJsonCli } from "./subprocess.ts";
import type { RegisteredCoopTool } from "./types.ts";
import { optCliArg, optLocalCliArg, oneOf } from "./validate.ts";

export const SQLSC_READ_SUBCOMMANDS = ["status", "diff"] as const;
export const SQLSC_MUTATE_SUBCOMMANDS = ["checkout", "checkin", "commit", "data-add", "deploy"] as const;

/** Words that name a non-production environment (the same words the fabric-cicd classifier reads). */
const EXPLICIT_NON_PROD = /\b(?:dev|test|qa|uat|sandbox|nonprod|non-prod)\b/i;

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
      // A read runs without asking anyone: a target (a file or folder to diff) must be a local path.
      const target = optLocalCliArg(args.target, "target");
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
          // The executor passes both `target` and `--env`, so both name where the deploy goes: each
          // is classified, and production in either one decides.
          const fields = [args.environment, args.target].filter((v): v is string => typeof v === "string" && v !== "");
          const matches = fields.map((text) => matchesProductionTarget(text, scope));
          const prodMatch = matches.find((m) => m !== undefined);
          // One field names production and the other names a non-production environment: the
          // destination is ambiguous, so the call is refused outright rather than offered for approval.
          // Non-production by its wording, or by the pack's explicit `tier: nonprod` designation.
          const declaredNonProd = (text: string) =>
            (scope.guardrails.nonproductionTargets ?? []).some((t) => t !== "" && text.toLowerCase().includes(t.toLowerCase()));
          const nonProdField = fields.find(
            (text, i) => matches[i] === undefined && (EXPLICIT_NON_PROD.test(text) || declaredNonProd(text)),
          );
          if (prodMatch && nonProdField !== undefined) {
            return {
              action: "deny",
              effectiveCapability: "prod_mutation",
              environment: "production",
              reason: `sqlsc deploy names a production destination (${prodMatch}) and a non-production one in its environment and target; name one destination.`,
            };
          }
          if (prodMatch) {
            return {
              effectiveCapability: "prod_mutation",
              environment: "production",
              destinations: fields,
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
