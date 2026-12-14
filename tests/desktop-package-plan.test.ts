import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import {
  appCopies,
  appManifest,
  archiveName,
  artifactBase,
  checksumLine,
  installArgs,
  isColdStoreFailure,
  libraryManifest,
  pnpmInvocation,
  prunedLockfile,
  under,
  workspaceClosure,
  type Lockfile,
  type Manifest,
  type WorkspacePackage,
} from "../apps/desktop/scripts/package-plan.ts";
import { containsBuildRoot } from "../apps/desktop/scripts/package-plan.ts";
import { fakeFlagsRefusal, parseArgs } from "../apps/desktop/src/main/flags.ts";

// The pure part of the desktop package script, on fixtures: no pnpm, no network, any OS.

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function realWorkspace(): Map<string, WorkspacePackage> {
  const ws = new Map<string, WorkspacePackage>();
  for (const group of ["packages", "apps"]) {
    for (const d of fs.readdirSync(path.join(repo, group))) {
      const file = path.join(repo, group, d, "package.json");
      if (!fs.existsSync(file)) continue;
      const manifest = JSON.parse(fs.readFileSync(file, "utf8")) as Manifest;
      ws.set(manifest.name, { dir: `${group}/${d}`, manifest });
    }
  }
  return ws;
}

test("desktop package plan: a target is a relative name under the package root; an absolute path from another drive is never joined on", () => {
  // The CI layout that broke pnpm deploy: the checkout on D:, the temp directory on C:.
  const winRepo = "D:\\a\\coop-next\\coop-next";
  const winApp = "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\coop-package-x\\coop-next-desktop-0.1.0-win-x64\\resources\\app";
  for (const bad of [
    "D:\\a\\coop-next\\coop-next\\packages\\config",
    "D:/a/coop-next/coop-next/packages/config",
    "C:relative",
    "\\\\server\\share\\x",
    "\\rooted",
    "/abs/path",
    "..\\outside",
    "node_modules/../../outside",
    "",
  ]) {
    assert.throws(() => under(path.win32, winApp, bad), /is not a relative path inside/, `win32 ${JSON.stringify(bad)}`);
    assert.throws(() => under(path.posix, "/tmp/app", bad), /is not a relative path inside/, `posix ${JSON.stringify(bad)}`);
  }
  assert.throws(() => under(path.win32, "relative\\base", "x"), /not an absolute base/);
  assert.equal(under(path.win32, winApp, "node_modules", "@coop/config", "dist"), `${winApp}\\node_modules\\@coop\\config\\dist`);
  assert.equal(under(path.posix, "/tmp/app", "node_modules", "@coop/config", "dist"), "/tmp/app/node_modules/@coop/config/dist");

  const ws = realWorkspace();
  const self = ws.get("@coop/desktop")!;
  const libs = workspaceClosure(ws, "@coop/desktop").map((n) => ws.get(n)!);
  for (const [p, r, a] of [
    [path.win32, winRepo, winApp],
    [path.posix, "/home/runner/work/coop-next", "/tmp/coop-package-x/coop-next-desktop-0.1.0-linux-x64/resources/app"],
  ] as const) {
    const copies = appCopies(p, r, a, self, libs);
    assert.deepEqual(
      copies.map((c) => p.relative(a, c.to).split(p.sep).join("/")),
      ["dist", "static", ...libs.map((l) => `node_modules/${l.manifest.name}/dist`)],
    );
    for (const c of copies) {
      assert.ok(c.to.startsWith(a + p.sep), `${c.to} lies under the package root`);
      assert.ok(c.from.startsWith(r + p.sep), `${c.from} lies in the repository`);
      // One drive per path: never "C:\...\D:\..." (the pnpm deploy failure on Windows).
      if (p === path.win32) assert.equal((c.to.match(/[A-Za-z]:/g) ?? []).length, 1, c.to);
    }
  }
});

test("desktop package plan: the app needs exactly its workspace packages, by their production dependencies", () => {
  assert.deepEqual(workspaceClosure(realWorkspace(), "@coop/desktop"), ["@coop/config", "@coop/daemon", "@coop/policy", "@coop/runtime", "@coop/tools-coop"]);
  const fixture = new Map<string, WorkspacePackage>([
    ["app", { dir: "apps/app", manifest: { name: "app", version: "1.0.0", dependencies: { a: "workspace:*", left: "^1.0.0" } } }],
    ["a", { dir: "packages/a", manifest: { name: "a", version: "1.0.0", dependencies: { b: "workspace:^", app: "workspace:*" } } }],
    ["b", { dir: "packages/b", manifest: { name: "b", version: "1.0.0", dependencies: { a: "workspace:*" } } }],
    ["devonly", { dir: "packages/devonly", manifest: { name: "devonly", version: "1.0.0" } }],
  ]);
  assert.deepEqual(workspaceClosure(fixture, "app"), ["a", "b"], "cycles end; registry deps and unrelated packages are not workspace deps");
  fixture.set("a", { dir: "packages/a", manifest: { name: "a", version: "1.0.0", dependencies: { ghost: "workspace:*" } } });
  assert.throws(() => workspaceClosure(fixture, "app"), /ghost is not a workspace package/);
});

const lockFixture = (): Lockfile => ({
  lockfileVersion: "9.0",
  settings: { autoInstallPeers: true, excludeLinksFromLockfile: false },
  importers: {
    ".": { dependencies: { typescript: { specifier: "^5", version: "5.9.3" } } },
    "apps/app": {
      dependencies: {
        a: { specifier: "workspace:*", version: "link:../../packages/a" },
        lib: { specifier: "~1.5.2", version: "1.5.2(peer@2.0.0)" },
      },
      devDependencies: { electron: { specifier: "45.6.1", version: "45.6.1" } },
    } as never,
    "packages/a": { dependencies: { yaml: { specifier: "^2.7.0", version: "2.9.1" }, lib: { specifier: "^1.5.0", version: "1.5.2(peer@2.0.0)" } } },
  },
  packages: {
    "lib@1.5.2": { resolution: { integrity: "sha512-lib" }, peerDependencies: { peer: "^2" } },
    "peer@2.0.0": { resolution: { integrity: "sha512-peer" } },
    "dep@1.0.0": { resolution: { integrity: "sha512-dep" } },
    "native@1.0.0": { resolution: { integrity: "sha512-native" }, os: ["win32"] },
    "yaml@2.9.1": { resolution: { integrity: "sha512-yaml" } },
    "typescript@5.9.3": { resolution: { integrity: "sha512-ts" } },
    "electron@45.6.1": { resolution: { integrity: "sha512-electron" } },
  },
  snapshots: {
    "lib@1.5.2(peer@2.0.0)": { dependencies: { peer: "2.0.0", dep: "1.0.0" }, optionalDependencies: { native: "1.0.0" } },
    "peer@2.0.0": {},
    "dep@1.0.0": { dependencies: { peer: "2.0.0" } },
    "native@1.0.0": { optional: true },
    "yaml@2.9.1": {},
    "typescript@5.9.3": {},
    "electron@45.6.1": {},
  },
});

test("desktop package plan: the pruned lockfile holds the production registry dependencies and what they pull in, nothing else", () => {
  const { dependencies, lockfile } = prunedLockfile(lockFixture(), ["apps/app", "packages/a"]);
  assert.deepEqual(dependencies, { lib: "1.5.2", yaml: "2.9.1" }, "exact versions; no workspace link, no dev dependency, no root tool");
  assert.deepEqual(lockfile.importers, {
    ".": { dependencies: { lib: { specifier: "1.5.2", version: "1.5.2(peer@2.0.0)" }, yaml: { specifier: "2.9.1", version: "2.9.1" } } },
  });
  assert.deepEqual(Object.keys(lockfile.snapshots!), ["dep@1.0.0", "lib@1.5.2(peer@2.0.0)", "native@1.0.0", "peer@2.0.0", "yaml@2.9.1"]);
  assert.deepEqual(Object.keys(lockfile.packages!), ["dep@1.0.0", "lib@1.5.2", "native@1.0.0", "peer@2.0.0", "yaml@2.9.1"]);
  assert.deepEqual(lockfile.settings, { autoInstallPeers: true, excludeLinksFromLockfile: false });
  assert.deepEqual((lockfile.packages!["native@1.0.0"] as { os: string[] }).os, ["win32"], "entries are copied whole (integrity, os, cpu)");
  // As text it is JSON, which pnpm reads as YAML: the same object comes back.
  assert.deepEqual(parseYaml(JSON.stringify(lockfile)), lockfile);

  const conflict = lockFixture();
  conflict.importers["packages/a"]!.dependencies!.lib = { specifier: "1.4.0", version: "1.4.0" };
  assert.throws(() => prunedLockfile(conflict, ["apps/app", "packages/a"]), /lib is pinned to 1\.5\.2\(peer@2\.0\.0\) by apps\/app and 1\.4\.0 by packages\/a/);
  const missing = lockFixture();
  delete missing.snapshots!["dep@1.0.0"];
  assert.throws(() => prunedLockfile(missing, ["apps/app"]), /no entry for dep@1\.0\.0/);
  const byPath = lockFixture();
  byPath.importers["packages/a"]!.dependencies!.local = { specifier: "file:../x", version: "file:../x" };
  assert.throws(() => prunedLockfile(byPath, ["packages/a"]), /by file path/);
  assert.throws(() => prunedLockfile(lockFixture(), ["apps/ghost"]), /no importer apps\/ghost/);
  assert.throws(() => prunedLockfile({ ...lockFixture(), lockfileVersion: "6.0" }, ["apps/app"]), /lockfile version 6\.0/);
});

test("desktop package plan: the repository's own lockfile prunes for the app: no electron, every entry it names is present", () => {
  const ws = realWorkspace();
  const dirs = ["apps/desktop", ...workspaceClosure(ws, "@coop/desktop").map((n) => ws.get(n)!.dir)];
  const { dependencies, lockfile } = prunedLockfile(parseYaml(fs.readFileSync(path.join(repo, "pnpm-lock.yaml"), "utf8")) as Lockfile, dirs);
  assert.ok(dependencies["@earendil-works/pi-ai"] && dependencies["@earendil-works/pi-durable"] && dependencies.yaml, JSON.stringify(dependencies));
  assert.ok(!("electron" in dependencies) && !("typescript" in dependencies) && !Object.keys(dependencies).some((n) => n.startsWith("@coop/")));
  for (const key of Object.keys(lockfile.snapshots!)) assert.ok(!key.startsWith("electron@") && !key.startsWith("typescript@"), key);
  for (const snap of Object.values(lockfile.snapshots!)) {
    for (const [n, v] of Object.entries({ ...snap.dependencies, ...snap.optionalDependencies })) assert.ok(lockfile.snapshots![`${n}@${v}`], `${n}@${v}`);
  }
});

test("desktop package plan: names, manifests, checksum line and the install command", () => {
  assert.equal(artifactBase("0.1.0", "win32", "x64"), "coop-next-desktop-0.1.0-win-x64");
  assert.equal(artifactBase("0.1.0", "darwin", "arm64"), "coop-next-desktop-0.1.0-mac-arm64");
  assert.equal(artifactBase("0.1.0", "linux", "x64"), "coop-next-desktop-0.1.0-linux-x64");
  assert.equal(archiveName("b", "linux"), "b.tar.gz");
  assert.equal(archiveName("b", "win32"), "b.zip");
  assert.equal(archiveName("b", "darwin"), "b.zip");

  const hex = "a".repeat(64);
  assert.equal(checksumLine(hex, "coop-next-desktop-0.1.0-win-x64.zip"), `${hex}  coop-next-desktop-0.1.0-win-x64.zip\n`);
  assert.throws(() => checksumLine(hex, "C:\\out\\x.zip"), /file name only/);
  assert.throws(() => checksumLine(hex, "/out/x.tar.gz"), /file name only/);
  assert.throws(() => checksumLine("A".repeat(64), "x.zip"), /hex digest/);

  const desktop = JSON.parse(fs.readFileSync(path.join(repo, "apps", "desktop", "package.json"), "utf8")) as Manifest;
  assert.deepEqual(appManifest(desktop), { name: "@coop/desktop", productName: "coop-next", version: desktop.version, private: true, type: "module", main: "./dist/main/main.js" });
  const config = JSON.parse(fs.readFileSync(path.join(repo, "packages", "config", "package.json"), "utf8")) as Manifest;
  assert.deepEqual(libraryManifest(config), { name: "@coop/config", version: config.version, private: true, type: "module", main: "./dist/index.js", types: "./dist/index.d.ts", exports: config.exports });

  const args = installArgs({ storeDir: "D:\\.pnpm-store\\v10", offline: true });
  for (const flag of ["install", "--frozen-lockfile", "--prod", "--ignore-scripts", "--ignore-workspace", "--config.node-linker=hoisted", "--offline"]) assert.ok(args.includes(flag), flag);
  assert.equal(args[args.indexOf("--store-dir") + 1], "D:\\.pnpm-store\\v10", "the store path is its own argument, never joined onto another");
  assert.ok(!installArgs({ offline: true }).includes("--store-dir"));
  // By default a cold store or cache fetches what it lacks (a fresh CI machine); --offline only when asked.
  assert.ok(installArgs({ offline: false }).includes("--prefer-offline") && !installArgs({ offline: false }).includes("--offline"));
  assert.ok(!installArgs({ offline: true }).includes("--prefer-offline"));
  // What the unit suite treats as "cold store, skip" (both lines as pnpm 10 and 12 print them), and what it does not.
  assert.ok(isColdStoreFailure(" ERR_PNPM_NO_OFFLINE_META  Failed to resolve openai@6.0.0 in package mirror /x/metadata/openai.jsonl"));
  assert.ok(isColdStoreFailure("ERR_PNPM_NO_OFFLINE_TARBALL  A package is missing from the store"));
  assert.ok(isColdStoreFailure("Error: ERR_PNPM_META_FETCH_FAIL\n  ╰─▶ ERR_PNPM_NO_OFFLINE_META: Failed to resolve @smithy/signature-v4"));
  for (const real of ["ERR_PNPM_LOCKFILE_CONFIG_MISMATCH", "ERR_PNPM_OUTDATED_LOCKFILE  Cannot install with frozen-lockfile", "ENOENT: no such file or directory, scandir 'C:\\T\\D:\\a'", "package: dist/main/main.js is missing"]) {
    assert.ok(!isColdStoreFailure(real), real);
  }
});

test("desktop package plan: the packaged build (resources/app, renamed executable) refuses its fakes unless COOP_APP_ALLOW_FAKES=1", () => {
  for (const argv of [["--smoke"], ["--fake-model"], ["--fake-model", "--fake-auth"]]) {
    assert.match(fakeFlagsRefusal(parseArgs(argv), { isPackaged: true, env: {} }) ?? "", /refuses them unless COOP_APP_ALLOW_FAKES=1/, argv.join(" "));
    assert.equal(fakeFlagsRefusal(parseArgs(argv), { isPackaged: true, env: { COOP_APP_ALLOW_FAKES: "1" } }), undefined);
  }
});

test("desktop package: pnpm is started without a shell; on Windows a .cmd shim is never spawned, its JS entry is", () => {
  const node = "C:\\Program Files\\nodejs\\node.exe";
  const win = (env: Record<string, string>, files: string[]) =>
    pnpmInvocation({ platform: "win32", env, execPath: node, exists: (f) => files.some((x) => x.toLowerCase() === f.toLowerCase()) });

  // Run through pnpm: its own entry.
  assert.deepEqual(win({ npm_execpath: "C:\\tools\\pnpm\\bin\\pnpm.cjs" }, []), { command: node, args: ["C:\\tools\\pnpm\\bin\\pnpm.cjs"] });
  assert.deepEqual(win({ npm_execpath: "C:\\pnpm\\pnpm.exe" }, []), { command: "C:\\pnpm\\pnpm.exe", args: [] });
  // A .cmd as npm_execpath is not started; PATH is searched instead.
  assert.equal(win({ npm_execpath: "C:\\npm\\pnpm.cmd" }, ["C:\\npm\\pnpm.cmd"]), undefined);

  // Started outside pnpm: the npm global prefix, Corepack in Node's directory, a node_modules\\.bin.
  const npmPrefix = "C:\\Users\\A User & Co\\AppData\\Roaming\\npm";
  assert.deepEqual(win({ Path: `C:\\Windows\\System32;"${npmPrefix}"` }, [`${npmPrefix}\\pnpm.cmd`, `${npmPrefix}\\node_modules\\pnpm\\bin\\pnpm.cjs`]), {
    command: node,
    args: [`${npmPrefix}\\node_modules\\pnpm\\bin\\pnpm.cjs`],
  });
  assert.deepEqual(win({ PATH: "C:\\Program Files\\nodejs" }, ["C:\\Program Files\\nodejs\\pnpm.cmd", "C:\\Program Files\\nodejs\\node_modules\\corepack\\dist\\pnpm.js"]), {
    command: node,
    args: ["C:\\Program Files\\nodejs\\node_modules\\corepack\\dist\\pnpm.js"],
  });
  assert.deepEqual(win({ PATH: "D:\\setup\\node_modules\\.bin" }, ["D:\\setup\\node_modules\\.bin\\pnpm.cmd", "D:\\setup\\node_modules\\pnpm\\bin\\pnpm.cjs"]), {
    command: node,
    args: ["D:\\setup\\node_modules\\pnpm\\bin\\pnpm.cjs"],
  });
  // A native pnpm.exe by its full path, before a .cmd in the same directory (cmd.exe's PATHEXT order).
  assert.deepEqual(win({ PATH: "C:\\pnpm" }, ["C:\\pnpm\\pnpm.cmd", "C:\\pnpm\\pnpm.exe"]), { command: "C:\\pnpm\\pnpm.exe", args: [] });
  // A shim whose entry is unknown is skipped; with nothing else, no command (the script says why).
  assert.equal(win({ PATH: "C:\\odd;relative\\dir" }, ["C:\\odd\\pnpm.cmd", "relative\\dir\\pnpm.exe"]), undefined);
  assert.equal(win({}, []), undefined);
  // Whatever it finds, it is never a .cmd or .bat (Node 22 refuses those without a shell).
  for (const r of [win({ PATH: npmPrefix }, [`${npmPrefix}\\pnpm.cmd`, `${npmPrefix}\\node_modules\\pnpm\\bin\\pnpm.cjs`])]) assert.ok(r && !/\.(cmd|bat)$/i.test(r.command));

  // Elsewhere: by name (execvp, no shell), or pnpm's own entry.
  assert.deepEqual(pnpmInvocation({ platform: "linux", env: {}, execPath: "/usr/bin/node", exists: () => false }), { command: "pnpm", args: [] });
  assert.deepEqual(pnpmInvocation({ platform: "darwin", env: { npm_execpath: "/opt/pnpm/bin/pnpm.cjs" }, execPath: "/usr/bin/node", exists: () => false }), {
    command: "/usr/bin/node",
    args: ["/opt/pnpm/bin/pnpm.cjs"],
  });

  // On this machine, what it finds starts (no shell) and is pnpm.
  const here = pnpmInvocation({ platform: process.platform, env: process.env, execPath: process.execPath, exists: (f) => fs.existsSync(f) });
  assert.ok(here, "a pnpm on this machine");
  const version = spawnSync(here.command, [...here.args, "--version"], { encoding: "utf8" });
  assert.equal(version.status, 0, `${version.error?.message ?? ""}${version.stderr}`);
  assert.match(version.stdout.trim(), /^\d+\.\d+\.\d+/);
});

test("CI workflow: the token is read-only for every job (least privilege)", () => {
  const ci = parseYaml(fs.readFileSync(path.join(repo, ".github", "workflows", "ci.yml"), "utf8")) as {
    permissions?: unknown;
    jobs: Record<string, { permissions?: unknown; steps: Array<{ uses?: string }> }>;
  };
  assert.deepEqual(ci.permissions, { contents: "read" }, "workflow-level permissions");
  for (const [name, job] of Object.entries(ci.jobs)) {
    assert.ok(job.permissions === undefined || JSON.stringify(job.permissions) === JSON.stringify({ contents: "read" }), `${name} widens nothing`);
  }
  assert.ok(Object.values(ci.jobs).some((j) => j.steps.some((s) => s.uses?.startsWith("actions/upload-artifact@"))), "the artifact upload is still there (it needs no token permission)");
});

function syncWorkflow() {
  return parseYaml(fs.readFileSync(path.join(repo, ".github", "workflows", "sync-upstreams.yml"), "utf8")) as {
    permissions?: Record<string, string> | string;
    jobs: Record<string, {
      permissions?: Record<string, string> | string;
      steps: Array<{ uses?: string; run?: string; with?: Record<string, unknown> }>;
    }>;
  };
}

test("F9 sync workflow keeps install and tests away from its write permissions", () => {
  const workflow = syncWorkflow();
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.deepEqual(workflow.jobs["sync-upstreams"]?.permissions, { contents: "read" });
  for (const [name, job] of Object.entries(workflow.jobs)) {
    if (name === "open-pull-request") continue;
    assert.notEqual(job.permissions, "write-all", name);
    if (typeof job.permissions === "object") assert.notEqual(job.permissions["pull-requests"], "write", name);
  }
  for (const name of ["sync-upstreams", "open-pull-request"]) {
    const checkouts = workflow.jobs[name]!.steps.filter((step) => step.uses?.startsWith("actions/checkout@"));
    assert.equal(checkouts.length, 1, name);
    assert.equal(checkouts[0]?.with?.["persist-credentials"], false, name);
  }
  const { steps } = workflow.jobs["open-pull-request"]!;
  for (const step of steps) {
    assert.doesNotMatch(step.run ?? "", /\b(?:pnpm|install|build|test)\b/i);
    assert.doesNotMatch(step.uses ?? "", /\bpnpm\b/i);
  }
});

test("F9 sync pull-request job validates the downloaded lockfile before creating the PR", (t) => {
  const { steps } = syncWorkflow().jobs["open-pull-request"]!;
  const download = steps.findIndex((step) => step.uses?.startsWith("actions/download-artifact@"));
  const createPR = steps.findIndex((step) => step.uses?.startsWith("peter-evans/create-pull-request@"));
  assert.ok(download >= 0 && createPR > download);
  const script = steps.slice(download + 1, createPR)
    .map((step) => /^node -e '([\s\S]*)'$/.exec(step.run?.trim() ?? "")?.[1])
    .find((code) => code !== undefined);
  assert.ok(script, "lockfile validation must run after download and before creating the PR");

  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "coop-sync-workflow-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, "config"));
  const lockfile = path.join(cwd, "config", "upstreams.lock.json");
  const run = () => spawnSync(process.execPath, ["-e", script], { cwd, encoding: "utf8" });
  assert.notEqual(run().status, 0, "missing file");
  fs.mkdirSync(lockfile);
  assert.notEqual(run().status, 0, "directory");
  fs.rmdirSync(lockfile);
  fs.writeFileSync(lockfile, "{");
  assert.notEqual(run().status, 0, "invalid JSON");
  fs.writeFileSync(lockfile, '"' + "x".repeat(2 * 1024 * 1024 - 2) + '"');
  assert.notEqual(run().status, 0, "exactly 2 MiB");
  fs.writeFileSync(lockfile, '{"schema_version":1,"skill_repos":{}}');
  const valid = run();
  assert.equal(valid.status, 0, valid.stderr);
});

test("desktop package: the build-directory check finds the checkout in JSON on Windows (escaped, slashed, long-path, any case), not a sibling", () => {
  const root = "D:\\a\\coop-next\\coop-next";
  const json = (v: unknown) => JSON.stringify({ name: "@coop/zz-planted", built: v });
  const hit = (text: string, r = root, platform = "win32") => containsBuildRoot(text, r, platform);

  // As package.ts sees it on a windows-latest runner: the path JSON-stringified, every \ doubled.
  assert.ok(json(root).includes("D:\\\\a\\\\coop-next\\\\coop-next") && !json(root).includes(root), "the fixture is the escaped form only");
  assert.equal(hit(json(root)), true, "JSON-escaped");
  assert.equal(hit(root), true, "raw");
  assert.equal(hit(json(`${root}\\packages\\config\\dist`)), true, "a path under it, escaped");
  assert.equal(hit(json("D:/a/coop-next/coop-next/apps")), true, "forward slashes");
  assert.equal(hit(json("file:///D:/a/coop-next/coop-next/apps/desktop")), true, "inside a file URL");
  assert.equal(hit(json("d:\\A\\Coop-Next\\COOP-NEXT")), true, "another letter case");
  assert.equal(hit(json(`\\\\?\\${root}`)), true, "the \\\\?\\ long-path spelling");
  assert.equal(hit(json(root), `\\\\?\\${root}`), true, "a long-path root, the plain spelling in the text");
  assert.equal(hit(json("\\\\?\\UNC\\build-host\\share\\coop-next"), "\\\\build-host\\share\\coop-next"), true, "a UNC root in its \\\\?\\UNC\\ spelling");
  assert.equal(hit(json("\\\\build-host\\share\\coop-next"), "\\\\?\\UNC\\build-host\\share\\coop-next"), true, "a \\\\?\\UNC\\ root in its plain spelling");
  assert.equal(hit(`${json(`${root}-other`)} ${json(root)}`), true, "a sibling first does not hide the root later");

  // Not the checkout.
  assert.equal(hit(json("C:\\Users\\Acme\\coop-next")), false, "an unrelated path");
  assert.equal(hit(json(`${root}-other`)), false, "a sibling sharing the prefix");
  assert.equal(hit(json(`${root}2\\x`)), false, "a sibling with a digit after");
  assert.equal(hit(json(`${root}.old`)), false, "a sibling with a dot after");
  assert.equal(hit(json({ name: "@coop/desktop", version: "0.1.0" })), false, "a clean manifest");
  // The case fold is Windows-only: elsewhere paths are case-sensitive.
  assert.equal(containsBuildRoot(json("/home/ci/Coop-Next"), "/home/ci/coop-next", "linux"), false);
  assert.equal(containsBuildRoot(json("/home/ci/coop-next/apps"), "/home/ci/coop-next", "linux"), true);
  assert.equal(containsBuildRoot(json("/home/ci/coop-next-other"), "/home/ci/coop-next", "linux"), false);
  // A root that is a drive (ends in its separator) holds whatever follows.
  assert.equal(hit(json("D:\\anything"), "D:\\"), true);
});

function lockfileValidator(t: import("node:test").TestContext) {
  const { steps } = syncWorkflow().jobs["open-pull-request"]!;
  const step = steps.find((candidate) => "name" in candidate && candidate.name === "Validate the downloaded lockfile");
  const script = /^node -e '([\s\S]*)'$/.exec(step?.run?.trim() ?? "")?.[1];
  assert.ok(script);
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "coop-sync-workflow-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, "config"));
  return {
    cwd,
    file: path.join(cwd, "config", "upstreams.lock.json"),
    run: () => {
      const run = spawnSync(process.execPath, ["-e", script], { cwd, encoding: "utf8" });
      assert.ifError(run.error);
      assert.equal(run.signal, null);
      return run;
    },
  };
}

const validUpstreamLock = {
  schema_version: 1,
  skill_repos: {
    demo: { id: "demo", repo: "https://example.invalid/demo.git", ref: "main",
      commitSha: "a".repeat(40), syncedAt: "2026-01-01T00:00:00.000Z" },
  },
};

for (const [label, input] of [
  ["null", null], ["number", 123], ["string", "hello"], ["array", []], ["empty object", {}],
  ["unexpected object", { evil: true }], ["wrong version", { schema_version: 2, skill_repos: {} }],
  ["missing skill_repos", { schema_version: 1 }], ["array skill_repos", { schema_version: 1, skill_repos: [] }],
  ["null skill_repos", { schema_version: 1, skill_repos: null }],
  ["bad entry type", { schema_version: 1, skill_repos: { demo: "abc" } }],
  ["bad entry commitSha", { schema_version: 1, skill_repos: { demo: { commitSha: 123 } } }],
  ["missing entry commitSha", { schema_version: 1, skill_repos: { demo: {} } }],
] as const) {
  test(`R2-4 workflow lockfile validator refuses ${label}`, (t) => {
    const fixture = lockfileValidator(t);
    fs.writeFileSync(fixture.file, JSON.stringify(input));
    const result = fixture.run();
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /upstreams.lock.json.*schema/);
  });
}

test("R2-4 workflow lockfile validator accepts the checked-in lock and a lock with one entry", (t) => {
  const fixture = lockfileValidator(t);
  fs.copyFileSync(path.join(repo, "config", "upstreams.lock.json"), fixture.file);
  const checkedIn = fixture.run();
  assert.equal(checkedIn.status, 0, checkedIn.stderr);
  fs.writeFileSync(fixture.file, JSON.stringify(validUpstreamLock));
  const populated = fixture.run();
  assert.equal(populated.status, 0, populated.stderr);
});

test("R2-4 workflow lockfile validator refuses a symlink to a valid lock", (t) => {
  const fixture = lockfileValidator(t);
  const target = path.join(fixture.cwd, "valid-lock.json");
  fs.writeFileSync(target, JSON.stringify(validUpstreamLock));
  try {
    fs.symlinkSync(target, fixture.file, "file");
  } catch (error) {
    if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    t.skip("creating file symlinks requires Windows Developer Mode or elevated privileges");
    return;
  }
  const result = fixture.run();
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Expected a regular upstreams.lock.json/);
});

test("R2-4 workflow lockfile validator refuses an otherwise valid 2 MiB lock", (t) => {
  const fixture = lockfileValidator(t);
  const valid = JSON.stringify(validUpstreamLock);
  fs.writeFileSync(fixture.file, valid.padEnd(2 * 1024 * 1024, " "));
  const result = fixture.run();
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /under 2 MiB/);
});
