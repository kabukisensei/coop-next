import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { createNodeSyncEnv } from "../apps/cli/src/sync-env.ts";
import { runCoopSync } from "../apps/cli/src/sync.ts";
import { upstreamCheckoutDir } from "../packages/config/src/upstream-sync.ts";

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
}

async function writeFiles(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await fs.writeFile(path.join(root, rel), content, "utf8");
  }
}

const SKILL = "---\nname: x\ndescription: y\n---\n";

/** A local upstream with a root file, a top-level skill and a nested first-party skill. */
async function makeUpstream(root: string): Promise<{ dir: string; url: string }> {
  // A space in the path: the argv must reach git as one word on every platform.
  const dir = path.join(root, "up stream");
  await fs.mkdir(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  await writeFiles(dir, {
    "README.md": "readme\n",
    "skills/b/SKILL.md": SKILL,
    "standards/skills/a/SKILL.md": SKILL,
  });
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  return { dir, url: pathToFileURL(dir).href };
}

async function writeManifest(manifestPath: string, url: string, paths: string[]): Promise<void> {
  await fs.writeFile(
    manifestPath,
    [
      "schema_version: 1",
      "skill_repos:",
      "  - id: coop-standards",
      `    repo: ${JSON.stringify(url)}`,
      '    ref: "main"',
      `    paths: ${JSON.stringify(paths)}`,
      '    trust_tier: "first_party"',
    ].join("\n"),
    "utf8",
  );
}

async function exists(p: string): Promise<boolean> {
  return fs.access(p).then(
    () => true,
    () => false,
  );
}

test("runCoopSync (not lock-only) clones and checks out a local file:// upstream with real git", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "coop-sync-git-"));
  try {
    const up = await makeUpstream(root);
    const manifestPath = path.join(root, "upstreams.yml");
    const lockfilePath = path.join(root, "upstreams.lock.json");
    const machineDir = path.join(root, "machine dir");
    await writeManifest(manifestPath, up.url, ["skills/"]);

    const report = await runCoopSync({ manifestPath, lockfilePath, machineDir, env: createNodeSyncEnv(), cwd: root });

    const head = git(up.dir, "rev-parse", "HEAD").trim();
    assert.deepEqual(report.updatedRepos, ["coop-standards"]);
    const checkout = upstreamCheckoutDir(machineDir, "coop-standards");
    assert.equal(git(checkout, "rev-parse", "HEAD").trim(), head);
    assert.equal(await exists(path.join(checkout, "skills", "b", "SKILL.md")), true);
    const lock = JSON.parse(await fs.readFile(lockfilePath, "utf8"));
    assert.equal(lock.skill_repos["coop-standards"].commitSha, head);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
