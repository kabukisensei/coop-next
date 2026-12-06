import test from "node:test";
import assert from "node:assert/strict";

import { SteerBook } from "../apps/desktop/src/renderer/composer.ts";

// A3 fix round 1: the composer's own book-keeping after review.

const ok = { status: 200, body: { accepted: true } };
const noTurn = { status: 409, body: { error: "No turn is running to steer.", code: "steer_no_turn" } };

test("desktop steer book: after a reconnect, an accepted steer the snapshot no longer holds is gone (placed or withdrawn while away); sending and refused ones stay", () => {
  const book = new SteerBook();
  book.start("r1", "go left", []);
  book.start("r2", "go right", []);
  book.start("r3", "too late", []);
  book.start("r4", "still waiting", []);
  book.reply("r1", ok, true);
  book.reply("r3", noTurn, true);
  book.reply("r4", ok, true);
  // The stream dropped; the turn went on and ended. The reconnect's snapshot: idle, r4 still pending.
  book.sync({ pendingSteers: [{ requestId: "r4", messageId: "m4", text: "still waiting", acceptedAt: "2026-12-06T00:00:00Z", waiting: "boundary" }] });
  const rows = book.rows({ steers: [] });
  assert.deepEqual(
    rows.map((r) => [r.requestId, r.status]),
    [
      ["r2", "sending"],
      ["r3", "refused"],
      ["r4", "accepted"],
    ],
    "r1 would show 'accepted · goes in at the next safe point' with no turn running",
  );
  // An older daemon sends no pendingSteers: nothing it accepted is pending any more.
  book.sync({});
  assert.deepEqual(book.rows({ steers: [] }).map((r) => r.requestId), ["r2", "r3"]);
});
