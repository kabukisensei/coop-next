export type AgentRole = "planner" | "coder" | "explorer" | "reflector";

/**
 * Coop Next enforces ChatGPT Business subscription OAuth (`openai-codex`) exclusively
 * so Cooptimize's no-training-on-client-data terms attach to every model call.
 */
export type ProviderId = "openai-codex";

export interface ModelCandidate {
  provider: string;
  modelId: string;
  available: boolean;
  reason?: string;
}

export interface RouterConfig {
  /** Explicit user override saved in coop-model.json (must still be openai-codex). */
  explicitOverride?: { provider: ProviderId; modelId: string };
  /** Optional faster/lighter openai-codex model ID for explorer & reflector roles. */
  lightRoleModelId?: string;
}

export interface RouteSelection {
  role: AgentRole;
  provider: ProviderId;
  modelId: string;
  reason: string;
}

export class BusinessAuthRequiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BusinessAuthRequiredError";
  }
}

const CODEX_MODEL_RANK = ["sol", "5.4", "5.3-codex", "5.2", "5.1-codex"];

function rankCodexModel(modelId: string): number {
  const lower = modelId.toLowerCase();
  const idx = CODEX_MODEL_RANK.findIndex((prefix) => lower.includes(prefix));
  return idx === -1 ? 99 : idx;
}

/**
 * Selects a model strictly from the authenticated ChatGPT Business (`openai-codex`)
 * subscription. Any non-`openai-codex` candidate is ignored (fail-closed for data compliance).
 */
export function selectModelForRole(
  role: AgentRole,
  candidates: ModelCandidate[],
  config: RouterConfig = {},
): RouteSelection {
  const businessCandidates = candidates
    .filter((c) => c.provider === "openai-codex" && c.available)
    .sort((a, b) => rankCodexModel(a.modelId) - rankCodexModel(b.modelId));

  if (businessCandidates.length === 0) {
    throw new BusinessAuthRequiredError(
      'No active ChatGPT Business ("openai-codex") login found. Run `/login openai-codex` with your Cooptimize business account.',
    );
  }

  const isLightRole = role === "explorer" || role === "reflector";

  if (isLightRole && config.lightRoleModelId) {
    const lightMatch = businessCandidates.find((c) => c.modelId === config.lightRoleModelId);
    if (lightMatch) {
      return {
        role,
        provider: "openai-codex",
        modelId: lightMatch.modelId,
        reason: `Configured light-role model under ChatGPT Business subscription (${role}).`,
      };
    }
  }

  if (!isLightRole && config.explicitOverride) {
    const match = businessCandidates.find(
      (c) => c.modelId === config.explicitOverride!.modelId,
    );
    if (match) {
      return {
        role,
        provider: "openai-codex",
        modelId: match.modelId,
        reason: "Explicit user selection from coop-model.json (ChatGPT Business).",
      };
    }
  }

  const winner = businessCandidates[0]!;
  return {
    role,
    provider: "openai-codex",
    modelId: winner.modelId,
    reason: `Highest-ranked available ChatGPT Business (openai-codex) model for ${role}.`,
  };
}

/** Diagnostic report for the /router command. */
export function formatRouterDiagnostics(
  candidates: ModelCandidate[],
  config: RouterConfig = {},
): string {
  const roles: AgentRole[] = ["planner", "coder", "explorer", "reflector"];
  const lines: string[] = [
    "Coop Model Router Diagnostics (ChatGPT Business / openai-codex only):",
  ];
  for (const role of roles) {
    try {
      const sel = selectModelForRole(role, candidates, config);
      lines.push(`- ${role}: ${sel.provider}/${sel.modelId} (${sel.reason})`);
    } catch (err) {
      lines.push(`- ${role}: unavailable (${err instanceof Error ? err.message : String(err)})`);
    }
  }
  lines.push("OpenAI Codex Candidates:");
  for (const c of candidates.filter((x) => x.provider === "openai-codex")) {
    lines.push(
      `  * ${c.provider}/${c.modelId}: ${c.available ? "available" : c.reason ?? "unavailable"}`,
    );
  }
  return lines.join("\n");
}
