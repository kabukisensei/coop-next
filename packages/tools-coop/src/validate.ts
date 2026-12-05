import path from "node:path";
import { containmentRoots, isPathInside, realPathOfNearestAncestor } from "@coop/policy";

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
 * Resolves `dir` against `cwd` and requires it inside one of `roots` (the repository write jail),
 * judged on real paths like GuardedEnv: a symlinked directory inside the repository that points
 * outside it is rejected, and so is a path that cannot be resolved.
 */
export async function dirWithinRoots(dir: unknown, cwd: string, roots: readonly string[], field: string): Promise<string> {
  const resolved = path.resolve(cwd, cliArg(dir, field));
  let real: string;
  let realRoots: string[];
  try {
    real = await realPathOfNearestAncestor(resolved);
    // Only the enclosing roots, as GuardedEnv: a declared subdirectory turned into a link is no root of its own.
    realRoots = await Promise.all(containmentRoots(roots).map((root) => realPathOfNearestAncestor(root)));
  } catch (error) {
    throw new CoopToolArgsError(`${field} cannot be resolved: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!realRoots.some((root) => isPathInside(root, real))) {
    throw new CoopToolArgsError(`${field} must be inside the repository roots: ${resolved}`);
  }
  return resolved;
}
