import path from "node:path";
import { ConfigSecurityError, loadProjectPack, ProjectConfigError, verifyRepositoryRoot, type ProjectConfig, type ResolvedScope } from "@coop/config";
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

export const NO_NONPROD_REFUSAL =
  "This pack declares no nonprod environment, so no session was opened. This app opens only packs that name at least one environment under fabric.environments with tier: nonprod, and no production.";

/** A refusal raised while the daemon opens the session (the scope or a repository's pack changed since the host's check). */
export class PackRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PackRefusal";
  }
}

/** The words of a key or name: split at separators, camelCase and letter-digit boundaries, lowercased. */
function words(value: string): string[] {
  return value
    .normalize("NFKC")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/([A-Za-z])([0-9])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** Whether a name says production: `/\b(prod|production)\b/i`, with `_`, camelCase and digits also counted as boundaries. */
export function namesProduction(name: string): boolean {
  return words(name).some((w) => w === "prod" || w === "production");
}

function namedProductionRefusal(name?: string): string {
  const which = name === undefined ? "An environment" : `The environment "${name}"`;
  return `${which} is marked nonprod but its name or workspace says production, so no session was opened. Rename it, or remove it from this pack.`;
}

/** Words that name a place a call could be sent to, or the parts of a pack that declare them. */
const DESTINATION_WORDS = new Set([
  "fabric",
  "env",
  "envs",
  "environment",
  "environments",
  "guardrail",
  "guardrails",
  "tier",
  "tiers",
  "prod",
  "production",
  "productiontarget",
  "productiontargets",
  "server",
  "servers",
  "target",
  "targets",
  "database",
  "databases",
  "workspace",
  "workspaces",
]);

function isDestinationKey(key: string): boolean {
  const ws = words(key);
  return DESTINATION_WORDS.has(ws.join("")) || ws.some((w) => DESTINATION_WORDS.has(w));
}

/**
 * The MCP servers the starter pack switches on or off (`templates/client-repo/.coop/project.yml`,
 * docs/DESIGN.md): named after Fabric, but they name a server, not a destination. Only their exact
 * keys, and only directly under `mcp`; whatever they hold is inspected like any other key.
 */
const MCP_SERVER_KEYS = new Set(["fabric", "fabric_sqlendpoint"]);

/** Whether `key`, under `parent`, is the exact schema key the loader reads there (or a starter-pack MCP server). */
function schemaKeyAt(parent: readonly string[], key: string): boolean {
  if (parent.length === 0) return key === "fabric" || key === "guardrails";
  if (parent.length === 1 && parent[0] === "mcp") return MCP_SERVER_KEYS.has(key);
  if (parent.length === 1 && parent[0] === "fabric") return key === "environments";
  if (parent.length === 1 && parent[0] === "guardrails") return key === "production_targets";
  if (parent.length === 3 && parent[0] === "fabric" && parent[1] === "environments") return key === "workspace" || key === "tier";
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The pack's raw document, read before `judgePack`: the loader keeps only the exact keys it knows, so
 * a destination written under another spelling (`Production_Targets`, `Fabric`, `servers`, a top-level
 * `environments`) would be dropped without a word, and the pack would look nonprod. Any key naming a
 * destination, anywhere in the document, must be the schema's own key in the schema's own place.
 * Environment names (the keys under `fabric.environments`) are judged by `judgePack` instead.
 * Returns a one-line refusal naming the key, or undefined.
 */
export function inspectPackDocument(document: unknown): string | undefined {
  const stack: { value: unknown; at: string[] }[] = [{ value: document, at: [] }];
  while (stack.length > 0) {
    const { value, at } = stack.pop()!;
    if (Array.isArray(value)) {
      value.forEach((item, i) => stack.push({ value: item, at: [...at, `[${i}]`] }));
      continue;
    }
    if (!isRecord(value)) continue;
    const environmentNames = at.length === 2 && at[0] === "fabric" && at[1] === "environments";
    for (const [key, child] of Object.entries(value)) {
      if (!environmentNames && isDestinationKey(key) && !schemaKeyAt(at, key)) {
        const where = at.length === 0 ? "at the top level" : `under ${at.map((k) => label(k, 24)).join(".")}`;
        return `This pack was not opened: its key "${label(key, 40)}" (${where}) names a destination this app does not read, so it would be ignored without a word. Use the schema's own keys (fabric.environments, guardrails.production_targets) or remove it.`;
      }
      stack.push({ value: child, at: [...at, key] });
    }
  }
  return undefined;
}

/**
 * The A1 production gate. A pack is opened only if it declares at least one nonprod environment and
 * nothing production: no production environment, no production target, and no environment marked
 * nonprod whose name or workspace says production.
 */
export function judgePack(project: ProjectConfig): PackVerdict {
  const clientId = label(project.client_id, 64);
  const entries = Object.entries(project.fabric?.environments ?? {});
  const misnamed = (name: string, workspace: string) => namesProduction(name) || namesProduction(workspace);
  const environments = entries.map(([name, env]) => ({
    name: label(name, 24),
    tier: env.tier === "nonprod" && !misnamed(name, env.workspace) ? ("nonprod" as const) : ("production" as const),
  }));
  const declaresProduction =
    entries.some(([, env]) => env.tier !== "nonprod") || (project.guardrails?.production_targets ?? []).length > 0;
  if (declaresProduction) return { clientId, environments, refusal: PRODUCTION_REFUSAL };
  const wrong = entries.find(([name, env]) => misnamed(name, env.workspace));
  if (wrong) return { clientId, environments, refusal: namedProductionRefusal(label(wrong[0], 24)) };
  if (entries.length === 0) return { clientId, environments, refusal: NO_NONPROD_REFUSAL };
  return { clientId, environments };
}

/** `inspectPackDocument`, then `judgePack`: the whole judgement of one pack as read. */
export function judgePackDocument(project: ProjectConfig, document: unknown): PackVerdict {
  const keyProblem = inspectPackDocument(document);
  const verdict = judgePack(project);
  return keyProblem === undefined ? verdict : { ...verdict, refusal: keyProblem };
}

/**
 * The same gate on the scope a session is actually opened with (the daemon resolves the pack again):
 * a pack edited between the host's check and the open to add production, to drop its last nonprod
 * environment, or to name one like production, is refused there too.
 */
export function assertNoProductionScope(scope: ResolvedScope): void {
  if (scope.guardrails.productionTargets.length > 0) throw new PackRefusal(PRODUCTION_REFUSAL);
  const nonprod = scope.guardrails.nonproductionTargets ?? [];
  if (nonprod.length === 0) throw new PackRefusal(NO_NONPROD_REFUSAL);
  if (nonprod.some(namesProduction)) throw new PackRefusal(namedProductionRefusal());
}

function inside(root: string, p: string): boolean {
  const rel = path.relative(root, p);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Every declared repository's own `.coop/project.yml` (a multi-repository client), judged like the
 * root's: loaded by the same loader, then `judgePackDocument`. The repository's verified real
 * directory is judged, so a link is followed to what the tools would reach. A repository whose folder
 * does not exist, or that has no pack, adds nothing. Returns a one-line refusal, or undefined.
 */
export async function judgeRepositoryPacks(realRoot: string, repositories: readonly { name: string; path: string }[]): Promise<string | undefined> {
  for (const repo of repositories) {
    const name = label(repo.name, 40);
    let dir: string;
    try {
      dir = (await verifyRepositoryRoot(path.resolve(realRoot, repo.path))).path;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      return `Repository "${name}" cannot be checked for its own pack (${code ?? "unknown error"}), so no session was opened.`;
    }
    if (dir === realRoot) continue;
    if (!inside(realRoot, dir)) return `Repository "${name}" is not inside the client folder, so no session was opened.`;
    let verdict: PackVerdict;
    try {
      const { config, document } = await loadProjectPack(dir);
      verdict = judgePackDocument(config, document);
    } catch (error) {
      if (error instanceof ProjectConfigError && error.code === "missing") continue;
      const why = error instanceof ProjectConfigError || error instanceof ConfigSecurityError ? error.message : `${(error as NodeJS.ErrnoException).code ?? "unknown error"}`;
      return `Repository "${name}" has its own pack, and it cannot be read: ${why}`;
    }
    if (verdict.refusal !== undefined) return `Repository "${name}" has its own pack, and it was refused. ${verdict.refusal}`;
  }
  return undefined;
}

/**
 * Everything the host re-checks on the scope the daemon actually opened (TOCTOU): the scope itself
 * (`assertNoProductionScope`), then the own pack of every repository that scope lists.
 */
export async function assertOpenedScope(realRoot: string, scope: ResolvedScope): Promise<void> {
  assertNoProductionScope(scope);
  const nested = await judgeRepositoryPacks(realRoot, scope.repositories);
  if (nested !== undefined) throw new PackRefusal(nested);
}
