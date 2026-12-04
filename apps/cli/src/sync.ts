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
import type { ExecutionEnv } from "@coop/policy";
import { buildCommand } from "@coop/tools-coop";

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
  updateAvailable: boolean;
}

export interface SyncRunOptions {
  manifestPath: string;
  lockfilePath: string;
  machineDir?: string;
  checkOnly?: boolean;
  lockOnly?: boolean;
  installTools?: boolean;
  env: ExecutionEnv;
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

export async function loadUpstreamsManifest(manifestPath: string): Promise<UpstreamsManifest> {
  const raw = await fs.readFile(manifestPath, "utf8");
  const parsed = parseYaml(raw) as UpstreamsManifest;
  if (!parsed || parsed.schema_version !== 1 || !Array.isArray(parsed.skill_repos)) {
    throw new Error(`Invalid upstreams manifest at ${manifestPath}`);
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
  env: ExecutionEnv,
  repo: string,
  ref: string,
  cwd: string,
): Promise<string> {
  const cmd = buildCommand("git", ["ls-remote", repo, ref]);
  const res = await env.exec(cmd, { cwd });
  if (res.exitCode !== 0) {
    throw new Error(`git ls-remote failed for ${repo} (${ref}): ${res.stderr.trim()}`);
  }
  return parseLsRemoteSha(res.stdout);
}

async function sparseCheckoutRepo(
  env: ExecutionEnv,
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
    const cloneCmd = buildCommand("git", [
      "clone",
      "--filter=blob:none",
      "--no-checkout",
      "--sparse",
      src.repo,
      targetDir,
    ]);
    const r = await env.exec(cloneCmd, { cwd });
    if (r.exitCode !== 0) {
      throw new Error(`git clone failed for ${src.id}: ${r.stderr.trim()}`);
    }
  } else {
    const fetchCmd = buildCommand("git", ["-C", targetDir, "fetch", "--depth", "1", "origin", commitSha]);
    const r = await env.exec(fetchCmd, { cwd });
    if (r.exitCode !== 0) {
      throw new Error(`git fetch failed for ${src.id}: ${r.stderr.trim()}`);
    }
  }

  const sparsePaths = src.paths.filter((p) => p && p !== "/");
  if (sparsePaths.length > 0) {
    const sparseCmd = buildCommand("git", [
      "-C",
      targetDir,
      "sparse-checkout",
      "set",
      ...sparsePaths,
    ]);
    const r = await env.exec(sparseCmd, { cwd });
    if (r.exitCode !== 0) {
      throw new Error(`git sparse-checkout failed for ${src.id}: ${r.stderr.trim()}`);
    }
  }

  const checkoutCmd = buildCommand("git", ["-C", targetDir, "checkout", "--force", commitSha]);
  const co = await env.exec(checkoutCmd, { cwd });
  if (co.exitCode !== 0) {
    throw new Error(`git checkout ${commitSha} failed for ${src.id}: ${co.stderr.trim()}`);
  }
}

async function checkCliPackage(
  env: ExecutionEnv,
  pkg: CliPackageSource,
  cwd: string,
): Promise<CliPackageStatus> {
  const verify = await env.exec(pkg.verify_cmd, { cwd });
  const installedVersion =
    verify.exitCode === 0 ? verify.stdout.trim().split("\n")[0] : undefined;

  let latestVersion: string | undefined;
  if (pkg.manager === "npm") {
    const res = await env.exec(buildCommand("npm", ["view", pkg.package, "version"]), { cwd });
    if (res.exitCode === 0) latestVersion = res.stdout.trim();
  } else {
    const res = await env.exec(
      buildCommand("python3", [
        "-c",
        `import json,urllib.request;print(json.loads(urllib.request.urlopen("https://pypi.org/pypi/${pkg.package}/json",timeout=10).read())["info"]["version"])`,
      ]),
      { cwd },
    );
    if (res.exitCode === 0) latestVersion = res.stdout.trim();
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
      if (!check.updateAvailable) continue;
      const src = sources.find((s) => s.id === check.id)!;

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
      const status = await checkCliPackage(opts.env, pkg, opts.cwd);
      cliChecks.push(status);

      if (!opts.checkOnly && opts.installTools && status.updateAvailable) {
        const upgradeCmd =
          pkg.manager === "npm"
            ? buildCommand("npm", ["install", "-g", `${pkg.package}@${pkg.channel}`])
            : buildCommand("pipx", ["upgrade", pkg.package]);
        const up = await opts.env.exec(upgradeCmd, { cwd: opts.cwd });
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
