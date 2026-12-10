import assert from "node:assert/strict";
import test from "node:test";
import type { ChangeSetPreview } from "../packages/daemon/src/protocol.ts";
import { changeSetCard, reviewDecisionBody, reviewOutcome } from "../apps/desktop/src/renderer/change-set-card.ts";

const hop = (id: string, added: number, removed: number): ChangeSetPreview["hops"][number] =>
  ({ id, path: `docs/${id}.txt`, added, removed, kind: "modify", approximate: false, omitted: 0, formatChange: [] });

const set: ChangeSetPreview = {
  hash: "review-hash",
  complete: true,
  omittedLines: 0,
  hops: [hop("a", 30, 30), hop("b", 30, 31), hop("c", 3, 0)],
  parts: [
    { hopIds: ["b"], hunks: [{ hopId: "b", oldStart: 2, oldLines: 1, newStart: 2, newLines: 0, lines: [] }] },
    { hopIds: ["a", "b"], continued: true, hunks: [{ hopId: "b", oldStart: 4, oldLines: 1, newStart: 3, newLines: 1, lines: [] }] },
  ],
};

test("the review totals and hop order come from the proposal, including folded hops and split parts", () => {
  const card = changeSetCard(set, ["c", "b"]);
  assert.deepEqual([card.files, card.added, card.removed], [3, 63, 61]);
  assert.deepEqual(card.hops.map(({ id, folded, rejected }) => [id, folded, rejected]), [
    ["a", false, false], ["b", true, true], ["c", false, true],
  ]);
  assert.deepEqual(card.hops[1]?.hunks.map(({ oldStart }) => oldStart), [2, 4]);
  assert.equal(changeSetCard(set, [], ["b"]).hops[1]?.folded, false);
});

test("review buttons send the hash, optional comment and selected hop IDs in proposal order", () => {
  assert.equal(changeSetCard(set).label, "Approve all");
  assert.deepEqual(reviewDecisionBody(set, "review-approve", [], ""), { approved: true, changeSetHash: set.hash });
  assert.equal(changeSetCard(set, ["c"]).label, "Approve 2 of 3");
  assert.deepEqual(reviewDecisionBody(set, "review-approve", ["c", "a"], "keep b"), {
    approved: true, changeSetHash: set.hash, rejectedHopIds: ["a", "c"], comment: "keep b",
  });
  assert.equal(changeSetCard(set, ["a", "b", "c"]).label, "Reject all");
  assert.deepEqual(reviewDecisionBody(set, "review-approve", ["c", "a", "b"], "try again"), {
    approved: false, changeSetHash: set.hash, comment: "try again",
  });
  assert.deepEqual(reviewDecisionBody(set, "review-reject", [], "revise"), {
    approved: false, changeSetHash: set.hash, comment: "revise",
  });
  assert.deepEqual(reviewDecisionBody(set, "review-all", ["a", "b", "c"], ""), { approved: true, changeSetHash: set.hash });
  assert.equal(reviewDecisionBody(set, "review-reject", [], "x".repeat(2_001))?.comment?.length, 2_000);
});

test("incomplete reviews cannot approve all or any subset", () => {
  const incomplete = { ...set, complete: false };
  assert.equal(reviewDecisionBody(incomplete, "review-all", [], ""), undefined);
  assert.equal(reviewDecisionBody(incomplete, "review-approve", ["a"], ""), undefined);
  assert.deepEqual(reviewDecisionBody(incomplete, "review-reject", [], ""), { approved: false, changeSetHash: set.hash });
});

test("review outcomes distinguish applied, rejected, revised, preflight and rollback results", () => {
  assert.equal(reviewOutcome(set, { hash: set.hash, outcome: "applied" }), "applied 3 files");
  assert.equal(reviewOutcome(set, { hash: set.hash, outcome: "rejected" }), "rejected");
  assert.equal(reviewOutcome(set, { hash: set.hash, outcome: "revised", rejectedHopIds: ["b"] }),
    "2 of 3 files kept; coop was told what you changed");
  assert.equal(reviewOutcome(set, { hash: set.hash, outcome: "preflight_failed", failedHopId: "c", reason: { text: "base changed" } }),
    "not applied: docs/c.txt · base changed; coop was told to restage them; nothing was written");
  assert.equal(reviewOutcome(set, {
    hash: set.hash, outcome: "write_failed", failedHopId: "c", reason: { text: "write refused" }, restoredHopIds: ["a"],
    rollbackFailures: [{ path: { text: "docs/b.txt" }, reason: { text: "busy" } }], omittedRollbackFailures: 2,
  }), "write failed; rollback had errors: docs/b.txt: busy · 2 more rollback failures · restored: docs/a.txt · failed file: docs/c.txt · write refused");
  assert.equal(reviewOutcome(set, { hash: set.hash, outcome: "write_failed", restoredHopIds: ["a"] }),
    "write failed and was rolled back: docs/a.txt");
  assert.match(reviewOutcome(set, { hash: set.hash, outcome: "write_failed", omittedRollbackFailures: 1 }),
    /^write failed; rollback had errors: .*1 more rollback failures/);
});

test("review line-ending chips describe the changed sides", () => {
  const lineSet: ChangeSetPreview = {
    ...set,
    parts: [{
      hopIds: ["a"], hunks: [{
        hopId: "a", oldStart: 1, oldLines: 1, newStart: 1, newLines: 1,
        lines: [
          { op: "del", text: "same", oldNo: 1, eol: "crlf" },
          { op: "add", text: "same", newNo: 1, eol: "lf" },
        ],
      }],
    }],
  };
  assert.equal(changeSetCard(lineSet).hops[0]?.lineEndings, "Line endings: CRLF → LF");
});
