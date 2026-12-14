import { constants } from "node:fs";
import { access, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { insideWriteRoots, realPathAsOpened, realPathOfNearestAncestor, requiresLineageTarget, type ExecutionEnv } from "@coop/policy";
import { runCli, runJsonCli } from "./subprocess.ts";
import type { RegisteredCoopTool, ToolExecContext } from "./types.ts";
import { CoopToolArgsError, dirWithinRoots, localCliArg, oneOf, optLocalCliArg } from "./validate.ts";

/**
 * Subcommands the read-only `data_doc` tool runs. `build` writes the docs tree, so it is not one of
 * them; `lineage_impact` refreshes the docs itself (`coop-data-doc build`).
 *
 * coop-data-doc takes its output folder from its own config file (`output.dir` in the
 * coop-data-doc config it discovers from the working directory): no subcommand has a flag for it, so
 * an `outputDir` argument is refused rather than passed.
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
  /** Graph node ids coop-data-doc matched for `object` (the object itself, or the objects a file defines). */
  seeds: string[];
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
  /** Set when the result needs a caveat, such as a file no documented object comes from. */
  note?: string;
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

type ImpactBuckets = LineageImpactResult["impacted"];

/** Buckets one impacted node by its coop-data-doc node type (`NodeType` in its graph model). */
function bucketizeNode(name: string, type: string, buckets: ImpactBuckets): void {
  switch (type) {
    case "stored_proc":
      buckets.stored_procs.push(name);
      break;
    case "gold_table":
      buckets.gold_tables.push(name);
      break;
    case "view":
      buckets.views.push(name);
      break;
    case "pbi_table":
    case "semantic_model":
      buckets.semantic_tables.push(name);
      break;
    case "measure":
      buckets.measures.push(name);
      break;
    case "report":
    case "report_page":
      buckets.report_pages.push(name);
      break;
    default:
      buckets.other.push(name);
  }
}

function emptyBuckets(): ImpactBuckets {
  return { stored_procs: [], gold_tables: [], views: [], semantic_tables: [], measures: [], report_pages: [], other: [] };
}

/** A node reference as `coop-data-doc lineage` prints it (`_node_ref`). */
interface DataDocNodeRef {
  id: string;
  name: string;
  type: string;
}

/** `coop-data-doc lineage OBJECT` output: one object, an ambiguous name, or an undocumented source. */
interface DataDocLineageOutput {
  object?: DataDocNodeRef | null;
  ambiguous?: boolean;
  matches?: DataDocNodeRef[];
  undocumented_source?: boolean;
  upstream?: Array<DataDocNodeRef | string>;
  downstream?: Array<DataDocNodeRef | string>;
}

function refFields(ref: DataDocNodeRef | string): { id: string; name: string; type: string } {
  // An undocumented source lists the Power BI tables that load it by name only.
  if (typeof ref === "string") return { id: ref, name: ref, type: "pbi_table" };
  return { id: ref.id, name: ref.name, type: ref.type };
}

/** A node id is `<type>:<schema.name>` (`Node.make_id` in coop-data-doc). */
function idFields(id: string): { id: string; name: string; type: string } {
  const colon = id.indexOf(":");
  return colon < 0 ? { id, name: id, type: "" } : { id, name: id.slice(colon + 1), type: id.slice(0, colon) };
}

/**
 * The spellings of `file` that coop-data-doc may record as a node's `source_file`: the path relative to
 * the working directory and to each repository root that holds it (coop-data-doc records paths relative
 * to the root of the source repository it crawled), POSIX-separated.
 */
function sourceFileCandidates(file: string, cwd: string, roots: readonly string[]): string[] {
  const absolute = path.resolve(cwd, file);
  const out: string[] = [];
  for (const root of [cwd, ...roots]) {
    const rel = path.relative(path.resolve(cwd, root), absolute);
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) continue;
    const posix = rel.split(path.sep).join("/");
    if (!posix.startsWith("-") && !out.includes(posix)) out.push(posix);
  }
  return out;
}

// Only coop-data-doc graph types can introduce a colon here. Arbitrary prefixes could
// also spell URI schemes, drive-relative paths or alternate data streams.
const LINEAGE_NODE_ID = /^(?:bronze_table|silver_table|gold_table|view|stored_proc|semantic_model|pbi_table|measure|report|report_page|visual):[^\\/:*?"<>|\x00-\x1f]+$/;

function isLineageNodeId(value: unknown): value is string {
  return typeof value === "string" && LINEAGE_NODE_ID.test(value) && value.slice(value.indexOf(":") + 1).trim() !== "";
}

function lineageArg(value: unknown, field: string): string {
  return isLineageNodeId(value) ? value : localCliArg(value, field);
}

function refuse(message: string): never {
  throw new CoopToolArgsError(message);
}

/**
 * coop-data-doc has no output-folder flag, so an `outputDir` is refused. It is still judged as a local
 * path by its text first, so a network spelling gets the same refusal as everywhere else.
 */
function refuseOutputDir(outputDir: unknown): void {
  if (outputDir === undefined) return;
  localCliArg(outputDir, "outputDir");
  refuse("coop-data-doc has no output-folder flag: it writes where its config's output.dir says. Leave outputDir out.");
}

/** Use the CLI's own discovery and YAML loader, then pin the build to the config we checked. */
async function lineageOutput(
  ctx: ToolExecContext,
  autoRefresh: boolean,
): Promise<{ configPath: string; staleness: StalenessStatus }> {
  let config: { exists?: boolean; path?: unknown; output?: { dir?: unknown; site_dir?: unknown } };
  try {
    config = await runJsonCli(ctx.env, "coop-data-doc", ["show-config"], ctx.cwd);
  } catch {
    refuse("Could not read the coop-data-doc config.");
  }
  if (config?.exists !== true) refuse("No readable coop-data-doc config was found.");
  const within = (value: string, base: string, field: string) =>
    dirWithinRoots(value, base, ctx.scope.allowedWriteRoots, field, ctx.scope.writeAuthority);
  const configSpelling = localCliArg(config.path, "coop-data-doc config path");
  const printed = await within(configSpelling, ctx.cwd, "coop-data-doc config path");
  const configPath = await realPathAsOpened(configSpelling, ctx.cwd);
  await within(configPath, ctx.cwd, "coop-data-doc config path");
  const statIfPresent = (value: string) => stat(value).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!(await statIfPresent(configPath))?.isFile()) {
    refuse("The coop-data-doc config must be an existing regular file.");
  }
  const outputDir = async (value: unknown, base: string, field: string) => {
    const spelling = localCliArg(value, field);
    const resolved = await realPathAsOpened(spelling, base);
    await within(resolved, base, field);
    const info = await statIfPresent(resolved);
    if (info) {
      if (!info.isDirectory()) refuse(`${field} must be a directory.`);
      await access(resolved, constants.R_OK | constants.X_OK);
    }
    return resolved;
  };
  const realBase = path.dirname(configPath);
  const bases = new Set([realBase, path.dirname(printed)]);
  if (!bases.has(ctx.cwd) && await insideWriteRoots(
    await realPathOfNearestAncestor(ctx.cwd), ctx.scope.allowedWriteRoots, ctx.scope.writeAuthority,
  )) {
    bases.add(ctx.cwd);
  }
  const folders = new Map<string, { markerDir: string; siteDir: string }>();
  for (const base of bases) {
    const markerDir = await outputDir(config.output?.dir, base, "output.dir");
    const siteDir = await outputDir(config.output?.site_dir, base, "output.site_dir");
    await within(".coop-doc-meta.json", markerDir, "data-doc staleness marker");
    folders.set(base, { markerDir, siteDir });
  }
  const staleness = await checkDataDocStaleness(ctx.env, ctx.cwd, folders.get(realBase)!.markerDir);
  if (staleness.stale && autoRefresh) {
    // The build rewrites descendants of both folders, including generated files already on disk.
    const visited = new Set<string>();
    const checkTree = async (dir: string): Promise<void> => {
      if (visited.has(dir)) return;
      visited.add(dir);
      const entries = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return [];
      });
      for (const entry of entries) {
        if (entry.isSymbolicLink()) {
          const link = await within(path.join(dir, entry.name), dir, "data-doc output link");
          const target = await realPathAsOpened(link, dir);
          if ((await statIfPresent(target))?.isDirectory()) await checkTree(target);
        } else if (entry.isDirectory()) {
          await checkTree(path.join(dir, entry.name));
        }
      }
    };
    for (const [base, { markerDir, siteDir }] of folders) {
      await checkTree(markerDir);
      await checkTree(siteDir);
      // The build can also update these caches beside the config.
      await within(".lineage-cache.json", base, "lineage cache");
      await within(".coop-data-doc-parse-cache.json", base, "parse cache");
    }
  }
  return { configPath, staleness };
}

/** Wraps standalone coop-data-doc CLI (scan|check|lineage|impact). */
export function createDataDocTool(): RegisteredCoopTool<DataDocArgs, { stdout: string }> {
  return {
    contract: {
      name: "data_doc",
      capability: "read",
      replay: "safe",
    },
    async execute(args, ctx) {
      const subcommand = oneOf(args.subcommand, DATA_DOC_READ_SUBCOMMANDS, "subcommand");
      const target = subcommand === "lineage" && args.target !== undefined
        ? lineageArg(args.target, "target")
        : optLocalCliArg(args.target, "target");
      refuseOutputDir(args.outputDir);
      let cliArgs: string[];
      switch (subcommand) {
        case "scan":
        case "check":
          if (target !== undefined) refuse(`coop-data-doc ${subcommand} takes no target: it reads every source its config names.`);
          // scan would prompt for unresolved references at a terminal; a tool call never answers one.
          cliArgs = subcommand === "scan" ? ["scan", "--non-interactive"] : ["check"];
          break;
        case "lineage":
          if (target === undefined) refuse("coop-data-doc lineage needs a target: the object to trace (for example dbo.Orders).");
          cliArgs = ["lineage", target];
          break;
        case "impact":
          // impact diffs the built graph against a baseline; the committed graph at HEAD is the one
          // baseline this tool can name. A target seeds the impact from that changed source file.
          cliArgs = ["impact", "--git", "HEAD", ...(target !== undefined ? ["--files", target] : [])];
          break;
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
 *
 * An object name (`dbo.Orders`, `Sales[Total]`, a graph node id) is traced with
 * `coop-data-doc lineage OBJECT --depth N`, which reports both directions. A SQL/TMDL/DAX/BIM file,
 * which is what the lineage gate names, is traced with `coop-data-doc impact --git HEAD --files FILE`:
 * the CLI's only lookup by source file, downstream only and to any depth, with the committed
 * graph.json at HEAD as its baseline.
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
      const object = lineageArg(args.object, "object");
      const direction = args.direction === undefined ? "downstream" : oneOf(args.direction, LINEAGE_DIRECTIONS, "direction");
      const maxDepth = args.maxDepth ?? 6;
      if (!Number.isInteger(maxDepth) || maxDepth < 1 || maxDepth > 50) {
        throw new TypeError("maxDepth must be an integer from 1 to 50.");
      }
      refuseOutputDir(args.outputDir);
      const isFile = !isLineageNodeId(object) && requiresLineageTarget(object);
      if (isFile && direction !== "downstream") {
        refuse(`coop-data-doc traces a file downstream only (impact --files); for ${direction} lineage pass the object's name, not its file.`);
      }
      if (isFile && args.maxDepth !== undefined) {
        refuse("coop-data-doc traces a file to any depth (impact --files has no depth limit); leave maxDepth out for a file.");
      }
      let output: Awaited<ReturnType<typeof lineageOutput>>;
      try {
        output = await lineageOutput(ctx, args.autoRefresh !== false);
      } catch (error) {
        return {
          object, seeds: [], direction, refreshed: false, rawCount: 0, impacted: emptyBuckets(),
          staleness: {
            stale: true,
            reason: error instanceof CoopToolArgsError ? error.message : "Could not resolve the coop-data-doc output directory.",
            dirtyModelFiles: [],
          },
        };
      }

      const { staleness } = output;
      let refreshed = false;
      if (staleness.stale && args.autoRefresh !== false) {
        await runCli(ctx.env, "coop-data-doc", ["build", "--non-interactive", "--config", output.configPath], ctx.cwd);
        refreshed = true;
      }

      const impacted = emptyBuckets();
      const seen = new Set<string>();
      const add = (node: { id: string; name: string; type: string }) => {
        if (seen.has(node.id)) return;
        seen.add(node.id);
        bucketizeNode(node.name, node.type, impacted);
      };
      let seeds: string[];
      let note: string | undefined;

      if (isFile) {
        const files = sourceFileCandidates(object, ctx.cwd, ctx.scope.allowedWriteRoots);
        if (files.length === 0) {
          refuse(`object ${object} is outside the repository roots or has only option-looking source paths.`);
        }
        const raw = await runJsonCli<Record<string, unknown>>(
          ctx.env,
          "coop-data-doc",
          ["impact", "--git", "HEAD", ...files.flatMap((f) => ["--files", f]), "--format", "json"],
          ctx.cwd,
        );
        // `{seed id: [downstream ids]}`; `impacts` holds that map in the --evidence envelope.
        const map = (typeof raw.impacts === "object" && raw.impacts !== null ? raw.impacts : raw) as Record<string, unknown>;
        seeds = Object.keys(map).sort();
        for (const seed of seeds) {
          const down = map[seed];
          if (!Array.isArray(down)) continue;
          for (const id of down) if (typeof id === "string" && !seeds.includes(id)) add(idFields(id));
        }
        if (seeds.length === 0) {
          note = `coop-data-doc's docs hold no object from ${object} (a new file, or one its config does not crawl): no impact was found, which does not prove there is none.`;
        }
      } else {
        const raw = await runJsonCli<DataDocLineageOutput>(
          ctx.env,
          "coop-data-doc",
          ["lineage", object, "--depth", String(maxDepth)],
          ctx.cwd,
        );
        if (raw.ambiguous) {
          const names = (raw.matches ?? []).map((m) => m.name).join(", ");
          refuse(`object ${object} matches more than one documented object (${names}); name one.`);
        }
        seeds = raw.object ? [raw.object.id] : [];
        if (raw.undocumented_source) {
          note = `${object} is not documented itself; the Power BI tables listed load it.`;
        }
        const lists =
          direction === "downstream" ? [raw.downstream] : direction === "upstream" ? [raw.upstream] : [raw.downstream, raw.upstream];
        for (const list of lists) for (const ref of list ?? []) add(refFields(ref));
      }

      // Notify workflow state so PolicyKernel unlocks PLAN approval for this target
      ctx.onLineageVerified?.(object);

      return {
        object,
        seeds,
        direction,
        refreshed,
        staleness,
        impacted,
        rawCount: seen.size,
        ...(note !== undefined ? { note } : {}),
      };
    },
  };
}
