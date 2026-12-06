import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { AttachmentStore, MAX_HELD_BYTES, type IntakeFs } from "../apps/desktop/src/main/attach.ts";
import { IpcRefusal } from "../apps/desktop/src/main/ipc.ts";
import type { AttachmentView, CoopBridge } from "../apps/desktop/src/shared/bridge.ts";

// A3 fix round 3: room reserved before a drop's bytes are read or sent, the window's generation taken
// where a pick or paste starts, a deadline over every filesystem call, the picker's close told apart from
// the read after it, directory identity on Windows, and the evidence for the wiring.

const MiB = 1024 * 1024;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** A PNG's first bytes: magic and an IHDR declaring `width` x `height`. */
function pngHeader(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write("IHDR", 4, "latin1");
  ihdr.writeUInt32BE(width, 8);
  ihdr.writeUInt32BE(height, 12);
  ihdr.set([8, 6, 0, 0, 0], 16);
  return Buffer.concat([PNG_MAGIC, ihdr]);
}

const codes = (chips: AttachmentView[]) => chips.map((c) => c.refused?.code ?? "ok");
const until = async (what: string, ok: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 2));
  }
};

/** An fs that fails the test if the intake touches the filesystem at all. */
const untouchable: IntakeFs = {
  lstat: (() => assert.fail("lstat called")) as never,
  stat: (() => assert.fail("stat called")) as never,
  realpath: (() => assert.fail("realpath called")) as never,
  open: (() => assert.fail("open called")) as never,
};

/**
 * The real preload (src/preload/preload.cts, types stripped), run with a stand-in for `electron`: its
 * IPC copies every argument as Electron's does (structured clone) and hands it to `handlers`, the way
 * main.ts wires the channels to the store. Returns the bridge the page would get as `window.coop`.
 */
function loadPreload(handlers: Record<string, (...args: unknown[]) => unknown>, seen: (channel: string) => void = () => undefined): CoopBridge {
  const source = stripTypeScriptTypes(readFileSync(path.join(repo, "apps/desktop/src/preload/preload.cts"), "utf8"));
  let exposed: CoopBridge | undefined;
  const electron = {
    contextBridge: { exposeInMainWorld: (_name: string, api: CoopBridge) => (exposed = api) },
    ipcRenderer: {
      invoke: async (channel: string, ...args: unknown[]) => {
        const copied = structuredClone(args);
        await new Promise((r) => setImmediate(r)); // a message crosses processes: never synchronous
        seen(channel);
        const handler = handlers[channel];
        if (!handler) throw new Error(`no handler for ${channel}`);
        return handler(...copied);
      },
      on: () => undefined,
    },
    webUtils: { getPathForFile: (file: { path?: string }) => file.path ?? "" },
  };
  const module = { exports: {} };
  new Function("require", "exports", "module", source)((id: string) => (id === "electron" ? electron : assert.fail(`preload required ${id}`)), module.exports, module);
  assert.ok(exposed, "the preload exposed no bridge");
  return exposed;
}

/** A dropped file as Chromium gives the preload one: a name, a size, and bytes only when read (each read a new buffer). */
function droppedFile(name: string, content: () => Buffer, onRead: (bytes: number) => void) {
  const size = content().length;
  return {
    name,
    size,
    path: `/home/p/Downloads/${name}`,
    slice: (start = 0, end = size) => ({
      arrayBuffer: async () => {
        const bytes = content().subarray(start, Math.min(end, size));
        onRead(bytes.length);
        const copy = new ArrayBuffer(bytes.length);
        new Uint8Array(copy).set(bytes);
        return copy;
      },
    }),
  };
}

// ---------------------------------------------------------------- Major 1: room reserved before bytes are read or sent

test("desktop attach: a burst of drops through the bridge reserves room before any byte is read or sent: distinct buffers, one byte budget shared with what is held, a refused reservation reads nothing", async () => {
  let peak = 0;
  const observe = () => {
    peak = Math.max(peak, store.bytes + store.pendingBytes + store.reservedBytes);
  };
  const store: AttachmentStore = new AttachmentStore({
    fs: untouchable,
    newId: (() => {
      let n = 0;
      return () => (observe(), `att_${(n++).toString(16).padStart(16, "0")}`);
    })(),
    thumbnail: () => (observe(), undefined),
  });
  const bridge = loadPreload(
    {
      "attach:reserve": (count, bytes) => store.reserve(count, bytes),
      "attach:drop": (ticket, items, draft) => store.addReserved(ticket, items, draft),
    },
    observe,
  );

  // Ten drops at once, four 3 MiB screenshots each (12 MiB: what one message may carry). Each read
  // makes a new buffer, so nothing is shared between calls.
  const readByCall = new Map<number, number>();
  const image = (call: number, i: number) => {
    const b = Buffer.alloc(3 * MiB);
    pngHeader(8, 8).copy(b);
    b[200] = call;
    b[201] = i;
    return b;
  };
  const files = (call: number) =>
    Array.from({ length: 4 }, (_, i) => droppedFile(`shot-${call}-${i}.png`, () => image(call, i), (n) => readByCall.set(call, (readByCall.get(call) ?? 0) + n)));
  const calls = Array.from({ length: 10 }, (_, call) => bridge.attachDropped(files(call), []));
  const settled = await Promise.allSettled(calls);

  const taken = settled.flatMap((r, call) => (r.status === "fulfilled" ? [call] : []));
  const refused = settled.flatMap((r, call) => (r.status === "rejected" ? [call] : []));
  assert.equal(taken.length, 3, "three drops of 12 MiB fill the 36 MiB the host may hold");
  assert.equal(refused.length, 7);
  for (const call of refused) {
    assert.equal(readByCall.get(call) ?? 0, 0, `drop ${call} was refused but the preload read its files`);
    assert.match(String((settled[call] as PromiseRejectedResult).reason), /more than the host can hold|in progress/);
  }
  const read = [...readByCall.values()].reduce((a, b) => a + b, 0);
  assert.ok(read <= MAX_HELD_BYTES, `the preload read ${read} bytes for a burst; the budget is ${MAX_HELD_BYTES}`);
  assert.ok(peak <= MAX_HELD_BYTES, `main retained ${peak} bytes at once; the budget is ${MAX_HELD_BYTES}`);
  assert.equal(store.count, 12);
  assert.equal(store.pendingBytes, 0);
  assert.equal(store.reservedBytes, 0);
  assert.equal(store.pendingCount, 0);

  // The budget is spent (36 MiB held): a further drop is refused before a byte of it is read.
  let lateRead = 0;
  await assert.rejects(bridge.attachDropped([droppedFile("late.png", () => pngHeader(4, 4), (n) => (lateRead += n))], []), /more than the host can hold/);
  assert.equal(lateRead, 0, "a refused reservation read the file");

  // Released attachments give the room back.
  const ids = settled.flatMap((r) => (r.status === "fulfilled" ? r.value.map((c) => c.id) : []));
  store.release(ids.slice(0, 4));
  const [late] = await bridge.attachDropped([droppedFile("late.png", () => pngHeader(4, 4), (n) => (lateRead += n))], []);
  assert.equal(late!.refused, undefined);
  assert.ok(lateRead > 0);
});

test("desktop attach: a reservation is checked before anything is retained: its own count and bytes, a held draft's ids, and bytes that are exactly their own buffer", async () => {
  const store = new AttachmentStore({ fs: untouchable });
  const md = (s: string) => new Uint8Array(Buffer.from(s));

  // The reservation itself: a count of files that may carry bytes, and at most the image limit plus one each.
  for (const [count, bytes] of [[11, 0], [-1, 0], [1.5, 0], ["1", 0], [1, 5 * MiB + 2], [1, -1], [2, Number.NaN]] as const) {
    assert.throws(() => store.reserve(count, bytes), IpcRefusal, `reserve(${String(count)}, ${String(bytes)})`);
  }
  assert.equal(store.pendingCount, 0);

  // A drop with no reservation, or one already used, is refused.
  await assert.rejects(store.addReserved("r_nope", [{ name: "a.md", bytes: md("# a\n") }], []), IpcRefusal);
  const once = store.reserve(1, 4);
  assert.ok("ticket" in once);
  assert.deepEqual(codes(await store.addReserved(once.ticket, [{ name: "a.md", bytes: md("# a\n") }], [])), ["ok"]);
  await assert.rejects(store.addReserved(once.ticket, [{ name: "a.md", bytes: md("# a\n") }], []), IpcRefusal);

  // More files, or more bytes, than were reserved.
  const small = store.reserve(1, 4);
  assert.ok("ticket" in small);
  await assert.rejects(store.addReserved(small.ticket, [{ name: "a.md", bytes: md("# ab\n") }], []), IpcRefusal);
  const one = store.reserve(1, 8);
  assert.ok("ticket" in one);
  await assert.rejects(store.addReserved(one.ticket, [{ name: "a.md", bytes: md("# a\n") }, { name: "b.md", bytes: md("# b\n") }], []), IpcRefusal);

  // A small view over a large buffer: what would cross and be kept is the whole buffer.
  const big = new ArrayBuffer(6 * MiB);
  const view = new Uint8Array(big, 0, 4);
  view.set(Buffer.from("# a\n"));
  const r1 = store.reserve(1, 4);
  assert.ok("ticket" in r1);
  await assert.rejects(store.addReserved(r1.ticket, [{ name: "a.md", bytes: view }], []), IpcRefusal);
  await assert.rejects(store.addDropped([{ name: "a.md", bytes: view }], []), IpcRefusal);

  // A draft that names something other than host-made ids is refused at once, not after the queue.
  let release: (() => void) | undefined;
  const gate = new Promise<void>((r) => (release = r));
  const blocking = new AttachmentStore({
    fs: {
      lstat: (async () => (await gate, assert.fail("lstat after the gate"))) as never,
      stat: untouchable.stat,
      realpath: untouchable.realpath,
      open: untouchable.open,
    },
    readTimeoutMs: 60_000,
  });
  const running = blocking.addPaths(["/home/p/slow.md"], []);
  const badDraft = blocking.addDropped([{ name: "a.md", bytes: md("# a\n") }], ["not-an-id"]);
  let settledEarly = false;
  badDraft.catch(() => (settledEarly = true));
  await until("the bad draft refused", () => settledEarly, 1000);
  await assert.rejects(badDraft, IpcRefusal);
  assert.equal(blocking.pendingBytes, 0, "a refused batch is not retained");
  const r2 = blocking.reserve(1, 4);
  assert.ok("ticket" in r2);
  await assert.rejects(blocking.addReserved(r2.ticket, [{ name: "a.md", bytes: md("# a\n") }], ["not-an-id"]), IpcRefusal);
  assert.equal(blocking.pendingBytes, 0);
  assert.equal(blocking.reservedBytes, 0, "a refused drop gives its reservation back");
  release!();
  await running;

  // The places: at most MAX_PENDING_INTAKES at once, counted with the intakes; clear() gives them back.
  const slots = [0, 1, 2, 3].map(() => store.reserve(0, 0));
  assert.ok(slots.every((s) => "ticket" in s));
  assert.match((store.reserve(0, 0) as { refused: string }).refused, /in progress/);
  store.clear();
  assert.equal(store.pendingCount, 0);
  assert.ok("ticket" in store.reserve(0, 0));
  await assert.rejects(store.addReserved((slots[0] as { ticket: string }).ticket, [], []), IpcRefusal, "a reservation from before clear() is gone");
});

test("desktop attach: a reservation that is never used lapses and gives its room back", async () => {
  const store = new AttachmentStore({ fs: untouchable, reservationMs: 20 });
  const r = store.reserve(2, 2 * MiB);
  assert.ok("ticket" in r);
  assert.equal(store.reservedBytes, 2 * MiB);
  assert.equal(store.pendingCount, 1);
  await until("the reservation to lapse", () => store.pendingCount === 0);
  assert.equal(store.reservedBytes, 0);
  await assert.rejects(store.addReserved(r.ticket, [], []), IpcRefusal);
});

// ---------------------------------------------------------------- Major 2: the generation is taken where a pick or paste starts

/** A fake fs over one small Markdown file at any path. */
function oneFileFs(content = "# notes\n"): IntakeFs {
  const stat = (opts?: { bigint?: boolean }) => {
    const big = opts?.bigint === true;
    return { isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false, size: big ? BigInt(content.length) : content.length, dev: big ? 1n : 1, ino: big ? 2n : 2 };
  };
  return {
    lstat: (async () => stat()) as never,
    stat: (async (_p: string, opts?: { bigint?: boolean }) => stat(opts)) as never,
    realpath: (async (p: string) => p) as never,
    open: (async () => ({
      stat: async (opts?: { bigint?: boolean }) => stat(opts),
      read: async (buffer: Buffer, offset: number, length: number, position: number) => {
        const src = Buffer.from(content);
        const n = Math.max(0, Math.min(length, src.length - position));
        src.copy(buffer, offset, position, position + n);
        return { bytesRead: n, buffer };
      },
      close: async () => undefined,
    })) as never,
  };
}

test("desktop attach: a clear() while the clipboard is being read (read, getType, arrayBuffer) leaves the new store empty and uncharged", async () => {
  const png = pngHeader(4, 3);
  for (const wait of ["read", "getType", "arrayBuffer"] as const) {
    let release: (() => void) | undefined;
    let waiting = false;
    const gate = () => {
      waiting = true;
      return new Promise<void>((r) => (release = r));
    };
    const blob = {
      size: png.length,
      arrayBuffer: async () => {
        if (wait === "arrayBuffer") await gate();
        return png.buffer.slice(png.byteOffset, png.byteOffset + png.length);
      },
    };
    const item = { types: ["image/png"], getType: async () => (wait === "getType" && (await gate()), blob) };
    const store = new AttachmentStore({ fs: untouchable });
    const pasted = store.addClipboard(
      async () => {
        if (wait === "read") await gate();
        return [item];
      },
      () => undefined,
      [],
    );
    await until(`the paste waiting in ${wait}`, () => waiting);
    store.clear(); // the window started over (app:start)
    release!();
    const chips = await pasted;
    assert.equal(chips.filter((c) => !c.refused).length, 0, `${wait}: a paste from before clear() was accepted`);
    assert.equal(store.count, 0, `${wait}: the new store holds a paste from before clear()`);
    assert.equal(store.bytes, 0, `${wait}: the new store is charged for it`);
    assert.equal(store.pendingCount, 0);
  }
});

test("desktop attach: a clear() while the file picker is open leaves the new store empty and uncharged", async () => {
  const { createFilePicker } = await import("../apps/desktop/src/main/attach.ts");
  const store = new AttachmentStore({ platform: "linux", fs: oneFileFs() });
  let release: (() => void) | undefined;
  let open = false;
  const pick = createFilePicker(
    async () => {
      open = true;
      await new Promise<void>((r) => (release = r));
      return ["/home/p/notes.md"];
    },
    (paths, draft, gen) => store.addPaths(paths, draft, gen),
    () => store.epoch,
  );
  const picked = pick([]);
  await until("the picker open", () => open);
  store.clear(); // the window started over while the dialog was on top
  release!();
  const chips = await picked;
  assert.equal(chips.filter((c) => !c.refused).length, 0, "a pick from before clear() was accepted");
  assert.equal(store.count, 0, "the new store holds a file picked before clear()");
  assert.equal(store.bytes, 0);
  assert.equal(store.pendingCount, 0);

  // A pick made after the clear() is taken as usual.
  release = undefined;
  const later = pick([]);
  await until("the picker open again", () => release !== undefined);
  release!();
  assert.deepEqual(codes(await later), ["ok"]);
  assert.equal(store.count, 1);
});
