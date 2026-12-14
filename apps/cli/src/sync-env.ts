import { execFile as cpExecFile, type ExecFileOptions } from "node:child_process";
import { statSync } from "node:fs";
import path from "node:path";

export interface SyncExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * What `coop sync` needs from the machine: run a program with an argv. Never a shell command string,
 * so no argument is ever quoted for (or misread by) `sh` or `cmd.exe`.
 */
export interface SyncEnv {
  run(bin: string, args: string[], options?: { cwd?: string }): Promise<SyncExecResult>;
}

/** The part of `fetch` the sync uses; injected so tests need no network. */
export type SyncFetch = (
  url: string,
  init: { signal?: AbortSignal; headers?: Record<string, string>; redirect?: "error" },
) => Promise<Pick<Response, "ok" | "status" | "body">>;

type ExecFileFn = (
  file: string,
  args: string[],
  options: ExecFileOptions,
) => Promise<SyncExecResult>;

function nodeExecFile(file: string, args: string[], options: ExecFileOptions): Promise<SyncExecResult> {
  return new Promise((resolve) => {
    cpExecFile(file, args, { ...options, shell: false, encoding: "utf8" }, (error, stdout, stderr) => {
      if (!error) {
        resolve({ exitCode: 0, stdout: String(stdout), stderr: String(stderr) });
        return;
      }
      const code = (error as { code?: unknown }).code;
      resolve({
        exitCode: typeof code === "number" ? code : 1,
        stdout: String(stdout ?? ""),
        stderr: String(stderr || error.message),
      });
    });
  });
}

function envValue(env: Record<string, string | undefined>, name: string): string | undefined {
  const upperName = name.toUpperCase();
  return env[name] ?? Object.entries(env).find(([key, value]) => value !== undefined && key.toUpperCase() === upperName)?.[1];
}

/**
 * Finds `bin` the way `cmd.exe` would: through each PATH directory with each PATHEXT extension, or
 * from an explicit directory. A suffix is an extension only if PATHEXT lists it.
 */
export function resolveWin32Command(
  bin: string,
  env: Record<string, string | undefined>,
  isFile: (p: string) => boolean,
): string | undefined {
  const exts = (envValue(env, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .map((ext) => ext.trim().toLowerCase())
    .filter(Boolean);
  const hasExt = exts.includes(path.win32.extname(bin).toLowerCase());
  const candidates = (base: string) => (hasExt ? [base] : exts.map((ext) => base + ext));
  if (/[\\/:]/.test(bin)) return candidates(bin).find(isFile);
  const dirs = (envValue(env, "PATH") ?? "").split(";")
    .map((dir) => dir.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean);
  for (const dir of dirs) {
    const hit = candidates(path.win32.join(dir, bin)).find(isFile);
    if (hit) return hit;
  }
  return undefined;
}

/**
 * The command line for `cmd.exe /d /s /c "<line>"` that runs a `.cmd` or `.bat` file (npm's shims
 * are). Every word is double-quoted; backslashes before a closing quote are doubled for the
 * C runtime's argv parser. Words with characters cmd.exe may interpret, including when a shim removes the quotes, are refused.
 */
export function win32BatchCommandLine(file: string, args: string[]): string {
  return [file, ...args]
    .map((word) => {
      if (/["%!&|<>()^\r\n\0]/.test(word)) {
        throw new Error(`refusing to pass ${JSON.stringify(word)} through cmd.exe: it holds a character cmd.exe would expand`);
      }
      // Try the suffix match only at the start of each backslash run.
      return `"${word.replace(/(?<!\\)\\+$/, "$&$&")}"`;
    })
    .join(" ");
}

function isFileSync(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

export interface NodeSyncEnvOptions {
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  isFile?: (p: string) => boolean;
  execFile?: ExecFileFn;
}

/**
 * The real machine: `execFile` with `shell: false`. On Windows a program found as `.exe` or `.com`
 * is started directly; a `.cmd` or `.bat` (which Windows cannot start without cmd.exe) goes through
 * `cmd.exe /d /s /c` with every word double-quoted, never POSIX single quotes.
 */
export function createNodeSyncEnv(opts: NodeSyncEnvOptions = {}): SyncEnv {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const isFile = opts.isFile ?? isFileSync;
  const execFile = opts.execFile ?? nodeExecFile;
  return {
    async run(bin, args, options) {
      const base: ExecFileOptions = options?.cwd ? { cwd: options.cwd } : {};
      if (platform !== "win32") return execFile(bin, args, base);
      const resolved = resolveWin32Command(bin, env, isFile);
      if (resolved && /\.(cmd|bat)$/i.test(resolved)) {
        let line: string;
        try {
          line = win32BatchCommandLine(resolved, args);
        } catch (error) {
          return { exitCode: 1, stdout: "", stderr: (error as Error).message };
        }
        const exactComSpec = env.ComSpec;
        const comSpec = exactComSpec?.trim() ? exactComSpec : Object.entries(env)
          .find(([key, value]) => key.toUpperCase() === "COMSPEC" && value?.trim())?.[1];
        return execFile(comSpec ?? "cmd.exe", ["/d", "/s", "/c", `"${line}"`], {
          ...base,
          windowsVerbatimArguments: true,
        });
      }
      return execFile(resolved ?? bin, args, base);
    },
  };
}
