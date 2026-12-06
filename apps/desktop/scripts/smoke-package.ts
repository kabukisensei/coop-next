// Runs the self-test of a packaged build from its archive, unpacked into a fresh directory outside the
// repository, with that directory as the working directory: proof the package needs nothing from the
// repo. Also checks that the packaged build refuses its fakes unless COOP_APP_ALLOW_FAKES=1 is set,
// reads its Electron fuses back (fuses.ts), and proves their effect: started directly with
// NODE_OPTIONS=--require=<probe> or ELECTRON_RUN_AS_NODE=1 in its environment, the packaged executable
// runs as the app (here: refuses --smoke without COOP_APP_ALLOW_FAKES=1) and the probe never runs. Each
// probe is first run with plain Node, so a probe that cannot write its marker fails instead of passing.
//
//   node --experimental-strip-types scripts/smoke-package.ts <archive> [--captures <dir>]
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { nodeOptionsRequire, packageFuseProblems, probeSource } from "./fuses.ts";

const archive = path.resolve(process.argv[2] ?? "");
if (!process.argv[2] || !fs.existsSync(archive)) {
  console.error("smoke-package: give the archive made by `pnpm --filter @coop/desktop package`");
  process.exit(2);
}
const captures = process.argv.includes("--captures") ? path.resolve(process.argv[process.argv.indexOf("--captures") + 1]!) : undefined;

const where = fs.mkdtempSync(path.join(os.tmpdir(), "coop-next-unpacked-"));
console.log(`smoke-package: unpacking into ${where}`);
const unpack =
  process.platform === "darwin"
    ? spawnSync("ditto", ["-x", "-k", archive, where], { stdio: "inherit" })
    : process.platform === "win32"
      ? spawnSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe"), ["-x", "-f", archive, "-C", where], { stdio: "inherit" })
      : spawnSync("tar", ["-xzf", archive, "-C", where], { stdio: "inherit" });
if (unpack.status !== 0) {
  console.error("smoke-package: FAILED: could not unpack the archive");
  process.exit(1);
}
const top = fs.readdirSync(where);
if (top.length !== 1) {
  console.error(`smoke-package: FAILED: the archive should hold one folder, not ${top.join(", ")}`);
  process.exit(1);
}
const root = path.join(where, top[0]!);
const meta = JSON.parse(fs.readFileSync(path.join(root, "PACKAGE.json"), "utf8")) as { executable: string };
const exe = path.join(root, ...meta.executable.split("/"));

function run(args: string[], env: NodeJS.ProcessEnv, hostile: Record<string, string> = {}, program = exe): Promise<{ code: number; stderr: string }> {
  const clean = { ...env };
  // Nothing from a development shell reaches the packaged app.
  for (const k of ["ELECTRON_RUN_AS_NODE", "NODE_OPTIONS", "NODE_PATH"]) delete clean[k];
  // Except what a probe puts there on purpose.
  Object.assign(clean, hostile);
  const child = spawn(program, args, { cwd: where, env: clean, stdio: ["ignore", "inherit", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
    process.stderr.write(chunk);
  });
  return new Promise((resolve) => child.on("close", (code, signal) => resolve({ code: code ?? (signal ? 1 : 0), stderr })));
}

async function withSandboxFallback(args: string[], env: NodeJS.ProcessEnv, hostile: Record<string, string> = {}, program = exe) {
  let result = await run(args, env, hostile, program);
  // As in the development launcher: where the OS gives Chromium no sandbox (some containers), say so
  // and run again without it; the window's own sandbox setting is unchanged.
  if (result.code !== 0 && process.platform === "linux" && /sandbox/i.test(result.stderr) && /FATAL/.test(result.stderr)) {
    console.error("smoke-package: Chromium's OS sandbox is not available on this machine; running again with --no-sandbox.");
    result = await run(["--no-sandbox", ...args], env, hostile, program);
  }
  return result;
}

const refusedFakes = (r: { code: number; stderr: string }) => r.code === 2 && /refuses them unless COOP_APP_ALLOW_FAKES=1/.test(r.stderr);

let code = 0;
const probes = fs.mkdtempSync(path.join(os.tmpdir(), "coop-next-probe-"));
try {
  // The fuses, read back from the unpacked executable.
  const fuses = await packageFuseProblems(root);
  console.log(`smoke-package: fuses: ${fuses.wire}`);
  for (const p of fuses.problems) console.error(`smoke-package: FAILED: fuse ${p}`);
  if (fuses.problems.length > 0) code = 1;
  else console.log("smoke-package: every required fuse reads back as required");

  const env = { ...process.env };
  delete env.COOP_APP_ALLOW_FAKES;
  const refused = await withSandboxFallback(["--smoke"], env);
  if (refused.code !== 2 || !/refuses them unless COOP_APP_ALLOW_FAKES=1/.test(refused.stderr)) {
    console.error(`smoke-package: FAILED: the packaged build ran --smoke without COOP_APP_ALLOW_FAKES=1 (exit ${refused.code})`);
    code = 1;
  } else {
    console.log("smoke-package: the packaged build refuses its fakes without COOP_APP_ALLOW_FAKES=1");
  }
  const smoke = await withSandboxFallback(["--smoke", ...(captures ? ["--captures", captures] : [])], { ...env, COOP_APP_ALLOW_FAKES: "1" });
  if (smoke.code !== 0) {
    console.error(`smoke-package: FAILED: the packaged smoke exited ${smoke.code}`);
    code = 1;
  }

  // The probes. Each first runs under plain Node, so a probe that cannot write its marker fails here
  // instead of passing below. Then the packaged executable runs with the probe in its environment: it
  // must run as the app (exit 2 with one of its refusals, or 0: see `ranAsApp`), and the marker must
  // not appear.
  async function probe(what: string, marker: string, control: string[], controlEnv: NodeJS.ProcessEnv, args: string[], hostile: Record<string, string>, program = exe): Promise<void> {
    fs.rmSync(marker, { force: true });
    const c = spawnSync(process.execPath, control, { env: controlEnv, stdio: "inherit" });
    if (c.status !== 0 || !fs.existsSync(marker)) {
      console.error(`smoke-package: FAILED: the ${what} probe does not run even under plain Node, so it would prove nothing`);
      code = 1;
      return;
    }
    fs.rmSync(marker);
    const r = await withSandboxFallback(args, env, hostile, program);
    if (fs.existsSync(marker)) {
      console.error(`smoke-package: FAILED: ${what}: the probe ran inside the packaged executable`);
      code = 1;
    } else if (!ranAsApp(r)) {
      console.error(`smoke-package: FAILED: ${what}: the packaged executable did not run as the app (exit ${r.code})`);
      code = 1;
    } else {
      console.log(`smoke-package: ${what}: ignored; the probe did not run, the app did`);
    }
  }
  /**
   * Ran as the app: one of its own refusals (exit 2), or a clean exit. Under its own name the build
   * is packaged and refuses --smoke without COOP_APP_ALLOW_FAKES=1. Electron decides "packaged" by
   * the executable's name: anything but `electron` (`electron.exe`). The renamed copy below is
   * therefore unpackaged and gets `--fake-auth` alone, which the app refuses in any build (without
   * the error dialog a packaged build would show). The macOS bundle's executable is `Electron`.
   */
  const ranAsApp = (r: { code: number; stderr: string }) => r.code === 0 || refusedFakes(r) || (r.code === 2 && /--fake-auth works only together with --fake-model/.test(r.stderr));

  // NODE_OPTIONS=--require=<probe>: Node preloads the probe before anything else.
  const preloadMarker = path.join(probes, "node-options-ran.txt");
  const preload = path.join(probes, "preload.cjs");
  fs.writeFileSync(preload, probeSource(preloadMarker));
  const nodeOptions = { NODE_OPTIONS: nodeOptionsRequire(preload) };
  const nodeEnv = { ...process.env, ...nodeOptions };
  await probe("NODE_OPTIONS=--require=<probe>, as shipped", preloadMarker, ["-e", "0"], nodeEnv, ["--smoke"], nodeOptions);
  // Electron itself drops --require from NODE_OPTIONS in a packaged app, so the run above passes even
  // with that fuse on (tried: it does). A copy named `electron` is not "packaged" and keeps --require:
  // there the fuse is the only thing that stops it. Anyone can make that copy, so it is checked too.
  if (process.platform !== "darwin") {
    const renamed = path.join(path.dirname(exe), process.platform === "win32" ? "electron.exe" : "electron");
    fs.copyFileSync(exe, renamed);
    fs.chmodSync(renamed, 0o755);
    try {
      await probe("NODE_OPTIONS=--require=<probe>, a copy named electron", preloadMarker, ["-e", "0"], nodeEnv, ["--fake-auth"], nodeOptions, renamed);
    } finally {
      fs.rmSync(renamed, { force: true, maxRetries: 10, retryDelay: 200 });
    }
  }

  // ELECTRON_RUN_AS_NODE=1 <script>: as Node it would run the script.
  const scriptMarker = path.join(probes, "run-as-node-ran.txt");
  const script = path.join(probes, "script.cjs");
  fs.writeFileSync(script, probeSource(scriptMarker));
  await probe("ELECTRON_RUN_AS_NODE=1 <script>", scriptMarker, [script], process.env, [script, "--smoke"], { ELECTRON_RUN_AS_NODE: "1" });
} finally {
  fs.rmSync(probes, { recursive: true, force: true });
  try {
    fs.rmSync(where, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    console.error(`smoke-package: could not remove ${where} (a file is still held); it is a temp directory.`);
  }
}
if (code === 0) console.log("smoke-package: ok");
process.exit(code);
