import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BUILD_STAMP_FILE, buildStampText, isPackagedBuild, packagedBuild, parseBuildStamp, stampReader } from "../apps/desktop/src/main/packaged.ts";
import { packagedAppDir } from "../apps/desktop/scripts/package-plan.ts";

// "Packaged" for the desktop app: Electron's flag OR the build stamp the package script writes.
// Electron decides `app.isPackaged` by the executable's name, so the macOS bundle (executable
// `Electron`) and any copy renamed to `electron` would otherwise count as development runs.

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SHA = "0".repeat(40);

const noStamp = () => undefined;
const stamp = (text: string) => () => text;
const unreadable = () => {
  throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
};

test("isPackagedBuild: Electron's flag true is packaged, whatever the stamp", () => {
  assert.equal(isPackagedBuild(true, noStamp), true);
  assert.equal(isPackagedBuild(true, stamp(buildStampText("0.1.0", SHA))), true);
  assert.equal(isPackagedBuild(true, unreadable), true);
  // The flag alone decides: the reader is not even needed.
  let read = false;
  assert.equal(isPackagedBuild(true, () => ((read = true), undefined)), true);
  assert.equal(read, false);
});

test("isPackagedBuild: flag false with a well-formed stamp is packaged (the macOS bundle, a copy named electron)", () => {
  assert.equal(isPackagedBuild(false, stamp(buildStampText("0.1.0", SHA))), true);
  assert.equal(isPackagedBuild(false, stamp(buildStampText("0.1.0", "unknown"))), true);
});

test("isPackagedBuild: flag false with a malformed or unreadable stamp fails closed (packaged)", () => {
  for (const text of ["", "{", "null", "[]", "true", '"packaged"', "{}", '{"packaged":false,"version":"0.1.0","commit":"x"}', '{"packaged":"true","version":"0.1.0","commit":"x"}', '{"packaged":true}']) {
    assert.equal(parseBuildStamp(text), undefined, `malformed: ${JSON.stringify(text)}`);
    assert.equal(isPackagedBuild(false, stamp(text)), true, `fails closed: ${JSON.stringify(text)}`);
  }
  assert.equal(isPackagedBuild(false, unreadable), true, "a stamp that cannot be read");
});

test("isPackagedBuild: flag false and no stamp file is a development run", () => {
  assert.equal(isPackagedBuild(false, noStamp), false);
});

test("build stamp: the text round-trips, says packaged, and carries version and commit only", () => {
  const text = buildStampText("0.1.0", SHA);
  assert.deepEqual(parseBuildStamp(text), { packaged: true, version: "0.1.0", commit: SHA });
  assert.deepEqual(Object.keys(JSON.parse(text)).sort(), ["commit", "packaged", "version"]);
  assert.ok(text.endsWith("\n"));
});

test("stampReader: one fixed file in the app directory, never the working directory or the environment", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "coop-stamp-test-"));
  const cwd = process.cwd();
  t.after(() => {
    process.chdir(cwd);
    delete process.env.COOP_BUILD_STAMP;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const appDir = path.join(tmp, "resources", "app");
  const elsewhere = path.join(tmp, "elsewhere");
  fs.mkdirSync(appDir, { recursive: true });
  fs.mkdirSync(elsewhere);

  // A stamp in the working directory, and an environment variable naming one, change nothing.
  fs.writeFileSync(path.join(elsewhere, BUILD_STAMP_FILE), buildStampText("0.1.0", SHA));
  process.chdir(elsewhere);
  process.env.COOP_BUILD_STAMP = path.join(elsewhere, BUILD_STAMP_FILE);
  assert.equal(stampReader(appDir)(), undefined);
  assert.equal(packagedBuild({ isPackaged: false, getAppPath: () => appDir }), false, "development: no stamp in the app directory");

  // The stamp where the package script puts it.
  fs.writeFileSync(path.join(appDir, BUILD_STAMP_FILE), buildStampText("0.1.0", SHA));
  assert.equal(stampReader(appDir)(), buildStampText("0.1.0", SHA));
  assert.equal(packagedBuild({ isPackaged: false, getAppPath: () => appDir }), true);

  // Malformed on disk: still packaged.
  fs.writeFileSync(path.join(appDir, BUILD_STAMP_FILE), "not json");
  assert.equal(packagedBuild({ isPackaged: false, getAppPath: () => appDir }), true);

  // Unreadable on disk (a directory at that name: reading it throws): still packaged.
  fs.rmSync(path.join(appDir, BUILD_STAMP_FILE));
  fs.mkdirSync(path.join(appDir, BUILD_STAMP_FILE));
  assert.throws(() => stampReader(appDir)());
  assert.equal(packagedBuild({ isPackaged: false, getAppPath: () => appDir }), true);
});

test("packagedAppDir: the stamp's directory is where Electron loads the app, per OS", () => {
  assert.deepEqual(packagedAppDir("win32"), ["resources", "app"]);
  assert.deepEqual(packagedAppDir("linux"), ["resources", "app"]);
  assert.deepEqual(packagedAppDir("darwin"), ["coop-next.app", "Contents", "Resources", "app"]);
});

// A guard, not a behaviour test (the behaviour is above, and in the extracted-archive smoke on a copy
// named electron): Electron's `isPackaged` is read in packaged.ts only. Every other mention in the
// shipping sources must be one of the listed lines, so a new direct read fails here until it goes
// through `packagedBuild` instead.
test("isPackaged: read only in packaged.ts; no other direct use in the app's or packages' sources", () => {
  const allowed = new Map<string, string[]>([
    // fakeFlagsRefusal's input is named isPackaged; main.ts hands it packagedBuild(app)'s answer.
    ["apps/desktop/src/main/flags.ts", ["export function fakeFlagsRefusal(args: Args, ctx: { isPackaged: boolean; env: Record<string, string | undefined> }): string | undefined {", 'if (ctx.isPackaged && (args.fakeModel || args.fakeAuth || args.smoke) && ctx.env[ALLOW_FAKES_ENV] !== "1") {']],
    ["apps/desktop/src/main/main.ts", ["const refusal = fakeFlagsRefusal(args, { isPackaged: packaged, env: process.env });"]],
  ]);
  const roots = ["apps", "packages"].flatMap((g) => fs.readdirSync(path.join(repo, g)).map((d) => path.join(repo, g, d)));
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (["node_modules", "dist", "out"].includes(e.name)) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(c|m)?(t|j)sx?$/.test(e.name)) {
        const rel = path.relative(repo, p).split(path.sep).join("/");
        if (rel === "apps/desktop/src/main/packaged.ts") continue;
        for (const line of fs.readFileSync(p, "utf8").split(/\r?\n/)) {
          const code = line.trim();
          if (/^(\/\/|\/?\*)/.test(code)) continue; // a comment line
          if (/\bisPackaged\b/.test(code) && !(allowed.get(rel) ?? []).includes(code)) found.push(`${rel}: ${code}`);
        }
      }
    }
  };
  for (const r of roots) for (const sub of ["src", "scripts"]) if (fs.existsSync(path.join(r, sub))) walk(path.join(r, sub));
  assert.deepEqual(found, [], "use packagedBuild(app) from packaged.ts, not Electron's isPackaged");
  // And the one read is there.
  assert.match(fs.readFileSync(path.join(repo, "apps/desktop/src/main/packaged.ts"), "utf8"), /isPackagedBuild\(app\.isPackaged, stampReader\(app\.getAppPath\(\)\)\)/);
});
