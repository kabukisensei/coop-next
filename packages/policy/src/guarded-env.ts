import fs from "node:fs/promises";
import path from "node:path";
import type { ResolvedScope, VerifiedRoot } from "@coop/config";
import type { ExecutionEnv } from "./types.ts";

export class GuardedEnvError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GuardedEnvError";
  }
}

/**
 * Whether `target` is `root` or inside it. Uses `relative()` rather than a string prefix, so a
 * filesystem root (`/`, `C:\`) works, and compares case-insensitively for win32 paths.
 * `p` is injectable so win32 behaviour is testable on any OS.
 */
export function isPathInside(root: string, target: string, p: path.PlatformPath = path): boolean {
  let r = p.resolve(root);
  let t = p.resolve(target);
  if (p.sep === "\\") {
    r = r.toLowerCase();
    t = t.toLowerCase();
  }
  const rel = p.relative(r, t);
  return rel === "" || (!p.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${p.sep}`));
}

function pathComponents(s: string, p: path.PlatformPath = path): string[] {
  return p.resolve(s).split(p.sep).filter(Boolean);
}

/**
 * Where `target` sits relative to `root`, by name alone: `"exact"` (inside, the root's components spelled
 * the same), `"case-only"` (inside only if case is ignored: the caller must establish that it is the same
 * directory), or `"outside"`. `p` is injectable so win32 paths are testable on any OS.
 */
export function rootContainment(root: string, target: string, p: path.PlatformPath = path): "exact" | "case-only" | "outside" {
  const r = pathComponents(root, p);
  const t = pathComponents(target, p);
  if (t.length < r.length) return "outside";
  if (r.every((c, i) => c === t[i])) return "exact";
  if (r.every((c, i) => c.toLowerCase() === t[i]!.toLowerCase())) return "case-only";
  return "outside";
}

/**
 * The roots that decide containment: every root that is not (lexically) inside another root. A root
 * inside another one (a declared repository subdirectory below the repository that holds .coop/) can
 * add nothing while it is a plain directory, and once it is replaced by a link, resolving it on its
 * own would admit the link's outside target. So it stays metadata; the enclosing root decides.
 */
export function containmentRoots(roots: readonly string[], p: path.PlatformPath = path): string[] {
  // Shortest first, and a root is kept only if no kept root holds it: two spellings of one directory
  // (C:\Repo, C:\repo) keep the first, where comparing each with every other would drop both.
  const resolved = roots.map((r) => p.resolve(r)).sort((a, b) => a.length - b.length);
  const kept: string[] = [];
  for (const r of resolved) if (!kept.some((k) => isPathInside(k, r, p))) kept.push(r);
  return kept;
}

/**
 * Throws GuardedEnvError unless the verified root still is what it was verified as: its path resolves
 * to itself (no link put in its place or above it) and names the same directory (device and inode, when
 * the file system reports them). Moving the checkout, or replacing it by a junction or another
 * directory, stops every write instead of following it.
 */
export async function assertRootUnchanged(root: VerifiedRoot): Promise<void> {
  let real: string;
  let stat: { dev: bigint; ino: bigint };
  try {
    real = await fs.realpath(root.path);
    stat = await fs.stat(root.path, { bigint: true });
  } catch (error) {
    throw new GuardedEnvError(`The repository root can no longer be resolved (${errorCode(error) ?? String(error)}); refusing the write.`);
  }
  const sameIdentity = root.ino === undefined || (String(stat.dev) === root.dev && String(stat.ino) === root.ino);
  // A case-only rename of the same directory (same identity, new canonical spelling) is still the root.
  const renamedCase = root.ino !== undefined && real.toLowerCase() === root.path.toLowerCase();
  if ((real !== root.path && !renamedCase) || !sameIdentity) {
    throw new GuardedEnvError("The repository root changed since the session opened (moved, or replaced by a link or another directory); refusing the write.");
  }
}

/**
 * Whether the real path `real` is inside the write authority: the verified root when the scope has one
 * (checked unchanged first), else the enclosing roots of `roots`, each resolved now.
 */
export async function insideWriteRoots(real: string, roots: readonly string[], authority: VerifiedRoot | undefined): Promise<boolean> {
  if (authority) {
    await assertRootUnchanged(authority);
    const by = rootContainment(authority.path, real);
    if (by !== "case-only") return by === "exact";
    // Inside only when case is ignored. Names need not ignore case everywhere (a case-sensitive Windows
    // directory can hold Repo and repo side by side), so the directory at the root's depth must be the
    // verified root itself, by identity. No identity, or no such directory: refused.
    let at = real;
    while (pathComponents(at).length > pathComponents(authority.path).length) at = path.dirname(at);
    if (authority.ino === undefined) return false;
    const stat = await fs.stat(at, { bigint: true }).catch(() => undefined);
    return stat !== undefined && String(stat.dev) === authority.dev && String(stat.ino) === authority.ino;
  }
  const realRoots = await Promise.all(containmentRoots(roots).map((r) => realPathOfNearestAncestor(r)));
  return realRoots.some((root) => isPathInside(root, real));
}

/** The real path of the first allowed write root that holds `real`, or undefined. */
async function enclosingRealRoot(real: string, roots: readonly string[]): Promise<string | undefined> {
  for (const root of containmentRoots(roots)) {
    const realRoot = await realPathOfNearestAncestor(root);
    if (isPathInside(realRoot, real)) return realRoot;
  }
  return undefined;
}

/**
 * Whether `real`, below `root`, names or passes through a `.git` entry: the directory git keeps its
 * objects, config (which may hold a token) and hooks in (a hook is a script git runs on the next
 * commit), or the `.git` file of a worktree or submodule. Matched without case and, as Windows reads
 * names, without trailing dots or spaces or an alternate stream (`.git.`, `.git::$DATA`), on every OS.
 * `.github`, `.gitignore` and `.gitattributes` are ordinary files and stay writable.
 */
export function passesThroughGitDir(root: string, real: string, p: path.PlatformPath = path): boolean {
  const below = pathComponents(real, p).slice(pathComponents(root, p).length);
  return below.some((c) => c.replace(/:.*$/, "").replace(/[. ]+$/, "").toLowerCase() === ".git");
}

/**
 * Where a backup of `resolved` goes below `<backups>/<stamp>/`: its path relative to the first
 * allowed root that contains it. Never absolute and never `..`-relative (on Windows `relative()`
 * across drives returns an absolute `D:\\…`, which is illegal mid-path): without a containing root
 * the fallback is the absolute path with its root made a plain segment (`D:\\x` → `D\\x`).
 */
export function backupRelativePath(
  roots: readonly string[],
  resolved: string,
  p: path.PlatformPath = path,
): string {
  const root = roots.find((r) => isPathInside(r, resolved, p));
  if (root) {
    const rel = p.relative(p.resolve(root), resolved);
    if (rel && !p.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${p.sep}`)) return rel;
  }
  const { root: fsRoot } = p.parse(resolved);
  const head = fsRoot.replace(/[:\\/]+/g, "_").replace(/^_+|_+$/g, "") || "root";
  return p.join(head, resolved.slice(fsRoot.length));
}

/**
 * Whether file names ignore case in existing directory `dir` (a real path): the same path with every
 * letter's case swapped reaches the same directory (same device and inode). A path with no letters,
 * or a file system that reports no identity, counts as case-sensitive, so nothing is folded then.
 */
export async function namesIgnoreCase(dir: string): Promise<boolean> {
  const swapped = [...dir].map((c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase())).join("");
  if (swapped === dir) return false;
  try {
    const [a, b] = await Promise.all([fs.stat(dir, { bigint: true }), fs.stat(swapped, { bigint: true })]);
    return a.ino !== 0n && a.dev === b.dev && a.ino === b.ino;
  } catch {
    return false; // the other spelling does not exist: case matters here
  }
}

const MAX_SYMLINK_HOPS = 40;

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

/** Only "this component does not exist (yet)" lets resolution walk up; anything else fails closed. */
function isMissing(error: unknown): boolean {
  const code = errorCode(error);
  return code === "ENOENT" || code === "ENOTDIR";
}

function unresolvable(p: string, error: unknown): GuardedEnvError {
  return new GuardedEnvError(`Cannot resolve the real path of ${p} (${errorCode(error) ?? String(error)}); refusing the write.`);
}

/**
 * The path the OS will really touch for `p`. An existing path is `realpath`. Otherwise the path is
 * walked left to right the way the kernel does: each existing component goes through `realpath`
 * (so Windows case and 8.3 names come out canonical), a dangling symlink is replaced by its target's
 * components (from the link's real directory, or from the target's root), and `..` pops the path
 * resolved so far, never the raw link text. Components after the first missing one are appended.
 * More than 40 links (a loop), `..` after a missing component, or any error other than
 * ENOENT/ENOTDIR (EACCES, ELOOP, …) throws GuardedEnvError instead of guessing.
 */
export async function realPathOfNearestAncestor(p: string): Promise<string> {
  return walkRealPath(path.resolve(p), p);
}

/**
 * The path a process opening `p` from `cwd` really reaches, by the OS's own rule for `..`. POSIX
 * applies `..` to the directory a link led to (`dirlink/../x` is next to dirlink's target, not to
 * dirlink), so `p` is not normalised by its text first: `realpath` and the walk of
 * `realPathOfNearestAncestor` resolve each `..` after the links before it. Windows removes `..` from
 * the name before opening it, so there it is `realPathOfNearestAncestor(path.resolve(cwd, p))`.
 */
export async function realPathAsOpened(p: string, cwd: string): Promise<string> {
  if (process.platform === "win32") return realPathOfNearestAncestor(path.resolve(cwd, p));
  return walkRealPath(path.isAbsolute(p) ? p : `${path.resolve(cwd)}/${p}`, p);
}

/** `realPathOfNearestAncestor` on an absolute path taken as spelled (`..` and `.` still in it). */
async function walkRealPath(abs: string, p: string): Promise<string> {
  try {
    return await fs.realpath(abs);
  } catch (error) {
    if (!isMissing(error)) throw unresolvable(abs, error);
  }
  const components = (s: string) => s.split(path.sep === "\\" ? /[\\/]+/ : /\/+/).filter(Boolean);
  let resolved = path.parse(abs).root;
  const todo = components(abs.slice(resolved.length));
  let missing = false;
  let hops = 0;
  for (let name = todo.shift(); name !== undefined; name = todo.shift()) {
    if (name === ".") continue;
    if (name === "..") {
      if (missing) throw unresolvable(p, new Error("'..' after a missing component"));
      resolved = path.dirname(resolved);
      continue;
    }
    const next = path.join(resolved, name);
    if (missing) {
      resolved = next;
      continue;
    }
    try {
      resolved = await fs.realpath(next);
      continue;
    } catch (error) {
      if (!isMissing(error)) throw unresolvable(next, error);
    }
    let stat: Awaited<ReturnType<typeof fs.lstat>> | undefined;
    try {
      stat = await fs.lstat(next);
    } catch (error) {
      if (!isMissing(error)) throw unresolvable(next, error);
    }
    if (!stat) {
      missing = true;
      resolved = next;
      continue;
    }
    // lstat sees it but realpath does not, and it is not a link (a race, or something odd): do not guess.
    if (!stat.isSymbolicLink()) throw unresolvable(next, new Error("realpath failed on an existing entry"));
    if (++hops > MAX_SYMLINK_HOPS) {
      throw new GuardedEnvError(`Too many symbolic links resolving ${p} (loop?); refusing the write.`);
    }
    let target: string;
    try {
      target = await fs.readlink(next);
    } catch (error) {
      throw unresolvable(next, error);
    }
    // A dangling link: continue with its target, from the link's (real) directory or its root.
    const targetRoot = path.parse(target).root;
    if (targetRoot) resolved = path.parse(path.resolve(resolved, target)).root;
    todo.unshift(...components(target.slice(targetRoot.length)));
  }
  return resolved;
}

const SENSITIVE_ENV_KEY = /(TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY|COOKIE|BEARER)/i;

/** Drops credential-looking variables from a subprocess environment. */
export function sanitizeExecEnv(
  baseEnv: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const sanitized: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (!SENSITIVE_ENV_KEY.test(k)) {
      sanitized[k] = v;
    }
  }
  return sanitized;
}

/**
 * Data-plane enforcement wrapper around pi-durable's ExecutionEnv:
 * 1. Enforces repository path boundaries on every write.
 * 2. Automatically snapshots existing files to <client>/backups/<timestamp>/ before writes.
 * 3. Strips sensitive env vars from generic subprocesses unless explicitly scoped.
 */
export class GuardedEnv implements ExecutionEnv {
  private readonly inner: ExecutionEnv;
  private readonly scope: ResolvedScope;

  constructor(inner: ExecutionEnv, scope: ResolvedScope) {
    this.inner = inner;
    this.scope = scope;
  }

  /**
   * Throws GuardedEnvError unless `filePath` is inside the write authority, judged on real paths: the
   * target's nearest existing ancestor goes through `realpath`, so a symlink inside the repository
   * cannot point a write outside it. With `scope.writeAuthority`, the target is compared with that
   * verified root, which must still be the same directory; without one, with the enclosing roots of
   * `allowedWriteRoots`, resolved now.
   */
  async assertWithinAllowedRoots(filePath: string): Promise<string> {
    const resolved = path.resolve(filePath);
    const real = await realPathOfNearestAncestor(resolved);
    // One authority: the root verified when the scope was resolved (else only the enclosing roots, so a
    // declared subdirectory turned into a link never becomes a root of its own).
    const allowed = await insideWriteRoots(real, this.scope.allowedWriteRoots, this.scope.writeAuthority);
    if (!allowed) {
      throw new GuardedEnvError(
        `Write blocked outside declared repository boundaries: ${resolved}`,
      );
    }
    const root = this.scope.writeAuthority?.path ?? (await enclosingRealRoot(real, this.scope.allowedWriteRoots));
    if (root !== undefined && passesThroughGitDir(root, real)) {
      throw new GuardedEnvError(
        `Write blocked inside the repository's .git directory (git's own state, hooks and config): ${resolved}`,
      );
    }
    return resolved;
  }

  private async backupBeforeWrite(resolvedPath: string): Promise<string | undefined> {
    try {
      // lstat: a symlink is not followed, so its target is never copied into the backups.
      const stat = await fs.lstat(resolvedPath);
      if (!stat.isFile()) return undefined; // Directories, symlinks etc. are not snapshotted
    } catch {
      return undefined; // New file; nothing to back up
    }

    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const safeRel = backupRelativePath(this.scope.allowedWriteRoots, resolvedPath);
    const backupPath = path.join(this.scope.paths.backupsDir, stamp, safeRel);

    await fs.mkdir(path.dirname(backupPath), { recursive: true });
    await fs.copyFile(resolvedPath, backupPath);
    return backupPath;
  }

  /**
   * Data-plane gate for any mutation of `filePath`: throws GuardedEnvError outside the
   * declared repository roots, then snapshots an existing file to <client>/backups/<timestamp>/.
   * Callers that write through another environment (e.g. pi-durable's) run this first.
   */
  async guardWrite(filePath: string): Promise<{ resolved: string; backupPath?: string }> {
    const resolved = await this.assertWithinAllowedRoots(filePath);
    const backupPath = await this.backupBeforeWrite(resolved);
    return backupPath ? { resolved, backupPath } : { resolved };
  }

  async readFile(filePath: string): Promise<string> {
    return this.inner.readFile(filePath);
  }

  async writeFile(filePath: string, content: string): Promise<void> {
    const { resolved } = await this.guardWrite(filePath);
    await this.inner.writeFile(resolved, content);
  }

  async exec(
    command: string,
    options?: {
      cwd?: string;
      env?: Record<string, string | undefined>;
      /** Scoped launch-time tokens (e.g., az bearer token for Fabric CLI/MCP). */
      scopedEnv?: Record<string, string>;
    },
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const sanitizedEnv = sanitizeExecEnv(options?.env ?? process.env);
    const finalEnv = { ...sanitizedEnv, ...(options?.scopedEnv ?? {}) };
    return this.inner.exec(command, {
      ...(options?.cwd ? { cwd: options.cwd } : {}),
      env: finalEnv,
    });
  }
}
