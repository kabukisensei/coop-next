import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";

import type { StreamFrame } from "../packages/daemon/src/index.ts";
import { AttachmentStore, sendWithAttachments } from "../apps/desktop/src/main/attach.ts";
import { DEMO_STEER_PROMPT } from "../apps/desktop/src/main/fake-model.ts";
import { openHost, type OpenHost } from "../apps/desktop/src/main/host.ts";
import { validateDaemonRequest } from "../apps/desktop/src/main/ipc.ts";
import { Latch } from "../apps/desktop/src/main/latch.ts";
import { makeSmokeFixture } from "../apps/desktop/src/main/smoke.ts";
import type { AttachmentView } from "../apps/desktop/src/shared/bridge.ts";

// A3 end to end on the host's in-process daemon with the fake model: attachments taken in by the host
// reach the model, a reconnect's snapshot shows their chips, a refused steer keeps its attachments for
// the new message, and a steer sent while the steer demo's answer is held is placed in the same turn.

const ok = (chips: AttachmentView[]) => chips.filter((c) => !c.refused);
const refusedCodes = (chips: AttachmentView[]) => chips.map((c) => c.refused?.code ?? "ok");

/** A small valid PNG (2 x 2, RGB) built here. */
async function png(): Promise<Buffer> {
  const zlib = await import("node:zlib");
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(zlib.crc32(body) >>> 0, body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(2, 0);
  header.writeUInt32BE(2, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.from([0, 200, 10, 10, 10, 200, 10, 0, 10, 10, 200, 200, 200, 200]);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", zlib.deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

test("desktop latch: an open before the wait is kept; each open lets one wait through", async () => {
  const latch = new Latch();
  latch.open();
  await latch.wait();
  let through = false;
  const waiting = latch.wait().then(() => (through = true));
  await new Promise((r) => setImmediate(r));
  assert.equal(through, false);
  latch.open();
  await waiting;
  assert.equal(through, true);
});

// ---------------------------------------------------------------- end to end on the host's daemon

function follow(host: OpenHost): { frames: StreamFrame[]; stop(): void } {
  const frames: StreamFrame[] = [];
  const stop = host.subscribe((f) => frames.push(f), () => undefined);
  return { frames, stop };
}
type Op = Extract<StreamFrame, { type: "delta" }>["op"];
const ops = (frames: StreamFrame[]): Op[] => frames.flatMap((f) => (f.type === "delta" ? [f.op] : []));

async function waitFor<T>(label: string, check: () => T | undefined | false | Promise<T | undefined | false>, ms = 20_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

test("desktop attach end to end: a turn with an image and a document reaches the model; a reconnect's snapshot shows the chips; a refused steer keeps its attachments for the new message", async () => {
  const fx = await makeSmokeFixture();
  const image = path.join(fx.tmp, "region-chart.png");
  const document = path.join(fx.tmp, "region-notes.md");
  const secretName = path.join(fx.tmp, ".env");
  const secretContent = path.join(fx.tmp, "deploy-settings.txt");
  const imageBytes = await png();
  await fs.writeFile(image, imageBytes);
  await fs.writeFile(document, "# Region notes\n\nOrders are reported by region.\n");
  await fs.writeFile(secretName, "GREETING=hello\n");
  await fs.writeFile(secretContent, `${["AWS", "SECRET", "ACCESS", "KEY"].join("_")}=FAKE${"0".repeat(36)}\n`);
  const hold = new Latch();
  let host: OpenHost | undefined;
  let stream: ReturnType<typeof follow> | undefined;
  try {
    const result = await openHost({ repoRoot: fx.repoRoot, fakeModel: true, clientBaseDir: fx.clientBaseDir, machineDir: fx.machineDir, fakeHold: () => hold.wait() });
    assert.equal(result.kind, "open");
    host = result.kind === "open" ? result.host : undefined;
    const sid = host!.status.sessionId;
    const store = new AttachmentStore();
    const send = (body: Record<string, unknown>) => sendWithAttachments(validateDaemonRequest({ method: "POST", path: `/v1/sessions/${sid}/turns`, body }, sid), store, (r) => host!.request(r));
    stream = follow(host!);
    await waitFor("snapshot", () => stream!.frames.some((f) => f.type === "snapshot"));

    const chips = await store.addPaths([image, document, secretName, secretContent], []);
    assert.deepEqual(refusedCodes(chips), ["ok", "ok", "attachment_secret_name", "attachment_secret_content"]);
    const ids = ok(chips).map((c) => c.id);
    assert.equal((await send({ requestId: "r1", text: "what is in these?", attachments: ids })).status, 200);
    const answer = await waitFor("the echo", () => ops(stream!.frames).find((op) => op.kind === "message_added" && op.message.role === "assistant"));
    assert.ok(answer.kind === "message_added" && answer.message.text.includes("Attachments seen: 1 image, 1 document"), JSON.stringify(answer));
    assert.equal(store.count, 0);
    await waitFor("turn_ended", () => ops(stream!.frames).some((op) => op.kind === "turn_ended"));

    // Reconnect: the window draws from a fresh snapshot, chips and all (never the bytes).
    stream.stop();
    stream = follow(host!);
    const snap = await waitFor("a fresh snapshot", () => stream!.frames.find((f) => f.type === "snapshot"));
    const user = snap.type === "snapshot" ? snap.snapshot.messages.find((m) => m.role === "user") : undefined;
    assert.deepEqual(
      user?.attachments?.map((a) => [a.name, a.kind, a.mediaType, a.size]),
      [
        ["region-chart.png", "image", "image/png", imageBytes.length],
        ["region-notes.md", "text", "text/plain", (await fs.stat(document)).size],
      ],
    );
    assert.ok(!JSON.stringify(snap).includes(imageBytes.toString("base64").slice(0, 16)), "the snapshot carries no bytes");

    // A steer with nothing running is refused, nothing stored; its attachment stays held, and the same
    // requestId goes out as a new turn.
    const [again] = await store.addPaths([image], []);
    const refused = await send({ requestId: "r-steer", text: "too late", mode: "steer", attachments: [again!.id] });
    assert.equal(refused.status, 409);
    assert.equal((refused.body as { code?: string }).code, "steer_no_turn");
    assert.equal(store.count, 1, "a refused steer keeps its attachment");
    await waitFor("steer_refused", () => ops(stream!.frames).some((op) => op.kind === "steer_refused" && op.requestId === "r-steer"));
    assert.equal((await send({ requestId: "r-steer", text: "too late", attachments: [again!.id] })).status, 200, "the refused steer's requestId is free for the new message");
    assert.equal(store.count, 0);
    await waitFor("its answer", () =>
      ops(stream!.frames).some((op) => op.kind === "message_added" && op.message.role === "assistant" && op.message.text.includes("You said: too late\nAttachments seen: 1 image")),
    );
    // This stream started after the first turn: the new message's turn is its first turn_ended.
    await waitFor("idle", () => ops(stream!.frames).filter((op) => op.kind === "turn_ended").length >= 1);

    // A steer while the demo's first answer is held: accepted, placed, answered in the same turn, and
    // stored as a steer (a later snapshot marks it).
    const before = ops(stream.frames).filter((op) => op.kind === "turn_ended").length;
    assert.equal((await send({ requestId: "r-demo", text: DEMO_STEER_PROMPT })).status, 200);
    const steered = await send({ requestId: "r-s2", text: "skip the retired view", mode: "steer" });
    assert.equal(steered.status, 200);
    assert.equal((steered.body as { steer?: string }).steer, "queued");
    await waitFor("steer_accepted", () => ops(stream!.frames).some((op) => op.kind === "steer_accepted" && op.steer.requestId === "r-s2"));
    hold.open();
    await waitFor("steer_placed", () => ops(stream!.frames).some((op) => op.kind === "steer_placed" && op.requestId === "r-s2"));
    await waitFor("the turn's end", () => ops(stream!.frames).filter((op) => op.kind === "turn_ended").length === before + 1);
    stream.stop();
    stream = follow(host!);
    const later = await waitFor("a snapshot", () => stream!.frames.find((f) => f.type === "snapshot"));
    const steerMessage = later.type === "snapshot" ? later.snapshot.messages.find((m) => m.text === "skip the retired view") : undefined;
    assert.equal(steerMessage?.steer, true);
  } finally {
    stream?.stop();
    await host?.close();
    await fx.cleanup();
  }
});
