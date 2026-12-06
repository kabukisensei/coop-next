// Whether this run is a packaged build. Electron's `app.isPackaged` alone is not enough: Electron
// decides it by the executable's name (anything but `electron` / `electron.exe` is "packaged"), so the
// macOS bundle, whose executable is `Contents/MacOS/Electron`, and any copy renamed to `electron` count
// as unpackaged. The package script therefore writes a build stamp into the staged app
// (`resources/app/coop-build.json`, before the fuse flip and the macOS re-sign), and a run is packaged
// if EITHER Electron says so OR that stamp is there.
//
// This module imports nothing from `electron` (the unit tests run it under plain Node). It is the only
// place in the app that reads Electron's flag: everything else asks `packagedBuild(app)` once, in
// main.ts, and passes the answer on.
import fs from "node:fs";
import path from "node:path";

/** The stamp's file name, directly in the app directory (`app.getAppPath()`). */
export const BUILD_STAMP_FILE = "coop-build.json";

/** What the package script writes. No paths and no machine names. */
export interface BuildStamp {
  packaged: true;
  version: string;
  commit: string;
}

/** The stamp's text, as the package script writes it. */
export function buildStampText(version: string, commit: string): string {
  const stamp: BuildStamp = { packaged: true, version, commit };
  return `${JSON.stringify(stamp, null, 2)}\n`;
}

/** The stamp in `text`, or undefined when it is not a well-formed stamp (wrong JSON, wrong shape, `packaged` not true). */
export function parseBuildStamp(text: string): BuildStamp | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  if (v.packaged !== true || typeof v.version !== "string" || typeof v.commit !== "string") return undefined;
  return { packaged: true, version: v.version, commit: v.commit };
}

/**
 * Reads the stamp: its text, or undefined when there is no file at all. Anything else (a directory
 * there, no permission, a read error) throws, and `isPackagedBuild` treats a throw as packaged.
 */
export type StampReader = () => string | undefined;

/**
 * Packaged if Electron says so, or if a stamp file exists. Fail closed: a stamp that cannot be read,
 * or is malformed (including one saying anything but `packaged: true`), still means packaged. Only
 * "Electron says no, and there is no stamp file" is a development run.
 */
export function isPackagedBuild(electronIsPackaged: boolean, readStamp: StampReader): boolean {
  if (electronIsPackaged) return true;
  let text: string | undefined;
  try {
    text = readStamp();
  } catch {
    return true;
  }
  // No stamp file: a development run. A stamp file, well-formed (`parseBuildStamp`) or not: packaged.
  // A malformed one is still a file the package script put there (or someone damaged), never a
  // development run, so its content cannot turn the answer to "development".
  return text !== undefined;
}

/**
 * The stamp reader for one fixed file, `<appPath>/coop-build.json`. `appPath` comes from Electron's
 * `app.getAppPath()`: the app directory Electron loaded, which in a package is always
 * `resources/app` beside the executable (the package has no default app, so no other app can be
 * named on the command line). Never the working directory or an environment variable.
 */
export function stampReader(appPath: string): StampReader {
  const file = path.join(appPath, BUILD_STAMP_FILE);
  return () => {
    // lstat, so a dangling link or anything else at that name counts as there.
    if (fs.lstatSync(file, { throwIfNoEntry: false }) === undefined) return undefined;
    return fs.readFileSync(file, "utf8");
  };
}

/** The parts of Electron's `app` this needs (structural, so this module imports no Electron). */
export interface PackagedApp {
  readonly isPackaged: boolean;
  getAppPath(): string;
}

/** The answer for this run: Electron's flag, or the stamp in the app directory Electron loaded. */
export function packagedBuild(app: PackagedApp): boolean {
  return isPackagedBuild(app.isPackaged, stampReader(app.getAppPath()));
}
