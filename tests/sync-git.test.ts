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

test('runCoopSync with paths ["/"] checks out the whole repository, nested skills included', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "coop-sync-git-"));
  try {
    const up = await makeUpstream(root);
    const manifestPath = path.join(root, "upstreams.yml");
    const lockfilePath = path.join(root, "upstreams.lock.json");
    const machineDir = path.join(root, "machine");
    await writeManifest(manifestPath, up.url, ["/"]);

    await runCoopSync({ manifestPath, lockfilePath, machineDir, env: createNodeSyncEnv(), cwd: root });

    const checkout = upstreamCheckoutDir(machineDir, "coop-standards");
    assert.equal(await exists(path.join(checkout, "README.md")), true);
    assert.equal(await exists(path.join(checkout, "skills", "b", "SKILL.md")), true);
    assert.equal(await exists(path.join(checkout, "standards", "skills", "a", "SKILL.md")), true);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('runCoopSync widens an existing checkout when paths change from ["skills/"] to ["/"]', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "coop-sync-git-"));
  try {
    const up = await makeUpstream(root);
    const manifestPath = path.join(root, "upstreams.yml");
    const lockfilePath = path.join(root, "upstreams.lock.json");
    const machineDir = path.join(root, "machine");
    const checkout = upstreamCheckoutDir(machineDir, "coop-standards");
    const nested = path.join(checkout, "standards", "skills", "a", "SKILL.md");

    await writeManifest(manifestPath, up.url, ["skills/"]);
    await runCoopSync({ manifestPath, lockfilePath, machineDir, env: createNodeSyncEnv(), cwd: root });
    assert.equal(await exists(path.join(checkout, "skills", "b", "SKILL.md")), true);
    assert.equal(await exists(nested), false, "the narrow checkout leaves standards/ out");

    // A new upstream commit, so the second sync fetches into the existing checkout.
    await writeFiles(up.dir, { "README.md": "readme v2\n" });
    git(up.dir, "commit", "-q", "-am", "two");
    await writeManifest(manifestPath, up.url, ["/"]);
    const report = await runCoopSync({ manifestPath, lockfilePath, machineDir, env: createNodeSyncEnv(), cwd: root });

    assert.deepEqual(report.updatedRepos, ["coop-standards"]);
    assert.equal(git(checkout, "rev-parse", "HEAD").trim(), git(up.dir, "rev-parse", "HEAD").trim());
    assert.equal(await exists(nested), true);
    // Git for Windows checks text out with CRLF (core.autocrlf), so compare the content, not the line ends.
    const readme = (await fs.readFile(path.join(checkout, "README.md"), "utf8")).replace(/\r\n/g, "\n");
    assert.equal(readme, "readme v2\n");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("R2-5 upstreamCheckoutDir confines the checkout to a child of the upstreams directory", () => {
  const machine = path.join(os.tmpdir(), "coop-machine");
  for (const id of ["../../escape", "../upstreams-sibling/demo", "..\\..\\escape", ""]) {
    // On POSIX a backslash is an ordinary filename character.
    if (id.includes("\\") && process.platform !== "win32") continue;
    assert.throws(() => upstreamCheckoutDir(machine, id), /inside the upstreams directory/, id);
  }
  assert.equal(upstreamCheckoutDir(machine, "Demo_1.2-x"), path.join(machine, "upstreams", "Demo_1.2-x"));
});

test("runCoopSync checks out a locked repository on a fresh machine where the lockfile is already current", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "coop-sync-git-"));
  try {
    const up = await makeUpstream(root);
    const manifestPath = path.join(root, "upstreams.yml");
    const lockfilePath = path.join(root, "upstreams.lock.json");
    const machineDir = path.join(root, "fresh machine");
    await writeManifest(manifestPath, up.url, ["/"]);
    // The lockfile the repository ships already records the upstream's current commit.
    const head = git(up.dir, "rev-parse", "HEAD").trim();
    const lock = { schema_version: 1, skill_repos: { "coop-standards": { id: "coop-standards", repo: up.url, ref: "main", commitSha: head, syncedAt: "2026-01-01T00:00:00.000Z" } } };
    await fs.writeFile(lockfilePath, `${JSON.stringify(lock, null, 2)}\n`, "utf8");

    const report = await runCoopSync({ manifestPath, lockfilePath, machineDir, env: createNodeSyncEnv(), cwd: root });

    const checkout = upstreamCheckoutDir(machineDir, "coop-standards");
    assert.equal(await exists(path.join(checkout, "standards", "skills", "a", "SKILL.md")), true, "the checkout is made at the locked commit");
    assert.equal(git(checkout, "rev-parse", "HEAD").trim(), head);
    assert.deepEqual(report.updatedRepos, [], "nothing new upstream, so the lockfile is not rewritten");
    assert.equal(report.lockfileWritten, false);
    assert.equal(JSON.parse(await fs.readFile(lockfilePath, "utf8")).skill_repos["coop-standards"].syncedAt, "2026-01-01T00:00:00.000Z");

    // --check still changes nothing on another fresh machine.
    const other = path.join(root, "other machine");
    await runCoopSync({ manifestPath, lockfilePath, machineDir: other, checkOnly: true, env: createNodeSyncEnv(), cwd: root });
    assert.equal(await exists(upstreamCheckoutDir(other, "coop-standards")), false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

async function writeLock(lockfilePath: string, url: string, commitSha: string): Promise<void> {
  const lock = { schema_version: 1, skill_repos: { "coop-standards": { id: "coop-standards", repo: url, ref: "main", commitSha, syncedAt: "2026-01-01T00:00:00.000Z" } } };
  await fs.writeFile(lockfilePath, `${JSON.stringify(lock, null, 2)}\n`, "utf8");
}

test("runCoopSync finishes a first checkout that stopped after the clone, when the lockfile is already current", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "coop-sync-git-"));
  try {
    const up = await makeUpstream(root);
    const manifestPath = path.join(root, "upstreams.yml");
    const lockfilePath = path.join(root, "upstreams.lock.json");
    const machineDir = path.join(root, "machine");
    await writeManifest(manifestPath, up.url, ["/"]);
    const head = git(up.dir, "rev-parse", "HEAD").trim();
    await writeLock(lockfilePath, up.url, head);
    // An earlier sync was interrupted right after the clone: .git exists, the working tree is empty.
    const checkout = upstreamCheckoutDir(machineDir, "coop-standards");
    await fs.mkdir(path.dirname(checkout), { recursive: true });
    git(root, "clone", "-q", "--filter=blob:none", "--no-checkout", "--sparse", "--", up.url, checkout);
    assert.equal(await exists(path.join(checkout, "standards", "skills", "a", "SKILL.md")), false);
    const lockBefore = await fs.readFile(lockfilePath, "utf8");

    const report = await runCoopSync({ manifestPath, lockfilePath, machineDir, env: createNodeSyncEnv(), cwd: root });

    assert.equal(await exists(path.join(checkout, "standards", "skills", "a", "SKILL.md")), true, "the locked commit is fully checked out");
    assert.equal(git(checkout, "rev-parse", "HEAD").trim(), head);
    assert.equal(report.lockfileWritten, false);
    assert.equal(await fs.readFile(lockfilePath, "utf8"), lockBefore);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("runCoopSync moves a checkout on an older commit to the locked commit when the lockfile already matches upstream", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "coop-sync-git-"));
  try {
    const up = await makeUpstream(root);
    const manifestPath = path.join(root, "upstreams.yml");
    const lockfilePath = path.join(root, "upstreams.lock.json");
    const machineDir = path.join(root, "machine");
    const checkout = upstreamCheckoutDir(machineDir, "coop-standards");
    await writeManifest(manifestPath, up.url, ["/"]);
    await runCoopSync({ manifestPath, lockfilePath, machineDir, env: createNodeSyncEnv(), cwd: root });
    const oldHead = git(up.dir, "rev-parse", "HEAD").trim();
    assert.equal(git(checkout, "rev-parse", "HEAD").trim(), oldHead);

    // Upstream moves on, and a teammate's lockfile that records the new commit arrives here.
    await writeFiles(up.dir, { "README.md": "readme v2\n" });
    git(up.dir, "commit", "-q", "-am", "two");
    const head = git(up.dir, "rev-parse", "HEAD").trim();
    await writeLock(lockfilePath, up.url, head);
    const lockBefore = await fs.readFile(lockfilePath, "utf8");

    // --check and --lock-only still leave the checkout alone.
    await runCoopSync({ manifestPath, lockfilePath, machineDir, checkOnly: true, env: createNodeSyncEnv(), cwd: root });
    await runCoopSync({ manifestPath, lockfilePath, machineDir, lockOnly: true, env: createNodeSyncEnv(), cwd: root });
    assert.equal(git(checkout, "rev-parse", "HEAD").trim(), oldHead);

    const report = await runCoopSync({ manifestPath, lockfilePath, machineDir, env: createNodeSyncEnv(), cwd: root });

    assert.equal(git(checkout, "rev-parse", "HEAD").trim(), head, "the checkout is on the locked commit");
    const readme = (await fs.readFile(path.join(checkout, "README.md"), "utf8")).replace(/\r\n/g, "\n");
    assert.equal(readme, "readme v2\n");
    assert.equal(report.lockfileWritten, false);
    assert.equal(await fs.readFile(lockfilePath, "utf8"), lockBefore);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
