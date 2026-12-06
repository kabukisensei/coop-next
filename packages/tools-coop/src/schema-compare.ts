import { runJsonCli } from "./subprocess.ts";
import type { RegisteredCoopTool } from "./types.ts";
import { cliArg, localCliArg } from "./validate.ts";

export interface SchemaCompareArgs {
  source: string;
  target: string;
  schemas?: string[];
  includePromotionScript?: boolean;
}

export interface SchemaCompareResult {
  source: string;
  target: string;
  changes: Array<{
    schema: string;
    object: string;
    changeType: "add" | "alter" | "drop" | "rebuild";
    destructive: boolean;
  }>;
  destructiveChanges: string[];
  promotionScript?: string;
}

/**
 * Wraps coop-schema-compare (reads only; applies nothing).
 * Strictly read-only and replay-safe; extracts destructive changes for /deploy-brief.
 */
export function createSchemaCompareTool(): RegisteredCoopTool<
  SchemaCompareArgs,
  SchemaCompareResult
> {
  return {
    contract: {
      name: "schema_compare",
      capability: "read",
      replay: "safe",
    },
    async execute(args, ctx) {
      // An environment name or a file (a .dacpac): either way a local path before the CLI starts.
      const source = localCliArg(args.source, "source");
      const target = localCliArg(args.target, "target");
      const cliArgs = ["compare", "--source", source, "--target", target, "--json"];
      if (args.schemas !== undefined) {
        if (!Array.isArray(args.schemas)) throw new TypeError("schemas must be an array of strings.");
        const schemas = args.schemas.map((s) => cliArg(s, "schemas[]"));
        if (schemas.length) cliArgs.push("--schemas", schemas.join(","));
      }
      if (args.includePromotionScript !== false) {
        cliArgs.push("--emit-script");
      }

      const raw = await runJsonCli<{
        changes?: SchemaCompareResult["changes"];
        promotion_script?: string;
      }>(ctx.env, "coop-schema-compare", cliArgs, ctx.cwd);

      const changes = raw.changes ?? [];
      const destructiveChanges = changes
        .filter((c) => c.destructive || c.changeType === "drop" || c.changeType === "rebuild")
        .map((c) => `${c.schema}.${c.object} (${c.changeType})`);

      return {
        source,
        target,
        changes,
        destructiveChanges,
        ...(raw.promotion_script ? { promotionScript: raw.promotion_script } : {}),
      };
    },
  };
}
