import { isWindowTheme } from "../shared/bridge.ts";

/** The app's own command-line flags. They come from the process's argv only, read once at startup. */
export interface Args {
  client?: string | undefined;
  fakeModel: boolean;
  fakeAuth: boolean;
  smoke: boolean;
  screenshot?: string | undefined;
  /** Smoke only: a directory for captures of the first-run card and each sign-in state. */
  captures?: string | undefined;
  theme?: string | undefined;
}

/** Our flags, wherever they are among Electron's and Chromium's own. */
export function parseArgs(argv: string[]): Args {
  const args: Args = { fakeModel: false, fakeAuth: false, smoke: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const [flag, inline] = arg.split(/=(.*)/s, 2) as [string, string | undefined];
    const value = () => inline ?? argv[++i];
    if (flag === "--client") args.client = value();
    else if (flag === "--screenshot") args.screenshot = value();
    else if (flag === "--captures") args.captures = value();
    else if (flag === "--theme") args.theme = value() ?? "";
    else if (arg === "--fake-model") args.fakeModel = true;
    else if (arg === "--fake-auth") args.fakeAuth = true;
    else if (arg === "--smoke") args.smoke = true;
  }
  return args;
}

/** The variable that lets a packaged build run its fakes (the CI smoke of the extracted archive sets it). */
export const ALLOW_FAKES_ENV = "COOP_APP_ALLOW_FAKES";

/**
 * Why these flags may not run, or undefined. `--fake-auth` only with `--fake-model` (a fake sign-in in
 * front of the real provider would mean nothing); and a packaged build refuses every fake (and the
 * self-test, which uses them) unless `COOP_APP_ALLOW_FAKES=1` is set in its environment.
 */
export function fakeFlagsRefusal(args: Args, ctx: { isPackaged: boolean; env: Record<string, string | undefined> }): string | undefined {
  if (args.fakeAuth && !args.fakeModel && !args.smoke) return "--fake-auth works only together with --fake-model.";
  if (ctx.isPackaged && (args.fakeModel || args.fakeAuth || args.smoke) && ctx.env[ALLOW_FAKES_ENV] !== "1") {
    return `--fake-model, --fake-auth and --smoke are for tests: this packaged build refuses them unless ${ALLOW_FAKES_ENV}=1 is set.`;
  }
  return undefined;
}

/**
 * `--theme` seeds the window's theme for development smoke runs only. `packaged` is `packagedBuild(app)`'s
 * answer (the one source for "is this a packaged build"), handed in by the main process.
 */
export function themeFlagRefusal(args: Args, packaged: boolean): string | undefined {
  if (args.theme === undefined) return undefined;
  if (packaged || !args.smoke) return "--theme is for development smoke runs only.";
  if (!isWindowTheme(args.theme)) return "Invalid window theme.";
  return undefined;
}
