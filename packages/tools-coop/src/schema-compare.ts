import path from "node:path";
import { runJsonCli } from "./subprocess.ts";
import type { RegisteredCoopTool } from "./types.ts";
import { cliArg, localCliArg } from "./validate.ts";

export interface SchemaCompareArgs {
  source: string;
  target: string;
  schemas?: string[];
  includePromotionScript?: boolean;
}

/** What coop-schema-compare calls a change's action. */
export type SchemaChangeType = "add" | "alter" | "drop" | "replace" | "unknown";

export interface SchemaCompareResult {
  source: string;
  target: string;
  /** The CLI's own completeness verdict; false means some objects went uncompared, so no changes is not a match. */
  complete: boolean;
  changes: Array<{
    schema: string;
    object: string;
    /** table, view, procedure, ... (`schema` for a schema itself). */
    kind: string;
    changeType: SchemaChangeType;
    destructive: boolean;
    detail?: string;
  }>;
  destructiveChanges: string[];
  /** The folder coop-schema-compare wrote its report files and deploy.sql to. */
  reportPath?: string;
  promotionScript?: string;
}

/** One change as `coop-schema-compare compare --json` prints it. */
interface RawChange {
  kind?: string;
  schema?: string;
  name?: string;
  action?: string;
  detail?: string;
  destructive?: boolean;
}

const CHANGE_TYPES: readonly SchemaChangeType[] = ["add", "alter", "drop", "replace", "unknown"];

/**
 * Wraps coop-schema-compare (reads only; applies nothing to either side).
 * Replay-safe; extracts destructive changes for /deploy-brief.
 *
 * `coop-schema-compare compare SOURCE TARGET --json` writes its report files, deploy.sql among them,
 * into a folder under the working directory and prints that folder as `path`; the promotion script is
 * read from that deploy.sql. The CLI has no option to skip writing them.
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
      // A side is a folder or server/database: either way checked as a local path before the CLI starts.
      const source = localCliArg(args.source, "source");
      const target = localCliArg(args.target, "target");
      const cliArgs = ["compare", source, target, "--json"];
      if (args.schemas !== undefined) {
        if (!Array.isArray(args.schemas)) throw new TypeError("schemas must be an array of strings.");
        // One --schema per schema (the CLI's option repeats; it takes no comma list).
        for (const s of args.schemas) cliArgs.push("--schema", cliArg(s, "schemas[]"));
      }

      const raw = await runJsonCli<{
        complete?: boolean;
        path?: string;
        changes?: RawChange[];
      }>(ctx.env, "coop-schema-compare", cliArgs, ctx.cwd);

      const changes: SchemaCompareResult["changes"] = (raw.changes ?? []).map((c) => {
        const action = c.action ?? "unknown";
        return {
          schema: c.schema ?? "",
          object: c.name ?? "",
          kind: c.kind ?? "",
          changeType: (CHANGE_TYPES as readonly string[]).includes(action) ? (action as SchemaChangeType) : "unknown",
          destructive: c.destructive === true,
          ...(c.detail ? { detail: c.detail } : {}),
        };
      });
      const destructiveChanges = changes
        .filter((c) => c.destructive || c.changeType === "drop" || c.changeType === "replace")
        .map((c) => `${c.object ? `${c.schema}.${c.object}` : c.schema} (${c.changeType})`);

      let promotionScript: string | undefined;
      if (args.includePromotionScript !== false && typeof raw.path === "string" && raw.path !== "") {
        promotionScript = await ctx.env.readFile(path.resolve(ctx.cwd, raw.path, "deploy.sql"));
      }

      return {
        source,
        target,
        complete: raw.complete === true,
        changes,
        destructiveChanges,
        ...(typeof raw.path === "string" && raw.path !== "" ? { reportPath: raw.path } : {}),
        ...(promotionScript !== undefined ? { promotionScript } : {}),
      };
    },
  };
}
