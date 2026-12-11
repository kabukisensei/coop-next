import type { ResolvedScope } from "@coop/config";

export type CapabilityClass =
  | "read"
  | "write_staged"
  | "apply_change_set"
  | "write_local"
  | "write_external"
  | "destructive"
  | "prod_mutation";

export type ReplayPolicy = "safe" | "unsafe";

export type PolicyAction = "allow" | "require_approval" | "require_prod_permit" | "deny";

export interface ClassificationResult {
  effectiveCapability: CapabilityClass;
  action?: PolicyAction;
  targetPaths?: string[];
  environment?: "nonprod" | "production";
  /**
   * The argument values that name where the call goes, as the tool passes them on. For a production
   * mutation the kernel takes the permit's destination from these alone (not from the other
   * arguments) and refuses the call when they name more than one production destination.
   */
  destinations?: string[];
  reason: string;
}

export interface CoopToolContract<TArgs = Record<string, unknown>> {
  name: string;
  capability: CapabilityClass;
  replay: ReplayPolicy;
  /** Optional deterministic classifier to inspect args (e.g., SQL, bash, MCP). */
  classifyArgs?: (args: TArgs, scope: ResolvedScope) => ClassificationResult;
  /** Whether edits through this tool require a lineage_impact check on SQL/TMDL/DAX targets. */
  requiresLineageCheck?: boolean;
  /** Who may call the tool; default from `allowedCallers()` (only plain reads are callable by tools). */
  callers?: readonly ToolCaller[];
  /**
   * Arguments (besides `path` / `file_path`) that name a file or directory the tool opens, relative to
   * the working directory or absolute. A grant binds each one's full real path, and the person is shown it.
   */
  pathArgs?: readonly string[];
}

/** `model`: the model's own tool calls. `tools`: nested calls a running tool makes (e.g. code mode). */
export type ToolCaller = "model" | "tools";

export interface ProdPermit {
  target: string;
  issuedAtMs: number;
  expiresAtMs: number;
  confirmedAtDesk: boolean;
}

export interface WorkflowState {
  phase: "discover" | "plan" | "awaiting_approval" | "execute" | "verify" | "handoff";
  approvedPlanId?: string;
  editModeEnabled?: boolean;
  /** Normalized object/file keys verified by lineage_impact in the current turn. */
  lineageCheckedTargets: string[];
  /** Time-limited, at-desk production permits. */
  activeProdPermits: ProdPermit[];
  /** Whether the client is an interactive at-desk session (false for headless/phone/CI). */
  isAtDeskSession: boolean;
}

export interface PolicyEvaluationContext {
  sessionId: string;
  turnId: string;
  scope: ResolvedScope;
  workflow: WorkflowState;
  /** Set by the host only when the selected implementation runs in its staging overlay. */
  executionEnv?: "staging";
  /**
   * Other names of the path argument that the secret-file and lineage checks must judge too, e.g.
   * the real file a symlink points at (`docs/readme.txt -> ../.env`).
   */
  pathAliases?: readonly string[];
  /** Optional callback to check git staged files or Power BI Desktop status. */
  probes?: {
    getStagedFiles?: () => Promise<string[]>;
    getPowerBiDesktopStatus?: () => Promise<{
      verified: boolean;
      headless: boolean;
      hasUnsavedChanges: boolean;
    }>;
  };
}

export interface PolicyDecision {
  action: PolicyAction;
  effectiveCapability: CapabilityClass;
  replay: ReplayPolicy;
  reason: string;
  targets?: string[];
  environment?: "nonprod" | "production";
  requiredPermitPhrase?: string;
}

export interface AuditEntry {
  ts: string;
  sessionId: string;
  turnId: string;
  tool: string;
  capability: CapabilityClass;
  replay: ReplayPolicy;
  /** `approved`: a person's one-shot grant let a `require_approval` call run. */
  decision: PolicyAction | "approved";
  reason: string;
  planId?: string;
  environment?: "nonprod" | "production";
  targets?: string[];
  backupPath?: string;
}

/** Minimal ExecutionEnv surface matching pi-durable's environment boundary. */
export interface ExecutionEnv {
  readFile(filePath: string): Promise<string>;
  writeFile(filePath: string, content: string): Promise<void>;
  exec(
    command: string,
    options?: { cwd?: string; env?: Record<string, string | undefined> },
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
}
