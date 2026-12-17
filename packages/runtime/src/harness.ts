import type { ResolvedScope, SkillEntry, VerifiedRoot } from "@coop/config";
import {
  CoopToolRegistry,
  GuardedEnv,
  PolicyKernel,
  type ExecutionEnv,
  type PolicyDecision,
  type ProdPermit,
  type WorkflowState,
} from "@coop/policy";
import {
  registerAllCoopCliTools,
  type AskQuestion,
  type AskResult,
  type RegisteredCoopTool,
  type UserDecisionRequest,
  type UserDecisionResponse,
} from "@coop/tools-coop";
import {
  selectModelForRole,
  type AgentRole,
  type ModelCandidate,
  type RouterConfig,
  type RouteSelection,
} from "./model-router.ts";
import {
  openCoopHarness,
  type CoopHarness,
  type OpenCoopHarnessOptions,
} from "./durable-adapter.ts";
import { buildSystemPrompt } from "./prompt-builder.ts";
import {
  queueProposedLearnings,
  readLearningFile,
  type LearningFiles,
  reflectSession,
  type ReflectionResult,
  type ReflectionTurn,
  type ReflectorComplete,
} from "./reflection.ts";

export interface CoopRuntimeOptions {
  sessionId: string;
  scope: ResolvedScope;
  clientAuthority?: VerifiedRoot;
  repoKey?: string;
  rawEnv: ExecutionEnv;
  cwd: string;
  modelCandidates: ModelCandidate[];
  routerConfig?: RouterConfig;
  resolvedSkills?: SkillEntry[];
  isAtDeskSession?: boolean;
  requestUserDecision?: (req: UserDecisionRequest) => Promise<UserDecisionResponse>;
  /** Asks a person a charter question (`ask_user` with a `kind`); absent: `ask_user` answers unavailable. */
  askPerson?: (question: AskQuestion) => Promise<AskResult>;
  probes?: {
    getStagedFiles?: () => Promise<string[]>;
    getPowerBiDesktopStatus?: () => Promise<{
      verified: boolean;
      headless: boolean;
      hasUnsavedChanges: boolean;
    }>;
  };
}

export interface ToolInvocationOutcome {
  decision: PolicyDecision;
  executed: boolean;
  result?: unknown;
}

/**
 * Core Coop Next session runtime isolating pi-durable / pi-ai integration behind
 * a single testable boundary. Every tool invocation passes through PolicyKernel
 * and executes inside GuardedEnv.
 */
export class CoopSessionRuntime {
  readonly sessionId: string;
  readonly scope: ResolvedScope;
  readonly cwd: string;
  readonly registry: CoopToolRegistry;
  readonly kernel: PolicyKernel;
  readonly guardedEnv: GuardedEnv;
  readonly learningFiles: LearningFiles;
  readonly handlers: Map<string, RegisteredCoopTool<any, any>>;

  private readonly modelCandidates: ModelCandidate[];
  private readonly routerConfig: RouterConfig;
  private readonly resolvedSkills: SkillEntry[];
  private readonly requestUserDecision:
    | ((req: UserDecisionRequest) => Promise<UserDecisionResponse>)
    | undefined;
  private readonly askPerson: ((question: AskQuestion) => Promise<AskResult>) | undefined;
  private readonly probes: CoopRuntimeOptions["probes"] | undefined;
  private workflow: WorkflowState;

  constructor(opts: CoopRuntimeOptions) {
    this.sessionId = opts.sessionId;
    this.scope = opts.scope;
    this.learningFiles = {
      ...opts.scope.paths,
      sessionId: opts.sessionId,
      ...(opts.repoKey !== undefined ? { repoKey: opts.repoKey } : {}),
      ...(opts.scope.writeAuthority ? { repoAuthority: opts.scope.writeAuthority } : {}),
      ...(opts.clientAuthority ? { clientAuthority: opts.clientAuthority } : {}),
    };
    this.cwd = opts.cwd;
    this.modelCandidates = opts.modelCandidates;
    this.routerConfig = opts.routerConfig ?? {};
    this.resolvedSkills = opts.resolvedSkills ?? [];
    this.requestUserDecision = opts.requestUserDecision;
    this.askPerson = opts.askPerson;
    this.probes = opts.probes;

    this.registry = new CoopToolRegistry();
    this.handlers = registerAllCoopCliTools(this.registry);
    this.kernel = new PolicyKernel(this.registry);
    this.guardedEnv = new GuardedEnv(opts.rawEnv, opts.scope);

    this.workflow = {
      phase: "discover",
      lineageCheckedTargets: [],
      activeProdPermits: [],
      isAtDeskSession: opts.isAtDeskSession ?? true,
    };
  }

  /** Registers an additional tool (e.g., native CodingTools or bridged Microsoft MCP tools). */
  registerTool<TArgs = Record<string, unknown>, TResult = unknown>(
    tool: RegisteredCoopTool<TArgs, TResult>,
  ): void {
    this.registry.register(tool.contract);
    this.handlers.set(tool.contract.name, tool);
  }

  getWorkflowState(): WorkflowState {
    return { ...this.workflow };
  }

  approvePlan(planId: string): void {
    this.workflow = {
      ...this.workflow,
      phase: "execute",
      approvedPlanId: planId,
    };
  }

  grantProdPermit(target: string, ttlMs = 15 * 60 * 1000, nowMs = Date.now()): ProdPermit {
    if (!this.workflow.isAtDeskSession) {
      throw new Error("Cannot grant production permit in a non-at-desk/headless session.");
    }
    const permit: ProdPermit = {
      target,
      issuedAtMs: nowMs,
      expiresAtMs: nowMs + ttlMs,
      confirmedAtDesk: true,
    };
    this.workflow = {
      ...this.workflow,
      activeProdPermits: [...this.workflow.activeProdPermits, permit],
    };
    return permit;
  }

  routeModel(role: AgentRole): RouteSelection {
    return selectModelForRole(role, this.modelCandidates, this.routerConfig);
  }

  async assembleSystemPrompt(activeFiles: string[] = []): Promise<string> {
    return buildSystemPrompt({
      scope: this.scope,
      activeFiles,
      resolvedSkills: this.resolvedSkills,
    });
  }

  /**
   * PolicyKernel-gated tool execution entrypoint wired to pi-durable's tool hook.
   * Returns decision without executing if denied or paused for approval/permit.
   */
  async invokeTool(
    turnId: string,
    toolName: string,
    args: Record<string, unknown>,
    approvedByHuman = false,
  ): Promise<ToolInvocationOutcome> {
    const decision = await this.kernel.evaluate(toolName, args, {
      sessionId: this.sessionId,
      turnId,
      scope: this.scope,
      workflow: this.workflow,
      ...(this.probes ? { probes: this.probes } : {}),
    });

    // A person's ordinary approval answers only a fresh `require_approval`. If the fresh decision is
    // stricter (a production authorization expired since the approval was asked, or a deny), it stands.
    const canRun =
      decision.action === "allow" || (approvedByHuman && decision.action === "require_approval");

    if (!canRun) {
      return { decision, executed: false };
    }

    const handler = this.handlers.get(toolName);
    if (!handler) {
      throw new Error(`No executable handler registered for tool "${toolName}".`);
    }

    const result = await handler.execute(args, {
      scope: this.scope,
      env: this.guardedEnv,
      cwd: this.cwd,
      onLineageVerified: (target) => {
        if (!this.workflow.lineageCheckedTargets.includes(target)) {
          this.workflow = {
            ...this.workflow,
            lineageCheckedTargets: [...this.workflow.lineageCheckedTargets, target],
          };
        }
      },
      ...(this.requestUserDecision ? { requestUserDecision: this.requestUserDecision } : {}),
      ...(this.askPerson ? { askPerson: this.askPerson } : {}),
    });

    return { decision, executed: true, result };
  }

  /**
   * Opens a real pi-durable Harness (via the durable adapter) that shares this runtime's
   * workflow state and tool handlers: `approvePlan()` / `grantProdPermit()` on this runtime
   * govern the durable policy hook, and `lineage_impact` results recorded there show up here.
   */
  async openDurableHarness(
    opts: Omit<
      OpenCoopHarnessOptions,
      "sessionId" | "scope" | "cwd" | "workflow" | "coopTools" | "probes" | "requestUserDecision" | "askPerson"
    > & { cwd?: string },
  ): Promise<CoopHarness> {
    return openCoopHarness({
      ...opts,
      sessionId: this.sessionId,
      scope: this.scope,
      cwd: opts.cwd ?? this.cwd,
      coopTools: [...this.handlers.values()],
      workflow: {
        get: () => this.getWorkflowState(),
        recordLineage: (target) => {
          if (!this.workflow.lineageCheckedTargets.includes(target)) {
            this.workflow = {
              ...this.workflow,
              lineageCheckedTargets: [...this.workflow.lineageCheckedTargets, target],
            };
          }
        },
      },
      ...(this.probes ? { probes: this.probes } : {}),
      ...(this.requestUserDecision ? { requestUserDecision: this.requestUserDecision } : {}),
      ...(this.askPerson ? { askPerson: this.askPerson } : {}),
    });
  }

  /**
   * Post-session reflection: the reflector model (when `complete` is given) proposes changes to the
   * client's modeling rules and memory, checked and queued in proposed-learnings.jsonl for a person to
   * approve; without a model, the cue-word heuristic queues candidates. Writes no rules file.
   */
  async runPostSessionReflection(turns: ReflectionTurn[], options: { complete?: ReflectorComplete; signal?: AbortSignal } = {}): Promise<ReflectionResult> {
    options.signal?.throwIfAborted();
    const result = await reflectSession({
      sessionId: this.sessionId,
      ...(this.learningFiles.repoKey !== undefined ? { repoKey: this.learningFiles.repoKey } : {}),
      turns,
      rules: (await readLearningFile(this.learningFiles, ".coop/modeling-rules.md")) ?? "",
      memory: (await readLearningFile(this.learningFiles, "memory.md")) ?? "",
      complete: options.complete,
    });
    options.signal?.throwIfAborted();
    await queueProposedLearnings(this.scope.paths.proposedLearningsPath, result.learnings, this.learningFiles);
    return result;
  }
}
