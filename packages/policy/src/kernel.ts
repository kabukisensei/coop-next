import { appendAuditEntry } from "./audit.ts";
import {
  classifyShellCommand,
  isCommittableDocPath,
  isGitCommitCommand,
  isPbiReloadCommand,
  isSecretFile,
  matchesProductionTarget,
  requiresLineageTarget,
} from "./classifiers.ts";
import { CoopToolRegistry, maxCapability } from "./registry.ts";
import type {
  CapabilityClass,
  PolicyDecision,
  PolicyEvaluationContext,
  ProdPermit,
} from "./types.ts";

export class PolicyKernel {
  private readonly registry: CoopToolRegistry;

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
      if (!contract) {
        return await this.finalize(toolName, ctx, {
          action: "deny",
          effectiveCapability: "destructive",
          replay: "unsafe",
          reason: `Unregistered tool "${toolName}" denied (fail-closed).`,
        });
      }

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
          action: "require_approval",
          effectiveCapability: maxCapability(contract.capability, "write_local"),
          replay: contract.replay,
          targets: pathNames,
          reason: `Secret file access requires explicit approval: ${secret === pathArg ? pathArg : `${pathArg} -> ${secret}`}`,
        });
      }

      // 2. Run tool-specific classifier (or default shell classifier for bash)
      let effectiveCapability: CapabilityClass = contract.capability;
      let reason = `Tool "${toolName}" evaluated under capability "${contract.capability}".`;
      let targets: string[] | undefined = pathArg ? pathNames : undefined;
      let environment: "nonprod" | "production" | undefined;

      if (contract.classifyArgs) {
        const res = contract.classifyArgs(args, ctx.scope);
        effectiveCapability = maxCapability(effectiveCapability, res.effectiveCapability);
        reason = res.reason;
        // The real files behind the arguments (ctx.pathAliases) are shown beside the classifier's spelling.
        if (res.targetPaths) targets = [...res.targetPaths, ...(ctx.pathAliases ?? []).filter((a) => !res.targetPaths!.includes(a))];
        if (res.environment) environment = res.environment;
        if (res.action === "deny") {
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
        const targetLabel =
          matchesProductionTarget(JSON.stringify(args), ctx.scope) ?? "production";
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
  ): Promise<PolicyDecision> {
    await appendAuditEntry(ctx.scope.paths.auditLogPath, {
      ts: new Date().toISOString(),
      sessionId: ctx.sessionId,
      turnId: ctx.turnId,
      tool: toolName,
      capability: decision.effectiveCapability,
      replay: decision.replay,
      decision: decision.action,
      reason: decision.reason,
      ...(ctx.workflow.approvedPlanId ? { planId: ctx.workflow.approvedPlanId } : {}),
      ...(decision.environment ? { environment: decision.environment } : {}),
      ...(decision.targets ? { targets: decision.targets } : {}),
    });
    return decision;
  }
}
