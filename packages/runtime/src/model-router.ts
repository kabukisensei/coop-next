import { getSupportedThinkingLevels, type Api, type Model, type ModelThinkingLevel } from "@earendil-works/pi-ai";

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

/** The default model: the latest Sol in pi-ai's openai-codex catalog (owner decision). */
export const DEFAULT_CODEX_MODEL_ID = "gpt-6.2-sol";

/**
 * The default policy's order when `DEFAULT_CODEX_MODEL_ID` is absent from the live catalog: these Sol
 * models first, in this order; then any other Sol model, newest version first; then every other model,
 * newest version first (ties by ID). The first available one wins.
 */
export const CODEX_DEFAULT_ORDER: readonly string[] = [DEFAULT_CODEX_MODEL_ID, "gpt-6.1-sol", "gpt-6-sol", "gpt-5.6-sol"];

/** The first version number in a model ID (`gpt-6.2-sol` -> [6, 2]); empty when it has none. */
function modelVersion(modelId: string): number[] {
  const match = /\d+(?:\.\d+)*/.exec(modelId);
  return match ? match[0].split(".").map(Number) : [];
}

function compareVersionsDescending(a: string, b: string): number {
  const va = modelVersion(a);
  const vb = modelVersion(b);
  for (let i = 0; i < Math.max(va.length, vb.length); i++) {
    const diff = (vb[i] ?? -1) - (va[i] ?? -1);
    if (diff !== 0) return diff;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

function isSol(modelId: string): boolean {
  return /(^|[^a-z])sol([^a-z]|$)/i.test(modelId);
}

/** `candidates` in the default policy's order (see `CODEX_DEFAULT_ORDER`). */
function inDefaultOrder(candidates: ModelCandidate[]): ModelCandidate[] {
  const listed = (c: ModelCandidate) => CODEX_DEFAULT_ORDER.indexOf(c.modelId.toLowerCase());
  const tier = (c: ModelCandidate) => (listed(c) !== -1 ? 0 : isSol(c.modelId) ? 1 : 2);
  return [...candidates].sort((a, b) => {
    const ta = tier(a);
    const tb = tier(b);
    if (ta !== tb) return ta - tb;
    if (ta === 0) return listed(a) - listed(b);
    return compareVersionsDescending(a.modelId, b.modelId);
  });
}

/**
 * Model ids in the default policy's order (`CODEX_DEFAULT_ORDER`, then other Sol models, then every
 * other model, newest version first, ties by id): the fallback order when a wanted default is missing.
 */
export function orderByDefaultPolicy(modelIds: readonly string[]): string[] {
  return inDefaultOrder(modelIds.map((modelId) => ({ provider: "openai-codex", modelId, available: true }))).map((c) => c.modelId);
}

/** Why the default policy picked `winner`: the default itself, or which fallback happened. */
function defaultReason(role: AgentRole, winner: ModelCandidate): string {
  if (winner.modelId.toLowerCase() === DEFAULT_CODEX_MODEL_ID) {
    return `Default model ${DEFAULT_CODEX_MODEL_ID} (ChatGPT Business, openai-codex) for ${role}.`;
  }
  const missing = `Default ${DEFAULT_CODEX_MODEL_ID} is not in the openai-codex catalog`;
  if (CODEX_DEFAULT_ORDER.includes(winner.modelId.toLowerCase())) {
    return `${missing}: fell back to ${winner.modelId}, the next available in the default order (${CODEX_DEFAULT_ORDER.join(" > ")}), for ${role}.`;
  }
  if (isSol(winner.modelId)) {
    return `${missing}, nor is any model of the default order (${CODEX_DEFAULT_ORDER.join(" > ")}): fell back to ${winner.modelId}, the newest other Sol model, for ${role}.`;
  }
  return `${missing}, and no Sol model is available: fell back to ${winner.modelId}, the newest available openai-codex model, for ${role}.`;
}

/**
 * Selects a model strictly from the authenticated ChatGPT Business (`openai-codex`)
 * subscription. Any non-`openai-codex` candidate is ignored (fail-closed for data compliance), and an
 * explicit override naming another provider is refused: the default policy applies instead.
 */
export function selectModelForRole(
  role: AgentRole,
  candidates: ModelCandidate[],
  config: RouterConfig = {},
): RouteSelection {
  const businessCandidates = inDefaultOrder(
    candidates.filter((c) => c.provider === "openai-codex" && c.available),
  );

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

  let overrideNote = "";
  if (!isLightRole && config.explicitOverride) {
    const override = config.explicitOverride;
    // The type says openai-codex, but the override comes from a file: check it at run time too.
    if ((override.provider as string) !== "openai-codex") {
      overrideNote = `Override ${String(override.provider)}/${override.modelId} refused: only openai-codex (ChatGPT Business) models may be used. `;
    } else {
      const match = businessCandidates.find((c) => c.modelId === override.modelId);
      if (match) {
        return {
          role,
          provider: "openai-codex",
          modelId: match.modelId,
          reason: "Explicit user selection from coop-model.json (ChatGPT Business).",
        };
      }
      overrideNote = `Override openai-codex/${override.modelId} is not in the openai-codex catalog. `;
    }
  }

  const winner = businessCandidates[0]!;
  return {
    role,
    provider: "openai-codex",
    modelId: winner.modelId,
    reason: overrideNote + defaultReason(role, winner),
  };
}

/** A reasoning (thinking) level as pi-ai names it; `"off"` sends no reasoning option. */
export type ReasoningLevel = ModelThinkingLevel;

/** The default reasoning level of a model call (owner decision). */
export const DEFAULT_REASONING_LEVEL: ReasoningLevel = "medium";

/** pi-ai's levels, lowest first (its `clampThinkingLevel` order). */
const REASONING_LEVELS: readonly ReasoningLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export interface ReasoningChoice {
  level: ReasoningLevel;
  /** Why: the wanted level, or which supported level was taken instead. */
  reason: string;
}

/**
 * The reasoning level for `model`: `wanted` (default `DEFAULT_REASONING_LEVEL`) when the model supports it,
 * judged by its `reasoning` flag and `thinkingLevelMap` as pi-ai does (`getSupportedThinkingLevels`: `null`
 * marks a level unsupported, a missing key uses the provider default); otherwise the nearest supported level,
 * the lower one on a tie (it never spends more than was asked for when it can help it).
 */
export function chooseReasoningLevel(
  model: Pick<Model<Api>, "id" | "reasoning" | "thinkingLevelMap">,
  wanted: ReasoningLevel = DEFAULT_REASONING_LEVEL,
): ReasoningChoice {
  const supported = getSupportedThinkingLevels(model as Model<Api>);
  if (supported.includes(wanted)) {
    return { level: wanted, reason: `Reasoning ${wanted}: supported by ${model.id}.` };
  }
  const at = REASONING_LEVELS.indexOf(wanted);
  let best: ReasoningLevel = "off";
  let bestDistance = Infinity;
  for (const level of REASONING_LEVELS) {
    if (!supported.includes(level)) continue;
    const distance = Math.abs(REASONING_LEVELS.indexOf(level) - at);
    if (distance < bestDistance) {
      best = level;
      bestDistance = distance;
    }
  }
  const why = model.reasoning ? `supports ${supported.join(", ")}` : "does not reason";
  return { level: best, reason: `Reasoning ${best}: ${model.id} does not support ${wanted} (it ${why}); ${best} is the nearest supported level.` };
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
