// Builds a portable, unsigned package of the desktop app for the CURRENT OS: Electron's prebuilt
// runtime, the app's compiled output and its production dependencies only, a README.txt, an archive
// (Windows/macOS .zip, Linux .tar.gz) and its SHA-256 file. No installer, no signing, no network:
// pnpm deploys from the lockfile and the local store (--offline).
//
//   pnpm --filter @coop/desktop package [--out <dir>] [--electron-dist <dir>]
//
// Run `pnpm build` and `pnpm --filter @coop/desktop fetch-electron` first.
import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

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

/** pnpm, as the one running this script, without a shell where possible. */
function pnpm(args: string[], cwd: string): void {
  const exec = process.env.npm_execpath;
  if (exec && /pnpm/i.test(path.basename(exec))) {
    if (/\.(c|m)?js$/.test(exec)) return run(process.execPath, [exec, ...args], { cwd });
    return run(exec, args, { cwd });
  }
  // Started outside pnpm: the pnpm on PATH (a .cmd shim on Windows needs cmd.exe; the arguments are ours).
  if (process.platform === "win32") return run("pnpm.cmd", args, { cwd, shell: true });
  run("pnpm", args, { cwd });
}

const platform = process.platform === "win32" ? "win" : process.platform === "darwin" ? "mac" : process.platform;
const arch = process.arch;
const name = `coop-next-desktop-${pkg.version}-${platform}-${arch}`;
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

// ---------------------------------------------------------------- stage

fs.rmSync(stage, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });
// verbatimSymlinks keeps macOS framework links as links.
fs.cpSync(electron, stage, { recursive: true, verbatimSymlinks: true });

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

// The app and its production dependencies, from the lockfile, as real directories (no symlinks, so
// the archive unpacks the same on Windows). Built outside the repository, then moved in.
const deployDir = fs.mkdtempSync(path.join(os.tmpdir(), "coop-desktop-deploy-"));
fs.rmSync(deployDir, { recursive: true, force: true });
pnpm(
  ["--filter", "@coop/desktop", "--config.node-linker=hoisted", "--config.inject-workspace-packages=true", "deploy", "--prod", "--offline", deployDir],
  path.resolve(appDir, "..", ".."),
);
const app = path.join(resources, "app");
fs.mkdirSync(app, { recursive: true });
for (const entry of ["package.json", "dist", "static", "node_modules"]) {
  if (!fs.existsSync(path.join(deployDir, entry))) fail(`the deploy has no ${entry}`);
  fs.cpSync(path.join(deployDir, entry), path.join(app, entry), { recursive: true, verbatimSymlinks: true });
}
fs.rmSync(deployDir, { recursive: true, force: true });
// pnpm's own bookkeeping names the build machine's paths and is not needed to run; the manifest is
// cut to what Electron reads.
for (const f of [".modules.yaml", ".pnpm", ".pnpm-workspace-state-v1.json", ".package-lock.json"]) fs.rmSync(path.join(app, "node_modules", f), { recursive: true, force: true });
const deployed = JSON.parse(fs.readFileSync(path.join(app, "package.json"), "utf8")) as Record<string, unknown>;
fs.writeFileSync(
  path.join(app, "package.json"),
  `${JSON.stringify({ name: deployed.name, productName: deployed.productName, version: deployed.version, private: true, type: deployed.type, main: deployed.main }, null, 2)}\n`,
);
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

// ---------------------------------------------------------------- archive and checksum

const archive = path.join(outDir, `${name}${process.platform === "linux" ? ".tar.gz" : ".zip"}`);
fs.rmSync(archive, { force: true });
if (process.platform === "darwin") {
  run("ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", stage, archive]);
} else if (process.platform === "win32") {
  // Windows' own bsdtar writes zip (a Git or MSYS tar earlier on PATH would not).
  run(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe"), ["-a", "-c", "-f", archive, "-C", outDir, name]);
} else {
  run("tar", ["-czf", archive, "-C", outDir, name]);
}
// Nothing in the package may name the machine it was built on.
const buildRoot = path.resolve(appDir, "..", "..");
for (const f of [path.join(app, "package.json"), ...fs.readdirSync(path.join(app, "node_modules", "@coop")).map((d) => path.join(app, "node_modules", "@coop", d, "package.json"))]) {
  if (fs.readFileSync(f, "utf8").includes(buildRoot)) fail(`${path.relative(stage, f)} names the build directory`);
}
const hash = crypto.createHash("sha256").update(fs.readFileSync(archive)).digest("hex");
fs.writeFileSync(`${archive}.sha256`, `${hash}  ${path.basename(archive)}\n`);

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
