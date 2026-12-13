import type { ModelsSettings } from "./models-config.ts";

export type CommunicationPreset = "concise" | "balanced" | "teaching" | "custom";

export interface UserProfile {
  name?: string;
  communication_preset?: CommunicationPreset;
  custom_instructions?: string;
}

export interface RepoEntry {
  name: string;
  path: string;
  role: "tsql" | "tmdl" | "docs" | "python" | "other";
}

export interface FabricEnvironment {
  workspace: string;
  tier: "nonprod" | "production";
}

export interface GuardrailConfig {
  /** Allowed path globs/prefixes that the agent may commit (after approval). */
  committableDocPaths: string[];
  /** Always true; repo configs cannot disable this. */
  requireOutOfRepoBackup: true;
  /** Always true; repo configs cannot disable this. */
  blockSourceCommits: true;
  /** Require a fresh coop-data-doc lineage_impact call before SQL/TMDL/DAX PLAN approval. */
  requireLineageBeforePlan: boolean;
  /** Explicit production workspace/database identifiers. */
  productionTargets: string[];
  /**
   * Environment keys and workspaces the pack explicitly marks `tier: nonprod`. Used only to spot a
   * call naming one of these together with a production target (refused as ambiguous); never as
   * evidence that some other, undeclared destination is non-production.
   */
  nonproductionTargets?: string[];
}

export interface ProjectConfig {
  schema_version: 1;
  client_id: string;
  repositories: RepoEntry[];
  fabric?: {
    tenant_id?: string;
    environments?: Record<string, FabricEnvironment>;
  };
  tools?: {
    tabular_editor_cli?: { executable_path?: string };
    data_doc?: {
      output_dir?: string;
      require_lineage_before_plan?: boolean;
    };
  };
  guardrails?: {
    committable_doc_paths?: string[];
    require_out_of_repo_backup?: boolean;
    block_source_commits?: boolean;
    production_targets?: string[];
  };
  /**
   * Rules the pack adds to the operating charter (`@coop/runtime` charter.ts). Appended after the core
   * rules; they can never remove or override an ask-condition or a safety line.
   */
  charter?: {
    add?: string[];
  };
  /** Model settings a team sets for this client: they may only narrow what a person can pick. */
  models?: ModelsSettings;
  /**
   * The source systems this client's data comes from (`d365_fo`, `d365_dataverse`, ...): which
   * source-system standards articles the agent is given. Absent: the D365 default. `[]` or `none`: none.
   */
  source_systems?: string[];
}

export interface ThreePlacesPaths {
  machineDir: string;
  clientDir: string;
  repoDir: string;
  sqlitePath: string;
  backupsDir: string;
  auditLogPath: string;
  proposedLearningsPath: string;
}

/**
 * A repository root verified once: its real path, and the directory's identity (device and inode as
 * decimal strings) when the file system reports one. Writes compare against this, not a fresh lookup.
 */
export interface VerifiedRoot {
  path: string;
  dev?: string;
  ino?: string;
}

export interface ResolvedScope {
  clientId: string;
  paths: ThreePlacesPaths;
  repositories: RepoEntry[];
  /** The repository root, then every declared repository path: metadata; only the first one is a write root. */
  allowedWriteRoots: string[];
  /**
   * The one directory writes must stay inside, verified when the scope was resolved (`resolveScope`
   * with `verifiedRoot`). Every write checks that this path still reaches the same directory. Unset:
   * the write guard resolves `allowedWriteRoots` on each write (hosts that verify no root).
   */
  writeAuthority?: VerifiedRoot;
  guardrails: GuardrailConfig;
  userProfile: UserProfile | null;
  fabricTenantId?: string;
  /** The pack's `charter.add` rules, as written (the runtime validates them when it renders the charter). */
  charterAdditions?: string[];
  /** The pack's `models:` section, as validated (absent: the pack sets none). */
  models?: ModelsSettings;
  /** The pack's `source_systems`, as written (absent: the pack names none, so the D365 default applies). */
  sourceSystems?: string[];
}
