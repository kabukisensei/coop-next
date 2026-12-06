// Electron fuses for the packaged app: which ones the package script flips, in what state each must
// read back, and the checks that read them from an executable. Fuses are bytes in the Electron binary
// itself (on macOS in `Electron Framework`), so they hold however the executable is started: by
// double-click, from a shell with NODE_OPTIONS set, or without the development launcher.
//
// Only the package path flips fuses. The development run uses the shared binary in node_modules.
import fs from "node:fs";
import path from "node:path";
import { FuseState, FuseV1Options, FuseVersion, flipFuses, getCurrentFuseWire, type FuseV1Config } from "@electron/fuses";

export interface RequiredFuse {
  fuse: FuseV1Options;
  name: string;
  on: boolean;
  why: string;
}

/**
 * The fuses the package sets, and the state each must read back as. Every other fuse stays as
 * Electron ships it. `usesAsar` adds OnlyLoadAppFromAsar; the package has no ASAR today (the app is
 * the directory resources/app), so it is not set.
 */
export function requiredFuses(usesAsar: boolean): RequiredFuse[] {
  const list: RequiredFuse[] = [
    { fuse: FuseV1Options.RunAsNode, name: "RunAsNode", on: false, why: "ELECTRON_RUN_AS_NODE would turn the app into a plain Node" },
    { fuse: FuseV1Options.EnableCookieEncryption, name: "EnableCookieEncryption", on: true, why: "cookies on disk are encrypted with the OS key store" },
    { fuse: FuseV1Options.EnableNodeOptionsEnvironmentVariable, name: "EnableNodeOptionsEnvironmentVariable", on: false, why: "NODE_OPTIONS (--require, --inspect, ...) from the caller's environment is ignored" },
    { fuse: FuseV1Options.EnableNodeCliInspectArguments, name: "EnableNodeCliInspectArguments", on: false, why: "--inspect and --inspect-brk on the command line are ignored" },
  ];
  if (usesAsar) list.push({ fuse: FuseV1Options.OnlyLoadAppFromAsar, name: "OnlyLoadAppFromAsar", on: true, why: "the app loads only from app.asar" });
  return list;
}

/**
 * Fuses deliberately left as shipped, with the reason. GrantFileProtocolExtraPrivileges stays on: the
 * window loads static/index.html from file://, and that page's `<script type="module">` is fetched in
 * CORS mode; without the privilege Chromium gives the page the origin 'null' and blocks the script
 * ("Cross origin requests are only supported for protocol schemes: ... http, https"), so the window
 * stays blank.
 */
export const KEPT_AS_SHIPPED: ReadonlyArray<{ name: string; why: string }> = [
  { name: "GrantFileProtocolExtraPrivileges", why: "the file:// page loads its renderer as a module script, which needs it" },
];

/** The config `flipFuses` takes for this package: the required fuses only (the rest inherit). */
export function fuseConfig(usesAsar: boolean): FuseV1Config {
  const config: Record<number, boolean> = {};
  for (const f of requiredFuses(usesAsar)) config[f.fuse] = f.on;
  return { version: FuseVersion.V1, ...config } as FuseV1Config;
}

/** A wire as `getCurrentFuseWire` reads it: `version` and one state byte per fuse index. */
export type FuseWire = { version: string } & Record<number, number | undefined>;

function stateName(state: number | undefined): string {
  if (state === undefined) return "absent (the wire is too short)";
  if (state === FuseState.ENABLE) return "on";
  if (state === FuseState.DISABLE) return "off";
  if (state === FuseState.REMOVED) return "removed";
  return `unknown (byte ${state})`;
}

/** Every required fuse that does not read back as required, as one line each. Empty: all good. */
export function fuseProblems(wire: FuseWire, usesAsar: boolean): string[] {
  if (wire.version !== FuseVersion.V1) return [`fuse wire version ${wire.version}, not ${FuseVersion.V1}: update @electron/fuses and this check`];
  const problems: string[] = [];
  for (const f of requiredFuses(usesAsar)) {
    const want = f.on ? FuseState.ENABLE : FuseState.DISABLE;
    const got = wire[f.fuse];
    if (got !== want) problems.push(`${f.name} is ${stateName(got)}, must be ${f.on ? "on" : "off"} (${f.why})`);
  }
  return problems;
}

/** One line per fuse in the wire, for logs: `RunAsNode=off EnableCookieEncryption=on ...`. */
export function describeWire(wire: FuseWire): string {
  const parts: string[] = [];
  for (let i = 0; wire[i] !== undefined; i++) parts.push(`${FuseV1Options[i] ?? `fuse${i}`}=${stateName(wire[i])}`);
  return parts.join(" ");
}

/**
 * Reads the fuse wire from an Electron executable: the .exe or Linux binary itself, or for a macOS
 * bundle (`X.app` or `X.app/Contents/MacOS/<exe>`) the `Electron Framework` binary inside it.
 */
export async function readFuseWire(executable: string): Promise<FuseWire> {
  return (await getCurrentFuseWire(executable)) as unknown as FuseWire;
}

/** Reads the executable's fuses back and throws, naming each one, unless all are as required. */
export async function checkFuses(executable: string, usesAsar: boolean): Promise<FuseWire> {
  const wire = await readFuseWire(executable);
  const problems = fuseProblems(wire, usesAsar);
  if (problems.length > 0) throw new Error(`the fuses of ${executable} are not as required:\n  ${problems.join("\n  ")}`);
  return wire;
}

/**
 * A package folder (staged or unpacked, holding PACKAGE.json): its executable's fuses as a log line,
 * and the problems. Whether it uses an ASAR is read from the package itself.
 */
export async function packageFuseProblems(root: string): Promise<{ wire: string; problems: string[] }> {
  const meta = JSON.parse(fs.readFileSync(path.join(root, "PACKAGE.json"), "utf8")) as { executable: string };
  const exeParts = meta.executable.split("/");
  const bundle = exeParts.findIndex((p) => p.endsWith(".app"));
  const resources = bundle >= 0 ? path.join(root, ...exeParts.slice(0, bundle + 1), "Contents", "Resources") : path.join(root, "resources");
  const wire = await readFuseWire(path.join(root, ...exeParts));
  return { wire: describeWire(wire), problems: fuseProblems(wire, fs.existsSync(path.join(resources, "app.asar"))) };
}

/**
 * Flips the required fuses in place. No signing here: on macOS the caller re-signs the bundle after
 * this and after every other write into it (`macAdHocSign`).
 */
export async function setPackageFuses(executable: string, usesAsar: boolean): Promise<void> {
  await flipFuses(executable, fuseConfig(usesAsar));
}

/**
 * The macOS re-sign after the fuse flip, as [command, args] steps in order. Flipping a fuse changes
 * bytes inside `Electron Framework`, which voids the code signature of that Mach-O (Electron's fuse
 * docs: the ad-hoc signature must be reset, and Apple Silicon will not run arm64 code with an invalid
 * signature). So: flip, then ad-hoc sign the whole bundle (`--deep`, keeping the entitlements,
 * requirements, flags and runtime Electron shipped, as @electron/fuses' own resetAdHocDarwinSignature
 * does), then verify. The signature seals the bundle's resources, so nothing may be written into the
 * bundle after this.
 */
export function macAdHocSign(bundle: string): Array<[string, string[]]> {
  if (!/\.app$/.test(bundle)) throw new Error(`not a macOS app bundle: ${bundle}`);
  return [
    ["/usr/bin/codesign", ["--sign", "-", "--force", "--preserve-metadata=entitlements,requirements,flags,runtime", "--deep", bundle]],
    ["/usr/bin/codesign", ["--verify", "--deep", "--verbose=1", bundle]],
  ];
}

// ------------------------------------------------------------------ probes for the extracted-archive smoke

/**
 * The NODE_OPTIONS value that preloads `file`. Forward slashes and double quotes: inside quotes Node
 * reads a backslash as an escape, and outside them a space ends the option.
 */
export function nodeOptionsRequire(file: string): string {
  const p = file.replace(/\\/g, "/");
  if (/["\r\n]/.test(p)) throw new Error(`a probe path cannot hold a quote or a line break: ${JSON.stringify(file)}`);
  return `--require="${p}"`;
}

/** CommonJS source that, when Node runs or preloads it, writes `marker`. */
export function probeSource(marker: string): string {
  return `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran as Node: " + process.argv.join(" "));\n`;
}
