import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { isInside } from "./inside.ts";
import { localPathProblem } from "./project-file.ts";

export class GuardedReadError extends Error {}

/** Read a regular local file within an allowed root, with a byte limit before and during the read. */
export async function readGuardedText(file: string, roots: readonly string[], maxBytes: number): Promise<string> {
  return (await readGuardedBytes(file, roots, maxBytes)).toString("utf8");
}

/** Keep the exact bytes when a guarded change needs a backup or rollback. */
export async function readGuardedBytes(file: string, roots: readonly string[], maxBytes: number): Promise<Buffer> {
  if (localPathProblem(file) || /[\p{Cc}]/u.test(file) ||
    file.split(/[\\/]/).some((part) => part !== "." && part !== ".." && /[. ]$/.test(part))) {
    throw new GuardedReadError("invalid local file path");
  }
  const target = path.resolve(file);
  const candidates = roots.filter((root) => !localPathProblem(root) && isInside(root, target));
  if (candidates.length === 0) throw new GuardedReadError("file is outside the allowed roots");
  const realRoots = await Promise.all(candidates.map((root) => fs.realpath(root)));
  const parent = await fs.realpath(path.dirname(target));
  const withinRoot = async (real: string): Promise<boolean> => {
    for (const root of realRoots) {
      if (!isInside(root, real)) continue;
      if (process.platform !== "win32" || real === root || real.startsWith(root.endsWith(path.sep) ? root : root + path.sep)) return true;
      // A Windows directory can opt into case sensitivity. Compare the ancestor's identity.
      let ancestor = real;
      for (const _ of path.relative(root, real).split(path.sep).filter(Boolean)) ancestor = path.dirname(ancestor);
      const [expected, actual] = await Promise.all([fs.stat(root), fs.stat(ancestor)]);
      if (expected.dev === actual.dev && expected.ino !== 0 && expected.ino === actual.ino) return true;
    }
    return false;
  };
  const outside = () => new GuardedReadError("file is outside the allowed roots");
  if (!(await withinRoot(parent))) throw outside();
  const before = await fs.lstat(target);
  if (!before.isFile()) throw new GuardedReadError("file is not a regular file");
  const real = await fs.realpath(target);
  if (!(await withinRoot(real))) throw outside();
  const tooLarge = () => new GuardedReadError(`file is larger than ${maxBytes} bytes`);
  if (before.size > maxBytes) throw tooLarge();

  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const handle = await fs.open(real, flags);
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || await fs.realpath(real) !== real) {
      throw new GuardedReadError("file changed before it could be read");
    }
    if (opened.size > maxBytes) throw tooLarge();
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes - total + 1));
      const { bytesRead } = await handle.read(chunk);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) throw tooLarge();
      chunks.push(chunk.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, total);
  } finally {
    await handle.close();
  }
}
