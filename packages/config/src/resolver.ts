import path from "node:path";
import os from "node:os";
import { isInside } from "./inside.ts";
import type {
  GuardrailConfig,
  ProjectConfig,
  ResolvedScope,
  ThreePlacesPaths,
  UserProfile,
} from "./types.ts";

export const DEFAULT_COMMITTABLE_DOC_PATHS = [
  "docs/",
  "site/",
  "data-docs/",
  "data-docs-site/",
  "*.md",
];

/** File extensions of protected source: a repo pack may never make these agent-committable. */
export const PROTECTED_SOURCE_EXTENSIONS = [".sql", ".tmdl", ".dax", ".bim", ".py", ".ipynb", ".pbir", ".pbip"];

/** A client id is one directory name below the client base: no separators, no `.`/`..`, no trailing dot. */
const CLIENT_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

/**
 * Why a repo-supplied `committable_doc_paths` rule is refused, or undefined when it is acceptable.
 * The repo pack lives inside the repository the agent edits, so it may only add rules that can
 * never match protected source or `.coop/`: an `*.ext` rule or an exact repo-relative path. A rule
 * the machine list already holds adds nothing and is accepted as is.
 */
export function committableRuleProblem(rule: string, base: ReadonlySet<string>): string | undefined {
  if (base.has(rule)) return undefined;
  const r = rule.replace(/\\/g, "/").replace(/^\.\//, "");
  if (r.trim() === "" || r.trim() !== r) return "must be a non-empty path without surrounding spaces";
  if (r.startsWith("/") || r.includes(":") || r.split("/").includes("..")) return "must be a repo-relative path";
  if (r.split("/").some((segment) => segment.toLowerCase() === ".coop")) return "may not name .coop/";
  if (r.endsWith("/")) return "a directory rule can match protected source files";
  if (/[*?[\]{}]/.test(r.startsWith("*.") ? r.slice(2) : r)) return "only `*.ext` rules and exact paths are allowed";
  // Windows ignores trailing dots and spaces in file names: `x.sql.` opens `x.sql`.
  const tail = r.toLowerCase().replace(/[. ]+$/, "");
  if (PROTECTED_SOURCE_EXTENSIONS.some((ext) => tail.endsWith(ext))) return "can match protected source files";
  return undefined;
}

export class ConfigSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigSecurityError";
  }
}

export interface ResolveScopeInput {
  repoRoot: string;
  project: ProjectConfig;
  machineDir?: string;
  clientBaseDir?: string;
  machineGuardrails?: Partial<GuardrailConfig>;
  userProfile?: UserProfile | null;
}

export function defaultMachineDir(platform = process.platform): string {
  if (platform === "win32") {
    return path.join(process.env.ProgramData ?? "C:\\ProgramData", "coop");
  }
  return "/etc/coop";
}

export function defaultClientBaseDir(): string {
  return path.join(os.homedir(), ".coop", "clients");
}

/**
 * Resolves Three Places paths and enforces downward-only guardrail monotonicity.
 * Any repo config attempting to disable backups or source-commit protection fails closed.
 */
export function resolveScope(input: ResolveScopeInput): ResolvedScope {
  const repoRoot = path.resolve(input.repoRoot);
  const { project } = input;

  if (!project.client_id || !CLIENT_ID.test(project.client_id) || project.client_id.endsWith(".")) {
    throw new ConfigSecurityError("Invalid or missing client_id in .coop/project.yml");
  }

  // Guardrail monotonicity: repo config may never relax non-negotiable protections
  if (project.guardrails?.require_out_of_repo_backup === false) {
    throw new ConfigSecurityError(
      "Repo config cannot disable require_out_of_repo_backup (guardrails only tighten downward).",
    );
  }
  if (project.guardrails?.block_source_commits === false) {
    throw new ConfigSecurityError(
      "Repo config cannot disable block_source_commits (guardrails only tighten downward).",
    );
  }

  const machineDir = path.resolve(input.machineDir ?? defaultMachineDir());
  const clientBaseDir = path.resolve(input.clientBaseDir ?? defaultClientBaseDir());
  const clientDir = path.resolve(clientBaseDir, project.client_id);
  if (clientDir === clientBaseDir || !isInside(clientBaseDir, clientDir)) {
    throw new ConfigSecurityError(`client_id "${project.client_id}" does not name a directory inside the client base directory.`);
  }
  const repoDir = path.join(repoRoot, ".coop");

  const paths: ThreePlacesPaths = {
    machineDir,
    clientDir,
    repoDir,
    sqlitePath: path.join(clientDir, "agent.sqlite"),
    backupsDir: path.join(clientDir, "backups"),
    auditLogPath: path.join(clientDir, "guardrails-audit.jsonl"),
    proposedLearningsPath: path.join(clientDir, "proposed-learnings.jsonl"),
  };

  // Resolve repository paths relative to repoRoot. The pack sits inside the repository, so a
  // repository path may never reach outside it (or be a filesystem root): every one becomes a write root.
  const repositories = project.repositories.map((repo, i) => {
    const resolved = path.resolve(repoRoot, repo.path);
    if (resolved === path.parse(resolved).root || !isInside(repoRoot, resolved)) {
      throw new ConfigSecurityError(
        `repositories[${i}].path "${repo.path}" must be inside the repository that holds .coop/ (${repoRoot}).`,
      );
    }
    return { ...repo, path: resolved };
  });

  const allowedWriteRoots = Array.from(
    new Set([repoRoot, ...repositories.map((r) => r.path)]),
  );

  // Merge production targets from Fabric environments + explicit lists
  const fabricProdTargets = Object.entries(project.fabric?.environments ?? {})
    .filter(([, env]) => env.tier === "production")
    .flatMap(([key, env]) => [key, env.workspace]);

  const productionTargets = Array.from(
    new Set([
      ...(input.machineGuardrails?.productionTargets ?? []),
      ...(project.guardrails?.production_targets ?? []),
      ...fabricProdTargets,
    ]),
  );

  const baseDocPaths = input.machineGuardrails?.committableDocPaths ?? DEFAULT_COMMITTABLE_DOC_PATHS;
  const baseDocSet = new Set(baseDocPaths);
  for (const rule of project.guardrails?.committable_doc_paths ?? []) {
    const problem = committableRuleProblem(rule, baseDocSet);
    if (problem) {
      throw new ConfigSecurityError(
        `guardrails.committable_doc_paths "${rule}" ${problem}; a repo pack may never make source or .coop/ committable.`,
      );
    }
  }
  const committableDocPaths = Array.from(
    new Set([...baseDocPaths, ...(project.guardrails?.committable_doc_paths ?? [])]),
  );

  // Lineage requirement: true if machine requires it OR repo requires it (tighten only)
  const requireLineageBeforePlan =
    (input.machineGuardrails?.requireLineageBeforePlan ?? true) ||
    (project.tools?.data_doc?.require_lineage_before_plan ?? true);

  const guardrails: GuardrailConfig = {
    committableDocPaths,
    requireOutOfRepoBackup: true,
    blockSourceCommits: true,
    requireLineageBeforePlan,
    productionTargets,
  };

  return {
    clientId: project.client_id,
    paths,
    repositories,
    allowedWriteRoots,
    guardrails,
    userProfile: input.userProfile ?? null,
    ...(project.fabric?.tenant_id ? { fabricTenantId: project.fabric.tenant_id } : {}),
  };
}
