import type { ProjectConfig, ResolvedScope } from "@coop/config";
import type { EnvironmentLabel } from "../shared/bridge.ts";

/** What the window may show of a pack: its client id and environment names, nothing else. */
export interface PackVerdict {
  clientId: string;
  environments: EnvironmentLabel[];
  /** Set when the host refuses to open a session for this pack. */
  refusal?: string;
}

/** A pack-chosen name as the window shows it: printable, short. */
function label(value: string, max: number): string {
  const clean = value.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, "").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

export const PRODUCTION_REFUSAL =
  "This pack declares production, so no session was opened. This app opens only packs whose environments are all nonprod until production destinations come from trusted data (open issues #3 and #4).";

/**
 * The A1 production gate: a pack that declares any production environment (or production target)
 * is refused before any session is opened. Accepted packs declare only nonprod environments, or none.
 */
export function judgePack(project: ProjectConfig): PackVerdict {
  const clientId = label(project.client_id, 64);
  const environments = Object.entries(project.fabric?.environments ?? {}).map(([name, env]) => ({
    name: label(name, 24),
    tier: env.tier === "nonprod" ? ("nonprod" as const) : ("production" as const),
  }));
  const declaresProduction =
    environments.some((e) => e.tier === "production") || (project.guardrails?.production_targets ?? []).length > 0;
  return declaresProduction ? { clientId, environments, refusal: PRODUCTION_REFUSAL } : { clientId, environments };
}

/**
 * The same gate on the scope a session is actually opened with (the daemon resolves the pack again):
 * a pack edited to add production between the host's check and the open is refused there too.
 */
export function assertNoProductionScope(scope: ResolvedScope): void {
  if (scope.guardrails.productionTargets.length > 0) throw new Error(PRODUCTION_REFUSAL);
}
