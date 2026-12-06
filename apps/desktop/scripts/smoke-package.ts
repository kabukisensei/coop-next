// Runs the self-test of a packaged build from its archive, unpacked into a fresh directory outside the
// repository, with that directory as the working directory: proof the package needs nothing from the
// repo. Also checks that the packaged build refuses its fakes unless COOP_APP_ALLOW_FAKES=1 is set.
//
//   node --experimental-strip-types scripts/smoke-package.ts <archive> [--captures <dir>]
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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

function run(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; stderr: string }> {
  const clean = { ...env };
  // Nothing from a development shell reaches the packaged app.
  for (const k of ["ELECTRON_RUN_AS_NODE", "NODE_OPTIONS", "NODE_PATH"]) delete clean[k];
  const child = spawn(exe, args, { cwd: where, env: clean, stdio: ["ignore", "inherit", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
    process.stderr.write(chunk);
  });
  return new Promise((resolve) => child.on("close", (code, signal) => resolve({ code: code ?? (signal ? 1 : 0), stderr })));
}

async function withSandboxFallback(args: string[], env: NodeJS.ProcessEnv) {
  let result = await run(args, env);
  // As in the development launcher: where the OS gives Chromium no sandbox (some containers), say so
  // and run again without it; the window's own sandbox setting is unchanged.
  if (result.code !== 0 && process.platform === "linux" && /sandbox/i.test(result.stderr) && /FATAL/.test(result.stderr)) {
    console.error("smoke-package: Chromium's OS sandbox is not available on this machine; running again with --no-sandbox.");
    result = await run(["--no-sandbox", ...args], env);
  }
  return result;
}

let code = 0;
try {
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
} finally {
  try {
    fs.rmSync(where, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    console.error(`smoke-package: could not remove ${where} (a file is still held); it is a temp directory.`);
  }
}
if (code === 0) console.log("smoke-package: ok");
process.exit(code);
