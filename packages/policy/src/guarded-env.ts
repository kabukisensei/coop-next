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

const SENSITIVE_ENV_KEY = /(TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY|COOKIE|BEARER)/i;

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
    const allowed = this.scope.allowedWriteRoots.some((root) => {
      const normalizedRoot = path.resolve(root);
      return (
        resolved === normalizedRoot ||
        resolved.startsWith(`${normalizedRoot}${path.sep}`)
      );
    });
    if (!allowed) {
      throw new GuardedEnvError(
        `Write blocked outside declared repository boundaries: ${resolved}`,
      );
    }
    return resolved;
  }

  private async backupBeforeWrite(resolvedPath: string): Promise<string | undefined> {
    try {
      await fs.access(resolvedPath);
    } catch {
      return undefined; // New file; nothing to back up
    }

    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const rel = path.relative(
      this.scope.allowedWriteRoots[0] ?? path.dirname(resolvedPath),
      resolvedPath,
    );
    const safeRel = rel.startsWith("..") ? path.basename(resolvedPath) : rel;
    const backupPath = path.join(this.scope.paths.backupsDir, stamp, safeRel);

    await fs.mkdir(path.dirname(backupPath), { recursive: true });
    await fs.copyFile(resolvedPath, backupPath);
    return backupPath;
  }

  async readFile(filePath: string): Promise<string> {
    return this.inner.readFile(filePath);
  }

  async writeFile(filePath: string, content: string): Promise<void> {
    const resolved = this.assertWithinAllowedRoots(filePath);
    await this.backupBeforeWrite(resolved);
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
    const baseEnv = options?.env ?? process.env;
    const sanitizedEnv: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(baseEnv)) {
      if (!SENSITIVE_ENV_KEY.test(k)) {
        sanitizedEnv[k] = v;
      }
    }
    const finalEnv = { ...sanitizedEnv, ...(options?.scopedEnv ?? {}) };
    return this.inner.exec(command, {
      ...(options?.cwd ? { cwd: options.cwd } : {}),
      env: finalEnv,
    });
  }
}
