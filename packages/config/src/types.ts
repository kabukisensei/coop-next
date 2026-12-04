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

export interface ResolvedScope {
  clientId: string;
  paths: ThreePlacesPaths;
  repositories: RepoEntry[];
  allowedWriteRoots: string[];
  guardrails: GuardrailConfig;
  userProfile: UserProfile | null;
  fabricTenantId?: string;
}
