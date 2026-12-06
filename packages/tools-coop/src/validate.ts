import path from "node:path";
import { localPathProblem, type VerifiedRoot } from "@coop/config";
import { insideWriteRoots, realPathOfNearestAncestor } from "@coop/policy";

/**
 * Runtime argument checks for coop tool handlers. TypeScript unions are compile-time only and the
 * model (or any host) can send anything, so every handler re-validates what it forwards to a CLI.
 */
export class CoopToolArgsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CoopToolArgsError";
  }
}

export function oneOf<const T extends string>(value: unknown, allowed: readonly T[], field: string): T {
  if (typeof value === "string" && (allowed as readonly string[]).includes(value)) return value as T;
  throw new CoopToolArgsError(
    `Invalid ${field} ${JSON.stringify(value)}; allowed: ${allowed.join(", ")}.`,
  );
}

/** A string forwarded as one CLI argument: never empty and never option-looking (`-x`, `--x`). */
export function cliArg(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim() || value.startsWith("-")) {
    throw new CoopToolArgsError(`Invalid ${field} ${JSON.stringify(value)}.`);
  }
  return value;
}

export function optCliArg(value: unknown, field: string): string | undefined {
  return value === undefined ? undefined : cliArg(value, field);
}

/**
 * A path-like CLI argument: a `cliArg` that is also a plain local path by its text
 * (`localPathProblem`). Read tools run without asking anyone, so this is checked before the
 * subprocess starts: on Windows a CLI handed a UNC path opens an SMB connection.
 */
export function localCliArg(value: unknown, field: string): string {
  const spelled = cliArg(value, field);
  const problem = localPathProblem(spelled);
  if (problem) throw new CoopToolArgsError(`${field} ${problem}; it must be a local path`);
  return spelled;
}

export function optLocalCliArg(value: unknown, field: string): string | undefined {
  return value === undefined ? undefined : localCliArg(value, field);
}

/**
 * Resolves `dir` against `cwd` and requires it inside the repository write jail, judged on real paths
 * like GuardedEnv: a symlinked directory inside the repository that points outside it is rejected,
 * and so is a path that cannot be resolved. `authority` (the scope's `writeAuthority`) is the one
 * verified root to compare with, which must still be the same directory; without it, the enclosing
 * roots of `roots`, resolved now. First, before any filesystem call, `dir` must be a plain local path
 * by its text (`localPathProblem`): on Windows, resolving a UNC path opens an SMB connection.
 */
export async function dirWithinRoots(
  dir: unknown,
  cwd: string,
  roots: readonly string[],
  field: string,
  authority?: VerifiedRoot,
): Promise<string> {
  const spelled = localCliArg(dir, field);
  const resolved = path.resolve(cwd, spelled);
  let inside: boolean;
  try {
    const real = await realPathOfNearestAncestor(resolved);
    inside = await insideWriteRoots(real, roots, authority);
  } catch (error) {
    throw new CoopToolArgsError(`${field} cannot be resolved: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!inside) {
    throw new CoopToolArgsError(`${field} must be inside the repository roots: ${resolved}`);
  }
  return resolved;
}
