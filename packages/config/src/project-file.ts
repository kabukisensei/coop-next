import fs from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { isInside } from "./inside.ts";
import type { ProjectConfig, RepoEntry } from "./types.ts";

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

function invalid(file: string, detail: string): ProjectConfigError {
  return new ProjectConfigError("invalid", `Invalid client pack ${file}: ${detail}`);
}

function optionalStringList(value: unknown, file: string, field: string): void {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) {
    throw invalid(file, `${field} must be a list of strings`);
  }
}

function optionalBoolean(value: unknown, file: string, field: string): void {
  if (value !== undefined && typeof value !== "boolean") throw invalid(file, `${field} must be true or false`);
}

/**
 * Checks the fields `resolveScope()` reads. Keys it does not read (for example `mcp`) are left alone;
 * guardrail monotonicity and `client_id` characters are enforced by `resolveScope()` itself.
 */
export function validateProjectConfig(raw: unknown, file = ".coop/project.yml"): ProjectConfig {
  if (!isRecord(raw)) throw invalid(file, "the file must hold a mapping");
  if (raw.schema_version !== 1) throw invalid(file, "schema_version must be 1");
  if (typeof raw.client_id !== "string" || raw.client_id.trim() === "") {
    throw invalid(file, "client_id must be a non-empty string");
  }
  const repos = raw.repositories ?? [];
  if (!Array.isArray(repos)) throw invalid(file, "repositories must be a list");
  repos.forEach((repo, i) => {
    if (!isRecord(repo) || typeof repo.name !== "string" || typeof repo.path !== "string") {
      throw invalid(file, `repositories[${i}] needs a name and a path`);
    }
    if (typeof repo.role !== "string" || !REPO_ROLES.has(repo.role as RepoEntry["role"])) {
      throw invalid(file, `repositories[${i}].role must be one of ${[...REPO_ROLES].join(", ")}`);
    }
  });
  if (raw.fabric !== undefined) {
    if (!isRecord(raw.fabric)) throw invalid(file, "fabric must be a mapping");
    if (raw.fabric.tenant_id !== undefined && typeof raw.fabric.tenant_id !== "string") {
      throw invalid(file, "fabric.tenant_id must be a string");
    }
    const envs = raw.fabric.environments;
    if (envs !== undefined) {
      if (!isRecord(envs)) throw invalid(file, "fabric.environments must be a mapping");
      for (const [key, env] of Object.entries(envs)) {
        if (!isRecord(env) || typeof env.workspace !== "string" || !TIERS.has(String(env.tier))) {
          throw invalid(file, `fabric.environments.${key} needs a workspace and a tier (nonprod or production)`);
        }
      }
    }
  }
  if (raw.tools !== undefined && !isRecord(raw.tools)) throw invalid(file, "tools must be a mapping");
  if (raw.guardrails !== undefined) {
    const g = raw.guardrails;
    if (!isRecord(g)) throw invalid(file, "guardrails must be a mapping");
    optionalStringList(g.committable_doc_paths, file, "guardrails.committable_doc_paths");
    optionalStringList(g.production_targets, file, "guardrails.production_targets");
    optionalBoolean(g.require_out_of_repo_backup, file, "guardrails.require_out_of_repo_backup");
    optionalBoolean(g.block_source_commits, file, "guardrails.block_source_commits");
  }
  return { ...(raw as unknown as ProjectConfig), repositories: repos as RepoEntry[] };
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

/** Reads and validates `<repoRoot>/.coop/project.yml`. */
export async function loadProjectConfig(repoRoot: string): Promise<ProjectConfig> {
  const file = path.join(repoRoot, ".coop", "project.yml");
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new ProjectConfigError("missing", `No client pack: ${file} does not exist.`);
    }
    throw new ProjectConfigError("invalid", `Cannot read client pack ${file}: ${(error as Error).message}`);
  }
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (error) {
    throw invalid(file, `not valid YAML (${(error as Error).message.split("\n")[0]})`);
  }
  const config = validateProjectConfig(raw, file);
  // A repository path must really be inside the repository: a symlink in it may not point a write root elsewhere.
  const realRoot = await realPathOfNearest(repoRoot).catch(() => path.resolve(repoRoot));
  for (const [i, repo] of config.repositories.entries()) {
    let real: string;
    try {
      real = await realPathOfNearest(path.resolve(repoRoot, repo.path));
    } catch (error) {
      throw invalid(file, `repositories[${i}].path cannot be resolved (${(error as Error).message})`);
    }
    if (real === path.parse(real).root || !isInside(realRoot, real)) {
      throw invalid(file, `repositories[${i}].path "${repo.path}" must be inside the repository that holds .coop/`);
    }
  }
  return config;
}
