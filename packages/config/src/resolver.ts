import path from "node:path";
import os from "node:os";
import { isInside } from "./inside.ts";
import { shownValue } from "./shown.ts";
import type {
  GuardrailConfig,
  ProjectConfig,
  ResolvedScope,
  ThreePlacesPaths,
  UserProfile,
  VerifiedRoot,
} from "./types.ts";

export const DEFAULT_COMMITTABLE_DOC_PATHS = [
  "docs/",
  "site/",
  "data-docs/",
  "data-docs-site/",
  "*.md",
];

/** A client id is one directory name below the client base: no separators, no `.`/`..`, no trailing dot. */
const CLIENT_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

/** Windows device names, bare or with any extension (`NUL`, `CON.v1`): such a "directory" opens the device. */
const WINDOWS_DEVICE_NAME = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;

/**
 * The extension rules a repo pack may add: documentation formats only. Not `*.txt`: it also matches
 * build and dependency files (`requirements.txt`, `CMakeLists.txt`); only a machine list may hold it.
 */
export const REPO_DOC_EXTENSION_RULES: readonly string[] = ["*.md", "*.mdx", "*.rst", "*.adoc"];

/**
 * Why a repo-supplied `committable_doc_paths` rule is refused, or undefined when it is acceptable.
 * An allowlist: the repo pack lives inside the repository the agent edits, so a rule is accepted
 * only if it is exactly one of `REPO_DOC_EXTENSION_RULES` or exactly one of the machine's own list
 * (`machineDocPaths`: the machine guardrails' list, else `DEFAULT_COMMITTABLE_DOC_PATHS`). Any other
 * directory rule (`sql/`, `src/`, `docs/other/`, or a default the machine list leaves out) is
 * refused: it would make every file under it committable, source included. Everything else
 * (exact paths, other extensions, wildcards) is refused too.
 */
export function committableRuleProblem(
  rule: string,
  machineDocPaths: readonly string[] = DEFAULT_COMMITTABLE_DOC_PATHS,
): string | undefined {
  if (machineDocPaths.includes(rule) || REPO_DOC_EXTENSION_RULES.includes(rule)) return undefined;
  const directories = machineDocPaths.filter((r) => r.endsWith("/")).join(", ") || "none";
  if (rule.endsWith("/") || rule.endsWith("\\")) {
    return `is not an allowed rule: a directory rule must be one of the machine defaults (${directories}), because it would make every file under it committable, source included`;
  }
  return `is not an allowed rule: only one of the machine default directories (${directories}) or exactly one of ${REPO_DOC_EXTENSION_RULES.join(", ")}`;
}

export class ConfigSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigSecurityError";
  }
}

export interface ResolveScopeInput {
  repoRoot: string;
  /**
   * `repoRoot` verified by `verifyRepositoryRoot()`: its real path becomes the scope's repository root
   * and its write authority. Must be the verification of `repoRoot` itself (its path equals `repoRoot`).
   */
  verifiedRoot?: VerifiedRoot;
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
  if (input.verifiedRoot && input.verifiedRoot.path !== repoRoot) {
    throw new ConfigSecurityError("The verified repository root is not the repository root being resolved.");
  }

  if (!project.client_id || !CLIENT_ID.test(project.client_id) || project.client_id.endsWith(".")) {
    throw new ConfigSecurityError("Invalid or missing client_id in .coop/project.yml");
  }
  if (WINDOWS_DEVICE_NAME.test(project.client_id)) {
    throw new ConfigSecurityError(`client_id "${project.client_id}" is a Windows device name; choose another client_id.`);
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
        `repositories[${i}].path ${shownValue(repo.path)} must be inside the repository that holds .coop/.`,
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

  // Explicit non-production designations are kept too: a call naming one of them alongside a
  // production target is ambiguous, whatever the non-production one is called.
  const nonproductionTargets = Array.from(
    new Set(
      Object.entries(project.fabric?.environments ?? {})
        .filter(([, env]) => env.tier === "nonprod")
        .flatMap(([key, env]) => [key, env.workspace]),
    ),
  );

  const productionTargets = Array.from(
    new Set([
      ...(input.machineGuardrails?.productionTargets ?? []),
      ...(project.guardrails?.production_targets ?? []),
      ...fabricProdTargets,
    ]),
  );

  const baseDocPaths = input.machineGuardrails?.committableDocPaths ?? DEFAULT_COMMITTABLE_DOC_PATHS;
  for (const rule of project.guardrails?.committable_doc_paths ?? []) {
    const problem = committableRuleProblem(rule, baseDocPaths);
    if (problem) {
      // The rule is the repo's text: quoted and escaped, and cut to 80 characters, so a huge rule or
      // one holding control characters cannot fill or garble the message a client shows.
      throw new ConfigSecurityError(
        `guardrails.committable_doc_paths ${shownValue(rule)} ${problem}; a repo pack may never make source or .coop/ committable.`,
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
    ...(nonproductionTargets.length > 0 ? { nonproductionTargets } : {}),
  };

  return {
    clientId: project.client_id,
    paths,
    repositories,
    allowedWriteRoots,
    ...(input.verifiedRoot ? { writeAuthority: { ...input.verifiedRoot } } : {}),
    guardrails,
    userProfile: input.userProfile ?? null,
    ...(project.fabric?.tenant_id ? { fabricTenantId: project.fabric.tenant_id } : {}),
    ...(project.charter?.add?.length ? { charterAdditions: [...project.charter.add] } : {}),
    ...(project.models ? { models: project.models } : {}),
    ...(project.source_systems ? { sourceSystems: [...project.source_systems] } : {}),
  };
}
