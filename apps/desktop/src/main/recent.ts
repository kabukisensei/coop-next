import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { localPathProblem } from "@coop/config";
import type { RecentClient } from "../shared/bridge.ts";

/** How many client folders are remembered. */
export const MAX_RECENT = 5;

/**
 * Why `p` may not be opened as a client folder, from its text alone (no filesystem call: nothing is
 * read or connected to), or undefined. `localPathProblem` (no UNC or device path, no
 * drive-relative `C:repo`, no device name), and on Windows a local drive path (`C:\` or `C:/`): no
 * rooted `\repo` either. A relative folder is taken from the working directory first, so one under a
 * UNC working directory is refused too. The daemon's own rule for `repoRoot`, applied before the host
 * resolves or reads anything.
 */
export function clientPathProblem(p: string, platform: NodeJS.Platform = process.platform): string | undefined {
  if (typeof p !== "string" || p.trim() === "" || p.includes("\u0000")) return "is not a folder path";
  const lexical = localPathProblem(p);
  if (lexical) return lexical;
  if (platform === "win32") {
    const full = path.win32.isAbsolute(p) ? p : path.win32.resolve(p);
    if (!/^[A-Za-z]:[\\/]/.test(full) || localPathProblem(full)) return "is not on a local drive (such as C:\\work\\acme)";
  }
  return undefined;
}

/**
 * One spelling per folder, so the same folder is remembered once. On Windows the drive letter, case,
 * separators and a trailing separator vary freely (`c:/Work/acme/` is `C:\work\acme`); elsewhere the
 * path is resolved and its trailing separator dropped. Returns undefined for a path that is not
 * absolute (nothing relative is remembered) or that `clientPathProblem` refuses (no UNC share, device
 * or drive-relative path is remembered, on Windows only drive paths).
 */
export function normalizeClientPath(p: string, platform: NodeJS.Platform = process.platform): string | undefined {
  const lib = platform === "win32" ? path.win32 : path.posix;
  if (typeof p !== "string" || p.trim() === "" || p.includes("\u0000") || !lib.isAbsolute(p) || clientPathProblem(p, platform)) return undefined;
  let out = lib.resolve(p);
  const root = lib.parse(out).root;
  while (out.length > root.length && (out.endsWith(lib.sep) || (platform === "win32" && out.endsWith("/")))) out = out.slice(0, -1);
  if (platform === "win32" && /^[a-z]:/.test(out)) out = out[0]!.toUpperCase() + out.slice(1);
  return out;
}

const sameFolder = (a: string, b: string, platform: NodeJS.Platform) => (platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);

/**
 * The client folders a person opened, newest first, at most `MAX_RECENT`, in one small JSON file under
 * userData. Paths only: nothing from a pack is written. A missing or unreadable file is an empty list.
 */
export class RecentClients {
  private readonly file: string;
  private readonly platform: NodeJS.Platform;
  private paths: string[] = [];

  constructor(file: string, platform: NodeJS.Platform = process.platform) {
    this.file = file;
    this.platform = platform;
  }

  async load(): Promise<void> {
    try {
      const parsed = JSON.parse(await fs.readFile(this.file, "utf8")) as { v?: unknown; paths?: unknown };
      const list = parsed.v === 1 && Array.isArray(parsed.paths) ? parsed.paths : [];
      this.paths = [];
      for (const p of list) {
        const n = typeof p === "string" ? normalizeClientPath(p, this.platform) : undefined;
        if (n && !this.paths.some((q) => sameFolder(q, n, this.platform)) && this.paths.length < MAX_RECENT) this.paths.push(n);
      }
    } catch {
      this.paths = [];
    }
  }

  list(): readonly string[] {
    return this.paths;
  }

  get(index: number): string | undefined {
    return Number.isInteger(index) && index >= 0 ? this.paths[index] : undefined;
  }

  /** Puts `p` first (once), keeps `MAX_RECENT`, and writes the file atomically. */
  async add(p: string): Promise<void> {
    const n = normalizeClientPath(p, this.platform);
    if (!n) return;
    this.paths = [n, ...this.paths.filter((q) => !sameFolder(q, n, this.platform))].slice(0, MAX_RECENT);
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    try {
      await fs.writeFile(temp, `${JSON.stringify({ v: 1, paths: this.paths }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
      await fs.rename(temp, this.file);
    } catch {
      await fs.rm(temp, { force: true }).catch(() => undefined);
    }
  }

  /** What a button shows: the folder's name, with its parent's when two names collide. Never the path. */
  labels(): RecentClient[] {
    const lib = this.platform === "win32" ? path.win32 : path.posix;
    const base = (p: string) => lib.basename(p) || p.slice(0, 2);
    return this.paths.map((p) => {
      const name = base(p);
      const twin = this.paths.some((q) => q !== p && base(q).toLowerCase() === name.toLowerCase());
      return { label: twin ? `${lib.basename(lib.dirname(p))}${lib.sep}${name}` : name };
    });
  }
}
