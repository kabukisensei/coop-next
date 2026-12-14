import { matchesProductionTarget } from "@coop/policy";
import { runJsonCli } from "./subprocess.ts";
import type { RegisteredCoopTool } from "./types.ts";
import { CoopToolArgsError, optCliArg, optLocalCliArg, oneOf } from "./validate.ts";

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

/**
 * sqlsc's `--json` is an option of the `sqlsc` group itself, so it comes before the subcommand
 * (`sqlsc --json status`); after it, click refuses it as an unknown option.
 */
const JSON_FLAG = "--json";

function refuse(message: string): never {
  throw new CoopToolArgsError(message);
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
      const subcommand = oneOf(args.subcommand, SQLSC_READ_SUBCOMMANDS, "subcommand");
      // A read runs without asking anyone: a target (an object to diff) must be a local path by its text.
      const target = optLocalCliArg(args.target, "target");
      const cliArgs: string[] = [JSON_FLAG, subcommand];
      if (target) {
        // `sqlsc status` compares everything and takes no object; `sqlsc diff` takes the objects to show.
        if (subcommand === "status") refuse("sqlsc status takes no target: it compares every object. Use subcommand diff for one object.");
        cliArgs.push(target);
      }
      return runJsonCli(ctx.env, "sqlsc", cliArgs, ctx.cwd);
    },
  };
}

function missingEnvironment(subcommand: string): string {
  return `sqlsc ${subcommand} needs the database it works against: set environment (a target in sqlsc.yml).`;
}

/** Mutating sqlsc commands (always replay: unsafe; any production destination escalates). */
export function createSqlscMutateTool(): RegisteredCoopTool<SqlscMutateArgs, unknown> {
  return {
    contract: {
      name: "sqlsc_mutate",
      capability: "write_local",
      replay: "unsafe",
      requiresLineageCheck: true,
      classifyArgs(args, scope) {
        const deploy = args.subcommand === "deploy";
        if (!deploy && (typeof args.environment !== "string" || !args.environment.trim())) {
          return { action: "deny", effectiveCapability: "write_local", reason: missingEnvironment(args.subcommand) };
        }
        // For the object commands, only environment names the database passed as --target.
        const fields = (deploy ? [args.environment, args.target] : [args.environment])
          .filter((v): v is string => typeof v === "string" && v !== "");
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
            reason: `sqlsc ${args.subcommand} names a production destination (${prodMatch}) and a non-production one in its environment and target; name one destination.`,
          };
        }
        if (prodMatch) {
          return {
            effectiveCapability: "prod_mutation",
            environment: "production",
            destinations: fields,
            reason: `sqlsc ${args.subcommand} targeting production (${prodMatch}) requires typed permit.`,
          };
        }
        if (deploy) {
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
      const target = optCliArg(args.target, "target");
      if (subcommand !== "deploy" && (args.environment === undefined || (typeof args.environment === "string" && !args.environment.trim()))) {
        refuse(missingEnvironment(subcommand));
      }
      const environment = optCliArg(args.environment, "environment");
      if (args.message !== undefined && typeof args.message !== "string") throw new TypeError("message must be a string.");
      const message = args.message;
      const cliArgs: string[] = [JSON_FLAG, ...(subcommand === "data-add" ? ["data", "add"] : [subcommand])];
      if (subcommand === "deploy") {
        // `sqlsc deploy` takes no object: it releases the committed repo to the database its
        // `--target` names (a target in sqlsc.yml). Both fields were classified; they must agree.
        if (target !== undefined && environment !== undefined && target.toLowerCase() !== environment.toLowerCase()) {
          refuse("sqlsc deploy releases to one database (--target); environment and target name different ones. Name one.");
        }
        const destination = environment ?? target;
        if (destination === undefined) refuse("sqlsc deploy needs the database to release to: set environment (a target in sqlsc.yml).");
        if (message !== undefined) refuse("sqlsc deploy takes no message; leave message out.");
        cliArgs.push("--target", destination);
        return runJsonCli(ctx.env, "sqlsc", cliArgs, ctx.cwd);
      }
      // checkout, checkin, commit and data add name objects (tables for data add) as arguments, and
      // the database they work against with --target.
      if (target === undefined && (subcommand === "checkout" || subcommand === "data-add")) {
        refuse(`sqlsc ${subcommand === "data-add" ? "data add" : subcommand} needs a target: the ${subcommand === "data-add" ? "table" : "object"} to name (for example dbo.Customer).`);
      }
      if (target) cliArgs.push(target);
      if (environment) cliArgs.push("--target", environment);
      if (message !== undefined) {
        if (subcommand === "data-add") refuse("sqlsc data add takes no message; leave message out.");
        cliArgs.push("-m", message);
      }
      return runJsonCli(ctx.env, "sqlsc", cliArgs, ctx.cwd);
    },
  };
}
