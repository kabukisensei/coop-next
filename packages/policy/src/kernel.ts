import { appendAuditEntry } from "./audit.ts";
import {
  classifyShellCommand,
  isCommittableDocPath,
  isGitCommitCommand,
  isPbiReloadCommand,
  isSecretFile,
  matchesProductionTarget,
  productionDestinationsIn,
  requiresLineageTarget,
} from "./classifiers.ts";
import { CoopToolRegistry, maxCapability } from "./registry.ts";
import type {
  CapabilityClass,
  PolicyDecision,
  PolicyEvaluationContext,
  ProdPermit,
} from "./types.ts";

export interface ChangeSetGrant {
  readonly hash: string;
}

export const APPLY_CHANGE_SET = "apply_change_set";

export class PolicyKernel {
  private readonly registry: CoopToolRegistry;

  private readonly changeSetGrants = new WeakMap<ChangeSetGrant, string>();

  constructor(registry: CoopToolRegistry) {
    this.registry = registry;
  }

  hasValidProdPermit(permits: ProdPermit[], target: string, nowMs = Date.now()): boolean {
    return permits.some(
      (p) =>
        p.confirmedAtDesk &&
        p.expiresAtMs > nowMs &&
        (p.target.toLowerCase() === target.toLowerCase() || p.target === "*"),
    );
  }

  /** Host-only authorization. Each grant can be spent once on its exact hash. */
  grantChangeSet(hash: string): ChangeSetGrant {
    const grant = Object.freeze({ hash });
    this.changeSetGrants.set(grant, hash);
    return grant;
  }

  reviewChangeSet(hash: string, paths: readonly string[], scope: PolicyEvaluationContext["scope"]): PolicyDecision {
    const decision = { effectiveCapability: APPLY_CHANGE_SET, replay: "unsafe" } as const;
    if (paths.some((target) => matchesProductionTarget(target, scope))) {
      return {
        ...decision, action: "require_prod_permit", environment: "production",
        reason: "A change set targeting production cannot be applied.",
      };
    }
    if (!/^[a-f0-9]{64}$/.test(hash) || paths.length === 0 || paths.some((target) => isSecretFile(target))) {
      return { ...decision, action: "deny", reason: "Invalid or protected change set." };
    }
    return { ...decision, action: "require_approval", reason: "Applying this exact change set requires approval." };
  }

  async evaluateChangeSet(
    hash: string,
    paths: readonly string[],
    ctx: PolicyEvaluationContext,
    grant?: ChangeSetGrant,
  ): Promise<PolicyDecision> {
    const decision = this.reviewChangeSet(hash, paths, ctx.scope);
    const grantedHash = grant && this.changeSetGrants.get(grant);
    if (grant) this.changeSetGrants.delete(grant);
    if (decision.action !== "require_approval" || grantedHash !== hash) {
      return this.finalize(APPLY_CHANGE_SET, ctx, decision);
    }
    return this.finalize(APPLY_CHANGE_SET, { ...ctx, workflow: { ...ctx.workflow, approvedPlanId: hash } }, {
      ...decision, action: "allow", reason: "Approved change set (one-shot grant).",
    }, true);
  }

  /**
   * Evaluates a tool invocation before execution.
   * Fails closed on any unknown tool or unexpected exception.
   */
  async evaluate(
    toolName: string,
    args: Record<string, unknown>,
    ctx: PolicyEvaluationContext,
    nowMs = Date.now(),
  ): Promise<PolicyDecision> {
    try {
      const contract = this.registry.get(toolName);
      if (!contract || toolName === APPLY_CHANGE_SET || contract.capability === APPLY_CHANGE_SET) {
        return await this.finalize(toolName, ctx, {
          action: "deny",
          effectiveCapability: "destructive",
          replay: "unsafe",
          reason: `Unregistered tool "${toolName}" denied (fail-closed).`,
        });
      }

      const capability = contract.capability === "write_staged" && ctx.executionEnv !== "staging"
        ? "write_local"
        : contract.capability;

      // 1. Secret file check on any file-path argument
      const pathArg =
        typeof args.path === "string"
          ? args.path
          : typeof args.file_path === "string"
            ? args.file_path
            : undefined;
      // The path as given and every alias (its symlink target) are judged alike.
      const pathNames = pathArg ? [pathArg, ...(ctx.pathAliases ?? []).filter((a) => a !== pathArg)] : [];
      const secret = pathNames.find((n) => isSecretFile(n));
      if (pathArg && secret) {
        return await this.finalize(toolName, ctx, {
          action: capability === "write_staged" ? "deny" : "require_approval",
          effectiveCapability: maxCapability(capability, "write_local"),
          replay: contract.replay,
          targets: pathNames,
          reason: `Secret file access requires explicit approval: ${secret === pathArg ? pathArg : `${pathArg} -> ${secret}`}`,
        });
      }

      // 2. Run tool-specific classifier (or default shell classifier for bash)
      let effectiveCapability: CapabilityClass = capability;
      let reason = `Tool "${toolName}" evaluated under capability "${capability}".`;
      let targets: string[] | undefined = pathArg ? pathNames : undefined;
      let environment: "nonprod" | "production" | undefined;
      let destinations: string[] | undefined;

      if (contract.classifyArgs) {
        const res = contract.classifyArgs(args, ctx.scope);
        // An argument classifier can escalate risk, but only the tool registration can identify an overlay.
        const classified = res.effectiveCapability === "write_staged" ? "write_local" : res.effectiveCapability;
        effectiveCapability = maxCapability(effectiveCapability, classified);
        reason = res.reason;
        // The real files behind the arguments (ctx.pathAliases) are shown beside the classifier's spelling.
        if (res.targetPaths) targets = [...res.targetPaths, ...(ctx.pathAliases ?? []).filter((a) => !res.targetPaths!.includes(a))];
        if (res.environment) environment = res.environment;
        if (res.destinations) destinations = res.destinations;
        if (res.action === "deny" || effectiveCapability === APPLY_CHANGE_SET) {
          return await this.finalize(toolName, ctx, {
            action: "deny",
            effectiveCapability,
            replay: contract.replay,
            reason,
            ...(targets ? { targets } : {}),
            ...(environment ? { environment } : {}),
          });
        }
      } else if (toolName === "bash" && typeof args.command === "string") {
        const res = classifyShellCommand(args.command, ctx.scope);
        effectiveCapability = maxCapability(effectiveCapability, res.effectiveCapability);
        reason = res.reason;
        if (res.environment) environment = res.environment;
        if (res.action === "deny") {
          return await this.finalize(toolName, ctx, {
            action: "deny",
            effectiveCapability,
            replay: contract.replay,
            reason,
            ...(environment ? { environment } : {}),
          });
        }

        // Special probe: git commit staged-file allowlist (a read cannot commit)
        if (effectiveCapability !== "read" && isGitCommitCommand(args.command)) {
          const staged = ctx.probes?.getStagedFiles ? await ctx.probes.getStagedFiles() : null;
          if (!staged || staged.length === 0) {
            return await this.finalize(toolName, ctx, {
              action: "deny",
              effectiveCapability,
              replay: "unsafe",
              ...(environment ? { environment } : {}),
              reason: "Unable to verify git staged files before commit (fail-closed).",
            });
          }
          const blocked = staged.filter((f) => !isCommittableDocPath(f, ctx.scope));
          if (blocked.length > 0) {
            return await this.finalize(toolName, ctx, {
              action: "deny",
              effectiveCapability,
              replay: "unsafe",
              ...(environment ? { environment } : {}),
              targets: blocked,
              reason: `Never commit source rule blocked staged files: ${blocked.join(", ")}`,
            });
          }
          // Only a plain local commit gets the docs-only approval; anything stronger goes on to steps 6-7.
          if (effectiveCapability === "write_local" && environment !== "production") {
            return await this.finalize(toolName, ctx, {
              action: "require_approval",
              effectiveCapability: "write_local",
              replay: "unsafe",
              targets: staged,
              reason: `Docs-only git commit requires explicit approval: ${args.command}`,
            });
          }
        }

        // Special probe: Power BI Desktop reload/preview unsaved changes check
        if (isPbiReloadCommand(args.command)) {
          const status = ctx.probes?.getPowerBiDesktopStatus
            ? await ctx.probes.getPowerBiDesktopStatus()
            : null;
          if (!status || !status.verified || status.headless) {
            return await this.finalize(toolName, ctx, {
              action: "deny",
              effectiveCapability,
              replay: "unsafe",
              ...(environment ? { environment } : {}),
              reason: "Power BI Desktop reload blocked: instance is headless or unverified.",
            });
          }
          // Like the docs-only commit above: a production / external / destructive classification is never
          // relaxed to the ordinary unsaved-changes confirmation; it goes on to steps 6-7.
          if (
            status.hasUnsavedChanges &&
            effectiveCapability === "write_local" &&
            environment !== "production"
          ) {
            return await this.finalize(toolName, ctx, {
              action: "require_approval",
              effectiveCapability: "write_local",
              replay: "unsafe",
              reason: "Power BI Desktop has unsaved changes; explicit confirmation required.",
            });
          }
        }
      }

      // 3. Reads always run without prompting (even in production), but are audited
      if (effectiveCapability === "read") {
        return await this.finalize(toolName, ctx, {
          action: "allow",
          effectiveCapability: "read",
          replay: contract.replay,
          reason,
          ...(targets ? { targets } : {}),
          ...(environment ? { environment } : {}),
        });
      }

      // 4. Plan-before-edit gate for local writes
      if (
        effectiveCapability === "write_local" &&
        !ctx.workflow.approvedPlanId &&
        !ctx.workflow.editModeEnabled
      ) {
        return await this.finalize(toolName, ctx, {
          action: "deny",
          effectiveCapability,
          replay: contract.replay,
          reason: "Plan-before-edit rule: present a PLAN and obtain approval before writing.",
          ...(targets ? { targets } : {}),
        });
      }

      // 5. Mandatory lineage pre-plan gate on SQL/TMDL/DAX targets
      if (
        ctx.scope.guardrails.requireLineageBeforePlan &&
        (contract.requiresLineageCheck || effectiveCapability === "write_local") &&
        targets?.some((t) => requiresLineageTarget(t))
      ) {
        const checked = new Set(ctx.workflow.lineageCheckedTargets.map((t) => t.toLowerCase()));
        const missing = targets.filter(
          (t) => requiresLineageTarget(t) && !checked.has(t.toLowerCase()),
        );
        if (missing.length > 0) {
          return await this.finalize(toolName, ctx, {
            action: "deny",
            effectiveCapability,
            replay: contract.replay,
            targets: missing,
            reason: `Lineage gate: run coop-data-doc lineage_impact before editing ${missing.join(", ")}.`,
          });
        }
      }

      // 6. Production mutations require at-desk session + time-limited typed permit
      if (effectiveCapability === "prod_mutation" || environment === "production") {
        if (!ctx.workflow.isAtDeskSession) {
          return await this.finalize(toolName, ctx, {
            action: "deny",
            effectiveCapability: "prod_mutation",
            replay: contract.replay,
            environment: "production",
            reason: "Production mutations are never allowed headless or remotely (at-desk only).",
          });
        }
        // The permit names one destination: the one the classifier read from the destination
        // arguments, or else the one the whole call names. A call that names two is refused, so
        // unrelated text can never pick another destination's permit.
        const named = productionDestinationsIn(destinations ?? [JSON.stringify(args)], ctx.scope);
        if (named.length > 1) {
          return await this.finalize(toolName, ctx, {
            action: "deny",
            effectiveCapability: "prod_mutation",
            replay: contract.replay,
            environment: "production",
            reason: `The call names more than one production destination (${named.join(", ")}); name one destination.`,
            ...(targets ? { targets } : {}),
          });
        }
        const targetLabel = named[0] ?? "production";
        if (!this.hasValidProdPermit(ctx.workflow.activeProdPermits, targetLabel, nowMs)) {
          return await this.finalize(toolName, ctx, {
            action: "require_prod_permit",
            effectiveCapability: "prod_mutation",
            replay: contract.replay,
            environment: "production",
            requiredPermitPhrase: `PERMIT PROD ${targetLabel}`,
            reason: `Production mutation requires time-limited typed permit for "${targetLabel}".`,
            ...(targets ? { targets } : {}),
          });
        }
        return await this.finalize(toolName, ctx, {
          action: "require_approval",
          effectiveCapability: "prod_mutation",
          replay: contract.replay,
          environment: "production",
          reason: `Valid permit found for "${targetLabel}"; per-write at-desk confirmation required.`,
          ...(targets ? { targets } : {}),
        });
      }

      // 7. Destructive & external writes always ask
      if (effectiveCapability === "destructive" || effectiveCapability === "write_external") {
        return await this.finalize(toolName, ctx, {
          action: "require_approval",
          effectiveCapability,
          replay: contract.replay,
          reason,
          ...(targets ? { targets } : {}),
          ...(environment ? { environment } : {}),
        });
      }

      if (effectiveCapability === "write_staged") {
        return await this.finalize(toolName, ctx, {
          action: "allow",
          effectiveCapability,
          replay: contract.replay,
          reason: "Write is confined to the staging overlay.",
          ...(targets ? { targets } : {}),
        });
      }

      // 8. Approved local write
      return await this.finalize(toolName, ctx, {
        action: "allow",
        effectiveCapability,
        replay: contract.replay,
        reason: "Approved under active PLAN.",
        ...(targets ? { targets } : {}),
      });
    } catch (err) {
      return await this.finalize(toolName, ctx, {
        action: "deny",
        effectiveCapability: "destructive",
        replay: "unsafe",
        reason: `PolicyKernel exception (fail-closed): ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  private async finalize(
    toolName: string,
    ctx: PolicyEvaluationContext,
    decision: PolicyDecision,
    approved = false,
  ): Promise<PolicyDecision> {
    await appendAuditEntry(ctx.scope.paths.auditLogPath, {
      ts: new Date().toISOString(),
      sessionId: ctx.sessionId,
      turnId: ctx.turnId,
      tool: toolName,
      capability: decision.effectiveCapability,
      replay: decision.replay,
      decision: approved ? "approved" : decision.action,
      reason: decision.reason,
      ...(ctx.workflow.approvedPlanId ? { planId: ctx.workflow.approvedPlanId } : {}),
      ...(decision.environment ? { environment: decision.environment } : {}),
      ...(decision.targets ? { targets: decision.targets } : {}),
    });
    return decision;
  }
}
