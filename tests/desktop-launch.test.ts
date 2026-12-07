import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parseArgs, themeFlagRefusal } from "../apps/desktop/src/main/flags.ts";
import { childEnv, LAUNCH_FLAGS, planLaunch, retryWithoutSandbox } from "../apps/desktop/src/launch-args.ts";

// Fix round 1, finding 3: the launcher forwards only its own flags and starts Electron without
// NODE_* / ELECTRON_* variables.

test("desktop launcher: exactly its own six flags (A1's four, A2's --fake-auth and --captures) are accepted, and forwarded one argument each", () => {
  assert.deepEqual(Object.keys(LAUNCH_FLAGS).sort(), ["--captures", "--client", "--fake-auth", "--fake-model", "--screenshot", "--smoke"]);
  assert.deepEqual(planLaunch([]), { ok: true, mode: "normal", forward: [] });
  assert.deepEqual(planLaunch(["--client", "/work/acme repo", "--fake-model"]), { ok: true, mode: "normal", forward: ["--client=/work/acme repo", "--fake-model"] });
  assert.deepEqual(planLaunch(["--client=C:\\work\\acme-repo"]), { ok: true, mode: "normal", forward: ["--client=C:\\work\\acme-repo"] });
  assert.deepEqual(planLaunch(["--smoke", "--screenshot", "/tmp/a1.png"]), { ok: true, mode: "smoke", forward: ["--smoke", "--screenshot=/tmp/a1.png"] });
});

test("desktop launcher: A2's --fake-auth and --captures pass as their own flags only, --captures with --smoke only", () => {
  assert.deepEqual(planLaunch(["--client", "/work/acme", "--fake-model", "--fake-auth"]), {
    ok: true,
    mode: "normal",
    forward: ["--client=/work/acme", "--fake-model", "--fake-auth"],
  });
  assert.deepEqual(planLaunch(["--smoke", "--captures", "/tmp/caps", "--screenshot=/tmp/a.png"]), {
    ok: true,
    mode: "smoke",
    forward: ["--smoke", "--captures=/tmp/caps", "--screenshot=/tmp/a.png"],
  });
  for (const argv of [
    ["--fake-auth=yes"],
    ["--fake-auth=1", "--fake-model"],
    ["--captures", "/tmp/caps"],
    ["--captures=/tmp/caps", "--fake-model"],
    ["--smoke", "--captures"],
    ["--smoke", "--captures", "--inspect"],
    ["--smoke", "--captures=--inspect"],
    ["--FAKE-AUTH"],
    ["--fake-auth", "--no-sandbox"],
  ]) {
    const plan = planLaunch(argv);
    assert.equal(plan.ok, false, argv.join(" "));
    assert.ok(!plan.ok && plan.message.startsWith("coop-desktop: ") && !plan.message.includes("\n"), argv.join(" "));
  }
  // The app, not the launcher, refuses --fake-auth without --fake-model (flags.ts, desktop-auth tests).
});

test("desktop launcher: Electron, Chromium and Node switches, and anything else, are refused with one line", () => {
  for (const argv of [
    ["--inspect"],
    ["--inspect=9229"],
    ["--inspect-brk"],
    ["--inspect-port=9229"],
    ["--remote-debugging-port=9222"],
    ["--remote-debugging-port", "9222"],
    ["--no-sandbox"],
    ["--disable-web-security"],
    ["--js-flags=--allow-natives-syntax"],
    ["--user-data-dir=/tmp/x"],
    ["--enable-logging"],
    ["--require", "/tmp/x.js"],
    ["-r", "/tmp/x.js"],
    ["--client", "/work/acme", "--no-sandbox"],
    ["--smoke", "--no-sandbox"],
    ["--CLIENT=/work/acme"],
    ["/work/acme"],
    ["--fake-model=yes"],
    ["--client"],
    ["--client="],
    ["--client", "--inspect"],
    ["--client=--inspect"],
    ["--screenshot", "/tmp/a.png"],
    ["--constructor"],
    ["--__proto__"],
  ]) {
    const plan = planLaunch(argv);
    assert.equal(plan.ok, false, argv.join(" "));
    assert.ok(!plan.ok && plan.message.startsWith("coop-desktop: ") && !plan.message.includes("\n"), argv.join(" "));
  }
});

test("desktop launcher: the no-sandbox retry belongs to the self-test only", () => {
  const fatal = "[123:FATAL:zygote_host_impl_linux.cc] No usable sandbox!";
  assert.equal(retryWithoutSandbox("smoke", "linux", 133, fatal), true);
  assert.equal(retryWithoutSandbox("normal", "linux", 133, fatal), false, "a normal launch never runs without the sandbox");
  assert.equal(retryWithoutSandbox("smoke", "win32", 133, fatal), false);
  assert.equal(retryWithoutSandbox("smoke", "linux", 0, fatal), false);
  assert.equal(retryWithoutSandbox("smoke", "linux", 1, "some other failure"), false);
  // And a normal launch's plan cannot carry it in.
  const normal = planLaunch(["--client", "/work/acme"]);
  assert.ok(normal.ok && normal.mode === "normal" && !normal.forward.some((a) => /sandbox|user-data-dir/.test(a)));
});

test("desktop launcher: Electron starts without NODE_* and ELECTRON_* variables, whatever their case", () => {
  const env = childEnv({
    PATH: "/usr/bin",
    HOME: "/home/someone",
    DISPLAY: ":99",
    NODE_OPTIONS: "--require /tmp/inject.js",
    NODE_EXTRA_CA_CERTS: "/tmp/ca.pem",
    NODE_TLS_REJECT_UNAUTHORIZED: "0",
    node_options: "--inspect",
    Node_Path: "/tmp",
    ELECTRON_RUN_AS_NODE: "1",
    ELECTRON_NO_ASAR: "1",
    ELECTRON_ENABLE_LOGGING: "1",
    ELECTRON_ENABLE_STACK_DUMPING: "1",
    electron_run_as_node: "1",
    UNSET: undefined,
  });
  assert.deepEqual(env, { PATH: "/usr/bin", HOME: "/home/someone", DISPLAY: ":99" });
});

test("desktop launcher: the real launcher exits 2 on a forbidden switch, before looking for Electron", () => {
  const launcher = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "apps", "desktop", "src", "launch.ts");
  for (const argv of [["--remote-debugging-port=9222"], ["--client", "/work/acme", "--inspect"], ["--no-sandbox"]]) {
    const run = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", launcher, ...argv], { encoding: "utf8", timeout: 30_000 });
    assert.equal(run.status, 2, argv.join(" "));
    assert.match(run.stderr, /^coop-desktop: ".*" is not an option of this app\. usage: /, argv.join(" "));
    assert.equal(run.stderr.trim().split("\n").length, 1, "one line");
  }
});

test("desktop launcher: Electron starts without PI_OAUTH_CALLBACK_HOST, whatever its case; other variables stay", () => {
  const env = childEnv({
    PATH: "/usr/bin",
    PI_OAUTH_CALLBACK_HOST: "0.0.0.0",
    pi_oauth_callback_host: "::",
    Pi_OAuth_Callback_Host: "192.0.2.10",
    PI_CODING_AGENT_DIR: "/home/someone/.pi",
  });
  assert.deepEqual(env, { PATH: "/usr/bin", PI_CODING_AGENT_DIR: "/home/someone/.pi" });
});

test("desktop launcher: theme seeding accepts only a known id during development smoke", () => {
  assert.deepEqual(planLaunch(["--smoke", "--theme", "tokyo-night"]), {
    ok: true,
    mode: "smoke",
    forward: ["--smoke", "--theme=tokyo-night"],
  });
  for (const argv of [
    ["--theme=dark"],
    ["--smoke", "--theme"],
    ["--smoke", "--theme=Dark"],
    ["--smoke", "--theme", "--inspect"],
  ]) assert.equal(planLaunch(argv).ok, false, argv.join(" "));
});

test("desktop main process: theme seeds are refused without development smoke", () => {
  const seed = (argv: string[], packaged = false) => themeFlagRefusal(parseArgs(argv), packaged);
  assert.equal(seed(["--smoke", "--theme=dark"]), undefined);
  assert.match(seed(["--theme=dark"]) ?? "", /development smoke runs only/);
  assert.match(seed(["--smoke", "--theme=dark"], true) ?? "", /development smoke runs only/);
  assert.equal(seed(["--smoke", "--theme=Dark"]), "Invalid window theme.");
});
