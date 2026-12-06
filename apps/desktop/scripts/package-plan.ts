// The pure part of the package script: names, the workspace packages the app needs, the pruned
// lockfile its production dependencies install from, and every copy into the package as an
// (absolute source, target under the package) pair. No filesystem or process calls here, so the unit
// suite checks it on any OS, for any OS (each function takes the path flavour: path.win32 or posix).
//
// Why not `pnpm deploy`: with a shared lockfile, pnpm 10 joins `path.relative(deployDir, pkgDir)` onto
// the deploy dir. On Windows, when the two are on different drives (CI: checkout on D:, temp on C:),
// that "relative" path is the absolute `D:\...`, and the join gives `C:\...\Temp\x\D:\a\...` (ENOENT).
// Here a target is only ever a fixed relative name joined onto the package root (`under`).
import path, { type PlatformPath } from "node:path";

export interface Manifest {
  name: string;
  version: string;
  productName?: string;
  type?: string;
  main?: string;
  types?: string;
  exports?: unknown;
  dependencies?: Record<string, string>;
}

export interface WorkspacePackage {
  /** Its directory, relative to the repository root, with `/` (as the lockfile's importer keys). */
  dir: string;
  manifest: Manifest;
}

/** `coop-next-desktop-<version>-<win|mac|linux>-<arch>`. */
export function artifactBase(version: string, platform: string, arch: string): string {
  const os = platform === "win32" ? "win" : platform === "darwin" ? "mac" : platform;
  return `coop-next-desktop-${version}-${os}-${arch}`;
}

export function archiveName(base: string, platform: string): string {
  return `${base}${platform === "linux" ? ".tar.gz" : ".zip"}`;
}

/** The `.sha256` file's one line, as `sha256sum -c` reads it. */
export function checksumLine(hexDigest: string, archive: string): string {
  if (!/^[0-9a-f]{64}$/.test(hexDigest)) throw new Error("not a SHA-256 hex digest");
  if (archive !== path.posix.basename(archive) || archive !== path.win32.basename(archive)) throw new Error("the checksum names the archive's file name only");
  return `${hexDigest}  ${archive}\n`;
}

/**
 * `base` joined with relative segments, refusing any segment that is absolute on either OS, names a
 * drive, or climbs out (`..`). The result always lies under `base`.
 */
export function under(p: PlatformPath, base: string, ...segments: string[]): string {
  if (!p.isAbsolute(base)) throw new Error(`not an absolute base: ${base}`);
  for (const s of segments) {
    const parts = s.split(/[\\/]/);
    if (s === "" || path.posix.isAbsolute(s) || path.win32.isAbsolute(s) || /^[A-Za-z]:/.test(s) || parts.includes("..")) {
      throw new Error(`refused: ${JSON.stringify(s)} is not a relative path inside ${base}`);
    }
  }
  return p.join(base, ...segments);
}

/** The workspace packages `root` needs at run time (production `workspace:` dependencies, transitively), root excluded. */
export function workspaceClosure(workspace: ReadonlyMap<string, WorkspacePackage>, root: string): string[] {
  const seen = new Set<string>();
  const visit = (name: string) => {
    const pkg = workspace.get(name);
    if (!pkg) throw new Error(`${name} is not a workspace package`);
    for (const [dep, spec] of Object.entries(pkg.manifest.dependencies ?? {})) {
      if (!spec.startsWith("workspace:") || seen.has(dep)) continue;
      seen.add(dep);
      visit(dep);
    }
  };
  visit(root);
  seen.delete(root);
  return [...seen].sort();
}

// ------------------------------------------------------------------ the pruned lockfile

interface LockDep {
  specifier: string;
  version: string;
}
interface LockImporter {
  dependencies?: Record<string, LockDep>;
  optionalDependencies?: Record<string, LockDep>;
}
interface LockSnapshot {
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  [k: string]: unknown;
}
export interface Lockfile {
  lockfileVersion: string;
  settings?: Record<string, unknown>;
  importers: Record<string, LockImporter>;
  packages?: Record<string, unknown>;
  snapshots?: Record<string, LockSnapshot>;
}

/** `name@1.2.3(peer@4)` -> `name@1.2.3`: the `packages` key of a snapshot. */
function packageKey(snapshotKey: string): string {
  const at = snapshotKey.indexOf("(");
  return at < 0 ? snapshotKey : snapshotKey.slice(0, at);
}

/**
 * A standalone project's manifest dependencies and lockfile, holding exactly the production
 * dependencies (from the registry) of the given importers and everything they pull in, at the versions
 * the repository's lockfile pins. Workspace links are left out: the package script copies those
 * itself. Two importers pinning one name to different versions cannot share one flat node_modules,
 * so that is refused.
 */
export function prunedLockfile(lock: Lockfile, importerDirs: readonly string[]): { dependencies: Record<string, string>; lockfile: Lockfile } {
  if (lock.lockfileVersion !== "9.0") throw new Error(`lockfile version ${lock.lockfileVersion} is not the one this script reads (9.0)`);
  const top = new Map<string, { version: string; from: string }>();
  for (const dir of importerDirs) {
    const importer = lock.importers[dir];
    if (!importer) throw new Error(`the lockfile has no importer ${dir}`);
    for (const [name, dep] of Object.entries({ ...importer.dependencies, ...importer.optionalDependencies })) {
      if (dep.version.startsWith("link:")) continue;
      if (dep.version.startsWith("file:") || dep.specifier.startsWith("file:")) throw new Error(`${dir} depends on ${name} by file path, which a package cannot carry`);
      const prior = top.get(name);
      if (prior && prior.version !== dep.version) throw new Error(`${name} is pinned to ${prior.version} by ${prior.from} and ${dep.version} by ${dir}`);
      top.set(name, { version: dep.version, from: dir });
    }
  }
  const snapshots: Record<string, LockSnapshot> = {};
  const packages: Record<string, unknown> = {};
  const stack = [...top].map(([name, { version }]) => `${name}@${version}`);
  while (stack.length > 0) {
    const key = stack.pop()!;
    if (snapshots[key]) continue;
    const snap = lock.snapshots?.[key];
    const meta = lock.packages?.[packageKey(key)];
    if (!snap || !meta) throw new Error(`the lockfile has no entry for ${key}`);
    snapshots[key] = snap;
    packages[packageKey(key)] = meta;
    for (const [name, version] of Object.entries({ ...snap.dependencies, ...snap.optionalDependencies })) stack.push(`${name}@${version}`);
  }
  const sorted = <T>(o: Record<string, T>) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  // The manifest asks for the exact version (peer suffix dropped), so the importer's specifier is that version too.
  const exact = (v: string) => v.replace(/\(.*$/s, "");
  const dependencies = sorted(Object.fromEntries([...top].map(([name, { version }]) => [name, exact(version)])));
  return {
    dependencies,
    lockfile: {
      lockfileVersion: lock.lockfileVersion,
      ...(lock.settings ? { settings: lock.settings } : {}),
      importers: { ".": { dependencies: sorted(Object.fromEntries([...top].map(([name, { version }]) => [name, { specifier: exact(version), version }]))) } },
      packages: sorted(packages),
      snapshots: sorted(snapshots),
    },
  };
}

// ------------------------------------------------------------------ what goes into resources/app

/** What Electron reads from the app's package.json, and nothing else (no scripts, no dependency list). */
export function appManifest(m: Manifest): Record<string, unknown> {
  return { name: m.name, productName: m.productName, version: m.version, private: true, type: m.type, main: m.main };
}

/** A workspace package's manifest as Node resolves it at run time. */
export function libraryManifest(m: Manifest): Record<string, unknown> {
  return Object.fromEntries(Object.entries({ name: m.name, version: m.version, private: true, type: m.type, main: m.main, types: m.types, exports: m.exports }).filter(([, v]) => v !== undefined));
}

export interface Copy {
  from: string;
  to: string;
}

/**
 * Every copy of the app's own files into `appRoot` (resources/app): the app's dist and static, and
 * each workspace package's dist under node_modules/<name>. Sources are absolute paths in the
 * repository; targets are fixed relative names under `appRoot`, whatever drive each is on.
 */
export function appCopies(p: PlatformPath, repo: string, appRoot: string, app: WorkspacePackage, libraries: readonly WorkspacePackage[]): Copy[] {
  const copies: Copy[] = [];
  for (const entry of ["dist", "static"]) copies.push({ from: under(p, repo, app.dir, entry), to: under(p, appRoot, entry) });
  for (const lib of libraries) copies.push({ from: under(p, repo, lib.dir, "dist"), to: under(p, appRoot, "node_modules", lib.manifest.name, "dist") });
  return copies;
}

/**
 * The app directory inside the package folder, as path segments: where the package puts the app and
 * where Electron loads it from (`app.getAppPath()`), so where the build stamp is. macOS:
 * `coop-next.app/Contents/Resources/app`; Windows and Linux: `resources/app`.
 */
export function packagedAppDir(platform: string): string[] {
  return platform === "darwin" ? ["coop-next.app", "Contents", "Resources", "app"] : ["resources", "app"];
}

/**
 * Whether `text` (a file in the package: all of them JSON) names `buildRoot`, the checkout's absolute
 * path, in any of the spellings it can take there: as is, JSON-escaped (on Windows every `\` is
 * written `\\`), with forward slashes, and on Windows also in its `\\?\` long-path spelling (or
 * without it, when the root has it) and in any letter case. A hit is the root itself or something
 * under it: the text after the match must not continue the last name (`D:\a\repo-other` is not
 * `D:\a\repo`); a separator, a quote, the end, or anything other than a letter, digit, `-`, `_` or
 * `.` ends it.
 */
export function containsBuildRoot(text: string, buildRoot: string, platform: string): boolean {
  const win = platform === "win32";
  const roots = new Set([buildRoot]);
  if (win) {
    const back = buildRoot.replaceAll("/", "\\");
    roots.add(back);
    if (/^\\\\\?\\UNC\\/i.test(back)) roots.add(`\\\\${back.slice(8)}`);
    else if (back.startsWith("\\\\?\\")) roots.add(back.slice(4));
    else if (back.startsWith("\\\\")) roots.add(`\\\\?\\UNC\\${back.slice(2)}`);
    // A drive path's `\\?\D:\...` spelling holds the plain one, so the plain one finds it.
  }
  const needles = new Set<string>();
  for (const r of roots) {
    for (const form of [r, r.replaceAll("\\", "/")]) {
      needles.add(form);
      needles.add(JSON.stringify(form).slice(1, -1));
    }
  }
  const fold = (s: string) => (win ? s.toLowerCase() : s);
  const hay = fold(text);
  for (const raw of needles) {
    if (raw === "") continue;
    const needle = fold(raw);
    // A root that ends in a separator (a drive root) holds whatever follows it.
    const open = /[\\/]$/.test(needle);
    for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + 1)) {
      const next = hay.charAt(at + needle.length);
      if (open || next === "" || !/[\p{L}\p{N}_.-]/u.test(next)) return true;
    }
  }
  return false;
}

/** The pnpm command that installs the pruned lockfile into a standalone directory. */
export function installArgs(opts: { storeDir?: string | undefined; offline: boolean }): string[] {
  return [
    "install",
    "--frozen-lockfile",
    "--prod",
    // Dependency build scripts stay off, as in the repository (allowBuilds).
    "--ignore-scripts",
    "--ignore-workspace",
    "--config.node-linker=hoisted",
    ...(opts.storeDir ? ["--store-dir", opts.storeDir] : []),
    // A cold store or cache (a fresh machine) fetches what is missing; --offline only when asked.
    opts.offline ? "--offline" : "--prefer-offline",
  ];
}

/** A pnpm failure that means "not in the local store or cache, and offline": nothing is wrong with the package. */
export function isColdStoreFailure(output: string): boolean {
  return /ERR_PNPM_NO_OFFLINE_(META|TARBALL)|ERR_PNPM_META_FETCH_FAIL/.test(output);
}

/** How the package script starts pnpm: a program and its leading arguments. Never through a shell. */
export interface PnpmInvocation {
  command: string;
  args: string[];
}

/**
 * pnpm, started without a shell. Run through pnpm, `npm_execpath` names it: its JS entry runs under
 * this Node, a native pnpm (`@pnpm/exe`) directly. Started some other way, the first pnpm on PATH:
 * elsewhere than Windows by name (execvp, no shell). On Windows a `pnpm.exe` is started by its full
 * path; a `pnpm.cmd` shim is not started at all (Node refuses a .cmd without `shell: true` since
 * 18.20.2 / 20.12.2, CVE-2024-27980, and through cmd.exe a store path holding `&` or `%` would be
 * parsed as a command), but the JS entry it points to is, when it is one of the known layouts: the npm
 * global prefix (`node_modules/pnpm/bin/pnpm.cjs`), Corepack's shims in Node's directory
 * (`node_modules/corepack/dist/pnpm.js`), a `node_modules/.bin` directory (`../pnpm/bin/pnpm.cjs`).
 * Undefined when none is found: the caller says to run the script through pnpm.
 */
export function pnpmInvocation(ctx: {
  platform: string;
  env: Readonly<Record<string, string | undefined>>;
  execPath: string;
  exists: (file: string) => boolean;
}): PnpmInvocation | undefined {
  const p = ctx.platform === "win32" ? path.win32 : path.posix;
  const exec = ctx.env.npm_execpath;
  if (exec && /pnpm/i.test(p.basename(exec)) && p.isAbsolute(exec)) {
    if (/\.(c|m)?js$/i.test(exec)) return { command: ctx.execPath, args: [exec] };
    if (!/\.(cmd|bat)$/i.test(exec)) return { command: exec, args: [] };
  }
  if (ctx.platform !== "win32") return { command: "pnpm", args: [] };
  // Windows spells the variable Path; entries may be quoted.
  const pathVar = Object.entries(ctx.env).find(([k]) => k.toUpperCase() === "PATH")?.[1] ?? "";
  for (const raw of pathVar.split(";")) {
    const dir = raw.trim().replace(/^"(.*)"$/, "$1");
    if (dir === "" || !p.isAbsolute(dir)) continue;
    const exe = p.join(dir, "pnpm.exe");
    if (ctx.exists(exe)) return { command: exe, args: [] };
    if (!ctx.exists(p.join(dir, "pnpm.cmd"))) continue;
    const entries = [
      p.join(dir, "node_modules", "pnpm", "bin", "pnpm.cjs"),
      p.join(dir, "node_modules", "corepack", "dist", "pnpm.js"),
      ...(p.basename(dir).toLowerCase() === ".bin" ? [p.join(dir, "..", "pnpm", "bin", "pnpm.cjs")] : []),
    ];
    const entry = entries.find((e) => ctx.exists(e));
    if (entry) return { command: ctx.execPath, args: [entry] };
  }
  return undefined;
}
