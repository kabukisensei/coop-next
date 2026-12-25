import fs from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import {
  defaultMachineDir,
  diffUpstreamShas,
  upstreamCheckoutDir,
  type SkillRepoSource,
  type SyncCheckResult,
  type UpstreamLockfile,
} from "@coop/config";
import type { SyncEnv, SyncFetch } from "./sync-env.ts";

export interface CliPackageSource {
  id: string;
  manager: "npm" | "pipx";
  package: string;
  channel: string;
  verify_cmd: string;
}

export interface UpstreamsManifest {
  schema_version: 1;
  skill_repos: Array<{
    id: string;
    repo: string;
    ref: string;
    paths: string[];
    trust_tier: "first_party" | "client_repo" | "upstream";
    auto_check?: boolean;
  }>;
  cli_packages?: CliPackageSource[];
}

export interface CliPackageStatus {
  id: string;
  manager: "npm" | "pipx";
  package: string;
  installedVersion?: string;
  latestVersion?: string;
  /** Why the latest version could not be read (offline, registry error); the check is then unknown. */
  latestVersionError?: string;
  updateAvailable: boolean;
}

export interface SyncRunOptions {
  manifestPath: string;
  lockfilePath: string;
  machineDir?: string;
  checkOnly?: boolean;
  lockOnly?: boolean;
  installTools?: boolean;
  env: SyncEnv;
  /** Reads the PyPI JSON API; default the global `fetch`. */
  fetch?: SyncFetch;
  cwd: string;
}

export interface SyncRunReport {
  skillChecks: SyncCheckResult[];
  cliChecks: CliPackageStatus[];
  updatedRepos: string[];
  updatedClis: string[];
  lockfileWritten: boolean;
  validationErrors: string[];
}

export function parseLsRemoteSha(stdout: string): string {
  const firstLine = stdout.trim().split("\n")[0] ?? "";
  const sha = firstLine.split(/\s+/)[0] ?? "";
  return /^[0-9a-f]{40}$/i.test(sha) ? sha : "";
}

export function validateSkillFrontmatter(content: string): string | null {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return "Missing YAML frontmatter block (---).";
  const body = match[1] ?? "";
  if (!/^name:\s*\S+/m.test(body)) return "Frontmatter missing required 'name' field.";
  if (!/^description:\s*\S+/m.test(body)) return "Frontmatter missing required 'description' field.";
  return null;
}

function rejectOptionOperand(value: unknown, field: string): void {
  if (typeof value === "string" && value.startsWith("-")) {
    throw new Error(`Invalid upstreams manifest: ${field} must not start with "-".`);
  }
}

function requireManifestId(value: unknown, field: string): void {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)) {
    throw new Error(`Invalid upstreams manifest: ${field} must start with a letter or digit and contain only letters, digits, dots, underscores or hyphens.`);
  }
}

export async function loadUpstreamsManifest(manifestPath: string): Promise<UpstreamsManifest> {
  const raw = await fs.readFile(manifestPath, "utf8");
  const parsed = parseYaml(raw) as UpstreamsManifest;
  if (!parsed || parsed.schema_version !== 1 || !Array.isArray(parsed.skill_repos)) {
    throw new Error(`Invalid upstreams manifest at ${manifestPath}`);
  }
  for (const [i, source] of parsed.skill_repos.entries()) {
    requireManifestId(source.id, `skill_repos[${i}].id`);
    rejectOptionOperand(source.repo, `skill_repos[${i}].repo`);
    rejectOptionOperand(source.ref, `skill_repos[${i}].ref`);
    source.paths.forEach((value, j) => rejectOptionOperand(value, `skill_repos[${i}].paths[${j}]`));
  }
  for (const [i, pkg] of (parsed.cli_packages ?? []).entries()) {
    requireManifestId(pkg.id, `cli_packages[${i}].id`);
    rejectOptionOperand(pkg.package, `cli_packages[${i}].package`);
    rejectOptionOperand(pkg.channel, `cli_packages[${i}].channel`);
  }
  return parsed;
}

export async function loadLockfile(lockfilePath: string): Promise<UpstreamLockfile> {
  try {
    const raw = await fs.readFile(lockfilePath, "utf8");
    return JSON.parse(raw) as UpstreamLockfile;
  } catch {
    return { schema_version: 1, skill_repos: {} };
  }
}

async function queryRemoteSha(
  env: SyncEnv,
  repo: string,
  ref: string,
  cwd: string,
): Promise<string> {
  const res = await env.run("git", ["ls-remote", "--", repo, ref], { cwd });
  if (res.exitCode !== 0) {
    throw new Error(`git ls-remote failed for ${repo} (${ref}): ${res.stderr.trim()}`);
  }
  return parseLsRemoteSha(res.stdout);
}

/**
 * Whether `targetDir` is a checkout of `commitSha` with its tracked files in place. A `.git` alone is
 * not enough: a first sync interrupted after `clone --no-checkout` leaves HEAD set but nothing checked
 * out (git status shows every file deleted), and another machine may still be on an older commit.
 */
async function checkoutIsAt(env: SyncEnv, targetDir: string, commitSha: string, cwd: string): Promise<boolean> {
  const present = await fs.access(path.join(targetDir, ".git")).then(() => true, () => false);
  if (!present) return false;
  const head = await env.run("git", ["-C", targetDir, "rev-parse", "HEAD"], { cwd });
  if (head.exitCode !== 0 || head.stdout.trim() !== commitSha) return false;
  const status = await env.run("git", ["-C", targetDir, "status", "--porcelain", "--untracked-files=no"], { cwd });
  return status.exitCode === 0 && status.stdout.trim() === "";
}

async function sparseCheckoutRepo(
  env: SyncEnv,
  src: SkillRepoSource,
  targetDir: string,
  commitSha: string,
  cwd: string,
): Promise<void> {
  await fs.mkdir(path.dirname(targetDir), { recursive: true });
  let exists = false;
  try {
    await fs.access(path.join(targetDir, ".git"));
    exists = true;
  } catch {
    exists = false;
  }

  if (!exists) {
    const r = await env.run(
      "git",
      ["clone", "--filter=blob:none", "--no-checkout", "--sparse", "--", src.repo, targetDir],
      { cwd },
    );
    if (r.exitCode !== 0) {
      throw new Error(`git clone failed for ${src.id}: ${r.stderr.trim()}`);
    }
  } else {
    const r = await env.run("git", ["-C", targetDir, "fetch", "--depth", "1", "origin", commitSha], { cwd });
    if (r.exitCode !== 0) {
      throw new Error(`git fetch failed for ${src.id}: ${r.stderr.trim()}`);
    }
  }

  // `--sparse` starts with only the repository root's own files, and a later sync keeps whatever
  // patterns an earlier one set. So the whole repository (`"/"`, or no paths) needs an explicit
  // `disable`, never a skipped step.
  const sparsePaths = src.paths.filter((p) => p && p !== "/");
  const sparseArgs = sparsePaths.length > 0 ? ["set", "--", ...sparsePaths] : ["disable"];
  const sp = await env.run("git", ["-C", targetDir, "sparse-checkout", ...sparseArgs], { cwd });
  if (sp.exitCode !== 0) {
    throw new Error(`git sparse-checkout failed for ${src.id}: ${sp.stderr.trim()}`);
  }

  const co = await env.run("git", ["-C", targetDir, "checkout", "--force", commitSha], { cwd });
  if (co.exitCode !== 0) {
    throw new Error(`git checkout ${commitSha} failed for ${src.id}: ${co.stderr.trim()}`);
  }
}

const PYPI_MAX_BYTES = 2 * 1024 * 1024;
const VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z.+!_-]{0,63}$/;

/** Latest release from PyPI's JSON API (`info.version`), read with Node's fetch: no python3 needed. */
export async function latestPypiVersion(
  fetchImpl: SyncFetch,
  pkg: string,
): Promise<{ version: string } | { error: string }> {
  try {
    const res = await fetchImpl(`https://pypi.org/pypi/${encodeURIComponent(pkg)}/json`, {
      signal: AbortSignal.timeout(10_000),
      redirect: "error",
      headers: { accept: "application/json" },
    });
    if (!res.ok) return { error: `PyPI answered HTTP ${res.status}` };
    if (!res.body) return { error: "PyPI answer has no body" };
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > PYPI_MAX_BYTES) {
          void reader.cancel().catch(() => {});
          return { error: "PyPI answer exceeds 2 MiB" };
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const json = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size));
    const body = JSON.parse(json) as { info?: { version?: unknown } } | null;
    const version = body?.info?.version;
    if (typeof version !== "string" || !VERSION_PATTERN.test(version)) {
      return { error: "PyPI answer has no usable info.version" };
    }
    return { version };
  } catch (error) {
    return { error: `PyPI lookup failed: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/** Double quotes group text within an argv word. Backslashes are literal, including on Windows. */
function verifyArgv(verifyCmd: string): [string, string[]] {
  if (verifyCmd.split('"').length % 2 === 0) {
    throw new Error("Invalid verify_cmd: unterminated double quote.");
  }
  const words = verifyCmd.match(/(?:[^\s"]+|"[^"]*")+/g) ?? [];
  const [bin = "", ...args] = words.map((word) => word.replaceAll('"', ""));
  return [bin, args];
}

async function checkCliPackage(
  env: SyncEnv,
  fetchImpl: SyncFetch,
  pkg: CliPackageSource,
  cwd: string,
): Promise<CliPackageStatus> {
  const [verifyBin, verifyArgs] = verifyArgv(pkg.verify_cmd);
  const verify = verifyBin
    ? await env.run(verifyBin, verifyArgs, { cwd })
    : { exitCode: 1, stdout: "", stderr: "" };
  const installedVersion =
    verify.exitCode === 0 ? verify.stdout.trim().split("\n")[0] : undefined;

  let latestVersion: string | undefined;
  let latestVersionError: string | undefined;
  if (pkg.manager === "npm") {
    const res = await env.run("npm", ["view", "--", pkg.package, "version"], { cwd });
    if (res.exitCode === 0) latestVersion = res.stdout.trim();
    else latestVersionError = `npm view failed: ${res.stderr.trim()}`;
  } else {
    const found = await latestPypiVersion(fetchImpl, pkg.package);
    if ("version" in found) latestVersion = found.version;
    else latestVersionError = found.error;
  }

  const updateAvailable = Boolean(
    latestVersion && (!installedVersion || !installedVersion.includes(latestVersion)),
  );
  return {
    id: pkg.id,
    manager: pkg.manager,
    package: pkg.package,
    ...(installedVersion ? { installedVersion } : {}),
    ...(latestVersion ? { latestVersion } : {}),
    ...(latestVersionError ? { latestVersionError } : {}),
    updateAvailable,
  };
}

export async function runCoopSync(opts: SyncRunOptions): Promise<SyncRunReport> {
  const manifest = await loadUpstreamsManifest(opts.manifestPath);
  const lockfile = await loadLockfile(opts.lockfilePath);
  const machineDir = opts.machineDir ?? defaultMachineDir();

  const sources: SkillRepoSource[] = manifest.skill_repos.map((r) => ({
    id: r.id,
    repo: r.repo,
    ref: r.ref,
    paths: r.paths,
    trustTier: r.trust_tier,
    autoCheck: r.auto_check ?? true,
  }));

  const remoteShas: Record<string, string> = {};
  for (const src of sources) {
    remoteShas[src.id] = await queryRemoteSha(opts.env, src.repo, src.ref, opts.cwd);
  }

  const skillChecks = diffUpstreamShas(sources, lockfile, remoteShas);
  const updatedRepos: string[] = [];
  const validationErrors: string[] = [];
  let lockfileWritten = false;

  if (!opts.checkOnly) {
    const nowIso = new Date().toISOString();
    for (const check of skillChecks) {
      const src = sources.find((s) => s.id === check.id)!;
      if (!check.updateAvailable) {
        // The lockfile is current but this machine's checkout is missing, half-made or on another
        // commit. Check out the locked commit; the lockfile is unchanged.
        if (!opts.lockOnly && check.currentSha && check.currentSha === check.remoteSha) {
          const targetDir = upstreamCheckoutDir(machineDir, src.id);
          if (!(await checkoutIsAt(opts.env, targetDir, check.currentSha, opts.cwd))) {
            await sparseCheckoutRepo(opts.env, src, targetDir, check.currentSha, opts.cwd);
          }
        }
        continue;
      }

      if (!opts.lockOnly) {
        const targetDir = upstreamCheckoutDir(machineDir, src.id);
        await sparseCheckoutRepo(opts.env, src, targetDir, check.remoteSha, opts.cwd);
      }

      lockfile.skill_repos[src.id] = {
        id: src.id,
        repo: src.repo,
        ref: src.ref,
        commitSha: check.remoteSha,
        syncedAt: nowIso,
      };
      updatedRepos.push(src.id);
    }

    if (updatedRepos.length > 0) {
      await fs.mkdir(path.dirname(opts.lockfilePath), { recursive: true });
      await fs.writeFile(opts.lockfilePath, `${JSON.stringify(lockfile, null, 2)}\n`, "utf8");
      lockfileWritten = true;
    }
  }

  const cliChecks: CliPackageStatus[] = [];
  const updatedClis: string[] = [];
  if (!opts.lockOnly) {
    for (const pkg of manifest.cli_packages ?? []) {
      const status = await checkCliPackage(opts.env, opts.fetch ?? globalThis.fetch, pkg, opts.cwd);
      cliChecks.push(status);

      if (!opts.checkOnly && opts.installTools && status.updateAvailable) {
        const up =
          pkg.manager === "npm"
            ? await opts.env.run("npm", ["install", "-g", "--", `${pkg.package}@${pkg.channel}`], { cwd: opts.cwd })
            : await opts.env.run("pipx", ["upgrade", "--", pkg.package], { cwd: opts.cwd });
        if (up.exitCode === 0) {
          updatedClis.push(pkg.id);
        } else {
          validationErrors.push(`Failed upgrading ${pkg.id}: ${up.stderr.trim()}`);
        }
      }
    }
  }

  return {
    skillChecks,
    cliChecks,
    updatedRepos,
    updatedClis,
    lockfileWritten,
    validationErrors,
  };
}
