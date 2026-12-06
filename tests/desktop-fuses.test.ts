import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  KEPT_AS_SHIPPED,
  checkFuses,
  describeWire,
  fuseProblems,
  macAdHocSign,
  nodeOptionsRequire,
  packageFuseProblems,
  probeSource,
  readFuseWire,
  requiredFuses,
  setPackageFuses,
  type FuseWire,
} from "../apps/desktop/scripts/fuses.ts";
import { ELECTRON_45_WIRE, fuseWireFixture } from "./fixtures/fuse-wire.ts";

// The packaged app's Electron fuses, on fixture wires: no Electron binary, any OS. The package-desktop
// CI job reads the real executable back (check-fuses.ts) and proves the effect from the unpacked
// archive (smoke-package.ts).

function wireOf(text: string, version = "1"): FuseWire {
  const wire: FuseWire = { version };
  for (let i = 0; i < text.length; i++) wire[i] = text.charCodeAt(i);
  return wire;
}

function tmp(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coop-fuses-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("desktop fuses: the package requires exactly these states; file:// privileges are kept, with the reason", () => {
  assert.deepEqual(
    requiredFuses(false).map((f) => [f.name, f.on]),
    [
      ["RunAsNode", false],
      ["EnableCookieEncryption", true],
      ["EnableNodeOptionsEnvironmentVariable", false],
      ["EnableNodeCliInspectArguments", false],
    ],
  );
  // OnlyLoadAppFromAsar only for a package with an ASAR (this one has none).
  assert.deepEqual(requiredFuses(true).map((f) => [f.name, f.on]).at(-1), ["OnlyLoadAppFromAsar", true]);
  assert.deepEqual(KEPT_AS_SHIPPED.map((k) => k.name), ["GrantFileProtocolExtraPrivileges"]);
});

test("desktop fuses: the wire Electron ships fails the check, naming each fuse; the flipped wire passes", () => {
  const problems = fuseProblems(wireOf(ELECTRON_45_WIRE), false);
  assert.equal(problems.length, 4);
  assert.match(problems[0]!, /^RunAsNode is on, must be off/);
  assert.match(problems[1]!, /^EnableCookieEncryption is off, must be on/);
  assert.match(problems[2]!, /^EnableNodeOptionsEnvironmentVariable is on, must be off/);
  assert.match(problems[3]!, /^EnableNodeCliInspectArguments is on, must be off/);
  assert.deepEqual(fuseProblems(wireOf("010000011"), false), []);
  // With an ASAR, OnlyLoadAppFromAsar must be on too.
  assert.deepEqual(fuseProblems(wireOf("010000011"), true), ["OnlyLoadAppFromAsar is off, must be on (the app loads only from app.asar)"]);
  assert.deepEqual(fuseProblems(wireOf("010001011"), true), []);
});

test("desktop fuses: one wrong fuse, a removed fuse, a short wire or another wire version each fail", () => {
  assert.deepEqual(fuseProblems(wireOf("110000011"), false), ["RunAsNode is on, must be off (ELECTRON_RUN_AS_NODE would turn the app into a plain Node)"]);
  assert.match(fuseProblems(wireOf("01r000011"), false)[0]!, /^EnableNodeOptionsEnvironmentVariable is removed, must be off/);
  assert.match(fuseProblems(wireOf("010"), false)[0]!, /^EnableNodeCliInspectArguments is absent \(the wire is too short\), must be off/);
  assert.match(fuseProblems(wireOf("010000011", "2"), false)[0]!, /^fuse wire version 2, not 1/);
});

test("desktop fuses: read back from a binary, flipped in place, read back again; the other fuses stay as shipped", async (t) => {
  const exe = path.join(tmp(t), "coop-next");
  const shipped = fuseWireFixture();
  fs.writeFileSync(exe, shipped);
  assert.equal(describeWire(await readFuseWire(exe)), [
    "RunAsNode=on",
    "EnableCookieEncryption=off",
    "EnableNodeOptionsEnvironmentVariable=on",
    "EnableNodeCliInspectArguments=on",
    "EnableEmbeddedAsarIntegrityValidation=off",
    "OnlyLoadAppFromAsar=off",
    "LoadBrowserProcessSpecificV8Snapshot=off",
    "GrantFileProtocolExtraPrivileges=on",
    "WasmTrapHandlers=on",
  ].join(" "));
  await assert.rejects(checkFuses(exe, false), /RunAsNode is on, must be off/);

  await setPackageFuses(exe, false);
  const flipped = fs.readFileSync(exe);
  assert.equal(flipped.length, shipped.length, "the flip changes bytes, never the size");
  assert.deepEqual(flipped, fuseWireFixture("010000011"), "exactly the four required bytes change");
  assert.equal(describeWire(await checkFuses(exe, false)).split(" ").find((s) => s.startsWith("GrantFile")), "GrantFileProtocolExtraPrivileges=on");
});

test("desktop fuses: a binary without a fuse wire is refused, not passed", async (t) => {
  const exe = path.join(tmp(t), "coop-next");
  fs.writeFileSync(exe, "no sentinel here");
  await assert.rejects(readFuseWire(exe), /Could not find sentinel/);
  await assert.rejects(setPackageFuses(exe, false), /Could not find sentinel/);
});

test("desktop fuses: a package folder is checked through PACKAGE.json, a macOS bundle through its framework", async (t) => {
  const dir = tmp(t);
  const linux = path.join(dir, "linux");
  fs.mkdirSync(path.join(linux, "resources", "app"), { recursive: true });
  fs.writeFileSync(path.join(linux, "PACKAGE.json"), JSON.stringify({ executable: "coop-next" }));
  fs.writeFileSync(path.join(linux, "coop-next"), fuseWireFixture("010000011"));
  assert.deepEqual((await packageFuseProblems(linux)).problems, []);
  // The same wire with an app.asar beside the app: OnlyLoadAppFromAsar is now required.
  fs.writeFileSync(path.join(linux, "resources", "app.asar"), "asar");
  assert.deepEqual((await packageFuseProblems(linux)).problems, ["OnlyLoadAppFromAsar is off, must be on (the app loads only from app.asar)"]);

  const mac = path.join(dir, "mac");
  const framework = path.join(mac, "coop-next.app", "Contents", "Frameworks", "Electron Framework.framework");
  fs.mkdirSync(framework, { recursive: true });
  fs.mkdirSync(path.join(mac, "coop-next.app", "Contents", "MacOS"), { recursive: true });
  fs.mkdirSync(path.join(mac, "coop-next.app", "Contents", "Resources", "app"), { recursive: true });
  fs.writeFileSync(path.join(mac, "PACKAGE.json"), JSON.stringify({ executable: "coop-next.app/Contents/MacOS/Electron" }));
  fs.writeFileSync(path.join(mac, "coop-next.app", "Contents", "MacOS", "Electron"), "the launcher stub has no wire");
  fs.writeFileSync(path.join(framework, "Electron Framework"), fuseWireFixture());
  assert.equal((await packageFuseProblems(mac)).problems.length, 4, "the wire is read from Electron Framework");
  await setPackageFuses(path.join(mac, "coop-next.app", "Contents", "MacOS", "Electron"), false);
  assert.deepEqual((await packageFuseProblems(mac)).problems, []);
});

test("desktop fuses: macOS re-signs ad hoc, the whole bundle, after the flip, then verifies", () => {
  assert.deepEqual(macAdHocSign("/out/x/coop-next.app"), [
    ["/usr/bin/codesign", ["--sign", "-", "--force", "--preserve-metadata=entitlements,requirements,flags,runtime", "--deep", "/out/x/coop-next.app"]],
    ["/usr/bin/codesign", ["--verify", "--deep", "--verbose=1", "/out/x/coop-next.app"]],
  ]);
  assert.throws(() => macAdHocSign("/out/x/coop-next.app/Contents/MacOS/Electron"), /not a macOS app bundle/);
});

test("desktop fuses: the smoke's probes: a NODE_OPTIONS value Node parses on any OS, and a marker-writing script", (t) => {
  assert.equal(nodeOptionsRequire("C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\p x\\preload.cjs"), '--require="C:/Users/RUNNER~1/AppData/Local/Temp/p x/preload.cjs"');
  assert.equal(nodeOptionsRequire("/tmp/p/preload.cjs"), '--require="/tmp/p/preload.cjs"');
  assert.throws(() => nodeOptionsRequire('/tmp/a"b/preload.cjs'), /quote/);
  // The probe really runs under Node, preloaded through that value, and writes its marker.
  const dir = tmp(t);
  const marker = path.join(dir, "ran.txt");
  const preload = path.join(dir, "with space", "preload.cjs");
  fs.mkdirSync(path.dirname(preload));
  fs.writeFileSync(preload, probeSource(marker));
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_OPTIONS: nodeOptionsRequire(preload) };
  const r = spawnSync(process.execPath, ["-e", "0"], { env });
  assert.equal(r.status, 0, r.stderr?.toString());
  assert.match(fs.readFileSync(marker, "utf8"), /^ran as Node: /);
});
