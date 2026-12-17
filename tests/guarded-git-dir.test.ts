import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { resolveScope } from "../packages/config/src/index.ts";
import { GuardedEnv, passesThroughGitDir } from "../packages/policy/src/index.ts";
import type { ExecutionEnv } from "../packages/policy/src/types.ts";

test("passesThroughGitDir: .git and its Windows spellings, never .github or .gitignore", () => {
  const posix = path.posix;
  assert.equal(passesThroughGitDir("/srv/repo", "/srv/repo/.git/hooks/pre-commit", posix), true);
  assert.equal(passesThroughGitDir("/srv/repo", "/srv/repo/.git", posix), true, "a worktree's .git file");
  assert.equal(passesThroughGitDir("/srv/repo", "/srv/repo/vendor/lib/.git/config", posix), true, "a nested checkout");
  assert.equal(passesThroughGitDir("/srv/repo", "/srv/repo/.GIT/config", posix), true);
  assert.equal(passesThroughGitDir("/srv/repo", "/srv/repo/.github/workflows/ci.yml", posix), false);
  assert.equal(passesThroughGitDir("/srv/repo", "/srv/repo/.gitignore", posix), false);
  assert.equal(passesThroughGitDir("/srv/repo", "/srv/repo/.gitattributes", posix), false);
  assert.equal(passesThroughGitDir("/srv/repo", "/srv/repo/docs/git.md", posix), false);
  assert.equal(passesThroughGitDir("/srv/.git/repo", "/srv/.git/repo/a.md", posix), false, "only what lies below the root counts");
  const w = path.win32;
  assert.equal(passesThroughGitDir("C:\\Work\\repo", "C:\\Work\\repo\\.git.\\hooks\\pre-commit", w), true, "a trailing dot");
  assert.equal(passesThroughGitDir("C:\\Work\\repo", "C:\\Work\\repo\\.git \\config", w), true, "a trailing space");
  assert.equal(passesThroughGitDir("C:\\Work\\repo", "C:\\Work\\repo\\.git::$INDEX_ALLOCATION\\config", w), true, "a stream name");
  assert.equal(passesThroughGitDir("C:\\Work\\repo", "C:\\Work\\repo\\.github\\a.yml", w), false);
});

test("GuardedEnv refuses a write into .git, also through a link inside the repository", async () => {
  const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "coop-gitdir-")));
  try {
    const repoRoot = path.join(tmp, "repo");
    await fs.mkdir(path.join(repoRoot, ".git", "hooks"), { recursive: true });
    await fs.mkdir(path.join(repoRoot, ".github"), { recursive: true });
    const scope = resolveScope({
      repoRoot,
      clientBaseDir: path.join(tmp, "clients"),
      project: { schema_version: 1, client_id: "acme", repositories: [] },
    });
    const written: string[] = [];
    const inner: ExecutionEnv = {
      readFile: async () => "",
      writeFile: async (p) => {
        written.push(p);
      },
      exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    };
    const env = new GuardedEnv(inner, scope);

    await assert.rejects(env.writeFile(path.join(repoRoot, ".git", "hooks", "pre-commit"), "#!/bin/sh\n"), /\.git directory/);
    await assert.rejects(env.writeFile(path.join(repoRoot, ".git", "config"), "[core]\n"), /\.git directory/);
    await assert.rejects(env.assertWithinAllowedRoots(path.join(repoRoot, ".git", "new-dir", "x")), /\.git directory/, "a path that does not exist yet");

    let linked = false;
    try {
      await fs.symlink(path.join(repoRoot, ".git"), path.join(repoRoot, "innocent"), "dir");
      linked = true;
    } catch {
      // No symlink privilege (Windows without developer mode): the direct cases above still ran.
    }
    if (linked) await assert.rejects(env.writeFile(path.join(repoRoot, "innocent", "hooks", "post-checkout"), "x"), /\.git directory/);

    await env.writeFile(path.join(repoRoot, ".github", "ci.yml"), "on: push\n");
    await env.writeFile(path.join(repoRoot, ".gitignore"), "dist/\n");
    assert.deepEqual(written, [path.join(repoRoot, ".github", "ci.yml"), path.join(repoRoot, ".gitignore")]);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
