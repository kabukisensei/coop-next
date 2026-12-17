import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { IpcRefusal, validateDaemonRequest } from "../apps/desktop/src/main/ipc.ts";
import { resolveReveal, revealArtifact } from "../apps/desktop/src/main/reveal.ts";

test("desktop artifacts IPC forwards only its own session's list and cursor GETs without a body", () => {
  const session = "s_acme";
  const list = `/v1/sessions/${session}/artifacts`;
  const cursor = "acme_-".repeat(7) + "a";
  for (const route of [list, `${list}/${cursor}`]) {
    assert.deepEqual(validateDaemonRequest({ method: "GET", path: route, body: {} }, session), { method: "GET", path: route });
    assert.throws(() => validateDaemonRequest({ method: "GET", path: route, body: { cursor } }, session), IpcRefusal);
    assert.throws(() => validateDaemonRequest({ method: "POST", path: route }, session), IpcRefusal);
  }
  for (const route of [
    `${list}/${cursor.slice(1)}`, `${list}/!${cursor.slice(1)}`, `${list}?`, `${list}/${cursor}?a=1`,
    "/v1/sessions/s_contoso/artifacts", `/v1/sessions/s_contoso/artifacts/${cursor}`,
  ]) {
    assert.throws(() => validateDaemonRequest({ method: "GET", path: route }, session), IpcRefusal);
  }
});

test("desktop artifact reveal shows only a resolved regular file in the open repository", async (t) => {
  const temp = await realpath(await mkdtemp(path.join(os.tmpdir(), "coop-reveal-")));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const tempInJson = JSON.stringify(temp).slice(1, -1);
  const repo = path.join(temp, "repo");
  await mkdir(path.join(repo, "docs"), { recursive: true });
  const file = path.join(repo, "docs", "acme.sql");
  await writeFile(file, "");
  const absolute = await realpath(file);
  const shown: string[] = [];
  const show = (where: string) => shown.push(where);
  assert.equal(resolveReveal(repo, "docs/acme.sql"), absolute);
  assert.deepEqual(revealArtifact(repo, "docs/acme.sql", show), { ok: true });
  for (const raw of [undefined, 1, file, "/acme.sql", "../repo/docs/acme.sql", "docs/../acme.sql", "./docs/acme.sql", "docs//acme.sql", "docs/", "docs\\acme.sql", "C:acme.sql", "docs/acme.sql\0", "", "a".repeat(1025), "docs", "missing.sql"]) {
    const result = revealArtifact(repo, raw, show);
    assert.equal(result.ok, false, JSON.stringify(raw));
    assert.ok(!JSON.stringify(result).includes(tempInJson));
  }
  assert.equal(revealArtifact(undefined, "docs/acme.sql", show).ok, false);
  assert.deepEqual(shown, [absolute]);
  const result = revealArtifact(repo, "docs/acme.sql", () => { throw new Error(absolute); });
  assert.equal(result.ok, false);
  assert.ok(!JSON.stringify(result).includes(tempInJson));
});

test("desktop artifact reveal rejects a symlink escaping the repository", {
  skip: process.platform === "win32" ? "Creating file symlinks may require Windows privileges" : false,
}, async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "coop-reveal-links-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const repo = path.join(temp, "repo");
  const sibling = path.join(temp, "repo-other");
  await mkdir(repo);
  await mkdir(sibling);
  await writeFile(path.join(sibling, "acme.sql"), "");
  await symlink(path.join(sibling, "acme.sql"), path.join(repo, "escape.sql"), "file");
  assert.equal(resolveReveal(repo, "escape.sql"), undefined);
  assert.equal(revealArtifact(repo, "escape.sql", () => assert.fail("showed an outside file")).ok, false);
  await writeFile(path.join(repo, "acme.sql"), "");
  await symlink("acme.sql", path.join(repo, "inside.sql"), "file");
  assert.equal(resolveReveal(repo, "inside.sql"), await realpath(path.join(repo, "acme.sql")));
});
