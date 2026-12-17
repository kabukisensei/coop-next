import path from "node:path";
import { isInside } from "./inside.ts";

export type SkillTrustTier = "first_party" | "client_repo" | "upstream";

export interface SkillRepoSource {
  id: string;
  repo: string;
  ref: string;
  paths: string[];
  trustTier: SkillTrustTier;
  autoCheck: boolean;
}

export interface UpstreamLockEntry {
  id: string;
  repo: string;
  ref: string;
  commitSha: string;
  syncedAt: string;
}

export interface UpstreamLockfile {
  schema_version: 1;
  skill_repos: Record<string, UpstreamLockEntry>;
}

export interface SyncCheckResult {
  id: string;
  currentSha?: string;
  remoteSha: string;
  updateAvailable: boolean;
}

export interface SkillEntry {
  name: string;
  sourceId: string;
  trustTier: SkillTrustTier;
  filePath: string;
}

const TIER_PRIORITY: Record<SkillTrustTier, number> = {
  first_party: 3,
  client_repo: 2,
  upstream: 1,
};

/**
 * Resolves skill name collisions deterministically:
 * first_party > client_repo > upstream (Microsoft skills).
 * Ensures an upstream repo update can never override Cooptimize governance rules.
 */
export function resolveSkillPrecedence(entries: SkillEntry[]): SkillEntry[] {
  const winners = new Map<string, SkillEntry>();
  for (const entry of entries) {
    const key = entry.name.toLowerCase();
    const existing = winners.get(key);
    if (!existing || TIER_PRIORITY[entry.trustTier] > TIER_PRIORITY[existing.trustTier]) {
      winners.set(key, entry);
    }
  }
  return Array.from(winners.values()).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Compares recorded commit SHAs in upstreams.lock.json against live `git ls-remote` SHAs.
 */
export function diffUpstreamShas(
  sources: SkillRepoSource[],
  lockfile: UpstreamLockfile | null,
  remoteShas: Record<string, string>,
): SyncCheckResult[] {
  return sources.map((src) => {
    const currentSha = lockfile?.skill_repos[src.id]?.commitSha;
    const remoteSha = remoteShas[src.id] ?? "";
    return {
      id: src.id,
      ...(currentSha ? { currentSha } : {}),
      remoteSha,
      updateAvailable: Boolean(remoteSha) && remoteSha !== currentSha,
    };
  });
}

export function upstreamCheckoutDir(machineDir: string, sourceId: string): string {
  const root = path.join(machineDir, "upstreams");
  const checkout = path.join(root, sourceId);
  if (path.relative(root, checkout) === "" || !isInside(root, checkout)) {
    throw new Error("The checkout must be inside the upstreams directory.");
  }
  return checkout;
}
