import fs from "node:fs/promises";
import path from "node:path";
import type { VerifiedRoot } from "./types.ts";

/**
 * Verifies a repository root once: its real path (every link resolved) and the directory's identity.
 * Throws the file system's error (ENOENT, ENOTDIR, EACCES, ...) when it cannot be resolved or is no
 * directory; never falls back to the spelling given. An inode of 0 means the file system reports no
 * identity: the root is then checked by path only.
 */
export async function verifyRepositoryRoot(root: string): Promise<VerifiedRoot> {
  const real = await fs.realpath(path.resolve(root));
  const stat = await fs.stat(real, { bigint: true });
  if (!stat.isDirectory()) throw Object.assign(new Error(`Not a directory: ${real}`), { code: "ENOTDIR" });
  return stat.ino === 0n ? { path: real } : { path: real, dev: String(stat.dev), ino: String(stat.ino) };
}
