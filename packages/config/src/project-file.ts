import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { parseDocument, type DocumentOptions, type ParseOptions, type SchemaOptions, type ToJSOptions } from "yaml";
import { isInside } from "./inside.ts";
import { validateModelsSection } from "./models-config.ts";
import { shownValue } from "./shown.ts";
import { isSourceSystemName, normalizeSourceSystems } from "./standards.ts";
import type { FabricEnvironment, ProjectConfig, RepoEntry } from "./types.ts";

/** Largest `.coop/project.yml` read. A real pack is a few KiB. */
export const MAX_PROJECT_FILE_BYTES = 256 * 1024;

/**
 * YAML 1.2 core schema only: no `<<` merge keys (also not after a `%YAML 1.1` directive), no
 * aliases, no tags that build Dates/Maps/Sets/binary, duplicate keys are an error, and a second
 * document is an error. `logLevel: "error"`, not "silent": "silent" drops the MULTIPLE_DOCS error,
 * so a trailing `---` document would be ignored. Warnings are not logged at "error", and the
 * document's errors are checked explicitly.
 */
const YAML_OPTIONS: ParseOptions & DocumentOptions & SchemaOptions & ToJSOptions = {
  schema: "core",
  merge: false,
  resolveKnownTags: false,
  maxAliasCount: 0,
  logLevel: "error",
  uniqueKeys: true,
  strict: true,
};

/** Why a client pack could not be loaded: the file is absent, or it is not a valid pack. */
export class ProjectConfigError extends Error {
  readonly code: "missing" | "invalid";

  constructor(code: "missing" | "invalid", message: string) {
    super(message);
    this.name = "ProjectConfigError";
    this.code = code;
  }
}

const REPO_ROLES: ReadonlySet<RepoEntry["role"]> = new Set(["tsql", "tmdl", "docs", "python", "other"]);
const TIERS = new Set(["nonprod", "production"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** How messages name the pack: relative, so no 4xx answer discloses where a repository or the daemon's files live. */
const PACK_NAME = ".coop/project.yml";

function invalid(file: string, detail: string): ProjectConfigError {
  return new ProjectConfigError("invalid", `Invalid client pack ${file}: ${detail}`);
}

/** A pack value echoed in a message: quoted, every control character escaped, cut to 80 characters. */
const shown = shownValue;

/** A mapping key as a field name: `.key` when it is a plain name, else a bounded quoted form. */
function fieldKey(key: string): string {
  return /^[A-Za-z0-9_-]{1,64}$/.test(key) ? `.${key}` : `[${shown(key)}]`;
}

function optionalStringList(value: unknown, file: string, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) {
    throw invalid(file, `${field} must be a list of strings`);
  }
  return [...(value as string[])];
}

function optionalBoolean(value: unknown, file: string, field: string): boolean | undefined {
  if (value !== undefined && typeof value !== "boolean") throw invalid(file, `${field} must be true or false`);
  return value;
}

function optionalString(value: unknown, file: string, field: string): string | undefined {
  if (value !== undefined && typeof value !== "string") throw invalid(file, `${field} must be a string`);
  return value;
}

/** Real words one edit from `model(s)` that a pack may use for something else: never read as a misspelling. */
const NOT_A_MODELS_TYPO = new Set(["mode", "modes", "modal", "modals", "motel", "motels", "modem", "modems", "yodel", "yodels"]);

/**
 * Whether a top-level key other than `models` is a near-miss of it: its letters, lower-cased (case,
 * `_`, `-`, digits, spaces and invisible characters ignored), are `models` or `model`, or one edit
 * (a letter added, dropped, changed, or two swapped) from either. An unknown top-level key is dropped,
 * so `Models:` or `modles:` would silently lift the team's limits; such a key is refused instead.
 * Unrelated keys, including real words near `models` (`modes`, `motels`, ...), stay allowed.
 */
function looksLikeModelsKey(key: string): boolean {
  if (key === "models") return false;
  const letters = key.toLowerCase().replace(/[^a-z]/g, "");
  if (letters === "" || NOT_A_MODELS_TYPO.has(letters)) return false;
  return withinOneEdit(letters, "models") || withinOneEdit(letters, "model");
}

/** `a` and `b` are equal, or one insertion, deletion, substitution, or swap of neighbours apart. */
function withinOneEdit(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  if (a.length === b.length) {
    const diff: number[] = [];
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) diff.push(i);
    if (diff.length === 1) return true;
    return diff.length === 2 && diff[1] === diff[0]! + 1 && a[diff[0]!] === b[diff[1]!] && a[diff[1]!] === b[diff[0]!];
  }
  const [long, short] = a.length > b.length ? [a, b] : [b, a];
  for (let i = 0; i < long.length; i++) if (long.slice(0, i) + long.slice(i + 1) === short) return true;
  return false;
}

/** A key with everything but printable ASCII written out as `<U+XXXX>`, for a message to name it. */
function writtenOut(key: string): string {
  return key.slice(0, 64).replace(/[^\x21-\x7e]/gu, (c) => `<U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}>`);
}

/**
 * Refuses a key of `record` that is not in `allowed`. Used for the sections whose keys are safety
 * settings (guardrails, fabric environments, tools, repositories): a misspelt key there would be
 * dropped and its setting lost without a word (`guardrails.prodution_targets` dropping every
 * production target), so it is an error that names the key and, when one is one edit away, the
 * key that was probably meant.
 */
function closedKeys(record: Record<string, unknown>, allowed: readonly string[], file: string, field: string): void {
  for (const key of Object.keys(record)) {
    if (allowed.includes(key)) continue;
    const near = allowed.find((name) => withinOneEdit(key.toLowerCase(), name));
    const hint = near ? `; did you mean ${near}?` : `; known keys: ${allowed.join(", ")}`;
    throw invalid(file, `${field}${fieldKey(key)} is not a known key${hint}`);
  }
}

/**
 * Checks the fields `resolveScope()` reads and returns a new config holding only those fields:
 * top-level keys it does not read (for example `mcp`) are dropped, never copied. Inside the sections
 * it reads, an unknown key is an error (closedKeys), as it already was for `models` and `charter`. Guardrail monotonicity,
 * `client_id` characters and repository containment are enforced by `resolveScope()` itself.
 */
export function validateProjectConfig(raw: unknown, file = ".coop/project.yml"): ProjectConfig {
  if (!isRecord(raw)) throw invalid(file, "the file must hold a mapping");
  if (raw.schema_version !== 1) throw invalid(file, "schema_version must be 1");
  if (typeof raw.client_id !== "string" || raw.client_id.trim() === "") {
    throw invalid(file, "client_id must be a non-empty string");
  }
  const repos = raw.repositories ?? [];
  if (!Array.isArray(repos)) throw invalid(file, "repositories must be a list");
  const repositories: RepoEntry[] = repos.map((repo: unknown, i) => {
    if (!isRecord(repo) || typeof repo.name !== "string" || typeof repo.path !== "string") {
      throw invalid(file, `repositories[${i}] needs a name and a path`);
    }
    closedKeys(repo, ["name", "path", "role"], file, `repositories[${i}]`);
    if (typeof repo.role !== "string" || !REPO_ROLES.has(repo.role as RepoEntry["role"])) {
      throw invalid(file, `repositories[${i}].role must be one of ${[...REPO_ROLES].join(", ")}`);
    }
    return { name: repo.name, path: repo.path, role: repo.role as RepoEntry["role"] };
  });
  const config: ProjectConfig = { schema_version: 1, client_id: raw.client_id, repositories };

  if (raw.fabric !== undefined) {
    if (!isRecord(raw.fabric)) throw invalid(file, "fabric must be a mapping");
    closedKeys(raw.fabric, ["tenant_id", "environments"], file, "fabric");
    const tenantId = optionalString(raw.fabric.tenant_id, file, "fabric.tenant_id");
    const envs = raw.fabric.environments;
    let environments: Record<string, FabricEnvironment> | undefined;
    if (envs !== undefined) {
      if (!isRecord(envs)) throw invalid(file, "fabric.environments must be a mapping");
      environments = Object.fromEntries(
        Object.entries(envs).map(([key, env]) => {
          // A string, then the enum: `String(["production"])` is "production", but the resolver compares
          // the stored value strictly, so a one-element sequence would silently lose the production mark.
          if (!isRecord(env) || typeof env.workspace !== "string" || typeof env.tier !== "string" || !TIERS.has(env.tier)) {
            throw invalid(file, `fabric.environments${fieldKey(key)} needs a workspace and a tier (nonprod or production)`);
          }
          closedKeys(env, ["workspace", "tier"], file, `fabric.environments${fieldKey(key)}`);
          return [key, { workspace: env.workspace, tier: env.tier as FabricEnvironment["tier"] }];
        }),
      );
    }
    config.fabric = {
      ...(tenantId !== undefined ? { tenant_id: tenantId } : {}),
      ...(environments !== undefined ? { environments } : {}),
    };
  }
  if (raw.tools !== undefined) {
    if (!isRecord(raw.tools)) throw invalid(file, "tools must be a mapping");
    closedKeys(raw.tools, ["tabular_editor_cli", "data_doc"], file, "tools");
    const tools: NonNullable<ProjectConfig["tools"]> = {};
    const te = raw.tools.tabular_editor_cli;
    if (te !== undefined) {
      if (!isRecord(te)) throw invalid(file, "tools.tabular_editor_cli must be a mapping");
      // bpa_rules_path is in the starter template; it is accepted (and checked as a string) though nothing reads it yet.
      closedKeys(te, ["executable_path", "bpa_rules_path"], file, "tools.tabular_editor_cli");
      optionalString(te.bpa_rules_path, file, "tools.tabular_editor_cli.bpa_rules_path");
      const exe = optionalString(te.executable_path, file, "tools.tabular_editor_cli.executable_path");
      tools.tabular_editor_cli = exe !== undefined ? { executable_path: exe } : {};
    }
    const dd = raw.tools.data_doc;
    if (dd !== undefined) {
      if (!isRecord(dd)) throw invalid(file, "tools.data_doc must be a mapping");
      closedKeys(dd, ["output_dir", "require_lineage_before_plan"], file, "tools.data_doc");
      const outputDir = optionalString(dd.output_dir, file, "tools.data_doc.output_dir");
      const lineage = optionalBoolean(dd.require_lineage_before_plan, file, "tools.data_doc.require_lineage_before_plan");
      tools.data_doc = {
        ...(outputDir !== undefined ? { output_dir: outputDir } : {}),
        ...(lineage !== undefined ? { require_lineage_before_plan: lineage } : {}),
      };
    }
    config.tools = tools;
  }
  if (raw.guardrails !== undefined) {
    const g = raw.guardrails;
    if (!isRecord(g)) throw invalid(file, "guardrails must be a mapping");
    closedKeys(g, ["committable_doc_paths", "production_targets", "require_out_of_repo_backup", "block_source_commits"], file, "guardrails");
    const committable = optionalStringList(g.committable_doc_paths, file, "guardrails.committable_doc_paths");
    const prod = optionalStringList(g.production_targets, file, "guardrails.production_targets");
    const backup = optionalBoolean(g.require_out_of_repo_backup, file, "guardrails.require_out_of_repo_backup");
    const block = optionalBoolean(g.block_source_commits, file, "guardrails.block_source_commits");
    config.guardrails = {
      ...(committable !== undefined ? { committable_doc_paths: committable } : {}),
      ...(prod !== undefined ? { production_targets: prod } : {}),
      ...(backup !== undefined ? { require_out_of_repo_backup: backup } : {}),
      ...(block !== undefined ? { block_source_commits: block } : {}),
    };
  }
  if (raw.charter !== undefined) {
    if (!isRecord(raw.charter)) throw invalid(file, "charter must be a mapping");
    // Fail closed (fix round 1): a pack may only add rules, so `add` is the only key.
    for (const key of Object.keys(raw.charter)) {
      if (key !== "add") throw invalid(file, `charter${fieldKey(key)} is not allowed; a pack may only add rules (charter.add)`);
    }
    const add = optionalStringList(raw.charter.add, file, "charter.add");
    config.charter = add !== undefined ? { add } : {};
  }
  if (raw.source_systems !== undefined) {
    // `none` (a scalar) or a list of names: an unknown shape is an error, never read as the default.
    const value = raw.source_systems;
    const list = value === "none" ? [] : value;
    if (!Array.isArray(list) || list.some((v) => typeof v !== "string" || !isSourceSystemName(v))) {
      throw invalid(file, "source_systems must be a list of source-system names (d365_fo, d365_dataverse, ...) or none");
    }
    config.source_systems = normalizeSourceSystems(list as string[]);
  }
  for (const key of Object.keys(raw)) {
    if (looksLikeModelsKey(key)) {
      throw invalid(file, `the top-level key ${shownValue(writtenOut(key))} looks like a misspelling of models; its model limits would be ignored. Spell it models`);
    }
  }
  if (raw.models !== undefined) {
    // Fails closed: an unknown key or role name is an error, never dropped (unlike unknown top-level keys).
    config.models = validateModelsSection(raw.models, "models", (detail) => invalid(file, detail));
  }
  return config;
}

/**
 * Reads at most `MAX_PROJECT_FILE_BYTES` of a regular file; anything else (FIFO, device, directory,
 * larger file) is refused. `.coop/` and the file must really be inside `realRoot`: a link out of the
 * repository would read another directory's file (another repository's pack, say).
 */
async function readPackFile(file: string, realRoot: string): Promise<string> {
  // A dangling link counts as outside, so a link out reads the same whether or not its target exists.
  const inside = await realPathOfNearest(file).then(
    (real) => isInside(realRoot, real),
    () => false,
  );
  const outside = () => invalid(PACK_NAME, ".coop/ and .coop/project.yml must be inside the repository; a link out of it is refused");
  let stat;
  try {
    stat = await fs.stat(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      if (!inside) throw outside();
      throw new ProjectConfigError("missing", `No client pack: ${PACK_NAME} does not exist.`);
    }
    throw new ProjectConfigError("invalid", `Cannot read client pack ${PACK_NAME} (${code ?? "unreadable"}).`);
  }
  // A FIFO or device would block or never end: only a regular file is opened at all.
  if (!stat.isFile()) throw invalid(PACK_NAME, "it is not a regular file");
  if (!inside) throw outside();
  if (stat.size > MAX_PROJECT_FILE_BYTES) throw invalid(PACK_NAME, `it is larger than ${MAX_PROJECT_FILE_BYTES} bytes`);
  // O_NONBLOCK (POSIX): if the path was swapped for a FIFO after the stat, opening it does not wait for a writer.
  const handle = await fs.open(file, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0)).catch((error: NodeJS.ErrnoException) => {
    throw new ProjectConfigError("invalid", `Cannot read client pack ${PACK_NAME} (${error.code ?? "unreadable"}).`);
  });
  try {
    if (!(await handle.stat()).isFile()) throw invalid(PACK_NAME, "it is not a regular file");
    const buf = Buffer.alloc(MAX_PROJECT_FILE_BYTES + 1);
    let total = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buf, total, buf.length - total, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_PROJECT_FILE_BYTES) throw invalid(PACK_NAME, `it is larger than ${MAX_PROJECT_FILE_BYTES} bytes`);
    }
    return buf.subarray(0, total).toString("utf8");
  } finally {
    await handle.close();
  }
}

/** The real path of `p`, or of its nearest existing ancestor with the missing rest appended. A dangling link is refused. */
async function realPathOfNearest(p: string): Promise<string> {
  let current = path.resolve(p);
  const missing: string[] = [];
  for (;;) {
    try {
      return path.join(await fs.realpath(current), ...missing);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      const dangling = await fs.lstat(current).then(
        () => true,
        () => false,
      );
      if (dangling) throw new Error(`${current} is a link to nothing`);
      const parent = path.dirname(current);
      if (parent === current) return path.join(current, ...missing);
      missing.unshift(path.basename(current));
      current = parent;
    }
  }
}

const WINDOWS_DEVICE_COMPONENT = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])$/i;

/**
 * Why `p` is not a plain local path, judged from its text alone (no filesystem call), or undefined.
 * The same rules on every OS, because the path may be opened on Windows, where merely resolving a
 * UNC path opens an SMB connection: no UNC or device path (two leading slashes or backslashes, either
 * way round: `\\host\share`, `//host/x`, `\\?\`, `\\.\`), no `:` except a leading drive letter
 * followed by a separator (so no drive-relative path, URL or alternate data stream), and no
 * component naming a Windows device (`CON`, `nul.txt`, `COM1.log`: a device in any directory).
 */
export function localPathProblem(p: string): string | undefined {
  if (/^[\\/]{2}/.test(p)) return "is a network (UNC) or device path";
  if (/:/.test(p.replace(/^[A-Za-z]:(?=[\\/])/, ""))) return "may hold ':' only after a leading drive letter";
  const components = p.split(/[\\/]/);
  if (components.some((c) => c !== "." && c !== ".." && /^[. ]+$/.test(c))) {
    return "has a component of only dots and spaces, which Windows reads as '.' or '..'";
  }
  // Windows opens a device for such a name in any directory, with any extension (CON.txt, nul, COM1.log).
  // Try the suffix match only at the start of each run of dots and spaces.
  if (components.some((c) => WINDOWS_DEVICE_COMPONENT.test(c.replace(/(?<![. ])[. ]+$/, "").split(".")[0]!.trimEnd()))) {
    return "names a Windows device (CON, NUL, COM1, ...)";
  }
  return undefined;
}

/**
 * Why a pack's repository path is refused from its text alone, or undefined: `localPathProblem`, and
 * the path resolved against the repository must stay inside it.
 */
function lexicalRepositoryPathProblem(p: string, repoRoot: string): string | undefined {
  const local = localPathProblem(p);
  if (local) return `${local}; a repository path must be inside the repository that holds .coop/`;
  const resolved = path.resolve(repoRoot, p);
  if (resolved === path.parse(resolved).root || !isInside(path.resolve(repoRoot), resolved)) {
    return "must be inside the repository that holds .coop/";
  }
  return undefined;
}

/** Reads and validates `<repoRoot>/.coop/project.yml`. */
export async function loadProjectConfig(repoRoot: string): Promise<ProjectConfig> {
  return (await loadProjectPack(repoRoot)).config;
}

/**
 * `loadProjectConfig`, also returning the parsed document it validated (same single read, same strict
 * YAML rules): for a host that inspects keys the validated config drops.
 */
export async function loadProjectPack(repoRoot: string): Promise<{ config: ProjectConfig; document: unknown }> {
  const file = path.join(repoRoot, ".coop", "project.yml");
  const realRoot = await realPathOfNearest(repoRoot).catch(() => path.resolve(repoRoot));
  const text = await readPackFile(file, realRoot);
  let raw: unknown;
  try {
    const doc = parseDocument(text, YAML_OPTIONS);
    if (doc.errors.length > 0) throw doc.errors[0]!;
    raw = doc.toJS(YAML_OPTIONS);
  } catch (error) {
    throw invalid(PACK_NAME, `not valid YAML (${shown((error as Error).message.split("\n")[0] ?? "").slice(1, -1)})`);
  }
  const config = validateProjectConfig(raw, PACK_NAME);
  // A repository path must really be inside the repository: a symlink in it may not point a write root elsewhere.
  for (const [i, repo] of config.repositories.entries()) {
    // Lexically first, before any filesystem call on the entry: on Windows, resolving a UNC path
    // (`\\host\share`) opens an SMB connection, and may send the person's credentials, before any
    // check could refuse it.
    const lexical = lexicalRepositoryPathProblem(repo.path, repoRoot);
    if (lexical) throw invalid(PACK_NAME, `repositories[${i}].path ${shown(repo.path)} ${lexical}`);
    let real: string;
    try {
      real = await realPathOfNearest(path.resolve(repoRoot, repo.path));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      throw invalid(PACK_NAME, `repositories[${i}].path ${shown(repo.path)} cannot be resolved (${code ?? "a link to nothing"})`);
    }
    if (real === path.parse(real).root || !isInside(realRoot, real)) {
      throw invalid(PACK_NAME, `repositories[${i}].path ${shown(repo.path)} must be inside the repository that holds .coop/`);
    }
  }
  return { config, document: raw };
}
