// Builds a portable, unsigned package of the desktop app for the CURRENT OS: Electron's prebuilt
// runtime, the app's compiled output and its production dependencies only, a README.txt, an archive
// (Windows/macOS .zip, Linux .tar.gz) and its SHA-256 file. No installer, no code signing (on macOS
// only the ad-hoc re-sign the fuse flip needs). A build stamp (resources/app/coop-build.json, see
// src/main/packaged.ts) marks the app as packaged whatever the executable is called. Electron fuses are
// flipped and read back before the archive is made (fuses.ts). The production
// dependencies install from the repository's lockfile, pruned (package-plan.ts), using the store the
// repository's install used; what that store lacks is fetched (a cold machine works), unless --offline.
//
//   pnpm --filter @coop/desktop package [--out <dir>] [--electron-dist <dir>] [--offline] [--store-dir <dir>]
//
// Run `pnpm build` and `pnpm --filter @coop/desktop fetch-electron` first.
import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import {
  appCopies,
  appManifest,
  archiveName,
  artifactBase,
  checksumLine,
  containsBuildRoot,
  installArgs,
  libraryManifest,
  packagedAppDir,
  pnpmInvocation,
  prunedLockfile,
  under,
  workspaceClosure,
  type Lockfile,
  type Manifest,
  type WorkspacePackage,
} from "./package-plan.ts";
import { checkFuses, describeWire, macAdHocSign, setPackageFuses } from "./fuses.ts";
import { BUILD_STAMP_FILE, buildStampText } from "../src/main/packaged.ts";

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(fs.readFileSync(path.join(appDir, "package.json"), "utf8")) as { version: string; productName?: string };

function fail(message: string): never {
  console.error(`package: ${message}`);
  process.exit(1);
}

function option(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function run(cmd: string, args: string[], opts: SpawnSyncOptions = {}): void {
  const result = spawnSync(cmd, args, { stdio: "inherit", ...opts });
  if (result.error) fail(`${path.basename(cmd)} could not start: ${result.error.message}`);
  if (result.status !== 0) fail(`${path.basename(cmd)} ${args[0] ?? ""} exited with ${result.status}`);
}

/** pnpm, as the one running this script, or the one on PATH: never through a shell (package-plan.ts). */
function pnpmCommand(): [string, string[]] {
  const found = pnpmInvocation({ platform: process.platform, env: process.env, execPath: process.execPath, exists: (f) => fs.existsSync(f) });
  if (!found) fail("pnpm was not found as a program this script can start without a shell: run it through pnpm (pnpm --filter @coop/desktop package).");
  return [found.command, found.args];
}
function pnpm(args: string[], cwd: string): void {
  const [cmd, lead] = pnpmCommand();
  run(cmd, [...lead, ...args], { cwd });
}
function pnpmOutput(args: string[], cwd: string): string {
  const [cmd, lead] = pnpmCommand();
  const result = spawnSync(cmd, [...lead, ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  if (result.status !== 0) fail(`pnpm ${args.join(" ")} exited with ${result.status}`);
  return result.stdout;
}

const platform = process.platform === "win32" ? "win" : process.platform === "darwin" ? "mac" : process.platform;
const arch = process.arch;
const name = artifactBase(pkg.version, process.platform, arch);
const outDir = path.resolve(option("--out") ?? path.join(appDir, "out"));
const stage = path.join(outDir, name);

// ---------------------------------------------------------------- inputs

for (const f of ["dist/main/main.js", "dist/preload/preload.cjs", "dist/renderer/app.js", "static/index.html"]) {
  if (!fs.existsSync(path.join(appDir, f))) fail(`${f} is missing: run pnpm build first.`);
}
function electronDist(): string {
  const given = option("--electron-dist");
  if (given) return path.resolve(given);
  const dir = path.dirname(createRequire(import.meta.url).resolve("electron/package.json"));
  const marker = path.join(dir, "path.txt");
  if (!fs.existsSync(marker)) fail("the Electron binary is not installed: run pnpm --filter @coop/desktop fetch-electron");
  return path.join(dir, "dist");
}
const electron = electronDist();
/**
 * The unit test's stand-in for Electron (text files with a fixture fuse wire) carries this file. It is
 * honoured only with --electron-dist, and only skips the macOS signing step, which needs a real Mach-O.
 * The fuses are still flipped and read back.
 */
const STAND_IN_MARKER = "coop-test-stand-in.txt";
const standIn = option("--electron-dist") !== undefined && fs.existsSync(path.join(electron, STAND_IN_MARKER));

// ---------------------------------------------------------------- stage

fs.rmSync(stage, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });
// verbatimSymlinks keeps macOS framework links as links.
fs.cpSync(electron, stage, { recursive: true, verbatimSymlinks: true });
fs.rmSync(path.join(stage, STAND_IN_MARKER), { force: true });

/** Where Electron looks for the app, and the executable a person starts. */
let resources: string;
let executable: string;
if (process.platform === "darwin") {
  const bundle = path.join(stage, "coop-next.app");
  fs.renameSync(path.join(stage, "Electron.app"), bundle);
  resources = path.join(bundle, "Contents", "Resources");
  executable = path.join("coop-next.app", "Contents", "MacOS", "Electron");
} else {
  executable = process.platform === "win32" ? "coop-next.exe" : "coop-next";
  fs.renameSync(path.join(stage, process.platform === "win32" ? "electron.exe" : "electron"), path.join(stage, executable));
  resources = path.join(stage, "resources");
}
// Electron's own sample app goes; ours is resources/app.
fs.rmSync(path.join(resources, "default_app.asar"), { force: true });

// The app and its production dependencies, as real directories (no symlinks, so the archive unpacks
// the same on Windows). Not `pnpm deploy` (see package-plan.ts): the registry dependencies install
// from a lockfile pruned out of the repository's, in a standalone directory outside the repository;
// the app's and the workspace packages' built files are copied in by this script.
const repo = path.resolve(appDir, "..", "..");
const workspace = new Map<string, WorkspacePackage>();
for (const group of ["packages", "apps"]) {
  for (const d of fs.readdirSync(path.join(repo, group), { withFileTypes: true })) {
    const file = path.join(repo, group, d.name, "package.json");
    if (!d.isDirectory() || !fs.existsSync(file)) continue;
    const manifest = JSON.parse(fs.readFileSync(file, "utf8")) as Manifest;
    workspace.set(manifest.name, { dir: `${group}/${d.name}`, manifest });
  }
}
const self = workspace.get("@coop/desktop") ?? fail("apps/desktop is not in the workspace");
const libraries = workspaceClosure(workspace, self.manifest.name).map((n) => workspace.get(n)!);
for (const lib of libraries) {
  if (!fs.existsSync(path.join(repo, ...lib.dir.split("/"), "dist"))) fail(`${lib.manifest.name} has no dist: run pnpm build first.`);
}
const pruned = prunedLockfile(parseYaml(fs.readFileSync(path.join(repo, "pnpm-lock.yaml"), "utf8")) as Lockfile, [self.dir, ...libraries.map((l) => l.dir)]);

/**
 * The store the repository's install used (node_modules/.modules.yaml names it), so its packages are
 * reused; else pnpm's configured store. A fresh PNPM_HOME or cache does not hide the repository's store.
 */
function storeDir(): string {
  const given = option("--store-dir");
  if (given) return path.resolve(given);
  const modules = path.join(repo, "node_modules", ".modules.yaml");
  if (fs.existsSync(modules)) {
    const used = (parseYaml(fs.readFileSync(modules, "utf8")) as { storeDir?: unknown } | null)?.storeDir;
    if (typeof used === "string" && path.isAbsolute(used) && fs.existsSync(used)) return used;
  }
  return pnpmOutput(["store", "path"], repo).trim();
}

const installDir = fs.mkdtempSync(path.join(os.tmpdir(), "coop-desktop-install-"));
try {
  fs.writeFileSync(path.join(installDir, "package.json"), `${JSON.stringify({ name: "coop-desktop-install", version: "0.0.0", private: true, dependencies: pruned.dependencies }, null, 2)}\n`);
  // JSON is YAML: pnpm reads this as its lockfile.
  fs.writeFileSync(path.join(installDir, "pnpm-lock.yaml"), `${JSON.stringify(pruned.lockfile, null, 2)}\n`);
  pnpm(installArgs({ storeDir: storeDir(), offline: process.argv.includes("--offline") }), installDir);
  if (!fs.existsSync(path.join(installDir, "node_modules"))) fail("the install made no node_modules");
  fs.cpSync(path.join(installDir, "node_modules"), path.join(resources, "app", "node_modules"), { recursive: true, verbatimSymlinks: true });
} finally {
  fs.rmSync(installDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
const app = path.join(resources, "app");
for (const c of appCopies(path, repo, app, self, libraries)) fs.cpSync(c.from, c.to, { recursive: true });
for (const lib of libraries) {
  fs.writeFileSync(under(path, app, "node_modules", lib.manifest.name, "package.json"), `${JSON.stringify(libraryManifest(lib.manifest), null, 2)}\n`);
}
fs.writeFileSync(path.join(app, "package.json"), `${JSON.stringify(appManifest(self.manifest), null, 2)}\n`);
// pnpm's own bookkeeping names the build machine's paths and is not needed to run.
for (const f of [".modules.yaml", ".pnpm", ".pnpm-workspace-state-v1.json", ".package-lock.json"]) fs.rmSync(path.join(app, "node_modules", f), { recursive: true, force: true });
// Command shims are symlinks and nothing here runs them.
for (const dir of walkDirs(path.join(app, "node_modules"))) if (path.basename(dir) === ".bin") fs.rmSync(dir, { recursive: true, force: true });
if (fs.existsSync(path.join(app, "node_modules", "electron"))) fail("electron (a dev dependency) was deployed");

function walkDirs(root: string): string[] {
  const out: string[] = [];
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const p = path.join(dir, e.name);
      out.push(p);
      if (e.name !== ".bin") stack.push(p);
    }
  }
  return out;
}

// ---------------------------------------------------------------- README.txt

const run1 =
  process.platform === "win32"
    ? "Double-click coop-next.exe (or run .\\coop-next.exe from PowerShell)."
    : process.platform === "darwin"
      ? "Open coop-next.app. The first time, right-click it and choose Open (see 'Unsigned' below)."
      : "Run ./coop-next from this folder.";
const dataDir =
  process.platform === "win32" ? "%APPDATA%\\coop-next" : process.platform === "darwin" ? "~/Library/Application Support/coop-next" : "~/.config/coop-next";
const readme = `coop-next desktop ${pkg.version} (${platform}-${arch}), portable build
=====================================================================

Nothing to install. Unpack this folder anywhere you can write to, then:

  ${run1}

You need: a ChatGPT Business sign-in (the Cooptimize business account), and a client folder on a
local drive (a repository holding .coop/project.yml whose environments include at least one
tier: nonprod, and none tier: production).

First run
---------
1. The window shows "Open a client folder" (Ctrl+O). Pick the client repository. Folders you opened
   are offered again next time (at most 5; only their paths are remembered).
2. Press "Sign in" (Ctrl+S, top right). Your browser opens the OpenAI sign-in page
   (auth.openai.com). Sign in with the business account. The window then says "signed in".
   If another program holds the sign-in port (127.0.0.1:1455, e.g. the Codex CLI), the window shows
   a code instead: type it on the page that opens.
3. Ask your question in the box at the bottom and press Enter.

Unsigned
--------
This build is not code-signed.
${
  process.platform === "win32"
    ? "Windows SmartScreen will say \"Windows protected your PC\": choose \"More info\", then \"Run anyway\".\nSome company policies block unsigned programs; ask IT if it will not start."
    : process.platform === "darwin"
      ? "macOS Gatekeeper refuses unsigned apps from the internet: right-click coop-next.app and choose Open,\nor run: xattr -dr com.apple.quarantine coop-next.app"
      : "Chromium's sandbox needs unprivileged user namespaces (Ubuntu 23.10+: see docs/APP.md in the source)."
}

Where your data lives
---------------------
- Sign-in: ${dataDir}${process.platform === "win32" ? "\\" : "/"}sign-in.bin, encrypted by the operating system
  (${process.platform === "win32" ? "Windows DPAPI, tied to your Windows account" : process.platform === "darwin" ? "a key in your login Keychain" : "a key in your desktop keyring (GNOME Keyring or KWallet); without a keyring, sign-in is off"}).
- Recent client folders: ${dataDir}${process.platform === "win32" ? "\\" : "/"}recent-clients.json (paths only).
- Session history: ${process.platform === "win32" ? "%USERPROFILE%\\.coop\\clients" : "~/.coop/clients"}, one folder per client.
- Nothing is written into this folder.

Sign out and delete data
------------------------
- Sign out: press "Sign out" (top right). This deletes the stored sign-in.
- Delete everything: quit the app, then delete ${dataDir} and, if you want the session history
  gone too, ${process.platform === "win32" ? "%USERPROFILE%\\.coop\\clients" : "~/.coop/clients"}. Then delete this folder.

Only one copy of the app runs at a time; starting it again brings the open window to the front.

Licences
--------
Electron and Chromium: LICENSE and LICENSES.chromium.html in this folder.
JetBrains Mono font: ${process.platform === "darwin" ? "coop-next.app/Contents/Resources" : "resources"}/app/static/fonts/OFL.txt (SIL Open Font License 1.1).
Each bundled library keeps its licence in ${process.platform === "darwin" ? "coop-next.app/Contents/Resources" : "resources"}/app/node_modules/<name>/.
`;
fs.writeFileSync(path.join(stage, "README.txt"), process.platform === "win32" ? readme.replace(/\n/g, "\r\n") : readme, "utf8");
fs.writeFileSync(path.join(stage, "PACKAGE.json"), `${JSON.stringify({ name: "coop-next-desktop", version: pkg.version, platform, arch, executable: executable.split(path.sep).join("/") }, null, 2)}\n`);

// ---------------------------------------------------------------- the build stamp
//
// Electron decides `app.isPackaged` by the executable's name, and the macOS bundle's executable is
// `Electron`, so the app cannot rely on it. This file, in the app directory Electron loads, tells the
// app it is packaged (packaged.ts). It is written here, with the rest of the app, so it is in place
// before the fuse flip and inside what the macOS ad-hoc signature seals. Version and commit only: no
// paths, no machine names.
function commit(): string {
  const r = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" });
  const sha = r.status === 0 ? r.stdout.trim() : "";
  return /^[0-9a-f]{40}$/.test(sha) ? sha : "unknown";
}
const stampFile = path.join(stage, ...packagedAppDir(process.platform), BUILD_STAMP_FILE);
if (path.join(stage, ...packagedAppDir(process.platform)) !== app) fail("the app directory and the stamp's directory differ");
fs.writeFileSync(stampFile, buildStampText(pkg.version, commit()));
console.log(`package: build stamp written: ${path.relative(stage, stampFile).split(path.sep).join("/")}`);
// Nothing in the package may name the machine it was built on: checked now, before the fuse flip and
// the archive, so a failure leaves no archive behind.
const buildRoot = repo;
for (const f of [stampFile, path.join(app, "package.json"), ...fs.readdirSync(path.join(app, "node_modules", "@coop")).map((d) => path.join(app, "node_modules", "@coop", d, "package.json"))]) {
  // These files are JSON: on Windows the path is in them as `D:\\a\\...`, so not a plain substring search.
  if (containsBuildRoot(fs.readFileSync(f, "utf8"), buildRoot, process.platform)) fail(`${path.relative(stage, f)} names the build directory`);
}

// ---------------------------------------------------------------- fuses, then (macOS) the re-sign
//
// The order, fixed here; nothing below this point writes into the staged app:
//   1. everything inside the package is in place (above), the build stamp included, and none of it
//      names the build directory;
//   2. flip the fuses in the staged executable (Windows, Linux: the binary itself; macOS:
//      coop-next.app/Contents/Frameworks/Electron Framework.framework/Electron Framework);
//   3. macOS only: the flip changed bytes in a signed Mach-O and voided its signature (arm64 will not
//      run it), so ad-hoc re-sign the whole bundle, then verify that signature;
//   4. read the fuses back from the staged executable and stop unless each is as required;
//   5. only then the archive and its SHA-256.
// Only this script flips fuses: the development run's binary in node_modules is never touched.
const usesAsar = fs.existsSync(path.join(resources, "app.asar"));
const stagedExecutable = path.join(stage, executable);
await setPackageFuses(stagedExecutable, usesAsar);
if (process.platform === "darwin") {
  if (standIn) {
    console.log("package: macOS ad-hoc signing skipped: the Electron given is the unit test's stand-in, not a Mach-O");
  } else {
    for (const [cmd, args] of macAdHocSign(path.join(stage, "coop-next.app"))) run(cmd, args);
  }
}
try {
  const wire = await checkFuses(stagedExecutable, usesAsar);
  console.log(`package: fuses read back: ${describeWire(wire)}`);
} catch (err) {
  fail((err as Error).message);
}

// ---------------------------------------------------------------- archive and checksum

const archive = path.join(outDir, archiveName(name, process.platform));
fs.rmSync(archive, { force: true });
if (process.platform === "darwin") {
  run("ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", stage, archive]);
} else if (process.platform === "win32") {
  // Windows' own bsdtar writes zip (a Git or MSYS tar earlier on PATH would not).
  run(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe"), ["-a", "-c", "-f", archive, "-C", outDir, name]);
} else {
  run("tar", ["-czf", archive, "-C", outDir, name]);
}
const hash = crypto.createHash("sha256").update(fs.readFileSync(archive)).digest("hex");
fs.writeFileSync(`${archive}.sha256`, checksumLine(hash, path.basename(archive)));

function dirSize(dir: string): number {
  let total = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) total += dirSize(p);
    else if (e.isFile()) total += fs.statSync(p).size;
  }
  return total;
}
const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`;
console.log(`package: ${path.relative(process.cwd(), stage) || stage} (${mb(dirSize(stage))} unpacked; app ${mb(dirSize(app))})`);
console.log(`package: ${path.basename(archive)} ${mb(fs.statSync(archive).size)}, sha256 ${hash}`);
