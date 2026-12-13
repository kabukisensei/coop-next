import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { SessionSnapshot } from "../packages/daemon/src/protocol.ts";
import { DEMO_CHANGES, DEMO_CHANGE_PROMPT, makeDemoRepo } from "../apps/desktop/src/main/change-set-demo.ts";
import { validateDaemonRequest } from "../apps/desktop/src/main/ipc.ts";
import { openHost } from "../apps/desktop/src/main/host.ts";

for (const demo of [true, false]) {
  test(`the fake model ${demo ? "stages three files without sign-in in its demo repo" : "leaves an ordinary repo alone for the demo prompt"}`, async (t) => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "coop-window-review-"));
    let close: (() => Promise<void>) | undefined;
    t.after(async () => {
      await close?.();
      await fs.rm(tmp, { recursive: true, force: true });
    });
    const repoRoot = await makeDemoRepo(tmp);
    const open = await openHost({
      repoRoot, fakeModel: true, clientBaseDir: path.join(tmp, "clients"), machineDir: path.join(tmp, "machine"),
      ...(demo ? { changeSetDemo: true } : {}),
    });
    assert.equal(open.kind, "open", JSON.stringify(open.kind === "closed" ? open.status : {}));
    if (open.kind !== "open") return;
    const { host } = open;
    close = host.close;
    assert.equal(host.status.changeSetDemo, demo ? true : undefined);
    const session = `/v1/sessions/${host.status.sessionId}`;
    const turn = await host.request({ method: "POST", path: `${session}/turns`, body: { requestId: "demo", text: DEMO_CHANGE_PROMPT } });
    assert.equal(turn.status, 200);
    let snapshot: SessionSnapshot | undefined;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const response = await host.request({ method: "GET", path: `${session}/snapshot` });
      assert.equal(response.status, 200);
      snapshot = response.body as SessionSnapshot;
      if (!snapshot.busy || snapshot.pendingApprovals.length) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(snapshot);
    if (demo) {
      const review = snapshot.pendingApprovals[0]?.changeSet;
      assert.equal(review?.complete, true);
      assert.deepEqual(review?.hops.map((hop) => path.basename(hop.path)), DEMO_CHANGES.map((file) => path.basename(file.path)));
    } else {
      assert.equal(snapshot.busy, false);
      assert.equal(snapshot.pendingApprovals.length, 0);
      assert.ok(snapshot.messages.some((message) => message.text.includes("You said: demo changes")));
    }
    for (const file of DEMO_CHANGES) {
      const target = path.join(repoRoot, file.path);
      if (file.before === null) await assert.rejects(fs.stat(target), { code: "ENOENT" });
      else assert.deepEqual(await fs.readFile(target), Buffer.from(file.before));
    }
  });
}

test("the window IPC forwards a hash-bound review and leaves decision validation to the daemon", () => {
  const sid = "s_demo";
  const path = `/v1/sessions/${sid}/approvals/apr_review`;
  const request = (body: Record<string, unknown>) => validateDaemonRequest({ method: "POST", path, body }, sid);
  const changeSetHash = "a".repeat(64);
  const revised = { approved: true, changeSetHash, rejectedHopIds: ["hop_b"], comment: "keep the view" };
  assert.deepEqual(request(revised).body, revised);
  // The forwarded hop list is the copy that was checked: a later change to the window's array cannot reach it.
  const windowIds = ["hop_a"];
  const forwardedIds = request({ ...revised, rejectedHopIds: windowIds }).body?.rejectedHopIds;
  assert.notEqual(forwardedIds, windowIds);
  windowIds.push("a".repeat(500));
  assert.deepEqual(forwardedIds, ["hop_a"]);
  const invalid = { ...revised, rejectedHopIds: ["unknown-hop"] };
  assert.deepEqual(request(invalid).body, invalid, "the daemon decides whether hop IDs belong to the hash");
  assert.deepEqual(request({ approved: false }).body, { approved: false });
  assert.throws(() => request({ approved: true, comment: "review" }), /may not carry "comment"/);
  assert.throws(() => request({ ...revised, typedPermit: "example" }), /may not carry "typedPermit"/);
  assert.throws(() => request({ ...revised, path: "docs/example.txt" }), /may not carry "path"/);
});

test("the window IPC refuses malformed or oversized change-set decision fields", () => {
  const session = "s_demo";
  const path = `/v1/sessions/${session}/approvals/apr_review`;
  const request = (body: Record<string, unknown>) => validateDaemonRequest({ method: "POST", path, body }, session);
  const valid = { approved: true, changeSetHash: "h".repeat(128), rejectedHopIds: ["a".repeat(128)], comment: "x".repeat(2_000) };
  const forwarded = request(valid).body;
  assert.deepEqual(forwarded, valid);
  assert.notEqual(forwarded, valid);
  for (const [fields, error] of [
    [{ changeSetHash: null }, /changeSetHash must/],
    [{ changeSetHash: 42 }, /changeSetHash must/],
    [{ changeSetHash: "h".repeat(129) }, /changeSetHash must/],
    [{ rejectedHopIds: "hop" }, /rejectedHopIds must/],
    [{ rejectedHopIds: [12] }, /rejectedHopIds must/],
    [{ rejectedHopIds: Array(1) }, /rejectedHopIds must/],
    [{ rejectedHopIds: Array(101).fill("hop") }, /rejectedHopIds must/],
    [{ rejectedHopIds: ["h".repeat(129)] }, /rejectedHopIds must/],
    [{ comment: 42 }, /comment must/],
    [{ comment: "a".repeat(2_001) }, /comment must/],
    [{ comment: "a".repeat(200 * 1024) }, /comment must/],
    [{ Extra: true }, /may not carry "Extra"/],
  ] as const) {
    assert.throws(() => request({ ...valid, ...fields }), error);
  }
});
