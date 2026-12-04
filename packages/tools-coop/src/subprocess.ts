import type { ExecutionEnv } from "@coop/policy";

export class CliExecutionError extends Error {
  readonly exitCode: number;
  readonly stderr: string;

  constructor(message: string, exitCode: number, stderr: string) {
    super(message);
    this.name = "CliExecutionError";
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}

/** POSIX-safe single-argument quoting for shell command assembly. */
export function quoteArg(arg: string): string {
  if (/^[a-zA-Z0-9_./:@=-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export function buildCommand(bin: string, args: string[]): string {
  return [quoteArg(bin), ...args.map(quoteArg)].join(" ");
}

export async function runCli(
  env: ExecutionEnv,
  bin: string,
  args: string[],
  cwd: string,
): Promise<{ stdout: string; stderr: string }> {
  const command = buildCommand(bin, args);
  const res = await env.exec(command, { cwd });
  if (res.exitCode !== 0) {
    throw new CliExecutionError(
      `Command "${bin}" failed with exit code ${res.exitCode}: ${res.stderr.trim() || res.stdout.trim()}`,
      res.exitCode,
      res.stderr,
    );
  }
  return { stdout: res.stdout, stderr: res.stderr };
}

export async function runJsonCli<T = unknown>(
  env: ExecutionEnv,
  bin: string,
  args: string[],
  cwd: string,
): Promise<T> {
  const { stdout, stderr } = await runCli(env, bin, args, cwd);
  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new CliExecutionError(
      `Command "${bin}" returned empty stdout when JSON was expected.`,
      0,
      stderr,
    );
  }
  try {
    return JSON.parse(trimmed) as T;
  } catch (err) {
    throw new CliExecutionError(
      `Command "${bin}" returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      0,
      stderr,
    );
  }
}
