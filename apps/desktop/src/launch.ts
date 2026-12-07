#!/usr/bin/env node
// Starts the desktop app with the pinned Electron: `coop-desktop [--client <repoRoot>] [--fake-model [--fake-auth]]`,
// or `coop-desktop --smoke [--screenshot <file.png>] [--captures <dir>] [--theme <id>]` for the self-test. Never downloads anything:
// the Electron binary is fetched once, explicitly (`pnpm --filter @coop/desktop fetch-electron`).
// Only those flags are accepted (anything else exits 2), and Electron starts without NODE_* and
// ELECTRON_* variables: the dev binary is not fused, so this is what keeps them out (docs/APP.md).
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { childEnv, planLaunch, retryWithoutSandbox } from "./launch-args.ts";

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function electronBinary(): string {
  const dir = path.dirname(createRequire(import.meta.url).resolve("electron/package.json"));
  const relative = fs.existsSync(path.join(dir, "path.txt")) ? fs.readFileSync(path.join(dir, "path.txt"), "utf8") : "";
  const binary = path.join(dir, "dist", relative);
  if (relative === "" || !fs.existsSync(binary)) {
    console.error("coop-desktop: the Electron binary is not installed. Run: pnpm --filter @coop/desktop fetch-electron");
    process.exit(2);
  }
  return binary;
}

/** Runs Electron; resolves with its exit code and what it wrote to stderr. */
function run(binary: string, args: string[]): Promise<{ code: number; stderr: string }> {
  const child = spawn(binary, [appDir, ...args], { env: childEnv(process.env), stdio: ["ignore", "inherit", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
    process.stderr.write(chunk);
  });
  return new Promise((resolve) => child.on("close", (code, signal) => resolve({ code: code ?? (signal ? 1 : 0), stderr })));
}

/** Linux only: Chromium processes still running with this profile directory. */
function strays(profile: string): number[] {
  if (process.platform !== "linux") return [];
  const found: number[] = [];
  for (const pid of fs.readdirSync("/proc").filter((p) => /^\d+$/.test(p))) {
    try {
      if (fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(profile)) found.push(Number(pid));
    } catch {
      // gone meanwhile
    }
  }
  return found;
}

async function smoke(binary: string, args: string[]): Promise<number> {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "coop-desktop-profile-"));
  const smokeArgs = [`--user-data-dir=${profile}`, ...args];
  try {
    let result = await run(binary, smokeArgs);
    // Chromium aborts when the OS cannot give it its sandbox (no user namespaces and no setuid
    // helper, as in some containers). Say so, and run the self-test without the OS-level sandbox; the
    // window's own settings (sandbox: true, contextIsolation, no Node) are still asserted.
    if (retryWithoutSandbox("smoke", process.platform, result.code, result.stderr)) {
      console.error("smoke: Chromium's OS sandbox is not available on this machine; running again with --no-sandbox.");
      result = await run(binary, ["--no-sandbox", ...smokeArgs]);
    }
    const deadline = Date.now() + 5_000;
    let left = strays(profile);
    while (left.length > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
      left = strays(profile);
    }
    if (left.length > 0) {
      console.error(`smoke: FAILED: ${left.length} Electron process(es) still running after exit`);
      return 1;
    }
    return result.code;
  } finally {
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const plan = planLaunch(process.argv.slice(2));
if (!plan.ok) {
  console.error(plan.message);
  process.exit(2);
}
const binary = electronBinary();
if (plan.mode === "smoke") {
  process.exit(await smoke(binary, plan.forward));
} else {
  process.exit((await run(binary, plan.forward)).code);
}
