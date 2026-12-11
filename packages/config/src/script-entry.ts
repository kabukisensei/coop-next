import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Whether the module at `moduleUrl` is the script being run (`argv1` is `process.argv[1]`): "run";
 * imported by another script: "imported"; or a script of this file's name was run but its path does
 * not match: "unrecognised", which must never pass as an empty run. Paths are compared after
 * following links (an npm bin is usually a symlink) and, on win32, ignoring case (a drive letter
 * typed `c:` against `C:`, a directory typed in another case).
 */
export function scriptEntry(
  argv1: string | undefined,
  moduleUrl: string,
  platform: NodeJS.Platform = process.platform,
): "run" | "imported" | "unrecognised" {
  if (!argv1) return "imported";
  const win = platform === "win32";
  const paths = win ? path.win32 : path.posix;
  const real = (p: string) => {
    try {
      return realpathSync.native(p);
    } catch {
      return p;
    }
  };
  const fold = (p: string) => (win ? p.toLowerCase() : p);
  const self = fileURLToPath(moduleUrl, { windows: win });
  const ran = paths.resolve(argv1);
  if (fold(real(ran)) === fold(real(self))) return "run";
  return fold(paths.basename(ran)) === fold(paths.basename(self)) ? "unrecognised" : "imported";
}
