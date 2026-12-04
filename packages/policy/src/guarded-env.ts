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

  private assertWithinAllowedRoots(filePath: string): string {
    const resolved = path.resolve(filePath);
    const allowed = this.scope.allowedWriteRoots.some((root) => isPathInside(root, resolved));
    if (!allowed) {
      throw new GuardedEnvError(
        `Write blocked outside declared repository boundaries: ${resolved}`,
      );
    }
    return resolved;
  }

  private async backupBeforeWrite(resolvedPath: string): Promise<string | undefined> {
    try {
      const stat = await fs.stat(resolvedPath);
      if (!stat.isFile()) return undefined; // Directories etc. are not snapshotted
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
    const resolved = this.assertWithinAllowedRoots(filePath);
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
