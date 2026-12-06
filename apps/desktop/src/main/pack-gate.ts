import path from "node:path";
import { ConfigSecurityError, loadProjectPack, ProjectConfigError, verifyRepositoryRoot, type ProjectConfig, type ResolvedScope } from "@coop/config";
import type { EnvironmentLabel, HostStatus } from "../shared/bridge.ts";

/** What the window may show of a pack: its client id and environment names, nothing else. */
export interface PackVerdict {
  clientId: string;
  environments: EnvironmentLabel[];
  /** Set when the host refuses to open a session for this pack. */
  refusal?: string;
}

/**
 * Characters a person cannot see, or that change how the text around them reads: controls, format
 * characters (zero-width, direction marks and overrides, the soft hyphen, tags), line and paragraph
 * separators, lone surrogates, and default-ignorables (variation selectors, Hangul fillers, ...).
 */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Default_Ignorable_Code_Point}]/gu;
/** The same, less tab, line feed and carriage return, which a pack's text may hold. */
const INVISIBLE_IN_PACK = /(?![\t\n\r])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Default_Ignorable_Code_Point}]/u;

/** A pack-chosen name as the window shows it: printable, short. */
function label(value: string, max: number): string {
  const clean = value.replace(INVISIBLE, "").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

export const PRODUCTION_REFUSAL =
  "This pack declares production, so no session was opened. This app opens only packs whose environments are all nonprod until production destinations come from trusted data (open issues #3 and #4).";

export const NO_NONPROD_REFUSAL =
  "This pack declares no nonprod environment, so no session was opened. This app opens only packs that name at least one environment under fabric.environments with tier: nonprod, and no production.";

/** A refusal raised while the daemon opens the session (the scope or a repository's pack changed since the host's check). */
export class PackRefusal extends Error {
  /** The root pack's environments as read again at the open, when that read is what refused: the pills to show. */
  readonly environments: EnvironmentLabel[] | undefined;

  constructor(message: string, environments?: EnvironmentLabel[]) {
    super(message);
    this.name = "PackRefusal";
    this.environments = environments;
  }
}

/**
 * The words of a key or name: compatibility forms folded (fullwidth letters, ligatures) and accents
 * dropped, then split at separators, camelCase and letter-digit boundaries (both ways), lowercased.
 */
function splitWords(value: string): string[] {
  return value
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/([A-Za-z])([0-9])/g, "$1 $2")
    .replace(/([0-9])([a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/**
 * Both readings of a name that holds invisible characters: with them dropped (`p<ZWSP>rod` reads as
 * `prod`, as the window would show it) and with them as separators. A name is judged by either.
 */
function readings(value: string): string[][] {
  const dropped = value.replace(INVISIBLE, "");
  return dropped === value ? [splitWords(value)] : [splitWords(dropped), splitWords(value.replace(INVISIBLE, " "))];
}

/**
 * Whether a name says production: `/\b(prod|production)\b/i`, with `_`, camelCase and digits also
 * counted as boundaries, and invisible characters read both ways. The pill's colour uses this too.
 */
export function namesProduction(name: string): boolean {
  return readings(name).some((ws) => ws.some((w) => w === "prod" || w === "production"));
}

/** A pack's text with every invisible character written out as `<U+XXXX>`, for a refusal to name it. */
function writtenOut(value: string, max: number): string {
  const out = value.replace(INVISIBLE, (c) => `<U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}>`);
  return out.length > max ? `${out.slice(0, max - 1)}…` : out;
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
  return readings(key).some((ws) => DESTINATION_WORDS.has(ws.join("")) || ws.some((w) => DESTINATION_WORDS.has(w)));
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

function isContainer(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

/** Deeper than this, a pack is refused: a real one nests four levels (fabric.environments.<env>.workspace). */
export const MAX_PACK_DEPTH = 32;

/** A place in the document: its key (or `[i]`), and its parent's place. */
interface PathNode {
  key: string;
  parent: PathNode | null;
  depth: number;
}

/** The keys from the top down to `node`. */
function pathOf(node: PathNode | null): string[] {
  const keys: string[] = [];
  for (let n = node; n !== null; n = n.parent) keys.push(n.key);
  return keys.reverse();
}

/** Where a key sits, for a refusal: "at the top level", or "under a.b.c", cut short when deep. */
function where(node: PathNode | null): string {
  if (node === null) return "at the top level";
  const keys = pathOf(node).map((k) => writtenOut(k, 24));
  return `under ${keys.length > 8 ? [...keys.slice(0, 4), "…", ...keys.slice(-3)].join(".") : keys.join(".")}`;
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
  // Only containers wait on the stack, and each knows its place by a link to its parent, so memory
  // stays in proportion to the document however deep it nests; a path is spelled out only to refuse.
  const stack: { value: object; at: PathNode | null }[] = isContainer(document) ? [{ value: document, at: null }] : [];
  while (stack.length > 0) {
    const { value, at } = stack.pop()!;
    const depth = at === null ? 0 : at.depth;
    const push = (child: unknown, key: string): string | undefined => {
      if (!isContainer(child)) return undefined;
      if (depth + 1 > MAX_PACK_DEPTH) {
        return `This pack was not opened: it nests deeper than ${MAX_PACK_DEPTH} levels (${where(at)}), which no pack needs.`;
      }
      stack.push({ value: child, at: { key, parent: at, depth: depth + 1 } });
      return undefined;
    };
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        const item: unknown = value[i];
        if (typeof item === "string" && INVISIBLE_IN_PACK.test(item)) {
          return `This pack was not opened: item ${i + 1} of its list "${writtenOut(at?.key ?? "", 40)}" holds an invisible or direction-changing character. Remove it.`;
        }
        const deep = push(item, `[${i}]`);
        if (deep) return deep;
      }
      continue;
    }
    const environmentNames = depth === 2 && at!.key === "environments" && at!.parent!.key === "fabric";
    for (const [key, child] of Object.entries(value)) {
      // An invisible character in a key, an environment name or a value (a workspace) could make it
      // read as something else, to a person and to this gate.
      if (INVISIBLE_IN_PACK.test(key)) {
        return `This pack was not opened: its key "${writtenOut(key, 60)}" (${where(at)}) holds an invisible or direction-changing character. Remove it.`;
      }
      if (typeof child === "string" && INVISIBLE_IN_PACK.test(child)) {
        return `This pack was not opened: the value of its key "${writtenOut(key, 40)}" (${where(at)}) holds an invisible or direction-changing character. Remove it.`;
      }
      if (!environmentNames && isDestinationKey(key) && !schemaKeyAt(pathOf(at), key)) {
        return `This pack was not opened: its key "${label(key, 40)}" (${where(at)}) names a destination this app does not read, so it would be ignored without a word. Use the schema's own keys (fabric.environments, guardrails.production_targets) or remove it.`;
      }
      const deep = push(child, key);
      if (deep) return deep;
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
 * The window's status for a refused pack. A refusal for declaring no nonprod environment (the root
 * pack's, or the scope's at the open) carries `reason: "no-nonprod"`, so the window names that reason
 * rather than production.
 */
export function refusedStatus(clientId: string, environments: EnvironmentLabel[], message: string): Extract<HostStatus, { state: "refused" }> {
  return { state: "refused", clientId, environments, message, ...(message === NO_NONPROD_REFUSAL ? { reason: "no-nonprod" as const } : {}) };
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

/** Strictly inside `root` (not `root` itself). `..` must be a whole component: a folder named `..sql` is inside. */
function inside(root: string, p: string): boolean {
  const rel = path.relative(root, p);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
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
 * (`assertNoProductionScope`), the root pack's raw document read again (keys the daemon's loader
 * drops, which the scope cannot show), then the own pack of every repository that scope lists.
 */
export async function assertOpenedScope(realRoot: string, scope: ResolvedScope): Promise<void> {
  assertNoProductionScope(scope);
  let root: PackVerdict;
  try {
    const { config, document } = await loadProjectPack(realRoot);
    root = judgePackDocument(config, document);
  } catch (error) {
    const why = error instanceof ProjectConfigError || error instanceof ConfigSecurityError ? error.message : `${(error as NodeJS.ErrnoException).code ?? "unknown error"}`;
    throw new PackRefusal(`The pack changed while the session opened, and it cannot be read now: ${why}`);
  }
  if (root.refusal !== undefined) throw new PackRefusal(root.refusal, root.environments);
  const nested = await judgeRepositoryPacks(realRoot, scope.repositories);
  if (nested !== undefined) throw new PackRefusal(nested);
}
