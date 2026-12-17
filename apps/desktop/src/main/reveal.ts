import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import type { RevealResult } from "../shared/bridge.ts";

/** Returns the file's canonical path for use by the host alone. */
export function resolveReveal(repoRoot: string, raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length > 1024 || /[:\\\0]/.test(raw)) return undefined;
  const segments = raw.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return undefined;
  try {
    const root = realpathSync.native(repoRoot);
    const file = realpathSync.native(path.join(root, ...segments));
    const relative = path.relative(root, file);
    if (relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return undefined;
    return statSync(file).isFile() ? file : undefined;
  } catch {
    return undefined;
  }
}

export function revealArtifact(
  repoRoot: string | undefined,
  raw: unknown,
  showItemInFolder: (file: string) => void,
): RevealResult {
  if (repoRoot === undefined) return { ok: false, message: "No session is open." };
  const file = resolveReveal(repoRoot, raw);
  if (file === undefined) return { ok: false, message: "That file is unavailable in this project." };
  try {
    showItemInFolder(file);
    return { ok: true };
  } catch {
    return { ok: false, message: "The file manager could not show that file." };
  }
}
