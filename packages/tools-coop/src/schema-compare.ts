import { randomUUID } from "node:crypto";
import path from "node:path";
import { matchesProductionTarget } from "@coop/policy";
import { runJsonCli } from "./subprocess.ts";
import type { RegisteredCoopTool } from "./types.ts";
import { cliArg, dirWithinRoots, localCliArg } from "./validate.ts";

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
 * The CLI reads both sides and writes reports and deploy.sql. Its read-only intent applies to the
 * database connection. Report generation still writes files, so replay is unsafe.
 */
export function createSchemaCompareTool(): RegisteredCoopTool<
  SchemaCompareArgs,
  SchemaCompareResult
> {
  return {
    contract: {
      name: "schema_compare",
      capability: "read",
      replay: "unsafe",
      classifyArgs(args, scope) {
        // A two-part relative spelling can be a live server/database on either side. Treat it
        // conservatively since the CLI can fall back to a connection if a directory disappears.
        const destinations = [args.source, args.target].filter((side) =>
          typeof side === "string" && /^(?![A-Za-z]:)[a-z0-9][^/\\]*(?:\\[^/\\]+)?\/[^/\\]+\/*$/i.test(side.trim()));
        const production = destinations.find((side) => matchesProductionTarget(side, scope));
        if (production !== undefined) {
          // The kernel has no production-read capability. Use its existing typed permit gate.
          return {
            effectiveCapability: "prod_mutation",
            environment: "production",
            destinations,
            reason: "Schema comparison against a production database requires a typed permit.",
          };
        }
        return { effectiveCapability: "read", reason: "Schema comparison uses read-only database intent." };
      },
    },
    async execute(args, ctx) {
      // A side is a folder or server/database: either way checked as a local path before the CLI starts.
      const source = localCliArg(args.source, "source");
      const target = localCliArg(args.target, "target");
      const within = (spelling: string, cwd: string, field: string) =>
        dirWithinRoots(spelling, cwd, ctx.scope.allowedWriteRoots, field, ctx.scope.writeAuthority);
      const reportDir = await within(path.join("schema-compare", randomUUID()), ctx.cwd, "report directory");
      const cliArgs = ["compare", source, target, "--json", "--read-only-intent", "--out", reportDir];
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
        const reportedDir = await within(raw.path, ctx.cwd, "report path");
        const scriptPath = await within("deploy.sql", reportedDir, "report promotion script");
        promotionScript = await ctx.env.readFile(scriptPath);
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
