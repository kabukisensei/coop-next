import path from "node:path";

/**
 * Whether `target` is `root` or inside it. Uses `relative()` rather than a string prefix, so a
 * filesystem root works, and compares case-insensitively for win32 paths. Internal to the package.
 */
export function isInside(root: string, target: string, p: path.PlatformPath = path): boolean {
  let r = p.resolve(root);
  let t = p.resolve(target);
  if (p.sep === "\\") {
    r = r.toLowerCase();
    t = t.toLowerCase();
  }
  const rel = p.relative(r, t);
  return rel === "" || (!p.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${p.sep}`));
}
