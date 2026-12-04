import fs from "node:fs/promises";
import path from "node:path";
import type { ResolvedScope } from "@coop/config";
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
 * The path the OS will really touch for `p`: `realpath` of the nearest existing ancestor with the
 * missing tail re-appended. A dangling symlink is followed with `readlink` (relative targets resolve
 * against the link's real directory), so a link to a not-yet-existing file outside the repository
 * is judged by where it points, not where it sits. More than 40 hops (a loop) or any error other
 * than ENOENT/ENOTDIR (EACCES, ELOOP, …) throws GuardedEnvError instead of guessing.
 */
export async function realPathOfNearestAncestor(p: string): Promise<string> {
  let existing = path.resolve(p);
  const tail: string[] = [];
  let hops = 0;
  for (;;) {
    try {
      return path.join(await fs.realpath(existing), ...tail);
    } catch (error) {
      if (!isMissing(error)) throw unresolvable(existing, error);
    }
    let stat: Awaited<ReturnType<typeof fs.lstat>> | undefined;
    try {
      stat = await fs.lstat(existing);
    } catch (error) {
      if (!isMissing(error)) throw unresolvable(existing, error);
    }
    if (stat?.isSymbolicLink()) {
      // A dangling link: follow it to where a write through it would land.
      if (++hops > MAX_SYMLINK_HOPS) {
        throw new GuardedEnvError(`Too many symbolic links resolving ${p} (loop?); refusing the write.`);
      }
      let target: string;
      let dir: string;
      try {
        target = await fs.readlink(existing);
        dir = await fs.realpath(path.dirname(existing));
      } catch (error) {
        throw unresolvable(existing, error);
      }
      existing = path.resolve(dir, target);
      continue;
    }
    // lstat sees it but realpath does not (a race, or something odd): do not guess.
    if (stat) throw unresolvable(existing, new Error("realpath failed on an existing entry"));
    const parent = path.dirname(existing);
    if (parent === existing) throw unresolvable(p, new Error("no existing ancestor"));
    tail.unshift(path.basename(existing));
    existing = parent;
  }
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
   * Throws GuardedEnvError unless `filePath` is inside an allowed root, judged on real paths: the
   * nearest existing ancestor (of the target and of each root) goes through `realpath`, so a
   * symlink inside the repository cannot point a write outside it.
   */
  async assertWithinAllowedRoots(filePath: string): Promise<string> {
    const resolved = path.resolve(filePath);
    const real = await realPathOfNearestAncestor(resolved);
    const roots = await Promise.all(this.scope.allowedWriteRoots.map((r) => realPathOfNearestAncestor(path.resolve(r))));
    const allowed = roots.some((root) => isPathInside(root, real));
    if (!allowed) {
      throw new GuardedEnvError(
        `Write blocked outside declared repository boundaries: ${resolved}`,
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
