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
      return { ok: true, status: 200, json: async () => ({ info: { version: "1.2.0" } }) };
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
