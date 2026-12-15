import test from "node:test";
import assert from "node:assert/strict";

import {
  createNodeSyncEnv,
  resolveWin32Command,
  win32BatchCommandLine,
} from "../apps/cli/src/sync-env.ts";

const WIN_ENV = {
  PATH: "C:\\Program Files\\Git\\cmd;C:\\Users\\Dev User\\AppData\\Roaming\\npm",
  PATHEXT: ".COM;.EXE;.BAT;.CMD",
  ComSpec: "C:\\Windows\\system32\\cmd.exe",
};
const WIN_FILES = new Set([
  "C:\\Program Files\\Git\\cmd\\git.exe",
  "C:\\Users\\Dev User\\AppData\\Roaming\\npm\\npm.cmd",
]);

function recordingEnv() {
  const calls: Array<{ file: string; args: string[]; options: Record<string, unknown> }> = [];
  const env = createNodeSyncEnv({
    platform: "win32",
    env: WIN_ENV,
    isFile: (p) => WIN_FILES.has(p),
    execFile: async (file, args, options) => {
      calls.push({ file, args, options: { ...options } });
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  });
  return { env, calls };
}

test("sync on win32: git gets a backslashed path with spaces as one argv word, with no quote characters", async () => {
  const { env, calls } = recordingEnv();
  const target = "C:\\Users\\Dev User\\.coop\\upstreams\\coop-standards";
  await env.run("git", ["-C", target, "checkout", "--force", "abc"], { cwd: "C:\\work" });

  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.file, "C:\\Program Files\\Git\\cmd\\git.exe");
  assert.deepEqual(calls[0]?.args, ["-C", target, "checkout", "--force", "abc"]);
  assert.equal(calls[0]?.options.cwd, "C:\\work");
  assert.equal(calls[0]?.options.windowsVerbatimArguments, undefined);
  assert.ok(!calls[0]?.args.some((a) => a.includes("'")), "no POSIX single quotes reach git");
});

test("sync on win32: an npm .cmd shim runs through cmd.exe with double-quoted words", async () => {
  const { env, calls } = recordingEnv();
  await env.run("npm", ["view", "@microsoft/powerbi-report-authoring-cli", "version"]);

  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.file, "C:\\Windows\\system32\\cmd.exe");
  assert.deepEqual(calls[0]?.args, [
    "/d",
    "/s",
    "/c",
    '""C:\\Users\\Dev User\\AppData\\Roaming\\npm\\npm.cmd" "view" "@microsoft/powerbi-report-authoring-cli" "version""',
  ]);
  assert.equal(calls[0]?.options.windowsVerbatimArguments, true);
});

test("sync on win32: a word cmd.exe would expand is refused before anything starts", async () => {
  const { env, calls } = recordingEnv();
  const res = await env.run("npm", ["view", "%USERPROFILE%", "version"]);
  assert.equal(calls.length, 0);
  assert.notEqual(res.exitCode, 0);
  assert.match(res.stderr, /cmd\.exe/);
  for (const bad of ['a"b', "50%", "hi!", "a\r\nb"]) {
    assert.throws(() => win32BatchCommandLine("C:\\npm\\npm.cmd", [bad]), /cmd\.exe/, JSON.stringify(bad));
  }
});

test("sync on win32: trailing backslashes are doubled before the closing quote", () => {
  assert.equal(
    win32BatchCommandLine("C:\\npm\\npm.cmd", ["C:\\Users\\Dev User\\", "a\\b"]),
    '"C:\\npm\\npm.cmd" "C:\\Users\\Dev User\\\\" "a\\b"',
  );
});

test("sync on win32: commands resolve through PATH and PATHEXT like cmd.exe", () => {
  const isFile = (p: string) => WIN_FILES.has(p);
  assert.equal(resolveWin32Command("git", WIN_ENV, isFile), "C:\\Program Files\\Git\\cmd\\git.exe");
  assert.equal(resolveWin32Command("npm", WIN_ENV, isFile), "C:\\Users\\Dev User\\AppData\\Roaming\\npm\\npm.cmd");
  assert.equal(resolveWin32Command("pipx", WIN_ENV, isFile), undefined);
  assert.equal(
    resolveWin32Command("C:\\Program Files\\Git\\cmd\\git", WIN_ENV, isFile),
    "C:\\Program Files\\Git\\cmd\\git.exe",
  );
});

test("sync on linux: programs run by argv with no shell and no quoting", async () => {
  const calls: Array<{ file: string; args: string[] }> = [];
  const env = createNodeSyncEnv({
    platform: "linux",
    execFile: async (file, args) => {
      calls.push({ file, args });
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  });
  await env.run("git", ["-C", "/home/dev/my repo", "status"]);
  assert.deepEqual(calls, [{ file: "git", args: ["-C", "/home/dev/my repo", "status"] }]);
});

test("F7 batch shims refuse every command metacharacter before starting cmd.exe", async () => {
  const { env, calls } = recordingEnv();
  for (const char of "&|<>()^") {
    const word = `acme${char}demo`;
    assert.throws(() => win32BatchCommandLine("C:\\npm\\npm.cmd", [word]), /cmd\.exe/, word);
    assert.throws(() => win32BatchCommandLine(`C:\\${word}\\npm.cmd`, []), /cmd\.exe/, word);
    assert.notEqual((await env.run("npm", ["view", word, "version"])).exitCode, 0, word);
  }
  assert.deepEqual(calls, []);
});

for (const [label, bin, env, expected] of [
  ["quoted PATH directory", "git", { PATH: '"C:\\Program Files\\Git\\cmd"' }, "C:\\Program Files\\Git\\cmd\\git.exe"],
  ["dotted binary name", "python3.12", { PATH: "C:\\Tools", PATHEXT: ".CMD;.EXE" }, "C:\\Tools\\python3.12.exe"],
  ["lowercase PATH key", "git", { path: "C:\\Program Files\\Git\\cmd" }, "C:\\Program Files\\Git\\cmd\\git.exe"],
  ["explicit PATHEXT suffix", "git.EXE", { PATH: "C:\\Program Files\\Git\\cmd" }, "C:\\Program Files\\Git\\cmd\\git.EXE"],
] as const) {
  test(`F7 Windows command resolution handles ${label}`, () => {
    assert.equal(resolveWin32Command(bin, env, (candidate) => candidate === expected), expected);
  });
}

test("R2-6 Windows command resolution skips an undefined PATH key", () => {
  const git = "C:\\Git\\cmd\\git.exe";
  assert.equal(resolveWin32Command("git", { PATH: undefined, Path: "C:\\Git\\cmd" }, (p) => p === git), git);
});

test("R2-6 Windows batch shims use uppercase COMSPEC in a plain environment object", async () => {
  const shell = "C:\\Custom\\cmd.exe";
  const shim = "C:\\Tools\\demo.cmd";
  const calls: string[] = [];
  const env = createNodeSyncEnv({
    platform: "win32",
    env: { Path: "C:\\Tools", COMSPEC: shell },
    isFile: (p) => p === shim,
    execFile: async (file) => {
      calls.push(file);
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  });
  await env.run("demo", ["version"]);
  assert.deepEqual(calls, [shell]);
});

test("R3-1b Windows batch quoting handles a long backslash run in under 250 ms", () => {
  const shim = "C:\\Tools\\demo.cmd";
  const run = "\\".repeat(100_000);
  const started = performance.now();
  const commandLine = win32BatchCommandLine(shim, [run + "x", run]);
  const elapsed = performance.now() - started;
  assert.equal(commandLine, `"${shim}" "${run}x" "${run}${run}"`);
  assert.ok(elapsed < 250, `batch quoting took ${elapsed.toFixed(1)} ms`);
});

test("R3-3 Windows batch shims fall back to cmd.exe when ComSpec is empty", async () => {
  const shim = "C:\\Tools\\demo.cmd";
  const calls: string[] = [];
  const env = createNodeSyncEnv({
    platform: "win32",
    env: { Path: "C:\\Tools", ComSpec: "" },
    isFile: (p) => p === shim,
    execFile: async (file) => {
      calls.push(file);
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  });
  await env.run("demo", ["version"]);
  assert.deepEqual(calls, ["cmd.exe"]);
});

for (const [label, spellings, expected] of [
  ["whitespace only", { ComSpec: "   " }, "cmd.exe"],
  ["empty preferred spelling", { ComSpec: "", COMSPEC: "C:\\Custom\\cmd.exe" }, "C:\\Custom\\cmd.exe"],
  ["lowercase spelling", { comspec: "C:\\Custom\\CMD.EXE" }, "C:\\Custom\\CMD.EXE"],
  ["normal value", { ComSpec: "C:\\Windows\\system32\\cmd.exe" }, "C:\\Windows\\system32\\cmd.exe"],
  ["non-blank value with spaces", { ComSpec: " C:\\Custom\\cmd.exe " }, " C:\\Custom\\cmd.exe "],
  ["blank alias followed by a value", { COMSPEC: "\t", comspec: "C:\\Custom\\cmd.exe" }, "C:\\Custom\\cmd.exe"],
] as const) {
  test(`#69 Windows batch shims select ComSpec with ${label}`, async () => {
    const shim = "C:\\Tools\\demo.cmd";
    const calls: string[] = [];
    const env = createNodeSyncEnv({
      platform: "win32",
      env: { Path: "C:\\Tools", ...spellings },
      isFile: (p) => p === shim,
      execFile: async (file) => {
        calls.push(file);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    await env.run("demo", ["version"]);
    assert.deepEqual(calls, [expected]);
  });
}
