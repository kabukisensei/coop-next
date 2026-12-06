import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isColdStoreFailure } from "../apps/desktop/scripts/package-plan.ts";
import { containsBuildRoot } from "../apps/desktop/scripts/package-plan.ts";
import { fuseWireFixture } from "./fixtures/fuse-wire.ts";
import { BUILD_STAMP_FILE, isPackagedBuild, parseBuildStamp, stampReader } from "../apps/desktop/src/main/packaged.ts";

// Runs the real package script for this OS, with a stand-in for Electron's prebuilt runtime (the
// unit suite runs before the binary is fetched), and checks the folder, the archive and the checksum.
// In the unit suite the script runs --offline, from the store the repository's install used, so
// `pnpm test` never needs the network; when that store cannot serve it (a cold store), the test skips
// and says so. The package-desktop CI job runs this file with COOP_PACKAGE_TEST_NETWORK=1: network
// allowed, never skipped. That job also runs the real thing: package with the real Electron, unpack
// elsewhere, and run the self-test from there. The pure logic is tested in desktop-package-plan.test.ts.

const network = process.env.COOP_PACKAGE_TEST_NETWORK === "1";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const desktop = path.join(repo, "apps", "desktop");
const version = (JSON.parse(fs.readFileSync(path.join(desktop, "package.json"), "utf8")) as { version: string }).version;
const plat = process.platform === "win32" ? "win" : process.platform === "darwin" ? "mac" : process.platform;
const name = `coop-next-desktop-${version}-${plat}-${process.arch}`;

function fakeElectronDist(dir: string): void {
  const write = (rel: string, text = "stand-in") => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  write("LICENSE", "MIT (Electron)");
  write("LICENSES.chromium.html", "<html>chromium</html>");
  if (process.platform === "darwin") {
    write("Electron.app/Contents/MacOS/Electron");
    write("Electron.app/Contents/Resources/default_app.asar");
  } else {
    write(process.platform === "win32" ? "electron.exe" : "electron");
    write("resources/default_app.asar");
  }
  // The fuse wire as Electron ships it, where the real binary has it (macOS: in Electron Framework):
  // the script flips it and reads it back. The marker tells the script this is a stand-in, which only
  // skips the macOS ad-hoc signing (that needs a real Mach-O); CI's real package step signs.
  const fuseFile = process.platform === "darwin" ? "Electron.app/Contents/Frameworks/Electron Framework.framework/Electron Framework" : process.platform === "win32" ? "electron.exe" : "electron";
  fs.mkdirSync(path.dirname(path.join(dir, fuseFile)), { recursive: true });
  fs.writeFileSync(path.join(dir, fuseFile), fuseWireFixture());
  write("coop-test-stand-in.txt");
}

function filesUnder(dir: string): { files: string[]; links: string[] } {
  const files: string[] = [];
  const links: string[] = [];
  const stack = [dir];
  while (stack.length > 0) {
    const d = stack.pop()!;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isSymbolicLink()) links.push(p);
      else if (e.isDirectory()) stack.push(p);
      else files.push(p);
    }
  }
  return { files, links };
}

test("desktop package: the script builds a self-contained folder, an archive and its SHA-256 for this OS", { timeout: 300_000 }, (t) => {
  if (!fs.existsSync(path.join(desktop, "dist", "main", "main.js"))) throw new Error("run pnpm build before the tests (AGENTS.md order)");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "coop-package-test-"));
  try {
    const electron = path.join(tmp, "electron-dist");
    fakeElectronDist(electron);
    const out = path.join(tmp, "out");
    const result = spawnSync(
      process.execPath,
      ["--experimental-strip-types", path.join(desktop, "scripts", "package.ts"), "--out", out, "--electron-dist", electron, ...(network ? [] : ["--offline"])],
      { cwd: desktop, encoding: "utf8", ...(process.platform === "win32" ? { windowsHide: true } : {}) },
    );
    if (result.status !== 0 && !network && isColdStoreFailure(`${result.stdout}\n${result.stderr}`)) {
      t.skip("the pnpm store the repository install used cannot serve the packages offline (a cold store); the package-desktop CI job runs this test with the network (COOP_PACKAGE_TEST_NETWORK=1)");
      return;
    }
    assert.equal(result.status, 0, `package script failed:\n${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /MB unpacked/);
    // The fuses were flipped before the archive and read back, and the stand-in marker is not packaged.
    assert.match(result.stdout, /package: fuses read back: RunAsNode=off EnableCookieEncryption=on EnableNodeOptionsEnvironmentVariable=off EnableNodeCliInspectArguments=off .*GrantFileProtocolExtraPrivileges=on/);
    assert.ok(result.stdout.indexOf("fuses read back") < result.stdout.indexOf("sha256 "), "fuses before the checksum");
    const check = spawnSync(process.execPath, ["--experimental-strip-types", path.join(desktop, "scripts", "check-fuses.ts"), path.join(out, name)], { encoding: "utf8" });
    assert.equal(check.status, 0, `check-fuses failed:\n${check.stdout}\n${check.stderr}`);
    assert.match(check.stdout, /check-fuses: ok/);
    assert.ok(!fs.existsSync(path.join(out, name, "coop-test-stand-in.txt")));

    const stage = path.join(out, name);
    const ext = process.platform === "linux" ? ".tar.gz" : ".zip";
    const archive = path.join(out, `${name}${ext}`);
    if (process.platform === "win32") assert.equal(path.basename(archive), `coop-next-desktop-${version}-win-${process.arch}.zip`);
    assert.ok(fs.existsSync(archive), "the archive");
    const sum = fs.readFileSync(`${archive}.sha256`, "utf8");
    assert.equal(sum, `${crypto.createHash("sha256").update(fs.readFileSync(archive)).digest("hex")}  ${path.basename(archive)}\n`);

    // The runtime, renamed; its sample app removed; ours in resources/app.
    const resources = process.platform === "darwin" ? path.join(stage, "coop-next.app", "Contents", "Resources") : path.join(stage, "resources");
    if (process.platform === "darwin") assert.ok(fs.existsSync(path.join(stage, "coop-next.app", "Contents", "MacOS", "Electron")));
    else assert.ok(fs.existsSync(path.join(stage, process.platform === "win32" ? "coop-next.exe" : "coop-next")));
    assert.ok(!fs.existsSync(path.join(resources, "default_app.asar")));
    const app = path.join(resources, "app");
    const meta = JSON.parse(fs.readFileSync(path.join(stage, "PACKAGE.json"), "utf8")) as { executable: string; version: string };
    assert.equal(meta.version, version);
    assert.ok(fs.existsSync(path.join(stage, ...meta.executable.split("/"))), "PACKAGE.json names the executable");

    // The app: compiled output, static files with the fonts and their licence, production dependencies.
    for (const rel of [
      "dist/main/main.js",
      "dist/preload/preload.cjs",
      "dist/renderer/app.js",
      "static/index.html",
      "static/app.css",
      "static/fonts/JetBrainsMono-Regular.woff2",
      "static/fonts/OFL.txt",
      "node_modules/@coop/runtime/dist/index.js",
      "node_modules/@coop/daemon/dist/index.js",
      "node_modules/@coop/config/dist/index.js",
      "node_modules/@coop/policy/dist/index.js",
      "node_modules/@earendil-works/pi-ai/package.json",
    ]) {
      assert.ok(fs.existsSync(path.join(app, ...rel.split("/"))), rel);
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(app, "package.json"), "utf8")), {
      name: "@coop/desktop",
      productName: "coop-next",
      version,
      private: true,
      type: "module",
      main: "./dist/main/main.js",
    });
    // The build stamp: in the app directory Electron loads, well-formed, this version, written before
    // the fuse flip (so on macOS inside what the ad-hoc signature seals), naming no path.
    const stampText = fs.readFileSync(path.join(app, BUILD_STAMP_FILE), "utf8");
    const stamp = parseBuildStamp(stampText);
    assert.ok(stamp, `a well-formed stamp: ${stampText}`);
    assert.equal(stamp.version, version);
    assert.match(stamp.commit, /^([0-9a-f]{40}|unknown)$/);
    assert.deepEqual(Object.keys(JSON.parse(stampText)).sort(), ["commit", "packaged", "version"]);
    assert.ok(!stampText.includes(repo) && !stampText.includes(os.hostname()) && !stampText.includes(tmp), "the stamp names no path or machine");
    assert.ok(!containsBuildRoot(stampText, repo, process.platform) && !containsBuildRoot(stampText, tmp, process.platform), "the stamp names no path, in any spelling (JSON escapes \\ on Windows)");
    assert.match(result.stdout, /package: build stamp written: (resources|coop-next\.app\/Contents\/Resources)\/app\/coop-build\.json/);
    assert.ok(result.stdout.indexOf("build stamp written") < result.stdout.indexOf("fuses read back"), "the stamp before the fuse flip");
    // And the app, as packaged, reads it: with Electron's flag false (a renamed executable), still packaged.
    assert.equal(isPackagedBuild(false, stampReader(app)), true);
    assert.ok(!fs.existsSync(path.join(desktop, BUILD_STAMP_FILE)), "no stamp in the development app directory");
    assert.ok(!fs.existsSync(path.join(app, "node_modules", "electron")), "no dev dependency");
    assert.ok(!fs.existsSync(path.join(app, "src")), "no sources");
    assert.ok(!fs.existsSync(path.join(app, "node_modules", ".pnpm")), "no pnpm store");
    const { files, links } = filesUnder(app);
    assert.deepEqual(links, [], "no symlinks (Windows unpacks them badly)");
    assert.ok(files.length > 100);
    // Nothing names the build directory.
    for (const f of [path.join(app, "package.json"), ...files.filter((f) => f.includes(`${path.sep}@coop${path.sep}`) && f.endsWith("package.json"))]) {
      assert.ok(!fs.readFileSync(f, "utf8").includes(repo), `${f} names the build directory`);
      // On Windows the JSON holds the path escaped (\\), which a plain substring search misses.
      assert.ok(!containsBuildRoot(fs.readFileSync(f, "utf8"), repo, process.platform), `${f} names the build directory (in any spelling)`);
    }

    // Licences and the README.
    assert.ok(fs.existsSync(path.join(stage, "LICENSE")) && fs.existsSync(path.join(stage, "LICENSES.chromium.html")));
    const readme = fs.readFileSync(path.join(stage, "README.txt"), "utf8");
    for (const must of [/Sign in/, /Sign out/, /sign-in\.bin/, /recent-clients\.json/, /not code-signed/, /OFL\.txt/, /Ctrl\+O/]) assert.match(readme, must);
    if (process.platform === "win32") assert.match(readme, /SmartScreen/);
    if (process.platform === "win32") assert.match(readme, /\r\n/, "Notepad-friendly line ends");

    // The archive holds exactly that one folder.
    const unpacked = path.join(tmp, "unpacked");
    fs.mkdirSync(unpacked);
    const x =
      process.platform === "darwin"
        ? spawnSync("ditto", ["-x", "-k", archive, unpacked])
        : process.platform === "win32"
          ? spawnSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe"), ["-x", "-f", archive, "-C", unpacked])
          : spawnSync("tar", ["-xzf", archive, "-C", unpacked]);
    assert.equal(x.status, 0);
    assert.deepEqual(fs.readdirSync(unpacked), [name]);
    assert.ok(fs.existsSync(path.join(unpacked, name, "PACKAGE.json")));
    const unpackedApp = process.platform === "darwin" ? path.join(unpacked, name, "coop-next.app", "Contents", "Resources", "app") : path.join(unpacked, name, "resources", "app");
    assert.equal(fs.readFileSync(path.join(unpackedApp, BUILD_STAMP_FILE), "utf8"), stampText, "the archive carries the stamp");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("desktop package: a package that names the build directory stops before the fuse flip, and leaves no archive", { timeout: 300_000 }, (t) => {
  if (!fs.existsSync(path.join(desktop, "dist", "main", "main.js"))) throw new Error("run pnpm build before the tests (AGENTS.md order)");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "coop-package-buildroot-"));
  try {
    const electron = path.join(tmp, "electron-dist");
    fakeElectronDist(electron);
    // A manifest that names this checkout, planted where the script's check reads (@coop/*/package.json).
    const resources = process.platform === "darwin" ? path.join("Electron.app", "Contents", "Resources") : "resources";
    const planted = path.join(electron, resources, "app", "node_modules", "@coop", "zz-planted", "package.json");
    fs.mkdirSync(path.dirname(planted), { recursive: true });
    fs.writeFileSync(planted, JSON.stringify({ name: "@coop/zz-planted", built: repo }));
    // On Windows that is the escaped spelling only (D:\\a\\...), as JSON.stringify writes any path: the check must find it.
    if (process.platform === "win32") assert.ok(!fs.readFileSync(planted, "utf8").includes(repo), "the planted file holds the JSON-escaped path, not the raw one");
    assert.ok(fs.readFileSync(planted, "utf8").includes(JSON.stringify(repo).slice(1, -1)));
    const out = path.join(tmp, "out");
    const result = spawnSync(
      process.execPath,
      ["--experimental-strip-types", path.join(desktop, "scripts", "package.ts"), "--out", out, "--electron-dist", electron, ...(network ? [] : ["--offline"])],
      { cwd: desktop, encoding: "utf8", ...(process.platform === "win32" ? { windowsHide: true } : {}) },
    );
    if (result.status !== 0 && !network && isColdStoreFailure(`${result.stdout}\n${result.stderr}`)) {
      t.skip("the pnpm store the repository install used cannot serve the packages offline (a cold store); the package-desktop CI job runs this test with the network (COOP_PACKAGE_TEST_NETWORK=1)");
      return;
    }
    assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stderr, /package: .*zz-planted.*package\.json names the build directory/);
    assert.ok(!result.stdout.includes("fuses read back"), "stopped before the fuse flip");
    const left = fs.readdirSync(out).filter((f) => /\.(zip|tar\.gz|sha256)$/.test(f));
    assert.deepEqual(left, [], "no archive and no checksum in out/");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
