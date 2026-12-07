import { isWindowTheme } from "./shared/bridge.ts";

// What the launcher hands to Electron, decided without side effects so it can be tested.

/** The shared launch flags. The development smoke harness also accepts a theme seed. */
export const LAUNCH_FLAGS = {
  "--client": { value: true },
  "--fake-model": { value: false },
  "--fake-auth": { value: false },
  "--smoke": { value: false },
  "--screenshot": { value: true },
  "--captures": { value: true },
} as const;

export const LAUNCH_USAGE =
  "usage: coop-desktop [--client <folder>] [--fake-model [--fake-auth]] | coop-desktop --smoke [--screenshot <file.png>] [--captures <dir>] [--theme <id>]";

export type LaunchPlan = { ok: true; mode: "normal" | "smoke"; forward: string[] } | { ok: false; message: string };

/**
 * Parses the launcher's arguments. Anything that is not an app flag (an Electron, Chromium
 * or Node switch such as `--inspect`, `--remote-debugging-port`, `--no-sandbox`, `--js-flags`,
 * `--user-data-dir`, or a bare word) is refused with one line, and nothing is forwarded. A value may
 * not start with `-`, so `--client --inspect` cannot smuggle a switch through as a folder. Values are
 * forwarded only in the `--flag=value` form, one argument each.
 */
export function planLaunch(argv: readonly string[]): LaunchPlan {
  const forward: string[] = [];
  let smoke = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const eq = arg.indexOf("=");
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const spec = flag === "--theme" ? { value: true }
      : Object.hasOwn(LAUNCH_FLAGS, flag) ? LAUNCH_FLAGS[flag as keyof typeof LAUNCH_FLAGS] : undefined;
    if (!spec) return { ok: false, message: `coop-desktop: ${JSON.stringify(arg.slice(0, 80))} is not an option of this app. ${LAUNCH_USAGE}` };
    if (!spec.value) {
      if (eq !== -1) return { ok: false, message: `coop-desktop: ${flag} takes no value. ${LAUNCH_USAGE}` };
      if (flag === "--smoke") smoke = true;
      forward.push(flag);
      continue;
    }
    const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
    if (value === undefined || value === "" || value.startsWith("-")) {
      return { ok: false, message: `coop-desktop: ${flag} needs a value that does not start with "-". ${LAUNCH_USAGE}` };
    }
    if (flag === "--theme" && !isWindowTheme(value)) return { ok: false, message: "coop-desktop: Invalid window theme." };
    forward.push(`${flag}=${value}`);
  }
  for (const smokeOnly of ["--screenshot", "--captures", "--theme"]) {
    if (!smoke && forward.some((a) => a.startsWith(`${smokeOnly}=`))) {
      return { ok: false, message: `coop-desktop: ${smokeOnly} belongs to --smoke. ${LAUNCH_USAGE}` };
    }
  }
  return { ok: true, mode: smoke ? "smoke" : "normal", forward };
}

/**
 * The environment Electron is started with: the launcher's own, without every `NODE_*` variable
 * (`NODE_OPTIONS` would load code into the main process that holds the daemon's token;
 * `NODE_EXTRA_CA_CERTS` and `NODE_TLS_REJECT_UNAUTHORIZED` change whom it trusts) and without every
 * `ELECTRON_*` one (`ELECTRON_RUN_AS_NODE`, `ELECTRON_NO_ASAR`, `ELECTRON_ENABLE_LOGGING`,
 * `ELECTRON_ENABLE_STACK_DUMPING`, ...), and without `PI_OAUTH_CALLBACK_HOST` (pi-ai would bind the
 * sign-in callback there, 0.0.0.0 included). Names compare without case: Windows does.
 */
export function childEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || /^(?:NODE|ELECTRON)_|^PI_OAUTH_CALLBACK_HOST$/i.test(name)) continue;
    out[name] = value;
  }
  return out;
}

/**
 * Whether to run Electron again without Chromium's OS sandbox: only in the self-test, only on Linux,
 * and only when Chromium aborted because the OS could not give it one. A normal launch never does.
 */
export function retryWithoutSandbox(mode: "normal" | "smoke", platform: string, code: number, stderr: string): boolean {
  return mode === "smoke" && platform === "linux" && code !== 0 && /sandbox/i.test(stderr) && /FATAL/.test(stderr);
}
