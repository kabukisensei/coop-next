import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { ExecutionEnv } from "../packages/policy/src/types.ts";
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
  const fakeEnv: ExecutionEnv = {
    readFile: (p) => fs.readFile(p, "utf8"),
    writeFile: (p, c) => fs.writeFile(p, c, "utf8"),
    exec: async (cmd) => {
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
