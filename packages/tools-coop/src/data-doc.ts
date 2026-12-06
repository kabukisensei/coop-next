import path from "node:path";
import type { ExecutionEnv } from "@coop/policy";
import { runCli, runJsonCli } from "./subprocess.ts";
import type { RegisteredCoopTool } from "./types.ts";
import { dirWithinRoots, localCliArg, oneOf, optLocalCliArg } from "./validate.ts";

/**
 * Subcommands the read-only `data_doc` tool runs. `build` writes the docs tree, so it is not one of
 * them; `lineage_impact` refreshes docs itself, into an output directory inside the repository.
 */
export const DATA_DOC_READ_SUBCOMMANDS = ["scan", "check", "lineage", "impact"] as const;
export const LINEAGE_DIRECTIONS = ["downstream", "upstream", "both"] as const;

export interface DataDocArgs {
  subcommand: (typeof DATA_DOC_READ_SUBCOMMANDS)[number];
  target?: string;
  outputDir?: string;
}

export interface LineageImpactArgs {
  object: string;
  direction?: "downstream" | "upstream" | "both";
  maxDepth?: number;
  outputDir?: string;
  autoRefresh?: boolean;
}

export interface StalenessStatus {
  stale: boolean;
  reason: string;
  headCommit?: string;
  dirtyModelFiles: string[];
}

export interface LineageImpactResult {
  object: string;
  direction: "downstream" | "upstream" | "both";
  refreshed: boolean;
  staleness: StalenessStatus;
  impacted: {
    stored_procs: string[];
    gold_tables: string[];
    views: string[];
    semantic_tables: string[];
    measures: string[];
    report_pages: string[];
    other: string[];
  };
  rawCount: number;
}

const TRACKED_EXT_RE = /\.(sql|tmdl|dax|bim|pbir)$/i;

/**
 * Checks whether coop-data-doc output is stale relative to Git HEAD
 * and any uncommitted SQL/TMDL/DAX/PBIR edits.
 */
export async function checkDataDocStaleness(
  env: ExecutionEnv,
  cwd: string,
  outputDir: string,
): Promise<StalenessStatus> {
  const headRes = await env.exec("git rev-parse HEAD", { cwd });
  const headCommit = headRes.exitCode === 0 ? headRes.stdout.trim() : undefined;

  const statusRes = await env.exec("git status --porcelain", { cwd });
  const dirtyModelFiles =
    statusRes.exitCode === 0
      ? statusRes.stdout
          .split("\n")
          .map((l) => l.slice(3).trim())
          .filter((f) => f && TRACKED_EXT_RE.test(f))
      : [];

  if (dirtyModelFiles.length > 0) {
    return {
      stale: true,
      reason: `Uncommitted model/SQL changes detected (${dirtyModelFiles.length} file(s)).`,
      ...(headCommit ? { headCommit } : {}),
      dirtyModelFiles,
    };
  }

  const metaPath = path.join(outputDir, ".coop-doc-meta.json");
  try {
    const raw = await env.readFile(metaPath);
    const meta = JSON.parse(raw) as { commit?: string };
    if (headCommit && meta.commit && meta.commit === headCommit) {
      return {
        stale: false,
        reason: "Data docs match current Git HEAD with no dirty model files.",
        headCommit,
        dirtyModelFiles: [],
      };
    }
    return {
      stale: true,
      reason: `Data docs built at ${meta.commit ?? "unknown"}, current HEAD is ${headCommit ?? "unknown"}.`,
      ...(headCommit ? { headCommit } : {}),
      dirtyModelFiles: [],
    };
  } catch {
    return {
      stale: true,
      reason: "No .coop-doc-meta.json marker found in data-doc output directory.",
      ...(headCommit ? { headCommit } : {}),
      dirtyModelFiles: [],
    };
  }
}

function bucketizeNode(
  node: { name: string; kind?: string },
  buckets: LineageImpactResult["impacted"],
): void {
  const kind = (node.kind ?? "").toLowerCase();
  if (kind.includes("proc")) buckets.stored_procs.push(node.name);
  else if (kind.includes("gold") || kind.includes("table")) buckets.gold_tables.push(node.name);
  else if (kind.includes("view")) buckets.views.push(node.name);
  else if (kind.includes("semantic") || kind.includes("tmdl")) buckets.semantic_tables.push(node.name);
  else if (kind.includes("measure")) buckets.measures.push(node.name);
  else if (kind.includes("report") || kind.includes("page")) buckets.report_pages.push(node.name);
  else buckets.other.push(node.name);
}

/** Wraps standalone coop-data-doc CLI (scan|build|check|lineage|impact). */
export function createDataDocTool(): RegisteredCoopTool<DataDocArgs, { stdout: string }> {
  return {
    contract: {
      name: "data_doc",
      capability: "read",
      replay: "safe",
    },
    async execute(args, ctx) {
      const cliArgs: string[] = [oneOf(args.subcommand, DATA_DOC_READ_SUBCOMMANDS, "subcommand")];
      // A read runs without asking anyone: a target must be a local path before the CLI starts.
      const target = optLocalCliArg(args.target, "target");
      if (target) cliArgs.push(target);
      if (args.outputDir !== undefined) {
        cliArgs.push("--output", await dirWithinRoots(args.outputDir, ctx.cwd, ctx.scope.allowedWriteRoots, "outputDir", ctx.scope.writeAuthority));
      }
      const { stdout } = await runCli(ctx.env, "coop-data-doc", cliArgs, ctx.cwd);
      return { stdout };
    },
  };
}

/**
 * Structured lineage impact tool backed by coop-data-doc.
 * Automatically checks staleness, refreshes docs if needed, and marks the
 * target verified for the PolicyKernel's pre-plan lineage gate.
 */
export function createLineageImpactTool(): RegisteredCoopTool<
  LineageImpactArgs,
  LineageImpactResult
> {
  return {
    contract: {
      name: "lineage_impact",
      capability: "read",
      replay: "safe",
    },
    async execute(args, ctx) {
      // The object may be a file (`sql/orders.sql`): a local path before any CLI starts.
      const object = localCliArg(args.object, "object");
      const direction = args.direction === undefined ? "downstream" : oneOf(args.direction, LINEAGE_DIRECTIONS, "direction");
      const maxDepth = args.maxDepth ?? 6;
      if (!Number.isInteger(maxDepth) || maxDepth < 1 || maxDepth > 50) {
        throw new TypeError("maxDepth must be an integer from 1 to 50.");
      }
      // Docs may be rebuilt into outputDir (autoRefresh), so it must be inside the repository.
      const outputDir = await dirWithinRoots(
        // The default is relative, so only a model-supplied directory is judged by its text.
        args.outputDir ?? path.join("docs", "data-doc"),
        ctx.cwd,
        ctx.scope.allowedWriteRoots,
        "outputDir",
        ctx.scope.writeAuthority,
      );

      const staleness = await checkDataDocStaleness(ctx.env, ctx.cwd, outputDir);
      let refreshed = false;
      if (staleness.stale && args.autoRefresh !== false) {
        await runCli(ctx.env, "coop-data-doc", ["build", "--output", outputDir], ctx.cwd);
        refreshed = true;
      }

      const raw = await runJsonCli<{
        nodes?: Array<{ name: string; kind?: string }>;
      }>(
        ctx.env,
        "coop-data-doc",
        [
          "impact",
          object,
          "--direction",
          direction,
          "--max-depth",
          String(maxDepth),
          "--output",
          outputDir,
          "--json",
        ],
        ctx.cwd,
      );

      const impacted: LineageImpactResult["impacted"] = {
        stored_procs: [],
        gold_tables: [],
        views: [],
        semantic_tables: [],
        measures: [],
        report_pages: [],
        other: [],
      };

      const nodes = raw.nodes ?? [];
      for (const node of nodes) {
        bucketizeNode(node, impacted);
      }

      // Notify workflow state so PolicyKernel unlocks PLAN approval for this target
      ctx.onLineageVerified?.(object);

      return {
        object,
        direction,
        refreshed,
        staleness,
        impacted,
        rawCount: nodes.length,
      };
    },
  };
}
