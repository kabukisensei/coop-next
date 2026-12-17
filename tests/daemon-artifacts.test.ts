import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { resolveScope } from "../packages/config/src/index.ts";
import { openCoopHarness } from "../packages/runtime/src/index.ts";
import type { ArtifactsResponse, PendingApproval } from "../packages/daemon/src/index.ts";
import { namesIgnoreCase } from "../packages/policy/src/guarded-env.ts";
import { ArtifactLedger } from "../packages/runtime/src/artifacts.ts";
import { call, cleanup, createSession, makeFixture, openStream, opsOf, startDaemon, waitFor, type Daemon } from "./daemon-helpers.ts";

const artifactRoute = (sessionId: string) => `/v1/sessions/${sessionId}/artifacts`;
const hash = (bytes: string | Buffer) => "sha256:" + createHash("sha256").update(bytes).digest("hex");

async function listing(d: Daemon, sessionId: string, cursor?: string): Promise<ArtifactsResponse> {
  const response = await call(d, "GET", artifactRoute(sessionId) + (cursor ? `/${cursor}` : ""));
  assert.equal(response.status, 200, JSON.stringify(response.json));
  return response.json;
}

test("daemon lists proposed, discarded and applied hops across sessions and a restart", { timeout: 60_000 }, async (t) => {
  const fx = await makeFixture("coop-artifacts-staged-", 100_000);
  const start = () => startDaemon(fx, { hub: { stageFileEdits: true } });
  let d = await start();
  t.after(() => cleanup(d, fx));
  const first = "artifact-first";
  const second = "artifact-second";
  const firstRoute = `/v1/sessions/${first}`;
  await createSession(d, fx, first);
  const stream = await openStream(d, first);
  t.after(() => stream.close());
  const card = (index: number) => waitFor("artifact change review", () => opsOf(stream, "approval_requested")[index]?.approval);
  const decide = (approval: PendingApproval, body: Record<string, unknown>) => call(d, "POST",
    `${firstRoute}/approvals/${approval.approvalId}`, { changeSetHash: approval.changeSet?.hash, ...body });

  fx.faux.setResponses([
    fauxAssistantMessage(fauxToolCall("write", { path: "docs/shared.txt", content: "first draft\n" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxToolCall("edit", {
      path: "docs/shared.txt", edits: [{ oldText: "first draft", newText: "revised draft" }],
    }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxToolCall("write", { path: "docs/drop.txt", content: "discard this\n" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxText("Ready for review.")),
  ]);
  assert.equal((await call(d, "POST", `${firstRoute}/turns`, { requestId: "stage", text: "Draft two files." })).status, 200);
  const initial = await card(0);
  const proposed = await listing(d, first);
  assert.equal(proposed.total, 2);
  const shared = proposed.artifacts.find((row) => row.path === "docs/shared.txt")!;
  assert.equal(shared.sessionId, first);
  assert.equal(shared.status, "proposed");
  assert.equal(shared.delivery, "staged");
  assert.equal(shared.kind, "create");
  assert.equal(shared.hash, hash("revised draft\n"));
  assert.equal(shared.size, Buffer.byteLength("revised draft\n"));
  assert.equal(proposed.artifacts.find((row) => row.path === "docs/drop.txt")?.changeSetHash, initial.changeSet?.hash);
  await assert.rejects(fs.stat(path.join(fx.repoRoot, "docs", "shared.txt")), { code: "ENOENT" });

  const rejected = initial.changeSet!.hops.find((hop) =>
    path.relative(fx.repoRoot, path.resolve(fx.repoRoot, hop.path)).split(path.sep).join("/") === "docs/drop.txt")!;
  fx.faux.setResponses([fauxAssistantMessage(fauxText("Acknowledged.")), fauxAssistantMessage(fauxText("Applied."))]);
  assert.equal((await decide(initial, { approved: true, rejectedHopIds: [rejected.id] })).status, 200);
  const revised = await card(1);
  const afterDrop = (await listing(d, first)).artifacts;
  assert.equal(afterDrop.find((row) => row.path === "docs/drop.txt")?.status, "discarded");
  assert.equal(afterDrop.find((row) => row.path === "docs/shared.txt")?.status, "proposed");
  assert.equal((await decide(revised, { approved: true })).status, 200);
  await waitFor("applied turn ends", () => d.hub.getSnapshot(first)?.busy === false);
  const applied = (await listing(d, first)).artifacts.find((row) => row.path === "docs/shared.txt")!;
  assert.equal(applied.status, "applied");
  assert.equal(applied.hash, shared.hash);
  assert.equal(applied.firstAt, shared.firstAt);
  assert.equal(applied.changeSetHash, revised.changeSet?.hash);
  assert.equal(await fs.readFile(path.join(fx.repoRoot, "docs", "shared.txt"), "utf8"), "revised draft\n");

  await createSession(d, fx, second);
  const secondStream = await openStream(d, second);
  t.after(() => secondStream.close());
  fx.faux.setResponses([
    fauxAssistantMessage(fauxToolCall("write", { path: "docs/shared.txt", content: "another draft\n" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxText("Ready for review.")),
  ]);
  const secondRoute = `/v1/sessions/${second}`;
  assert.equal((await call(d, "POST", `${secondRoute}/turns`, { requestId: "stage", text: "Replace the draft." })).status, 200);
  const secondCard = await waitFor("second session review", () => opsOf(secondStream, "approval_requested")[0]?.approval);
  fx.faux.setResponses([fauxAssistantMessage(fauxText("Acknowledged."))]);
  assert.equal((await call(d, "POST", `${secondRoute}/approvals/${secondCard.approvalId}`, {
    approved: false, changeSetHash: secondCard.changeSet?.hash,
  })).status, 200);
  await waitFor("rejected turn ends", () => d.hub.getSnapshot(second)?.busy === false);

  const beforeRestart = await listing(d, second);
  assert.equal(beforeRestart.total, 3);
  assert.deepEqual(beforeRestart, await listing(d, first));
  assert.deepEqual(beforeRestart.artifacts.filter((row) => row.path === shared.path).map((row) =>
    [row.sessionId, row.kind, row.status]).sort(), [
    [first, "create", "applied"], [second, "overwrite", "discarded"],
  ]);
  const wire = JSON.stringify(beforeRestart);
  assert.ok(!wire.includes(JSON.stringify(fx.repoRoot).slice(1, -1)));
  assert.ok(!wire.includes("revised draft"));
  stream.close();
  secondStream.close();
  await d.stop();
  d = await start();
  await createSession(d, fx, first);
  assert.deepEqual(await listing(d, first), beforeRestart);
});

test("aborting a staged turn discards its proposed hops", { timeout: 60_000 }, async (t) => {
  const fx = await makeFixture("coop-artifacts-abort-", 100_000);
  const d = await startDaemon(fx, { hub: { stageFileEdits: true } });
  t.after(() => cleanup(d, fx));
  const sessionId = "artifact-abort";
  await createSession(d, fx, sessionId);
  const stream = await openStream(d, sessionId);
  t.after(() => stream.close());
  const route = `/v1/sessions/${sessionId}`;
  fx.faux.setResponses([
    fauxAssistantMessage(fauxToolCall("write", { path: "docs/abort.txt", content: "draft" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxText("Ready for review.")),
  ]);
  assert.equal((await call(d, "POST", `${route}/turns`, { requestId: "stage", text: "Draft a file." })).status, 200);
  await waitFor("abortable review", () => opsOf(stream, "approval_requested")[0]?.approval);
  const proposed = (await listing(d, sessionId)).artifacts[0]!;
  assert.equal(proposed.status, "proposed");
  assert.equal((await call(d, "POST", `${route}/abort`, {})).status, 200);
  await waitFor("aborted turn ends", () => opsOf(stream, "turn_ended")[0]);
  const { artifacts, total } = await listing(d, sessionId);
  assert.equal(total, 1);
  assert.deepEqual(artifacts, [{ ...proposed, status: "discarded", at: artifacts[0]?.at }]);
  await assert.rejects(fs.stat(path.join(fx.repoRoot, "docs", "abort.txt")), { code: "ENOENT" });
});

test("daemon captures successful shell creates and overwrites and omits failed calls", { timeout: 60_000 }, async (t) => {
  const fx = await makeFixture("coop-artifacts-direct-", 100_000);
  const d = await startDaemon(fx, { hub: { stageFileEdits: true } });
  t.after(() => cleanup(d, fx));
  const sessionId = "artifact-direct";
  await createSession(d, fx, sessionId);
  const stream = await openStream(d, sessionId);
  t.after(() => stream.close());
  const route = `/v1/sessions/${sessionId}`;

  async function shell(command: string, index: number) {
    const tool = () => fauxAssistantMessage(fauxToolCall("bash", { command }), { stopReason: "toolUse" });
    const waiting = `Waiting for approval ${index}.`;
    fx.faux.setResponses([tool(), fauxAssistantMessage(fauxText(waiting)), tool(), fauxAssistantMessage(fauxText("Finished."))]);
    assert.equal((await call(d, "POST", `${route}/turns`, { requestId: `shell-${index}`, text: "Run the command." })).status, 200);
    const approval = await waitFor("shell approval", () => opsOf(stream, "approval_requested")[index]?.approval);
    await waitFor("waiting answer", () => opsOf(stream, "message_added").some((op) => op.message.text === waiting));
    assert.equal((await call(d, "POST", `${route}/approvals/${approval.approvalId}`, { approved: true })).status, 200);
    await waitFor("shell turn ends", () => opsOf(stream, "turn_ended")[index]);
  }

  const relative = "docs/direct.txt";
  const file = path.join(fx.repoRoot, relative);
  await shell(`echo draft > ${relative} && echo ignored > .coop/ignored.txt`, 0);
  const created = await listing(d, sessionId);
  const bytes = await fs.readFile(file);
  assert.equal(created.total, 1);
  assert.deepEqual(created.artifacts.map(({ path, kind, delivery, status, size, hash }) =>
    ({ path, kind, delivery, status, size, hash })), [{
    path: relative, kind: "create", delivery: "direct", status: "applied", size: bytes.length, hash: hash(bytes),
  }]);
  assert.equal(created.artifacts[0]?.changeSetHash, undefined);

  await shell(`echo longer draft > ${relative}`, 1);
  const updated = await listing(d, sessionId);
  assert.equal(updated.total, 1);
  assert.equal(updated.artifacts[0]?.kind, "overwrite");
  assert.equal(updated.artifacts[0]?.hash, hash(await fs.readFile(file)));

  await shell("echo incomplete > docs/failed.txt && exit 7", 2);
  assert.match(await fs.readFile(path.join(fx.repoRoot, "docs", "failed.txt"), "utf8"), /incomplete/);
  assert.deepEqual(await listing(d, sessionId), updated);
});

test("daemon pages a 5,000-row repository ledger and rejects invalid cursors", { timeout: 60_000 }, async (t) => {
  const fx = await makeFixture("coop-artifacts-pages-", 100_000);
  const d = await startDaemon(fx);
  t.after(() => cleanup(d, fx));
  const sessionId = "artifact-pages";
  await createSession(d, fx, sessionId);
  const route = artifactRoute(sessionId);
  assert.deepEqual(await listing(d, sessionId), { artifacts: [], total: 0 });
  assert.equal((await call(d, "GET", artifactRoute("missing"))).status, 404);
  for (const invalid of ["invalid!", "%2F", "x".repeat(129), "x".repeat(43)]) {
    assert.equal((await call(d, "GET", `${route}/${invalid}`)).status, 400);
  }

  const rootKey = await namesIgnoreCase(fx.repoRoot) ? fx.repoRoot.toLowerCase() : fx.repoRoot;
  const repoHash = createHash("sha256").update(rootKey).digest("hex").slice(0, 16);
  const ledger = new ArtifactLedger(path.join(fx.clientBaseDir, "acme", "artifacts", `${repoHash}.jsonl`));
  const paths = Array.from({ length: 5000 }, (_, i) => `docs/page-${String(i).padStart(4, "0")}.txt`);
  await Promise.all(paths.map((path) => ledger.record({
    sessionId, path, kind: "create", status: "applied", delivery: "direct",
    at: "2026-01-01T00:00:00.000Z", hash: hash(""), size: 0,
  })));
  let cursor: string | undefined;
  const seen: string[] = [];
  do {
    const page = await listing(d, sessionId, cursor);
    assert.equal(page.total, 5000);
    assert.equal(page.artifacts.length, 200);
    seen.push(...page.artifacts.map((row) => row.path));
    cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(seen, paths);

  const otherRoot = path.join(fx.tmp, "acme-other-repo");
  await fs.mkdir(path.join(otherRoot, ".coop"), { recursive: true });
  await fs.mkdir(path.join(otherRoot, "docs"));
  await fs.copyFile(path.join(fx.repoRoot, ".coop", "project.yml"), path.join(otherRoot, ".coop", "project.yml"));
  const other = "artifact-other";
  await createSession(d, { ...fx, repoRoot: otherRoot }, other);
  assert.deepEqual(await listing(d, other), { artifacts: [], total: 0 });
});

test("harness close persists all ten staged discards before returning", async (t) => {
  const fx = await makeFixture("coop-artifacts-close-", 100_000);
  t.after(() => cleanup(undefined, fx));
  const file = path.join(fx.tmp, "artifacts.jsonl");
  const ledger = new ArtifactLedger(file);
  const scope = resolveScope({
    repoRoot: fx.repoRoot, clientBaseDir: fx.clientBaseDir,
    project: { schema_version: 1, client_id: "acme", repositories: [] },
  });
  const coop = await openCoopHarness({
    sessionId: "artifact-close", scope, cwd: fx.repoRoot, models: fx.models, model: fx.model,
    storage: "memory", stageFileEdits: true, artifacts: ledger,
  });
  const paths = Array.from({ length: 10 }, (_, i) => `docs/draft-${i}.txt`);
  try {
    fx.faux.setResponses([
      ...paths.map((path) => fauxAssistantMessage(fauxToolCall("write", { path, content: "draft" }), { stopReason: "toolUse" })),
      fauxAssistantMessage(fauxText("Ready for review.")),
    ]);
    assert.equal((await coop.prompt("Draft ten files.")).status, "done");
    assert.equal(coop.changeSet().hops.length, paths.length);
    assert.equal((await ledger.list()).artifacts.filter(({ status }) => status === "proposed").length, paths.length);
  } finally {
    await coop.close();
  }
  const persisted = (await fs.readFile(file, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(persisted.filter(({ status }) => status === "discarded").map(({ path }) => path).sort(), paths);
});

async function runArtifactShell(d: Daemon, fx: Awaited<ReturnType<typeof makeFixture>>, sessionId: string, command: string) {
  await createSession(d, fx, sessionId);
  const stream = await openStream(d, sessionId);
  try {
    const route = `/v1/sessions/${sessionId}`;
    const tool = () => fauxAssistantMessage(fauxToolCall("bash", { command }), { stopReason: "toolUse" });
    const waiting = "Waiting for approval.";
    fx.faux.setResponses([tool(), fauxAssistantMessage(fauxText(waiting)), tool(), fauxAssistantMessage(fauxText("Finished."))]);
    assert.equal((await call(d, "POST", `${route}/turns`, { requestId: "shell", text: "Run the command." })).status, 200);
    const approval = await waitFor("shell approval", () => opsOf(stream, "approval_requested")[0]?.approval);
    await waitFor("waiting answer", () => opsOf(stream, "message_added").some((op) => op.message.text === waiting));
    assert.equal((await call(d, "POST", `${route}/approvals/${approval.approvalId}`, { approved: true })).status, 200);
    await waitFor("shell turn ends", () => opsOf(stream, "turn_ended")[0]);
  } finally {
    stream.close();
  }
}

test("an unreadable changed file does not drop a good direct artifact", { timeout: 60_000 }, async (t) => {
  const fx = await makeFixture("coop-artifacts-unreadable-", 100_000);
  const d = await startDaemon(fx);
  const unreadable = path.join(fx.repoRoot, "docs", "unreadable.txt");
  t.after(async () => {
    if (process.platform !== "win32") await fs.chmod(unreadable, 0o600).catch(() => undefined);
    await cleanup(d, fx);
  });
  const realOpen = fs.open;
  let denied = 0;
  t.mock.method(fs, "open", (...args: Parameters<typeof realOpen>) => {
    // Inject the denial even on runners that can read through chmod 000.
    if (args[0] === unreadable && typeof args[1] === "number") {
      denied++;
      throw Object.assign(new Error("Unreadable fixture file"), { code: "EACCES" });
    }
    return realOpen(...args);
  });
  const sessionId = "artifact-unreadable";
  const chmod = process.platform === "win32" ? "" : " && chmod 000 docs/unreadable.txt";
  await runArtifactShell(d, fx, sessionId, `echo nope > docs/unreadable.txt && echo good > docs/good2.txt${chmod}`);
  assert.equal(denied, 1);
  assert.deepEqual((await listing(d, sessionId)).artifacts.map((row) => row.path), ["docs/good2.txt"]);
});

test("an unreadable directory does not disable direct artifact snapshots", { timeout: 60_000 }, async (t) => {
  const fx = await makeFixture("coop-artifacts-locked-", 100_000);
  const d = await startDaemon(fx);
  const locked = path.join(fx.repoRoot, "locked-dir");
  t.after(async () => {
    if (process.platform !== "win32") await fs.chmod(locked, 0o700).catch(() => undefined);
    await cleanup(d, fx);
  });
  await fs.mkdir(locked, { mode: 0o000 });
  const realOpendir = fs.opendir;
  let denied = 0;
  t.mock.method(fs, "opendir", (...args: Parameters<typeof realOpendir>) => {
    if (args[0] === locked) {
      denied++;
      throw Object.assign(new Error("Unreadable fixture directory"), { code: "EACCES" });
    }
    return realOpendir(...args);
  });
  const sessionId = "artifact-locked";
  await runArtifactShell(d, fx, sessionId, "echo good > docs/after-locked.txt");
  assert.ok(denied > 0);
  assert.deepEqual((await listing(d, sessionId)).artifacts.map((row) => row.path), ["docs/after-locked.txt"]);
});

test("a harness with a symlink working directory records staged artifacts without write authority", async (t) => {
  const fx = await makeFixture("coop-artifacts-link-", 100_000);
  t.after(() => cleanup(undefined, fx));
  const cwd = path.join(fx.tmp, "repo-link");
  await fs.symlink(fx.repoRoot, cwd, "junction");
  const scope = resolveScope({
    repoRoot: fx.repoRoot, clientBaseDir: fx.clientBaseDir,
    project: { schema_version: 1, client_id: "acme", repositories: [] },
  });
  assert.equal(scope.writeAuthority, undefined);
  const ledger = new ArtifactLedger(path.join(fx.tmp, "artifacts.jsonl"));
  const coop = await openCoopHarness({
    sessionId: "artifact-link", scope, cwd, models: fx.models, model: fx.model,
    storage: "memory", stageFileEdits: true, artifacts: ledger,
  });
  try {
    fx.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("write", { path: "docs/link.txt", content: "draft" }), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("Ready for review.")),
    ]);
    assert.equal((await coop.prompt("Draft a file.")).status, "done");
    assert.equal(coop.changeSet().hops.length, 1);
    const { artifacts, total } = await ledger.list();
    assert.equal(total, 1);
    assert.equal(artifacts[0]?.path, "docs/link.txt");
  } finally {
    await coop.close();
  }
});

test("daemon records a staged file reverted to its base as discarded", { timeout: 60_000 }, async (t) => {
  const fx = await makeFixture("coop-artifacts-revert-", 100_000);
  const d = await startDaemon(fx, { hub: { stageFileEdits: true } });
  t.after(() => cleanup(d, fx));
  const relative = "docs/reverted.txt";
  const file = path.join(fx.repoRoot, relative);
  await fs.writeFile(file, "base\n");
  const sessionId = "artifact-revert";
  await createSession(d, fx, sessionId);
  const stream = await openStream(d, sessionId);
  t.after(() => stream.close());
  const write = (content: string) =>
    fauxAssistantMessage(fauxToolCall("write", { path: relative, content }), { stopReason: "toolUse" });
  fx.faux.setResponses([write("draft\n"), write("base\n"), fauxAssistantMessage(fauxText("Reverted."))]);
  assert.equal((await call(d, "POST", `/v1/sessions/${sessionId}/turns`, {
    requestId: "revert", text: "Draft and then revert the file.",
  })).status, 200);
  await waitFor("reverted turn ends", () => opsOf(stream, "turn_ended")[0]);
  assert.equal(opsOf(stream, "approval_requested").length, 0);
  const { artifacts, total } = await listing(d, sessionId);
  assert.equal(total, 1);
  assert.equal(artifacts[0]?.path, relative);
  assert.equal(artifacts[0]?.status, "discarded");
  assert.equal(artifacts[0]?.hash, hash("draft\n"));
  assert.equal(await fs.readFile(file, "utf8"), "base\n");
});

test("daemon skips opening an outside symlink target even with stale snapshot metadata", {
  timeout: 60_000, skip: process.platform === "win32",
}, async (t) => {
  const fx = await makeFixture("coop-artifacts-outside-", 100_000);
  const d = await startDaemon(fx);
  t.after(() => cleanup(d, fx));
  const docs = path.join(fx.repoRoot, "docs");
  const replaced = path.join(docs, "replaced.txt");
  const outside = path.join(fx.tmp, "outside.txt");
  await fs.writeFile(replaced, "base\n");
  await fs.writeFile(outside, "outside fixture\n");

  // Report the replaced entry as a regular file to exercise the guard after the snapshot.
  const realOpendir = fs.opendir;
  t.mock.method(fs, "opendir", async (...args: Parameters<typeof realOpendir>) => {
    const dir = await realOpendir(...args);
    if (args[0] === docs) {
      const entries = dir[Symbol.asyncIterator].bind(dir);
      t.mock.method(dir, Symbol.asyncIterator, async function* () {
        for await (const entry of { [Symbol.asyncIterator]: entries }) {
          if (entry.name === "replaced.txt" && entry.isSymbolicLink()) {
            t.mock.method(entry, "isFile", () => true);
          }
          yield entry;
        }
      });
    }
    return dir;
  });
  const realLstat = fs.lstat;
  let staleEntries = 0;
  t.mock.method(fs, "lstat", async (...args: Parameters<typeof realLstat>) => {
    const stat = await realLstat(...args);
    if (args[0] === replaced && stat?.isSymbolicLink()) {
      staleEntries++;
      t.mock.method(stat, "isFile", () => true);
    }
    return stat;
  });
  const opened = t.mock.method(fs, "open");
  const sessionId = "artifact-outside";
  await runArtifactShell(d, fx, sessionId,
    "rm docs/replaced.txt && ln -s ../../outside.txt docs/replaced.txt && echo good > docs/inside.txt");
  assert.equal(await fs.realpath(replaced), outside);
  assert.ok(staleEntries > 0);
  assert.equal(opened.mock.calls.some(({ arguments: [file] }) => file === outside), false,
    "artifact hashing must never open the outside file");
  assert.deepEqual((await listing(d, sessionId)).artifacts.map((row) => row.path), ["docs/inside.txt"]);
});
