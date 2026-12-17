/** A mistake in how a command was called: the caller prints the message and the usage, and exits 2. */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

export interface ParsedArgs {
  /** `--help` or `-h` was given: print the usage and run nothing. */
  help: boolean;
  /** Boolean flags that were given. */
  flags: Set<string>;
  /** Value flags, from `--name value` or `--name=value`. */
  values: Map<string, string>;
}

/**
 * Parses `argv` against the flags a command knows. An unknown flag, a positional argument, a value
 * flag with no value, a value on a boolean flag or a flag given twice is a UsageError, so a typo
 * (`--chek`) fails instead of quietly running the command without it.
 */
export function parseArgs(argv: readonly string[], spec: { booleans?: readonly string[]; values?: readonly string[] }): ParsedArgs {
  const booleans = new Set(spec.booleans ?? []);
  const valued = new Set(spec.values ?? []);
  const parsed: ParsedArgs = { help: false, flags: new Set(), values: new Map() };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      parsed.help = true;
      continue;
    }
    if (!arg.startsWith("--")) throw new UsageError(`unexpected argument ${JSON.stringify(arg)}`);
    const eq = arg.indexOf("=");
    const name = eq < 0 ? arg : arg.slice(0, eq);
    const inline = eq < 0 ? undefined : arg.slice(eq + 1);
    if (parsed.flags.has(name) || parsed.values.has(name)) throw new UsageError(`${name} is given twice`);
    if (booleans.has(name)) {
      if (inline !== undefined) throw new UsageError(`${name} takes no value`);
      parsed.flags.add(name);
    } else if (valued.has(name)) {
      const value = inline ?? argv[i + 1];
      if (value === undefined || value === "" || (inline === undefined && value.startsWith("-"))) throw new UsageError(`${name} needs a value`);
      if (inline === undefined) i++;
      parsed.values.set(name, value);
    } else {
      throw new UsageError(`unknown option ${JSON.stringify(name)}`);
    }
  }
  return parsed;
}
