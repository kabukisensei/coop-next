import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { SyncEnv, SyncFetch } from "../apps/cli/src/sync-env.ts";
import {
  parseLsRemoteSha,
  runCoopSync,
  validateSkillFrontmatter,
} from "../apps/cli/src/sync.ts";

test("parseLsRemoteSha extracts 40-char SHA cleanly", () => {
  assert.equal(
    parseLsRemoteSha("0123456789abcdef0123456789abcdef01234567\trefs/heads/main\n"),
    "0123456789abcdef0123456789abcdef01234567",
  );
  assert.equal(parseLsRemoteSha("not-a-sha"), "");
});

test("validateSkillFrontmatter requires name and description", () => {
  assert.equal(
    validateSkillFrontmatter("---\nname: fabric-sql\ndescription: SQL rules\n---\n# Body"),
    null,
  );
  assert.match(validateSkillFrontmatter("# No frontmatter"), /Missing YAML frontmatter/);
  assert.match(validateSkillFrontmatter("---\nname: only-name\n---\n"), /description/);
});

test("runCoopSync --lock-only updates upstreams.lock.json without running git clone", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop-sync-"));
  const manifestPath = path.join(tmpRoot, "upstreams.yml");
  const lockfilePath = path.join(tmpRoot, "upstreams.lock.json");

  await fs.writeFile(
    manifestPath,
    [
      "schema_version: 1",
      "skill_repos:",
      "  - id: microsoft-skills-for-fabric",
      '    repo: "https://github.com/microsoft/skills-for-fabric.git"',
      '    ref: "main"',
      '    paths: ["skills/"]',
      '    trust_tier: "upstream"',
    ].join("\n"),
    "utf8",
  );

  const commands: string[] = [];
  const fakeEnv: SyncEnv = {
    run: async (bin, args) => {
      const cmd = [bin, ...args].join(" ");
      commands.push(cmd);
      if (cmd.startsWith("git ls-remote")) {
        return {
          exitCode: 0,
          stdout: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\trefs/heads/main\n",
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };

  const report = await runCoopSync({
    manifestPath,
    lockfilePath,
    lockOnly: true,
    env: fakeEnv,
    cwd: tmpRoot,
  });

  assert.equal(report.lockfileWritten, true);
  assert.deepEqual(report.updatedRepos, ["microsoft-skills-for-fabric"]);
  assert.equal(commands.some((c) => c.includes("clone")), false);

  const lock = JSON.parse(await fs.readFile(lockfilePath, "utf8"));
  assert.equal(
    lock.skill_repos["microsoft-skills-for-fabric"].commitSha,
    "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  );

  await fs.rm(tmpRoot, { recursive: true, force: true });
});

test("runCoopSync --check reads the latest pipx package version from PyPI with fetch, not python3", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coop-sync-pypi-"));
  try {
    const manifestPath = path.join(tmpRoot, "upstreams.yml");
    await fs.writeFile(
      manifestPath,
      [
        "schema_version: 1",
        "skill_repos: []",
        "cli_packages:",
        "  - id: fab",
        '    manager: "pipx"',
        '    package: "ms-fabric-cli"',
        '    channel: "latest"',
        '    verify_cmd: "fab --version"',
        "  - id: offline-tool",
        '    manager: "pipx"',
        '    package: "offline-tool"',
        '    channel: "latest"',
        '    verify_cmd: "offline-tool --version"',
      ].join("\n"),
      "utf8",
    );
    const runs: Array<[string, string[]]> = [];
    const env: SyncEnv = {
      run: async (bin, args) => {
        runs.push([bin, args]);
        return { exitCode: 0, stdout: `${bin} 1.0.0\n`, stderr: "" };
      },
    };
    const urls: string[] = [];
    const fetchImpl: SyncFetch = async (url) => {
      urls.push(url);
      if (url.includes("offline-tool")) throw new Error("getaddrinfo ENOTFOUND pypi.org");
      return Response.json({ info: { version: "1.2.0" } });
    };

    const report = await runCoopSync({
      manifestPath,
      lockfilePath: path.join(tmpRoot, "upstreams.lock.json"),
      checkOnly: true,
      env,
      fetch: fetchImpl,
      cwd: tmpRoot,
    });

    assert.deepEqual(urls, ["https://pypi.org/pypi/ms-fabric-cli/json", "https://pypi.org/pypi/offline-tool/json"]);
    assert.deepEqual(runs, [["fab", ["--version"]], ["offline-tool", ["--version"]]]);
    const [fab, offline] = report.cliChecks;
    assert.equal(fab?.installedVersion, "fab 1.0.0");
    assert.equal(fab?.latestVersion, "1.2.0");
    assert.equal(fab?.updateAvailable, true);
    // A failed lookup is reported, not silently read as "up to date".
    assert.equal(offline?.updateAvailable, false);
    assert.match(offline?.latestVersionError ?? "", /ENOTFOUND/);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

async function syncArgvFixture(t: import("node:test").TestContext) {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "coop-sync-argv-"));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const manifestPath = path.join(cwd, "upstreams.yml");
  const repo = { id: "demo", repo: "https://example.invalid/demo.git", ref: "main", paths: ["skills/"], trust_tier: "upstream" };
  const cli = { id: "demo-cli", manager: "npm", package: "demo-cli", channel: "latest", verify_cmd: "demo-cli --version" };
  const write = (skill_repos: unknown[], cli_packages: unknown[]) => fs.writeFile(
    manifestPath, JSON.stringify({ schema_version: 1, skill_repos, cli_packages }),
  );
  const runs: Array<[string, string[]]> = [];
  const env: SyncEnv = {
    run: async (bin, args) => {
      runs.push([bin, args]);
      const stdout = args[0] === "ls-remote" ? "a".repeat(40) + "\trefs/heads/main\n"
        : args[0] === "view" ? "2.0.0" : "1.0.0";
      return { exitCode: 0, stdout, stderr: "" };
    },
  };
  const run = () => runCoopSync({
    cwd, manifestPath, lockfilePath: path.join(cwd, "upstreams.lock.json"),
    machineDir: path.join(cwd, "machine"), installTools: true, env,
    fetch: async () => Response.json({ info: { version: "2.0.0" } }),
  });
  return { manifestPath, repo, cli, write, run, runs, cwd };
}

test("F8 sync keeps double-quoted Windows paths and argument segments together", async (t) => {
  const fixture = await syncArgvFixture(t);
  const bin = "C:\\Program Files\\Coop\\tool.exe";
  await fixture.write([], [{ ...fixture.cli, verify_cmd: `"${bin}" --version pre"one two"post ""` }]);
  await fixture.run();
  assert.deepEqual(fixture.runs[0], [bin, ["--version", "preone twopost", ""]]);
});

test("F8 sync refuses an unterminated verify_cmd quote before starting its command", async (t) => {
  const fixture = await syncArgvFixture(t);
  await fixture.write([], [{ ...fixture.cli, verify_cmd: '"C:\\Program Files\\Coop\\tool.exe --version' }]);
  await assert.rejects(fixture.run(), /verify_cmd.*unterminated double quote/i);
  assert.deepEqual(fixture.runs, []);
});

for (const [field, skillPatch, cliPatch, error] of [
  ["repo", { repo: "-demo" }, {}, /\brepo\b/],
  ["ref", { ref: "-main" }, {}, /\bref\b/],
  ["paths[]", { paths: ["skills/", "-demo"] }, {}, /paths\[1\]/],
  ["package", {}, { package: "-demo" }, /\bpackage\b/],
  ["channel", {}, { channel: "-latest" }, /\bchannel\b/],
] as const) {
  test(`F8 manifest loading refuses a leading dash in ${field}`, async (t) => {
    const { loadUpstreamsManifest } = await import("../apps/cli/src/sync.ts");
    const fixture = await syncArgvFixture(t);
    await fixture.write([{ ...fixture.repo, ...skillPatch }], [{ ...fixture.cli, ...cliPatch }]);
    await assert.rejects(loadUpstreamsManifest(fixture.manifestPath), error);
  });
}

test("F8 every manifest operand goes after the git, npm or pipx option terminator", async (t) => {
  const fixture = await syncArgvFixture(t);
  await fixture.write([fixture.repo], [
    fixture.cli, { ...fixture.cli, id: "demo-python", manager: "pipx", package: "demo-python" },
  ]);
  await fixture.run();
  const checkout = path.join(fixture.cwd, "machine", "upstreams", fixture.repo.id);
  const { repo, ref, paths } = fixture.repo;
  assert.deepEqual(fixture.runs.filter(([bin]) => ["git", "npm", "pipx"].includes(bin)), [
    ["git", ["ls-remote", "--", repo, ref]],
    ["git", ["clone", "--filter=blob:none", "--no-checkout", "--sparse", "--", repo, checkout]],
    ["git", ["-C", checkout, "sparse-checkout", "set", "--", ...paths]],
    ["git", ["-C", checkout, "checkout", "--force", "a".repeat(40)]],
    ["npm", ["view", "--", "demo-cli", "version"]],
    ["npm", ["install", "-g", "--", "demo-cli@latest"]],
    ["pipx", ["upgrade", "--", "demo-python"]],
  ]);
});

test("F10 the PyPI lookup refuses redirects", async () => {
  const { latestPypiVersion } = await import("../apps/cli/src/sync.ts");
  const result = await latestPypiVersion(async (url, init) => {
    assert.equal(url, "https://pypi.org/pypi/demo/json");
    if (init.redirect === "error") throw new Error("redirect refused");
    return Response.json({ info: { version: "2.0.0" } });
  }, "demo");
  assert.match("error" in result ? result.error : "", /redirect refused/);
});

test("F10 the PyPI lookup caps streamed bytes without relying on Content-Length", async () => {
  const { latestPypiVersion } = await import("../apps/cli/src/sync.ts");
  const limit = 2 * 1024 * 1024;
  const prefix = '{"info":{"version":"2.0.0"},"padding":"';
  const suffix = '"}';
  for (const extra of [0, 1]) {
    let cancelled = false;
    const chunks = [
      Buffer.from(prefix),
      Buffer.from("é".repeat(100)),
      Buffer.alloc(limit - prefix.length - suffix.length - 200 + extra, "x"),
      Buffer.from(suffix),
    ];
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = chunks.shift();
        if (chunk) controller.enqueue(chunk);
        else controller.close();
      },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    const result = await latestPypiVersion(async () => new Response(stream), "demo");
    if (extra === 0) {
      assert.deepEqual(result, { version: "2.0.0" });
      assert.equal(cancelled, false);
    } else {
      assert.match("error" in result ? result.error : "", /2 MiB/);
      assert.equal(cancelled, true);
    }
  }
});

for (const field of ["skill_repos", "cli_packages"] as const) {
  for (const id of ["-evil", "../../escape", "", "Demo_1.2-x"]) {
    test(`R2-5 loads ${field}[0].id ${JSON.stringify(id)} only if valid`, async (t) => {
      const { loadUpstreamsManifest } = await import("../apps/cli/src/sync.ts");
      const fixture = await syncArgvFixture(t);
      await fixture.write(
        [{ ...fixture.repo, ...(field === "skill_repos" ? { id } : {}) }],
        [{ ...fixture.cli, ...(field === "cli_packages" ? { id } : {}) }],
      );
      const load = () => loadUpstreamsManifest(fixture.manifestPath);
      if (id === "Demo_1.2-x") {
        assert.equal((await load())[field]?.[0]?.id, id);
      } else {
        await assert.rejects(load, new RegExp(`${field}\\[0\\]\\.id`));
      }
    });
  }
}

test("R2 gaps: the PyPI lookup refuses invalid UTF-8 in otherwise usable JSON", async () => {
  const { latestPypiVersion } = await import("../apps/cli/src/sync.ts");
  const body = Buffer.concat([
    Buffer.from('{"info":{"version":"2.0.0"},"description":"'),
    Buffer.from([0xff]),
    Buffer.from('"}'),
  ]);
  const result = await latestPypiVersion(async () => new Response(body), "demo");
  assert.match("error" in result ? result.error : "", /UTF-8/i);
});
