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
    readTimeoutMs: 5_000,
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

test("desktop attach: a screenshot too large to send as PNG is not re-encoded once the window started over during its read", async () => {
  const { clipboardImage } = await import("../apps/desktop/src/main/attach.ts");
  const big = Buffer.alloc(6 * 1024 * 1024); // over the image limit: a PNG this size is re-encoded as JPEG
  pngHeader(8, 8).copy(big);
  let live = true;
  let encoded = 0;
  const blob = {
    size: big.length,
    arrayBuffer: async () => {
      live = false; // a clear() while the bytes were read
      return big.buffer.slice(big.byteOffset, big.byteOffset + big.length);
    },
  };
  const image = await clipboardImage([{ types: ["image/png"], getType: async () => blob }], () => (encoded++, Buffer.alloc(900_000)), new Date(), () => live);
  assert.ok(image === undefined, "a paste from before the clear() came back"); // not assert.equal: its diff would print the bytes
  assert.equal(encoded, 0, "the stale paste was re-encoded");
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

// ---------------------------------------------------------------- Major 3: a deadline over every filesystem call

/**
 * `oneFileFs`, except that the call `stall` names never answers until `release()`: lstat, realpath of
 * the file, of its folder or of a place the app keeps, stat, or open. Counts every call.
 */
function stallingFs(stall: "lstat" | "realpath-file" | "realpath-parent" | "realpath-denied" | "stat" | "open") {
  const base = oneFileFs();
  let release: () => void = () => undefined;
  const never = new Promise<void>((r) => (release = r));
  let calls = 0;
  let slowCalls = 0;
  const hold = async <T>(stalls: boolean, answer: () => Promise<T>, p = ""): Promise<T> => {
    calls++;
    if (p.includes("slow")) slowCalls++;
    if (stalls) await never;
    return answer();
  };
  const fs: IntakeFs = {
    lstat: ((p: string) => hold(stall === "lstat" && p.includes("slow"), () => (base.lstat as (p: string) => Promise<unknown>)(p), p)) as never,
    realpath: ((p: string) =>
      hold(
        (stall === "realpath-file" && p.endsWith("slow.md")) || (stall === "realpath-parent" && p === "/home/p/slow") || (stall === "realpath-denied" && p === "/home/p/.config/coop"),
        () => (base.realpath as (p: string) => Promise<string>)(p),
        p,
      )) as never,
    stat: ((p: string, o?: { bigint?: boolean }) => hold(stall === "stat" && p.includes("slow"), () => (base.stat as (p: string, o?: unknown) => Promise<unknown>)(p, o), p)) as never,
    open: ((p: string, f?: number) => hold(stall === "open" && p.includes("slow"), () => (base.open as (p: string, f?: number) => Promise<unknown>)(p, f), p)) as never,
  };
  return { fs, release: () => release(), calls: () => calls, slowCalls: () => slowCalls };
}

test("desktop attach: a filesystem call that never answers (lstat, realpath, a kept place's realpath, stat, open) is given up at the deadline; then no path is taken until it ends, while drops and pastes go on", { timeout: 20_000 }, async () => {
  const png = pngHeader(4, 3);
  for (const stall of ["lstat", "realpath-file", "realpath-parent", "realpath-denied", "stat", "open"] as const) {
    const slow = stallingFs(stall);
    const store = new AttachmentStore({ platform: "linux", fs: slow.fs, readTimeoutMs: 50, deniedDirs: () => ["/home/p/.config/coop"] });
    const started = Date.now();
    const [given] = await store.addPaths(["/home/p/slow/slow.md"], []);
    assert.equal(given!.refused?.code, "attachment_unreadable", stall);
    assert.match(given!.refused!.message, /took too long/, stall);
    assert.ok(Date.now() - started < 2000, `${stall}: given up after ${Date.now() - started} ms`);

    // The call is still out (it holds one of the few file threads): no further path is looked at.
    const before = slow.calls();
    const [paused] = await store.addPaths(["/home/p/work/notes.md"], []);
    assert.equal(paused!.refused?.code, "attachment_unreadable", stall);
    assert.match(paused!.refused!.message, /drop|paste/i, `${stall}: the refusal says what still works`);
    assert.equal(slow.calls(), before, `${stall}: a path was looked at while a call is stalled`);
    // Drops and pastes carry their bytes: they do not wait for it.
    assert.deepEqual(codes(await store.addDropped([{ name: "dropped.md", bytes: new Uint8Array(Buffer.from("# dropped\n")) }], [])), ["ok"], stall);
    assert.deepEqual(codes(await store.addImage({ name: "shot.png", size: png.length, bytes: png }, [])), ["ok"], stall);

    // Once the call ends, paths are taken again; the late answer holds nothing, and the operation
    // given up on makes no further call for its file.
    const slowBefore = slow.slowCalls();
    slow.release();
    let again: AttachmentView | undefined;
    for (let i = 0; i < 200 && (again === undefined || again.refused); i++) {
      [again] = await store.addPaths(["/home/p/work/notes.md"], []);
      if (again!.refused) await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(again!.refused, undefined, `${stall}: the intake did not recover`);
    assert.equal(store.count, 3, `${stall}: the stalled file was held when its call ended late`);
    assert.equal(slow.slowCalls(), slowBefore, `${stall}: the operation given up on went on calling the filesystem`);
  }
});

test("desktop attach: clear() lets go of intakes waiting behind a stalled call: they end at once, and a new window's drop does not wait", { timeout: 20_000 }, async () => {
  const slow = stallingFs("lstat");
  const store = new AttachmentStore({ platform: "linux", fs: slow.fs, readTimeoutMs: 5_000 });
  const png = pngHeader(4, 3);
  const stuck = store.addPaths(["/home/p/slow/slow.md"], []);
  await until("the stalled lstat", () => slow.calls() === 1);
  const waiting = [
    store.addPaths(["/home/p/work/notes.md"], []),
    store.addDropped([{ name: "queued.md", bytes: new Uint8Array(Buffer.from("# queued\n")) }], []),
    store.addImage({ name: "shot.png", size: png.length, bytes: png }, []),
  ];
  let ended = 0;
  for (const w of waiting) void w.then(() => ended++, () => ended++);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(ended, 0, "the queue was not waiting");
  store.clear();
  await until("the waiting intakes to end after clear()", () => ended === 3, 1000);
  for (const chips of await Promise.all(waiting)) assert.ok(chips.every((c) => c.refused), "an intake from before clear() was accepted");
  // The running intake ends too (its native call is counted as stalled instead: the next test).
  await until("the running intake to end after clear()", () => store.pendingCount === 0, 1000);
  // The new window's drop goes through now, not after the stalled call's deadline.
  const fresh = store.addDropped([{ name: "fresh.md", bytes: new Uint8Array(Buffer.from("# fresh\n")) }], []);
  let freshDone = false;
  void fresh.then(() => (freshDone = true));
  await until("the new window's drop", () => freshDone, 1000);
  assert.deepEqual(codes(await fresh), ["ok"]);
  slow.release();
  assert.ok((await stuck).every((c) => c.refused));
  assert.equal(store.count, 1);
  assert.equal(store.pendingCount, 0);

  // The stalled intake alone in the queue (nothing waiting behind it): after clear(), the new window's
  // drop does not queue behind it either.
  const alone = stallingFs("lstat");
  const lone = new AttachmentStore({ platform: "linux", fs: alone.fs, readTimeoutMs: 5_000 });
  const stuckAlone = lone.addPaths(["/home/p/slow/slow.md"], []);
  await until("the stalled lstat", () => alone.calls() === 1);
  lone.clear();
  const next = lone.addDropped([{ name: "next.md", bytes: new Uint8Array(Buffer.from("# next\n")) }], []);
  let nextDone = false;
  void next.then(() => (nextDone = true));
  await until("the new window's drop, with the stalled intake the last in the queue", () => nextDone, 1000);
  assert.deepEqual(codes(await next), ["ok"]);
  alone.release();
  assert.ok((await stuckAlone).every((c) => c.refused));
});

test("desktop attach: clear() during a running file call ends that intake at once and counts its call as stalled: the new window looks at no path until the call ends", { timeout: 20_000 }, async () => {
  const slow = stallingFs("lstat");
  const store = new AttachmentStore({ platform: "linux", fs: slow.fs, readTimeoutMs: 10_000 });
  const stuck = store.addPaths(["/home/p/slow/slow.md"], []);
  await until("the stalled lstat", () => slow.calls() === 1);
  let stuckDone = false;
  void stuck.then(() => (stuckDone = true), () => (stuckDone = true));
  store.clear();
  // Not at the 10 s deadline: the window that asked is gone.
  await until("the intake from before clear() to end", () => stuckDone, 1000);
  assert.ok((await stuck).every((c) => c.refused), "an intake from before clear() was accepted");
  assert.equal(store.pendingCount, 0, "the stale intake keeps no pending place");

  // Its native call is still out: the new window's path is refused before any filesystem call.
  const before = slow.calls();
  const [paused] = await store.addPaths(["/home/p/work/notes.md"], []);
  assert.equal(paused!.refused?.code, "attachment_unreadable");
  assert.match(paused!.refused!.message, /drop|paste/i);
  assert.equal(slow.calls(), before, "a second file call started beside the stalled one");
  // Drops carry their bytes and go on.
  assert.deepEqual(codes(await store.addDropped([{ name: "dropped.md", bytes: new Uint8Array(Buffer.from("# dropped\n")) }], [])), ["ok"]);

  // Once the call ends, paths are taken again, and the stale operation made no further call for its file.
  const slowBefore = slow.slowCalls();
  slow.release();
  let again: AttachmentView | undefined;
  for (let i = 0; i < 200 && (again === undefined || again.refused); i++) {
    [again] = await store.addPaths(["/home/p/work/notes.md"], []);
    if (again!.refused) await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(again!.refused, undefined, "the intake did not recover");
  assert.equal(store.count, 2);
  assert.equal(slow.slowCalls(), slowBefore, "the operation given up on went on calling the filesystem");
});

test("desktop attach: a drop whose draft list cannot be read fails in the preload before it reserves room, so a page cannot strand the host's intake places", async () => {
  const store = new AttachmentStore({ fs: untouchable, reservationMs: 60_000 });
  const seen: string[] = [];
  const bridge = loadPreload(
    {
      "attach:reserve": (count, bytes) => store.reserve(count, bytes),
      "attach:drop": (ticket, items, draft) => store.addReserved(ticket, items, draft),
    },
    (channel) => seen.push(channel),
  );
  const file = () => droppedFile("notes.md", () => Buffer.from("# notes\n"), () => undefined);
  const unreadable = [
    [{ toString: () => assert.fail("an id that throws when read") }],
    new Proxy([], { get: () => assert.fail("read") }),
    new Proxy(["att_0000000000000000"], { get: (t, k) => (k === "slice" ? () => { throw new Error("no"); } : Reflect.get(t, k)) }),
  ];
  // More bad drops than the host has intake places (MAX_PENDING_INTAKES).
  for (let i = 0; i < 2; i++) for (const draft of unreadable) await assert.rejects(bridge.attachDropped([file()], draft as never));
  assert.deepEqual(seen, [], "a bad draft reached the host");
  assert.equal(store.pendingCount, 0, "a place was reserved for a drop that could not be sent");
  assert.equal(store.reservedBytes, 0);
  // A real drop right after still has room.
  assert.deepEqual(codes(await bridge.attachDropped([file()], [])), ["ok"]);
});

// ---------------------------------------------------------------- Minor 4: the picker's close, told apart from the read after it

test("desktop composer: the file picker covers the window only until it closes: Stop, Send and an approval work while the picked files are still read, and no path crosses", async () => {
  const { Dialogs, pickFiles, sendPath } = await import("../apps/desktop/src/renderer/composer.ts");
  const { commandForKey } = await import("../apps/desktop/src/renderer/keys.ts");
  const key = (k: string) => ({ key: k, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, isComposing: false, repeat: false });
  const dialogs = new Dialogs();
  const page = () => ({ focus: { zone: "page" as const }, card: { kind: "approval" as const, approvalId: "ap1" }, busy: true, canOpenClient: false, dialog: dialogs.open });

  // The host's side, through the real preload: the dialog's answer is an id, the read is a second call.
  const store = new AttachmentStore({ platform: "linux", fs: oneFileFs() });
  const { createFilePicker } = await import("../apps/desktop/src/main/attach.ts");
  let closeDialog: (() => void) | undefined;
  let finishRead: (() => void) | undefined;
  let reading = false;
  const picker = createFilePicker(
    async () => {
      await new Promise<void>((r) => (closeDialog = r));
      return ["/home/p/Downloads/notes.md"];
    },
    async (paths, draft, gen) => {
      reading = true;
      await new Promise<void>((r) => (finishRead = r)); // a slow OneDrive file
      return store.addPaths(paths, draft, gen);
    },
    () => store.epoch,
  );
  const crossed: unknown[] = [];
  const bridge = loadPreload({
    "attach:pick": (...args) => (crossed.push(args), picker.open()),
    "attach:picked": (id, draft) => (crossed.push(id), picker.take(id, draft)),
  });

  let redraws = 0;
  const chips = pickFiles(bridge, dialogs, () => redraws++, () => []);
  await until("the dialog open", () => closeDialog !== undefined);
  assert.equal(dialogs.open, true);
  assert.equal(commandForKey(key("Escape"), page()), null, "a key acted behind the open dialog");
  closeDialog!();
  await until("the read to start", () => reading);
  // The dialog is gone; the read goes on. The window is the person's again.
  assert.equal(dialogs.open, false, "the window still acts as if the dialog were open");
  assert.ok(redraws >= 2, "the window was not redrawn when the dialog opened and closed");
  assert.deepEqual(commandForKey(key("Escape"), page()), { type: "stop" }, "Stop does not work while a picked file is read");
  assert.deepEqual(commandForKey(key("y"), page()), { type: "approve", approvalId: "ap1" });
  assert.equal(sendPath("send", { open: true, ready: true, busy: true, queueing: false, dialog: dialogs.open }), "queue");
  assert.equal(sendPath("steer", { open: true, ready: true, busy: true, queueing: false, dialog: dialogs.open }), "steer");
  finishRead!();
  assert.deepEqual(codes(await chips), ["ok"]);
  assert.ok(!JSON.stringify(crossed).includes("/home/p"), `a path crossed to the window: ${JSON.stringify(crossed)}`);

  // An id the host did not give, or one used already, reads nothing.
  assert.deepEqual(await picker.take("p_0000000000000000", []), []);
  assert.deepEqual(await picker.take(crossed[1], []), []);
  assert.equal(store.count, 1);
});

// ---------------------------------------------------------------- Minor 5: directory identity, and where the opened file is

/**
 * A small filesystem by table: `real` gives what realpath answers for a path (itself otherwise; a
 * function to change the answer over time), `ino` each path's file id (folders included), `files` the
 * content by real path. Records what was opened and how many bytes were read.
 */
function tableFs(spec: { files: Record<string, string>; real?: Record<string, string | (() => string)>; ino: Record<string, number | (() => number)> }) {
  const opened: string[] = [];
  let bytesRead = 0;
  const realOf = (p: string) => {
    const r = spec.real?.[p];
    return typeof r === "function" ? r() : (r ?? p);
  };
  const inoOf = (p: string) => {
    const i = spec.ino[p];
    if (i === undefined) throw Object.assign(new Error(`ENOENT ${p}`), { code: "ENOENT" });
    return typeof i === "function" ? i() : i;
  };
  const statOf = (p: string, opts?: { bigint?: boolean }) => {
    const big = opts?.bigint === true;
    const file = p in spec.files;
    const size = file ? Buffer.byteLength(spec.files[p]!) : 0;
    return { isFile: () => file, isDirectory: () => !file, isSymbolicLink: () => false, size: big ? BigInt(size) : size, dev: big ? 7n : 7, ino: big ? BigInt(inoOf(p)) : inoOf(p) };
  };
  const fs: IntakeFs = {
    lstat: (async (p: string) => statOf(realOf(p))) as never,
    stat: (async (p: string, opts?: { bigint?: boolean }) => statOf(p, opts)) as never,
    realpath: (async (p: string) => realOf(p)) as never,
    open: (async (p: string) => {
      opened.push(p);
      const content = Buffer.from(spec.files[p] ?? "");
      const id = inoOf(p);
      return {
        stat: async (opts?: { bigint?: boolean }) => ({ ...statOf(p, opts), ino: opts?.bigint ? BigInt(id) : id }),
        read: async (buffer: Buffer, offset: number, length: number, position: number) => {
          const n = Math.max(0, Math.min(length, content.length - position));
          content.copy(buffer, offset, position, position + n);
          bytesRead += n;
          return { bytesRead: n, buffer };
        },
        close: async () => undefined,
      };
    }) as never,
  };
  return { fs, opened, bytesRead: () => bytesRead };
}

test("desktop attach: Windows: a folder that differs only in case is told apart by its identity (case-sensitive NTFS folders), while drive-letter case, 8.3 names, junctions and OneDrive still pass", async () => {
  // A case-sensitive folder holds both `Docs` and `docs`: the picked file's real folder is the other one.
  const caseSibling = tableFs({
    files: { "C:\\work\\docs\\notes.md": "# other\n" },
    real: { "C:\\work\\Docs\\notes.md": "C:\\work\\docs\\notes.md" },
    ino: { "C:\\work\\docs\\notes.md": 30, "C:\\work\\docs": 11, "C:\\work\\Docs": 12 },
  });
  const [sibling] = await new AttachmentStore({ platform: "win32", fs: caseSibling.fs }).addPaths(["C:\\work\\Docs\\notes.md"], []);
  assert.equal(sibling!.refused?.code, "attachment_link_outside", "a case-only sibling folder was taken as the picked one");
  assert.deepEqual(caseSibling.opened, []);

  // Drive-letter and folder case as typed, the same folder: passes.
  const typed = tableFs({
    files: { "C:\\Work\\notes.md": "# notes\n" },
    real: { "c:\\work\\notes.md": "C:\\Work\\notes.md", "c:\\work": "c:\\work" },
    ino: { "C:\\Work\\notes.md": 31, "C:\\Work": 13, "c:\\work": 13 },
  });
  assert.deepEqual(codes(await new AttachmentStore({ platform: "win32", fs: typed.fs }).addPaths(["c:\\work\\notes.md"], [])), ["ok"]);

  // An 8.3 short name, a junctioned parent folder (local), and a OneDrive folder: pass.
  const others = tableFs({
    files: { "C:\\Program Files\\work\\region-report.md": "# report\n", "D:\\data\\work\\plan.md": "# plan\n", "C:\\Users\\p\\OneDrive\\Docs\\todo.md": "# todo\n" },
    real: {
      "C:\\PROGRA~1\\work\\REGION~1.MD": "C:\\Program Files\\work\\region-report.md",
      "C:\\PROGRA~1\\work": "C:\\Program Files\\work",
      "C:\\Users\\p\\work\\plan.md": "D:\\data\\work\\plan.md",
      "C:\\Users\\p\\work": "D:\\data\\work",
    },
    ino: {
      "C:\\Program Files\\work\\region-report.md": 32,
      "C:\\Program Files\\work": 14,
      "D:\\data\\work\\plan.md": 33,
      "D:\\data\\work": 15,
      "C:\\Users\\p\\OneDrive\\Docs\\todo.md": 34,
      "C:\\Users\\p\\OneDrive\\Docs": 16,
    },
  });
  assert.deepEqual(
    codes(await new AttachmentStore({ platform: "win32", fs: others.fs }).addPaths(["C:\\PROGRA~1\\work\\REGION~1.MD", "C:\\Users\\p\\work\\plan.md", "C:\\Users\\p\\OneDrive\\Docs\\todo.md"], [])),
    ["ok", "ok", "ok"],
  );
});

test("desktop attach: containment is checked again where the opened file is: a file moved out of its folder, or a folder swapped, after the check is refused before a byte is read", async () => {
  // Windows has no O_NOFOLLOW: between the check and the open the file is replaced by a reparse point
  // to a file outside. After the open, its real place is outside the picked folder.
  let openedYet = false;
  const moved = tableFs({
    files: { "C:\\picked\\notes.md": "# notes\n" },
    real: { "C:\\picked\\notes.md": () => (openedYet ? "C:\\private\\notes.md" : "C:\\picked\\notes.md") },
    ino: { "C:\\picked\\notes.md": 40, "C:\\private\\notes.md": 40, "C:\\picked": 20, "C:\\private": 21 },
  });
  const movedFs: IntakeFs = { ...moved.fs, open: (async (...a: unknown[]) => ((openedYet = true), (moved.fs.open as (...x: unknown[]) => Promise<unknown>)(...a))) as never };
  const [out] = await new AttachmentStore({ platform: "win32", fs: movedFs }).addPaths(["C:\\picked\\notes.md"], []);
  assert.equal(out!.refused?.code, "attachment_changed");
  assert.equal(moved.bytesRead(), 0, "the moved file was read");

  // POSIX: the folder itself is swapped for another one of the same name between the check and the open.
  let swapped = false;
  const folder = tableFs({
    files: { "/home/p/work/notes.md": "# notes\n" },
    ino: { "/home/p/work/notes.md": 41, "/home/p/work": () => (swapped ? 23 : 22) },
  });
  const folderFs: IntakeFs = { ...folder.fs, open: (async (...a: unknown[]) => ((swapped = true), (folder.fs.open as (...x: unknown[]) => Promise<unknown>)(...a))) as never };
  const [swap] = await new AttachmentStore({ platform: "linux", fs: folderFs }).addPaths(["/home/p/work/notes.md"], []);
  assert.equal(swap!.refused?.code, "attachment_changed");
  assert.equal(folder.bytesRead(), 0);

  // Nothing moved: read as usual.
  const still = tableFs({ files: { "/home/p/work/notes.md": "# notes\n" }, ino: { "/home/p/work/notes.md": 42, "/home/p/work": 24 } });
  assert.deepEqual(codes(await new AttachmentStore({ platform: "linux", fs: still.fs }).addPaths(["/home/p/work/notes.md"], [])), ["ok"]);
});

// ---------------------------------------------------------------- Minor 6: the evidence for retained bytes and the wiring

test("desktop attach: what a drop retains is counted whole while it is processed: distinct buffers through the bridge, the item being judged included, until it is held", async () => {
  const size = 1 * MiB;
  const atId: number[] = [];
  const atThumb: number[] = [];
  const store: AttachmentStore = new AttachmentStore({
    fs: untouchable,
    newId: (() => {
      let n = 0;
      // Called just before an accepted item is held: it is still the drop's, not yet the store's.
      return () => (atId.push(store.pendingBytes), `att_${(n++).toString(16).padStart(16, "0")}`);
    })(),
    // Called just after it is held.
    thumbnail: () => (atThumb.push(store.pendingBytes), undefined),
  });
  const bridge = loadPreload({
    "attach:reserve": (count, bytes) => store.reserve(count, bytes),
    "attach:drop": (ticket, items, draft) => store.addReserved(ticket, items, draft),
  });
  const reads: ArrayBuffer[] = [];
  const files = Array.from({ length: 4 }, (_, i) =>
    droppedFile(
      `p${i}.png`,
      () => {
        const b = Buffer.alloc(size);
        pngHeader(8, 8).copy(b);
        b[100] = i;
        return b;
      },
      () => undefined,
    ),
  );
  for (const f of files) {
    const slice = f.slice;
    f.slice = (start?: number, end?: number) => {
      const s = slice(start, end);
      return { arrayBuffer: async () => (reads.push(await s.arrayBuffer()), reads[reads.length - 1]!) };
    };
  }
  const chips = await bridge.attachDropped(files, []);
  assert.deepEqual(codes(chips), ["ok", "ok", "ok", "ok"]);
  assert.equal(new Set(reads).size, 4, "each file was read into its own buffer");
  assert.deepEqual(atId, [4 * size, 3 * size, 2 * size, 1 * size], "the item being judged is not counted as retained");
  assert.deepEqual(atThumb, [3 * size, 2 * size, 1 * size, 0], "an item already held is still counted as the drop's");
  assert.equal(store.pendingBytes, 0);
  assert.equal(store.bytes, 4 * size);
});

test("desktop composer: Send does nothing while no session is open or a dialog is on top: the draft keeps its text and chips", async () => {
  const { Draft, sendDraft } = await import("../apps/desktop/src/renderer/composer.ts");
  const submitted: Array<{ text: string; ids: string[] }> = [];
  let retried = 0;
  const outbox = { submit: (text: string, attachments: AttachmentView[]) => submitted.push({ text, ids: attachments.map((a) => a.id) }), retry: () => retried++ };
  const chip = { id: "att_0000000000000001", name: "notes.md", kind: "text" as const, size: 8 };
  const free = { open: true, ready: true, busy: false, queueing: false, dialog: false };
  for (const blocked of [{ ...free, dialog: true }, { ...free, open: false }]) {
    const draft = new Draft();
    draft.add([chip]);
    assert.equal(sendDraft(blocked, "hello", draft, outbox), "none", JSON.stringify(blocked));
    assert.deepEqual(draft.ids(), [chip.id], "the draft lost its chip");
    assert.equal(sendDraft(blocked, "", draft, outbox), "none", "a retry went out under a dialog");
  }
  assert.deepEqual(submitted, []);
  assert.equal(retried, 0);
  const draft = new Draft();
  draft.add([chip]);
  assert.equal(sendDraft(free, "hello", draft, outbox), "submitted");
  assert.deepEqual(submitted, [{ text: "hello", ids: [chip.id] }]);
  assert.deepEqual(draft.ids(), []);
  assert.equal(sendDraft(free, "", draft, outbox), "retried");
  assert.equal(retried, 1);
});

test("desktop composer: a dialog (the folder picker of Open client) redraws the window when it opens and when it closes", async () => {
  const { Dialogs } = await import("../apps/desktop/src/renderer/composer.ts");
  const dialogs = new Dialogs();
  const seen: boolean[] = [];
  let close: ((v: string) => void) | undefined;
  const opened = dialogs.around(() => new Promise<string>((r) => (close = r)), () => seen.push(dialogs.open));
  assert.deepEqual(seen, [true], "no redraw when the dialog opened: the window does not show it is covered");
  close!("ok");
  assert.equal(await opened, "ok");
  assert.deepEqual(seen, [true, false], "no redraw when the dialog closed");
  // A dialog that fails still lets the window go.
  await assert.rejects(dialogs.around(async () => assert.fail("no dialog"), () => seen.push(dialogs.open)));
  assert.equal(dialogs.open, false);
});

test("desktop host: shutting the session down forgets every attachment, and one being taken in holds nothing", async () => {
  const { closeSession } = await import("../apps/desktop/src/main/shutdown.ts");
  const store = new AttachmentStore({ fs: untouchable });
  await store.addDropped([{ name: "kept.md", bytes: new Uint8Array(Buffer.from("# kept\n")) }], []);
  let release: (() => void) | undefined;
  const slow = new AttachmentStore({ platform: "linux", fs: { ...oneFileFs(), lstat: (async () => (await new Promise<void>((r) => (release = r)), oneFileFs().lstat("/x"))) as never }, readTimeoutMs: 60_000 });
  const inFlight = slow.addPaths(["/home/p/notes.md"], []);
  await until("the intake under way", () => release !== undefined);
  const order: string[] = [];
  await closeSession({ stopStream: () => order.push("stream"), attachments: store, host: { close: async () => void order.push("host") } });
  await closeSession({ attachments: slow });
  release!();
  assert.equal(store.count, 0, "attachments are still held after shutdown");
  assert.equal(store.bytes, 0);
  assert.ok((await inFlight).every((c) => c.refused));
  assert.equal(slow.count, 0, "an intake under way at shutdown was held");
  assert.deepEqual(order, ["stream", "host"]);
});
