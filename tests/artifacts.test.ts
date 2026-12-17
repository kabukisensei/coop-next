import assert from "node:assert/strict";
import { syncBuiltinESMExports } from "node:module";
import fs from "node:fs/promises";
import { appendFile, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { ArtifactLedger, InvalidArtifactCursorError, type ArtifactEvent } from "../packages/runtime/src/artifacts.ts";

async function fixture(t: TestContext) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "coop-artifacts-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "artifacts", "ledger.jsonl");
  return { file, ledger: new ArtifactLedger(file) };
}

const base: ArtifactEvent = {
  sessionId: "acme", path: "docs/artifact.md", kind: "create", delivery: "staged",
  status: "proposed", at: "2026-01-01T00:00:00.000Z", hash: "sha256:" + "0".repeat(64),
  size: 5, changeSetHash: "set",
};

test("ledger appends versioned metadata and replays the latest status per session and path", async (t) => {
  const { file, ledger } = await fixture(t);
  await ledger.record(base);
  const next = { ...base, kind: "edit", status: "applied", at: "2026-01-02T00:00:00.000Z",
    hash: "sha256:" + "1".repeat(64), size: 8 } as const;
  await ledger.record(next);
  await ledger.record({ ...base, sessionId: "contoso" });
  assert.deepEqual(await new ArtifactLedger(file).list(), {
    artifacts: [{ ...next, firstAt: base.at }, { ...base, sessionId: "contoso", firstAt: base.at }],
    total: 2,
  });
  assert.deepEqual((await readFile(file, "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line)),
    [{ v: 1, ...base }, { v: 1, ...next }, { v: 1, ...base, sessionId: "contoso" }]);
});

test("ledger handles a missing file, older versions, and a torn last line across reopening", async (t) => {
  const { file, ledger } = await fixture(t);
  assert.deepEqual(await ledger.list(), { artifacts: [], total: 0 });
  await ledger.record(base);
  await appendFile(file, '{"v":0}\n{"v":1');
  const reopened = new ArtifactLedger(file);
  assert.equal((await reopened.list()).total, 1);
  await reopened.record({ ...base, path: "docs/next.md" });
  assert.equal((await reopened.list()).total, 2);
});

test("20 concurrent ledger records append 20 intact lines", async (t) => {
  const { file, ledger } = await fixture(t);
  const events = Array.from({ length: 20 }, (_, i) => ({ ...base, path: `file-${i}.md` }));
  await Promise.all(events.map((event) => ledger.record(event)));
  assert.deepEqual((await readFile(file, "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line)),
    events.map((event) => ({ v: 1, ...event })));
});

test("ledger pages through all 5,000 rows in timestamp, session and path order", { timeout: 30_000 }, async (t) => {
  const { ledger } = await fixture(t);
  const events = Array.from({ length: 5000 }, (_, i) => ({
    ...base, sessionId: i % 2 ? "contoso" : "acme", path: `docs/${String(i).padStart(4, "0")}.md`,
    at: new Date(Date.UTC(2026, 0, i < 2500 ? 1 : 2)).toISOString(),
  }));
  await Promise.all(events.map((event) => ledger.record(event)));
  const seen = [];
  let before: string | undefined;
  do {
    const page = await ledger.list(before === undefined ? {} : { before });
    assert.equal(page.total, 5000);
    assert.equal(page.artifacts.length, 200);
    seen.push(...page.artifacts);
    before = page.nextCursor;
    if (before) assert.match(before, /^[A-Za-z0-9_-]{1,128}$/);
  } while (before);
  assert.deepEqual(seen, events.sort((a, b) => b.at.localeCompare(a.at) ||
    a.sessionId.localeCompare(b.sessionId) || a.path.localeCompare(b.path))
    .map((event) => ({ ...event, firstAt: event.at })));
  assert.equal((await ledger.list({ limit: 1000 })).artifacts.length, 500);
  assert.equal((await ledger.list({ limit: 0 })).artifacts.length, 1);
});

test("a ledger cursor still pages from its original boundary after a row moves", async (t) => {
  const { ledger } = await fixture(t);
  await ledger.record(base);
  await ledger.record({ ...base, path: "docs/next.md" });
  const { nextCursor } = await ledger.list({ limit: 1 });
  assert.ok(nextCursor);
  await ledger.record({ ...base, at: "2026-01-02T00:00:00.000Z" });
  assert.deepEqual((await ledger.list({ before: nextCursor })).artifacts.map((row) => row.path), ["docs/next.md"]);
  await assert.rejects(ledger.list({ before: "x".repeat(43) }), InvalidArtifactCursorError);
});

test("ledger reuses its 5,000-row index across pages and local records, then reloads external appends", { timeout: 30_000 }, async (t) => {
  const { file, ledger } = await fixture(t);
  const events = Array.from({ length: 5000 }, (_, i) => ({
    ...base, path: `docs/${String(i).padStart(4, "0")}.md`,
  }));
  await Promise.all(events.map((event) => ledger.record(event)));
  const originalRead = fs.readFile;
  let reads = 0;
  const spy = t.mock.method(fs, "readFile", (...args: Parameters<typeof originalRead>) => {
    if (args[0] === file) reads++;
    return originalRead(...args);
  });
  syncBuiltinESMExports();
  try {
    const first = await ledger.list();
    assert.ok(first.nextCursor);
    const readsAfterFirst = reads;
    const second = await ledger.list({ before: first.nextCursor });
    assert.deepEqual(second.artifacts, events.slice(200, 400).map((event) => ({ ...event, firstAt: event.at })));
    assert.equal(second.total, 5000);
    assert.equal(reads, readsAfterFirst, "page two should reuse the index");
    assert.deepEqual(second, await new ArtifactLedger(file).list({ before: first.nextCursor }));

    const readsBeforeRecord = reads;
    const applied = { ...events[0]!, at: "2026-01-02T00:00:00.000Z", status: "applied" } as const;
    await ledger.record(applied);
    assert.deepEqual((await ledger.list()).artifacts[0], { ...applied, firstAt: base.at });
    assert.equal(reads, readsBeforeRecord, "a local append should update the cached index");

    const external = { ...applied, path: "docs/external.md", at: "2026-01-03T00:00:00.000Z" };
    await appendFile(file, JSON.stringify({ v: 1, ...external }) + "\n");
    const updated = await ledger.list();
    assert.equal(updated.total, 5001);
    assert.deepEqual(updated.artifacts[0], { ...external, firstAt: external.at });
    assert.ok(reads > readsBeforeRecord, "an external append should reload the index");
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
  }
});
