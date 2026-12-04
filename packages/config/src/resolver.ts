import path from "node:path";
import os from "node:os";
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

  if (!project.client_id || !/^[a-zA-Z0-9._-]+$/.test(project.client_id)) {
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
  const clientDir = path.resolve(
    path.join(input.clientBaseDir ?? defaultClientBaseDir(), project.client_id),
  );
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

  // Resolve repository paths relative to repoRoot
  const repositories = project.repositories.map((repo) => ({
    ...repo,
    path: path.resolve(repoRoot, repo.path),
  }));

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

  const committableDocPaths = Array.from(
    new Set([
      ...(input.machineGuardrails?.committableDocPaths ?? DEFAULT_COMMITTABLE_DOC_PATHS),
      ...(project.guardrails?.committable_doc_paths ?? []),
    ]),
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
