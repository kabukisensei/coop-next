import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import nodeFs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { AttachmentStore, type IntakeFs } from "../apps/desktop/src/main/attach.ts";
import type { AttachmentView } from "../apps/desktop/src/shared/bridge.ts";

// A3 fix round 1: the intake's hardening after review (names a path really has, image headers, many
// calls at once, the read itself, the places the app keeps to itself, dropped bytes, pasting).

type FakeStat = { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean; size: number | bigint; dev: number | bigint; ino: number | bigint };

/** A regular file's stat, as node gives it (numbers, or bigints when asked). */
function fileStat(size: number, dev: bigint = 1n, ino: bigint = 2n, opts?: { bigint?: boolean }): FakeStat {
  const big = opts?.bigint === true;
  return {
    isFile: () => true,
    isDirectory: () => false,
    isSymbolicLink: () => false,
    size: big ? BigInt(size) : size,
    dev: big ? dev : Number(dev),
    ino: big ? ino : Number(ino),
  };
}

const linkStat: FakeStat = { isFile: () => false, isDirectory: () => false, isSymbolicLink: () => true, size: 0, dev: 1, ino: 3 };

/** A file handle over `content`, recording what was read. */
function fakeHandle(content: Buffer, stat: (opts?: { bigint?: boolean }) => FakeStat, onRead: (n: number) => void = () => undefined) {
  return {
    stat: async (opts?: { bigint?: boolean }) => stat(opts),
    read: async (buffer: Buffer, offset: number, length: number, position: number) => {
      const n = Math.max(0, Math.min(length, content.length - position));
      content.copy(buffer, offset, position, position + n);
      onRead(n);
      return { bytesRead: n, buffer };
    },
    close: async () => undefined,
  };
}

/**
 * An injected filesystem: `files` maps a real path to its content, `links` maps a supplied path to the
 * real path `realpath` answers (a link's target, or a Windows 8.3 short name's long name), `symlinks`
 * the supplied paths `lstat` reports as links. Records every path opened.
 */
function fakeFs(spec: { files: Record<string, string>; real?: Record<string, string>; symlinks?: string[] }): { fs: IntakeFs; opened: string[] } {
  const opened: string[] = [];
  const realOf = (p: string) => spec.real?.[p] ?? p;
  const fs: IntakeFs = {
    lstat: (async (p: string) => (spec.symlinks?.includes(p) ? linkStat : fileStat(Buffer.byteLength(spec.files[realOf(p)] ?? "")))) as never,
    stat: (async (p: string, opts?: { bigint?: boolean }) => fileStat(Buffer.byteLength(spec.files[p] ?? ""), 1n, 2n, opts)) as never,
    realpath: (async (p: string) => realOf(p)) as never,
    open: (async (p: string) => {
      opened.push(p);
      const content = Buffer.from(spec.files[p] ?? "");
      return fakeHandle(content, (opts) => fileStat(content.length, 1n, 2n, opts));
    }) as never,
  };
  return { fs, opened };
}

const codes = (chips: AttachmentView[]) => chips.map((c) => c.refused?.code ?? "ok");

// ---------------------------------------------------------------- Major 3: the name a path really has

test("desktop attach: the name a path really has is judged too: a link notes.txt -> .env, and a Windows 8.3 short name of a secret file, are refused before they are read", async () => {
  // POSIX: a link in the same folder whose own name is harmless.
  const posix = fakeFs({
    files: { "/home/p/work/.env": "GREETING=hello\n", "/home/p/work/tool.exe": "MZ", "/home/p/work/real.md": "# real\n" },
    real: { "/home/p/work/notes.txt": "/home/p/work/.env", "/home/p/work/readme.txt": "/home/p/work/tool.exe", "/home/p/work/alias.md": "/home/p/work/real.md" },
    symlinks: ["/home/p/work/notes.txt", "/home/p/work/readme.txt", "/home/p/work/alias.md"],
  });
  const onPosix = await new AttachmentStore({ platform: "linux", fs: posix.fs }).addPaths(["/home/p/work/notes.txt", "/home/p/work/readme.txt", "/home/p/work/alias.md"], []);
  assert.deepEqual(codes(onPosix), ["attachment_secret_name", "attachment_type_unsupported", "ok"]);
  assert.deepEqual(posix.opened, ["/home/p/work/real.md"], "only the harmless link's target is read, by its real path");

  // Windows: an 8.3 short name hides the secret word; realpath answers the long name. Also a link.
  const win = fakeFs({
    files: { "C:\\work\\my_secret.txt": "x=1\n", "C:\\work\\id_rsa": "key", "C:\\work\\region-report.md": "# report\n" },
    real: { "C:\\work\\MY_SEC~1.TXT": "C:\\work\\my_secret.txt", "C:\\work\\key.txt": "C:\\work\\id_rsa", "C:\\work\\REGION~1.MD": "C:\\work\\region-report.md" },
    symlinks: ["C:\\work\\key.txt"],
  });
  const onWindows = await new AttachmentStore({ platform: "win32", fs: win.fs }).addPaths(["C:\\work\\MY_SEC~1.TXT", "C:\\work\\key.txt", "C:\\work\\REGION~1.MD"], []);
  assert.deepEqual(codes(onWindows), ["attachment_secret_name", "attachment_secret_name", "ok"]);
  assert.deepEqual(win.opened, ["C:\\work\\region-report.md"], "the canonical long path is the one read");
  assert.equal(onWindows[0]!.name, "MY_SEC~1.TXT", "the chip names what the person picked");
  // A different case only (Windows) is the same name: judged once, accepted.
  const cased = fakeFs({ files: { "C:\\work\\Notes.md": "# n\n" }, real: { "C:\\work\\notes.md": "C:\\work\\Notes.md" } });
  assert.deepEqual(codes(await new AttachmentStore({ platform: "win32", fs: cased.fs }).addPaths(["C:\\work\\notes.md"], [])), ["ok"]);
});

// ---------------------------------------------------------------- Major 4: image headers before any decode

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** A PNG's first bytes: magic and an IHDR declaring `width` x `height` (no pixel data: nothing to decode). */
function pngHeader(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write("IHDR", 4, "latin1");
  ihdr.writeUInt32BE(width, 8);
  ihdr.writeUInt32BE(height, 12);
  ihdr.set([8, 6, 0, 0, 0], 16);
  return Buffer.concat([PNG_MAGIC, ihdr]);
}

/** A JPEG's first bytes: SOI, an APP0 and a DHT segment, then a SOF marker declaring `width` x `height`. */
function jpegHeader(width: number, height: number, sof = 0xc0): Buffer {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]);
  const dht = Buffer.from([0xff, 0xc4, 0x00, 0x04, 0x00, 0x00]);
  const frame = Buffer.alloc(19);
  frame.set([0xff, sof, 0x00, 0x11, 0x08], 0);
  frame.writeUInt16BE(height, 5);
  frame.writeUInt16BE(width, 7);
  frame[9] = 3;
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, dht, Buffer.from([0xff]), frame]);
}

test("desktop attach: an image whose header declares a huge size is never handed to the decoder: no preview, no JPEG re-encode", async () => {
  const { imageHeaderSize, clipboardJpeg, clipboardImage, MAX_DECODE_EDGE, MAX_DECODE_PIXELS } = await import("../apps/desktop/src/main/attach.ts");
  assert.equal(MAX_DECODE_EDGE, 16384);
  assert.equal(MAX_DECODE_PIXELS, 33_554_432);
  assert.deepEqual(imageHeaderSize(pngHeader(50_000, 50_000)), { width: 50_000, height: 50_000 });
  assert.deepEqual(imageHeaderSize(jpegHeader(640, 480)), { width: 640, height: 480 }, "APP0 and DHT segments are skipped; SOF0 read");
  assert.deepEqual(imageHeaderSize(jpegHeader(60_000, 60_000, 0xc2)), { width: 60_000, height: 60_000 }, "progressive (SOF2)");
  assert.deepEqual(imageHeaderSize(jpegHeader(100, 100, 0xcf)), { width: 100, height: 100 }, "SOF15");
  assert.equal(imageHeaderSize(Buffer.from("GIF89a\x10\x00\x10\x00", "latin1")), undefined, "GIF: never decoded here");
  assert.equal(imageHeaderSize(Buffer.from("RIFF\0\0\0\0WEBPVP8 ", "latin1")), undefined, "WebP: never decoded here");
  assert.equal(imageHeaderSize(PNG_MAGIC), undefined, "a cut header");

  // The store asks for a preview only for a header within the caps.
  const asked: number[] = [];
  const store = new AttachmentStore({ thumbnail: (b) => (asked.push(b.length), "data:image/png;base64,AAAA") });
  const cases: Array<[string, Buffer, boolean]> = [
    ["bomb.png", pngHeader(50_000, 50_000), false],
    ["wide.png", pngHeader(MAX_DECODE_EDGE + 1, 1), false],
    ["area.png", pngHeader(8192, 8192), false],
    ["edge.png", pngHeader(MAX_DECODE_EDGE, MAX_DECODE_PIXELS / MAX_DECODE_EDGE), true],
    ["bomb.jpg", jpegHeader(60_000, 60_000, 0xc2), false],
    ["photo.jpg", jpegHeader(640, 480), true],
    ["anim.gif", Buffer.from("GIF89a\x10\x00\x10\x00", "latin1"), false],
  ];
  for (const [name, bytes, previewed] of cases) {
    asked.length = 0;
    const [chip] = await store.addImage({ name, size: bytes.length, bytes }, []);
    assert.equal(chip!.refused, undefined, `${name} is still attached`);
    assert.equal(asked.length, previewed ? 1 : 0, `${name}: decoder asked ${asked.length} times`);
    assert.equal(chip!.thumbnail !== undefined, previewed, name);
  }

  // A pasted PNG is re-encoded only if it is a PNG (magic) and its header is within the caps.
  const decoded: number[] = [];
  const decoder = (b: Buffer) => (decoded.push(b.length), { isEmpty: () => false, toJPEG: () => Buffer.alloc(10) });
  assert.equal(clipboardJpeg(decoder, pngHeader(50_000, 50_000)), undefined);
  assert.equal(clipboardJpeg(decoder, jpegHeader(100, 100)), undefined, "not PNG bytes");
  assert.deepEqual(decoded, [], "nothing reached the decoder");
  assert.equal(clipboardJpeg(decoder, pngHeader(3840, 2160))?.length, 10);
  assert.deepEqual(decoded.length, 1);

  // The clipboard reads a PNG up to the read cap (it may be re-encoded smaller); any other image only up
  // to the daemon's image limit, since nothing makes it smaller.
  let read = 0;
  const item = (type: string, size: number) => ({ types: [type], getType: async () => ({ size, arrayBuffer: async () => (read++, new ArrayBuffer(size)) }) });
  const jpeg = await clipboardImage([item("image/jpeg", 5 * 1024 * 1024 + 1)], () => assert.fail("no re-encode"));
  assert.equal(read, 0, "a JPEG over 5 MB is not read");
  assert.equal(jpeg?.bytes, undefined);
});

// ---------------------------------------------------------------- Major 5: many attaches at once

test("desktop attach: 20 attaches at once hold no more than the caps, read one file at a time, and hold nothing they refused", async () => {
  const image = Buffer.concat([pngHeader(4, 3), Buffer.alloc(1000)]);
  const accepted = (chips: AttachmentView[]) => chips.filter((c) => !c.refused);
  const heldIds = (store: AttachmentStore, chips: AttachmentView[]) =>
    chips.filter((c) => {
      try {
        store.resolve([c.id]);
        return true;
      } catch {
        return false;
      }
    });

  // By count: 20 pastes at once, 3 may be held.
  const byCount = new AttachmentStore({ maxHeld: 3 });
  const counted = (await Promise.all(Array.from({ length: 20 }, (_, i) => byCount.addImage({ name: `shot-${i}.png`, size: image.length, bytes: image }, [])))).flat();
  assert.equal(accepted(counted).length, 3);
  assert.equal(byCount.count, 3);
  assert.deepEqual(heldIds(byCount, counted).map((c) => c.id), accepted(counted).map((c) => c.id), "a refused one is not held");
  assert.ok(counted.filter((c) => c.refused).every((c) => c.refused!.code === "attachment_too_many"));

  // By bytes: 20 at once, 2 fit.
  const byBytes = new AttachmentStore({ maxHeldBytes: 2 * image.length + 10 });
  const sized = (await Promise.all(Array.from({ length: 20 }, (_, i) => byBytes.addImage({ name: `shot-${i}.png`, size: image.length, bytes: image }, [])))).flat();
  assert.equal(accepted(sized).length, 2);
  assert.ok(byBytes.bytes <= 2 * image.length + 10);

  // By path: 20 drops of one file each; the files are read one at a time, never 20 at once.
  let open = 0;
  let most = 0;
  const files: Record<string, string> = {};
  for (let i = 0; i < 20; i++) files[`/home/p/in/n${i}.md`] = `note ${i}\n`;
  const base = fakeFs({ files });
  const counting: IntakeFs = {
    ...base.fs,
    open: (async (p: string, ...rest: unknown[]) => {
      open++;
      most = Math.max(most, open);
      const handle = await (base.fs.open as (...a: unknown[]) => Promise<{ close(): Promise<void> }>)(p, ...rest);
      await new Promise((r) => setTimeout(r, 2));
      const close = handle.close.bind(handle);
      return { ...handle, close: async () => (open--, close()) };
    }) as never,
  };
  const byPath = new AttachmentStore({ platform: "linux", fs: counting, maxHeld: 3 });
  const dropped = (await Promise.all(Object.keys(files).map((p) => byPath.addPaths([p], [])))).flat();
  assert.equal(accepted(dropped).length, 3);
  assert.equal(byPath.count, 3);
  assert.equal(most, 1, `${most} files were open at once`);
  assert.equal(open, 0, "every file opened was closed");
});

// ---------------------------------------------------------------- Minor 6: the read itself

test("desktop attach: a FIFO swapped in after the check does not block the read, and is refused", { skip: process.platform === "win32" ? "FIFOs need POSIX" : false }, async () => {
  const dir = await nodeFs.mkdtemp(path.join(os.tmpdir(), "coop-attach-fifo-"));
  const pipe = path.join(dir, "notes.md");
  execFileSync("mkfifo", [pipe]);
  // The checks saw a regular file; by the time it is opened it is a FIFO with no writer.
  const swapped: IntakeFs = { lstat: nodeFs.lstat, realpath: nodeFs.realpath, stat: (async (_p: string, opts?: { bigint?: boolean }) => fileStat(10, 1n, 2n, opts)) as never, open: nodeFs.open };
  let timer: NodeJS.Timeout | undefined;
  try {
    const outcome = await Promise.race([
      new AttachmentStore({ platform: "linux", fs: swapped }).addPaths([pipe], []),
      new Promise<"blocked">((resolve) => (timer = setTimeout(() => resolve("blocked"), 3000))),
    ]);
    assert.notEqual(outcome, "blocked", "opening the FIFO blocked");
    assert.equal((outcome as AttachmentView[])[0]!.refused?.code, "attachment_changed");
  } finally {
    clearTimeout(timer);
    // Lets a blocked open (without the fix) go, so the test process can end.
    await nodeFs.open(pipe, fsConstants.O_WRONLY | fsConstants.O_NONBLOCK).then((h) => h.close(), () => undefined);
    await nodeFs.rm(dir, { recursive: true, force: true });
  }
});

test("desktop attach: a link swapped in after the check is not followed, even to a file with the judged identity", { skip: process.platform === "win32" ? "symlinks need POSIX" : false }, async () => {
  const dir = await nodeFs.mkdtemp(path.join(os.tmpdir(), "coop-attach-swap-"));
  try {
    const target = path.join(dir, "private.md");
    const picked = path.join(dir, "notes.md");
    await nodeFs.writeFile(target, "# not for the model\n");
    await nodeFs.symlink(target, picked);
    // lstat/realpath/stat ran before the swap: a plain file, with (as an attacker could arrange) the target's identity.
    const real = await nodeFs.stat(target, { bigint: true });
    const plain = (opts?: { bigint?: boolean }) => fileStat(Number(real.size), real.dev, real.ino, opts);
    const swapped: IntakeFs = {
      lstat: (async () => plain()) as never,
      realpath: (async (p: string) => p) as never,
      stat: (async (_p: string, opts?: { bigint?: boolean }) => plain(opts)) as never,
      open: nodeFs.open,
    };
    const [chip] = await new AttachmentStore({ platform: "linux", fs: swapped }).addPaths([picked], []);
    assert.equal(chip!.refused?.code, "attachment_changed");
  } finally {
    await nodeFs.rm(dir, { recursive: true, force: true });
  }
});

test("desktop attach: file identity is compared as 64-bit numbers (Windows file ids beyond 2^53)", async () => {
  const judged = 2n ** 60n + 1n;
  const other = 2n ** 60n + 2n;
  assert.equal(Number(judged), Number(other), "as plain numbers the two ids are the same");
  const content = Buffer.from("# notes\n");
  const swapped: IntakeFs = {
    lstat: (async () => fileStat(content.length, 7n, judged)) as never,
    realpath: (async (p: string) => p) as never,
    stat: (async (_p: string, opts?: { bigint?: boolean }) => fileStat(content.length, 7n, judged, opts)) as never,
    open: (async () => fakeHandle(content, (opts) => fileStat(content.length, 7n, other, opts))) as never,
  };
  const [chip] = await new AttachmentStore({ platform: "win32", fs: swapped }).addPaths(["C:\\work\\notes.md"], []);
  assert.equal(chip!.refused?.code, "attachment_changed");
});

test("desktop attach: a file that grows or shrinks between its open and its read is refused, never cut short; one over its limit at the open is not read at all", async () => {
  const at = (content: Buffer, size: number) => {
    let read = 0;
    const fs: IntakeFs = {
      lstat: (async () => fileStat(size)) as never,
      realpath: (async (p: string) => p) as never,
      stat: (async (_p: string, opts?: { bigint?: boolean }) => fileStat(size, 1n, 2n, opts)) as never,
      open: (async () => fakeHandle(content, (opts) => fileStat(size, 1n, 2n, opts), (n) => (read += n))) as never,
    };
    return { fs, read: () => read };
  };
  const grew = at(Buffer.from("a".repeat(500)), 10);
  const [grown] = await new AttachmentStore({ platform: "linux", fs: grew.fs }).addPaths(["/home/p/notes.md"], []);
  assert.equal(grown!.refused?.code, "attachment_changed", "an 11-byte prefix of a 500-byte file was attached");
  const shrank = at(Buffer.from("abc"), 10);
  const [shrunk] = await new AttachmentStore({ platform: "linux", fs: shrank.fs }).addPaths(["/home/p/notes.md"], []);
  assert.equal(shrunk!.refused?.code, "attachment_changed");
  // The size check passed (the stat said 10), but the open handle says 300 KB: refused without a read.
  const big = at(Buffer.alloc(300 * 1024, 0x61), 300 * 1024);
  const bigFs: IntakeFs = { ...big.fs, stat: (async (_p: string, opts?: { bigint?: boolean }) => fileStat(10, 1n, 2n, opts)) as never };
  const [tooBig] = await new AttachmentStore({ platform: "linux", fs: bigFs }).addPaths(["/home/p/notes.md"], []);
  assert.equal(tooBig!.refused?.code, "attachment_too_large");
  assert.equal(big.read(), 0, "nothing was read of a file over its limit");
  const exact = at(Buffer.from("# exact\n"), 8);
  assert.equal((await new AttachmentStore({ platform: "linux", fs: exact.fs }).addPaths(["/home/p/notes.md"], []))[0]!.refused, undefined);
});

// ---------------------------------------------------------------- Minor 7: a read that never ends

test("desktop attach: a read that stalls (a cloud file not on this computer) is given up after a time; the intake goes on, and waits for no second stalled read", async () => {
  const content = Buffer.from("# notes\n");
  let release: (() => void) | undefined;
  const download = new Promise<void>((r) => (release = r));
  let opened = 0;
  const stalling: IntakeFs = {
    lstat: (async () => fileStat(content.length)) as never,
    realpath: (async (p: string) => p) as never,
    stat: (async (_p: string, opts?: { bigint?: boolean }) => fileStat(content.length, 1n, 2n, opts)) as never,
    open: (async (p: string) => {
      opened++;
      const handle = fakeHandle(content, (opts) => fileStat(content.length, 1n, 2n, opts));
      if (!p.includes("cloud")) return handle;
      // The read waits for a download that does not come (until the test lets it go).
      return { ...handle, read: async (...args: Parameters<typeof handle.read>) => (await download, handle.read(...args)) };
    }) as never,
  };
  const store = new AttachmentStore({ platform: "linux", fs: stalling, readTimeoutMs: 50 });
  const started = Date.now();
  const [stalled] = await store.addPaths(["/home/p/OneDrive/cloud.md"], []);
  assert.equal(stalled!.refused?.code, "attachment_unreadable");
  assert.match(stalled!.refused!.message, /took too long/);
  assert.ok(Date.now() - started < 5000);
  // While that read is still stuck, a second file is not read (each stuck read holds one of the
  // process's few file threads): refused at once, without opening it.
  const before = opened;
  const [second] = await store.addPaths(["/home/p/OneDrive/cloud-2.md"], []);
  assert.equal(second!.refused?.code, "attachment_unreadable");
  assert.equal(opened, before, "a second file was opened while one read is stuck");
  // Once the stuck read ends, files are read again.
  release!();
  let local: AttachmentView | undefined;
  for (let i = 0; i < 100 && (local === undefined || local.refused); i++) {
    [local] = await store.addPaths(["/home/p/notes.md"], []);
    if (local!.refused) await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(local!.refused, undefined, "the intake did not recover");
  assert.equal(store.count, 1, "the stalled file is not held when its read ends late");
});

// ---------------------------------------------------------------- Major 1: places the app keeps, lists, dropped bytes

/** An fs that fails the test if the intake touches the filesystem at all. */
const untouchable: IntakeFs = {
  lstat: (() => assert.fail("lstat called")) as never,
  stat: (() => assert.fail("stat called")) as never,
  realpath: (() => assert.fail("realpath called")) as never,
  open: (() => assert.fail("open called")) as never,
};

test("desktop attach: a file in a place the app keeps to itself (its profile, the client store, the machine folder) is refused with one plain reason, before it is read", { skip: process.platform === "win32" ? "symlinks need POSIX" : false }, async () => {
  const base = await nodeFs.realpath(await nodeFs.mkdtemp(path.join(os.tmpdir(), "coop-attach-denied-")));
  try {
    const dirs = { userData: path.join(base, "profile"), clients: path.join(base, "clients"), machine: path.join(base, "machine"), downloads: path.join(base, "Downloads") };
    for (const d of Object.values(dirs)) await nodeFs.mkdir(d, { recursive: true });
    await nodeFs.mkdir(path.join(dirs.clients, "acme-b", "backups"), { recursive: true });
    const files = {
      recent: path.join(dirs.userData, "recent-clients.json"),
      other: path.join(dirs.clients, "acme-b", "backups", "orders.sql"),
      machine: path.join(dirs.machine, "policy.md"),
      dotted: path.join(dirs.userData, "..notes.md"),
      mine: path.join(dirs.downloads, "notes.md"),
      sibling: path.join(base, "profile-other", "notes.md"),
    };
    await nodeFs.mkdir(path.dirname(files.sibling), { recursive: true });
    for (const f of Object.values(files)) await nodeFs.writeFile(f, "# notes\n");
    // The profile is named through a link (as macOS's /var is a link to /private/var).
    const viaLink = path.join(base, "profile-link");
    await nodeFs.symlink(dirs.userData, viaLink);
    const opened: string[] = [];
    const recording: IntakeFs = { lstat: nodeFs.lstat, stat: nodeFs.stat, realpath: nodeFs.realpath, open: (async (p: string, f: number) => (opened.push(p), nodeFs.open(p, f))) as never };
    const store = new AttachmentStore({ platform: "linux", fs: recording, deniedDirs: () => [viaLink, dirs.clients, dirs.machine] });
    const chips = await store.addPaths([files.recent, files.other, files.machine, files.dotted, files.mine, files.sibling], []);
    assert.deepEqual(codes(chips), ["attachment_unavailable", "attachment_unavailable", "attachment_unavailable", "attachment_unavailable", "ok", "ok"]);
    for (const chip of chips.slice(0, 4)) {
      assert.equal(chip.refused!.message, "This file cannot be attached.", "one reason for every such place: nothing about what is there");
      assert.equal(chip.size, undefined);
    }
    assert.deepEqual(opened.sort(), [files.mine, files.sibling].sort(), "only the files outside those places were read");
  } finally {
    await nodeFs.rm(base, { recursive: true, force: true });
  }
});

test("desktop attach: Windows: the places the app keeps are compared without case, as paths (a folder with the same start is not inside)", async () => {
  const content = Buffer.from("# n\n");
  const fs: IntakeFs = {
    lstat: (async () => fileStat(content.length)) as never,
    realpath: (async (p: string) => p) as never,
    stat: (async (_p: string, opts?: { bigint?: boolean }) => fileStat(content.length, 1n, 2n, opts)) as never,
    open: (async () => fakeHandle(content, (opts) => fileStat(content.length, 1n, 2n, opts))) as never,
  };
  const store = new AttachmentStore({ platform: "win32", fs, deniedDirs: () => ["C:\\Users\\Pat\\AppData\\Roaming\\coop-next", "C:\\Users\\Pat\\.coop\\clients"] });
  const chips = await store.addPaths(
    [
      "c:\\users\\PAT\\appdata\\roaming\\COOP-NEXT\\sign-in.md",
      "C:\\Users\\Pat\\.COOP\\Clients\\acme-b\\notes.md",
      "C:\\Users\\Pat\\AppData\\Roaming\\coop-next-other\\notes.md",
      "C:\\Users\\Pat\\.coop\\clients-archive\\notes.md",
    ],
    [],
  );
  assert.deepEqual(codes(chips), ["attachment_unavailable", "attachment_unavailable", "ok", "ok"]);
});

test("desktop attach: a list of more than 64 paths or dropped files is refused as a whole", async () => {
  const { IpcRefusal } = await import("../apps/desktop/src/main/ipc.ts");
  const store = new AttachmentStore({ platform: "linux", fs: untouchable });
  await assert.rejects(store.addPaths(Array.from({ length: 65 }, (_, i) => `/nowhere/f${i}.exe`), []), (e: unknown) => e instanceof IpcRefusal);
  assert.equal((await store.addPaths(Array.from({ length: 64 }, (_, i) => `/nowhere/f${i}.exe`), [])).length, 64);
  await assert.rejects(store.addDropped(Array.from({ length: 65 }, () => ({ name: "a.md", problem: "not_local" })), []), (e: unknown) => e instanceof IpcRefusal);
});

test("desktop attach: a drop crosses as the bytes Chromium read for the page, never as a path: judged by the same rules, without a filesystem call", async () => {
  const { IpcRefusal } = await import("../apps/desktop/src/main/ipc.ts");
  const secret = `FAKE${"0".repeat(36)}`;
  const bytes = (s: string | Buffer) => new Uint8Array(Buffer.from(s));
  const store = new AttachmentStore({ platform: "linux", fs: untouchable, thumbnail: () => "data:image/png;base64,AAAA" });
  const chips = await store.addDropped(
    [
      { name: "notes.md", bytes: bytes("# notes\n") },
      { name: "chart.png", bytes: bytes(pngHeader(4, 3)) },
      { name: ".env", bytes: bytes("GREETING=hello\n") },
      { name: "settings.txt", bytes: bytes(`REGION=dev\n${["AWS", "SECRET", "ACCESS", "KEY"].join("_")}=${secret}\n`) },
      { name: "made-up.txt", problem: "not_local" },
      { name: "a-folder", problem: "unreadable" },
      { name: "big.png", bytes: new Uint8Array(5 * 1024 * 1024 + 1) },
      { name: "fake.png", bytes: bytes("not a png") },
    ],
    [],
  );
  assert.deepEqual(codes(chips), [
    "ok",
    "ok",
    "attachment_secret_name",
    "attachment_secret_content",
    "attachment_not_local",
    "attachment_unavailable",
    "attachment_too_large",
    "attachment_type_mismatch",
  ]);
  assert.equal(chips[1]!.thumbnail, "data:image/png;base64,AAAA");
  assert.equal(chips[5]!.refused!.message, "This file cannot be attached.");
  for (const chip of chips.filter((c) => c.refused)) assert.equal(chip.size, undefined, `${chip.name}: a refused chip says no size`);
  assert.ok(!JSON.stringify(chips).includes(secret));
  assert.equal(store.count, 2);
  assert.deepEqual(store.resolve([chips[0]!.id]), [{ name: "notes.md", mediaType: "text/plain", data: Buffer.from("# notes\n").toString("base64") }]);

  // More than one message takes: refused one by one, not looked at.
  const many = await store.addDropped(Array.from({ length: 12 }, (_, i) => ({ name: `n${i}.exe` })), []);
  assert.deepEqual(codes(many).slice(10), ["attachment_too_many", "attachment_too_many"]);

  // Anything but what the preload sends is refused as a whole: no path, no other field, bytes as bytes.
  for (const bad of [
    "notes.md",
    [{ name: "notes.md", path: "/etc/hosts" }],
    [{ name: "notes.md", bytes: "IyBub3Rlcwo=" }],
    [{ name: 7, bytes: bytes("x") }],
    [{ name: "notes.md", problem: "maybe" }],
    [{ name: "x".repeat(2000), problem: "not_local" }],
  ]) {
    await assert.rejects(store.addDropped(bad, []), (e: unknown) => e instanceof IpcRefusal, JSON.stringify(bad).slice(0, 60));
  }
});

// ---------------------------------------------------------------- Minor 9: what one message may name

test("desktop IPC: a turn or steer names at most 10 attachment ids (what one message may carry), so the host never inlines more", async () => {
  const { IpcRefusal, validateDaemonRequest } = await import("../apps/desktop/src/main/ipc.ts");
  const SID = "s_0000aaaa-bbbb-cccc-dddd-eeeeffff0000";
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `att_${String(i).padStart(16, "0")}`);
  const req = (n: number) => ({ method: "POST", path: `/v1/sessions/${SID}/turns`, body: { requestId: "r1", text: "hi", attachments: ids(n) } });
  assert.deepEqual(validateDaemonRequest(req(10), SID).body?.attachments, ids(10));
  assert.throws(() => validateDaemonRequest(req(11), SID), (e: unknown) => e instanceof IpcRefusal);
});

// ---------------------------------------------------------------- Fix round 2, Major 1: JPEG/PNG header parser

test("desktop attach: JPEG FF 00 bypass and disallowed markers return undefined; valid pre-SOS markers, fill bytes and strict SOF/PNG bounds hold", async () => {
  const { decodable, imageHeaderSize } = await import("../apps/desktop/src/main/attach.ts");
  const sof = (marker: number, width: number, height: number, declaredLength = 11): Buffer => {
    const b = Buffer.alloc(13);
    b.set([0xff, marker, (declaredLength >> 8) & 0xff, declaredLength & 0xff, 0x08], 0);
    b.writeUInt16BE(height, 5);
    b.writeUInt16BE(width, 7);
    b.set([0x01, 0x01, 0x11, 0x00], 9);
    return b;
  };
  const seg = (marker: number, payloadLen = 2): Buffer => {
    const len = payloadLen + 2;
    const b = Buffer.alloc(len + 2);
    b.set([0xff, marker, (len >> 8) & 0xff, len & 0xff], 0);
    return b;
  };

  // Exact neon2.md attack payload: FF D8 FF 00 <len> <real-looking 65535x65535 JPEG> <fake 10x10 SOF0>.
  const innerBomb = Buffer.concat([
    seg(0xdb, 4),
    seg(0xc4, 4),
    sof(0xc0, 65535, 65535),
    Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x00, 0xff, 0xd9]),
  ]);
  const ff00Len = innerBomb.length + 2;
  const bombPayload = Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0x00, (ff00Len >> 8) & 0xff, ff00Len & 0xff]),
    innerBomb,
    sof(0xc0, 10, 10),
  ]);
  assert.equal(imageHeaderSize(bombPayload), undefined, "FF 00 must not skip over a real 65535x65535 SOF to a fake 10x10 SOF");
  assert.equal(decodable(bombPayload), false);

  // Dropped via attach:drop: passes daemon FF D8 FF magic, but never handed to nativeImage thumbnailer.
  let decodedCount = 0;
  const store = new AttachmentStore({ fs: untouchable, thumbnail: () => (decodedCount++, "data:image/png;base64,AAAA") });
  const [chip] = await store.addDropped([{ name: "bomb.jpg", bytes: new Uint8Array(bombPayload) }], []);
  assert.equal(chip!.refused, undefined, "valid JPEG magic is still accepted as an attachment");
  assert.equal(decodedCount, 0, "parser-differential JPEG must never reach nativeImage");
  assert.equal(chip!.thumbnail, undefined);

  // Disallowed markers before SOF: 00, 01, 02-BF, C8, D0-D8, F0, and trailing FF-only bytes.
  for (const bad of [0x00, 0x01, 0x02, 0x55, 0xbf, 0xc8, 0xd0, 0xd7, 0xd8, 0xf0]) {
    const withBad = Buffer.concat([Buffer.from([0xff, 0xd8]), seg(bad, 2), sof(0xc0, 10, 10)]);
    assert.equal(imageHeaderSize(withBad), undefined, `marker 0x${bad.toString(16)} must be rejected`);
  }
  assert.equal(imageHeaderSize(Buffer.from([0xff, 0xd8, 0xff, 0xff, 0xff, 0xff])), undefined, "trailing FF fill bytes with no marker");

  // Valid pre-SOS markers (DQT, DRI, APP0, APP15, COM, DHT, DAC) + stray 0xFF fill bytes + progressive/arithmetic SOFs still parse.
  for (const marker of [0xc0, 0xc2, 0xc9, 0xca, 0xcf]) {
    const valid = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      Buffer.from([0xff, 0xff]), // legal fill bytes right after SOI (still starts with FF D8 FF)
      seg(0xe0, 4),
      seg(0xdb, 4),
      seg(0xdd, 2),
      seg(0xef, 2),
      seg(0xfe, 4),
      seg(0xc4, 2),
      seg(0xcc, 2),
      Buffer.from([0xff, 0xff, 0xff]), // legal fill bytes before SOF
      sof(marker, 320, 240),
    ]);
    assert.deepEqual(imageHeaderSize(valid), { width: 320, height: 240 }, `SOF 0x${marker.toString(16)} with fill bytes`);
  }

  // SOF with length < 8, or SOF segment truncated past end of buffer.
  assert.equal(imageHeaderSize(Buffer.concat([Buffer.from([0xff, 0xd8]), sof(0xc0, 10, 10, 7)])), undefined, "SOF length < 8");
  assert.equal(imageHeaderSize(Buffer.concat([Buffer.from([0xff, 0xd8]), sof(0xc0, 10, 10, 20)])), undefined, "SOF extends past end of buffer");
  assert.equal(imageHeaderSize(Buffer.concat([Buffer.from([0xff, 0xd8]), sof(0xc0, 10, 10)]).subarray(0, 12)), undefined, "truncated SOF segment");

  // PNG defense-in-depth: require >= 33 bytes and IHDR chunk length === 13.
  const fullPng = pngHeader(64, 48);
  assert.equal(fullPng.length, 33);
  assert.deepEqual(imageHeaderSize(fullPng), { width: 64, height: 48 });
  assert.equal(imageHeaderSize(fullPng.subarray(0, 24)), undefined, "24-byte truncated PNG rejected");
  assert.equal(imageHeaderSize(fullPng.subarray(0, 32)), undefined, "32-byte truncated PNG rejected");
  const badIhdrLen = Buffer.from(fullPng);
  badIhdrLen.writeUInt32BE(12, 8);
  assert.equal(imageHeaderSize(badIhdrLen), undefined, "PNG IHDR length != 13 rejected");
});

// ---------------------------------------------------------------- Fix round 2, Major 2: bounded drop bytes & pending queue

test("desktop attach: droppedItem rejects bytes at index >= 10, concurrent pending drops cap at 4 with busy IpcRefusal, and retained bytes drop as each item finishes", async () => {
  const { IpcRefusal } = await import("../apps/desktop/src/main/ipc.ts");
  const { MAX_FILES_PER_CALL, MAX_PENDING_INTAKES } = await import("../apps/desktop/src/main/attach.ts");
  assert.equal(MAX_FILES_PER_CALL, 10);
  assert.equal(MAX_PENDING_INTAKES, 4);

  // Scenario 1 (neon2.md): 64 items with 5 MB each -> refused as a whole with IpcRefusal; no bytes retained.
  const fiveMb = new Uint8Array(5 * 1024 * 1024 + 1);
  const store1 = new AttachmentStore({ fs: untouchable });
  const sixtyFour = Array.from({ length: 64 }, () => ({ name: "a.png", bytes: fiveMb }));
  await assert.rejects(store1.addDropped(sixtyFour, []), (e: unknown) => e instanceof IpcRefusal);
  assert.equal(store1.pendingBytes, 0);
  assert.equal(store1.pendingCount, 0);

  // Even a single byte on index 10 (the 11th item) is refused with IpcRefusal.
  const eleven = [
    ...Array.from({ length: 10 }, (_, i) => ({ name: `ok-${i}.md`, bytes: new Uint8Array(Buffer.from("# ok\n")) })),
    { name: "extra.md", bytes: new Uint8Array([0x23]) },
  ];
  await assert.rejects(store1.addDropped(eleven, []), (e: unknown) => e instanceof IpcRefusal);
  assert.equal(store1.pendingBytes, 0);

  // Scenario 2 (neon2.md): 10 concurrent calls of 10 x 5 MB -> at most 4 queued, 6 refused with busy IpcRefusal, retained bytes bounded.
  const store2 = new AttachmentStore({ fs: untouchable });
  const tenOfFiveMb = () => Array.from({ length: 10 }, (_, i) => ({ name: `img-${i}.png`, bytes: fiveMb }));
  let peakPending = 0;
  let peakBytes = 0;
  const calls = Array.from({ length: 10 }, () => {
    const p = store2.addDropped(tenOfFiveMb(), []);
    peakPending = Math.max(peakPending, store2.pendingCount);
    peakBytes = Math.max(peakBytes, store2.pendingBytes);
    return p;
  });
  const settled = await Promise.allSettled(calls);
  const fulfilled = settled.filter((r) => r.status === "fulfilled");
  const rejected = settled.filter((r): r is PromiseRejectedResult => r.status === "rejected");
  assert.equal(fulfilled.length, MAX_PENDING_INTAKES, "at most 4 concurrent drops may enter the queue");
  assert.equal(rejected.length, 6, "excess concurrent drops must be refused immediately");
  assert.ok(rejected.every((r) => r.reason instanceof IpcRefusal), "busy refusal must be IpcRefusal");
  assert.ok(peakPending <= MAX_PENDING_INTAKES, `peakPending ${peakPending} exceeded ${MAX_PENDING_INTAKES}`);
  const maxAllowedBytes = MAX_PENDING_INTAKES * MAX_FILES_PER_CALL * fiveMb.byteLength;
  assert.ok(peakBytes > 0 && peakBytes <= maxAllowedBytes, `peakBytes ${peakBytes} out of (0, ${maxAllowedBytes}]`);
  assert.equal(store2.pendingCount, 0);
  assert.equal(store2.pendingBytes, 0);

  // Mid-batch release: as the loop advances across items, each item's buffer reference is dropped so retained bytes strictly decrease.
  const img = Buffer.concat([pngHeader(8, 8), Buffer.alloc(4096)]);
  const observed: number[] = [];
  const store3 = new AttachmentStore({
    fs: untouchable,
    thumbnail: () => {
      observed.push(store3.pendingBytes);
      return "data:image/png;base64,AAAA";
    },
  });
  const batch = Array.from({ length: 4 }, (_, i) => ({ name: `p${i}.png`, bytes: new Uint8Array(img) }));
  const chips = await store3.addDropped(batch, []);
  assert.equal(chips.filter((c) => !c.refused).length, 4);
  assert.deepEqual(
    observed,
    [3 * img.length, 2 * img.length, 1 * img.length, 0],
    "each item's buffer reference must be released from the batch as the loop advances",
  );
  assert.equal(store3.pendingBytes, 0);
});

// ---------------------------------------------------------------- Fix round 2, Minor 4: clear() generation & scoped dialog picker

test("desktop attach: clear() while an intake is in flight or queued aborts before holding any orphaned attachment", async () => {
  const content = Buffer.from("# notes\n");
  let releaseRead: (() => void) | undefined;
  let readStarted: (() => void) | undefined;
  const reading = new Promise<void>((r) => (readStarted = r));
  const resume = new Promise<void>((r) => (releaseRead = r));
  const slowFs: IntakeFs = {
    lstat: (async () => fileStat(content.length)) as never,
    realpath: (async (p: string) => p) as never,
    stat: (async (_p: string, opts?: { bigint?: boolean }) => fileStat(content.length, 1n, 2n, opts)) as never,
    open: (async () => {
      const handle = fakeHandle(content, (opts) => fileStat(content.length, 1n, 2n, opts));
      return {
        ...handle,
        read: async (...args: Parameters<typeof handle.read>) => {
          readStarted!();
          await resume;
          return handle.read(...args);
        },
      };
    }) as never,
  };
  const store = new AttachmentStore({ platform: "linux", fs: slowFs });
  const inFlightPath = store.addPaths(["/home/p/notes.md"], []);
  const queuedDrop = store.addDropped([{ name: "later.md", bytes: new Uint8Array(Buffer.from("# later\n")) }], []);
  const queuedImage = store.addImage({ name: "shot.png", size: pngHeader(4, 3).length, bytes: pngHeader(4, 3) }, []);
  await reading;
  // Window reloads (app:start -> attachments.clear()) while the read is awaiting.
  store.clear();
  releaseRead!();
  const [pathChips, dropChips, imageChips] = await Promise.all([inFlightPath, queuedDrop, queuedImage]);
  assert.equal(store.count, 0, "no orphaned attachment may be held after clear()");
  assert.equal(store.bytes, 0);
  assert.ok(pathChips[0]!.refused, "in-flight addPaths must abort rather than insert into held");
  assert.ok(dropChips[0]!.refused, "queued addDropped from before clear() must abort");
  assert.ok(imageChips[0]!.refused, "queued addImage from before clear() must abort");

  // After clear(), new intakes succeed normally.
  const [fresh] = await store.addDropped([{ name: "fresh.md", bytes: new Uint8Array(Buffer.from("# fresh\n")) }], []);
  assert.equal(fresh!.refused, undefined);
  assert.equal(store.count, 1);
});

test("desktop attach: createFilePicker scopes oneAtATime to the dialog so a slow addPaths does not lock out the next pick", async () => {
  const { createFilePicker } = await import("../apps/desktop/src/main/attach.ts");
  let releaseDialog: (() => void) | undefined;
  let dialogCalls = 0;
  let releaseAdd: (() => void) | undefined;
  let addCalls = 0;
  const pick = createFilePicker(
    async () => {
      dialogCalls++;
      if (dialogCalls === 1) await new Promise<void>((r) => (releaseDialog = r));
      return [`/home/p/f${dialogCalls}.md`];
    },
    async (paths) => {
      addCalls++;
      if (addCalls === 1) await new Promise<void>((r) => (releaseAdd = r));
      return paths;
    },
  );

  const first = pick([]);
  // While the dialog is open, a second call is ignored without opening another dialog.
  assert.deepEqual(await pick([]), []);
  assert.equal(dialogCalls, 1);

  // Dialog closes, but addPaths is still waiting on a slow (e.g. cloud) file read.
  releaseDialog!();
  for (let i = 0; i < 50 && addCalls === 0; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(addCalls, 1);

  // A new pick MUST NOT be locked out by the first call's slow addPaths.
  const second = await pick([]);
  assert.equal(dialogCalls, 2);
  assert.deepEqual(second, ["/home/p/f2.md"]);

  releaseAdd!();
  assert.deepEqual(await first, ["/home/p/f1.md"]);
});

// ---------------------------------------------------------------- Fix round 2, Minor 5: unconditional same-folder containment

test("desktop attach: realFile enforces same-folder containment even when lstat reports a regular file (TOCTOU swap / non-symlink reparse point), while 8.3 names, parent symlinks and same-folder symlinks pass", async () => {
  // TOCTOU swap on POSIX: lstat saw a regular file (!isSymbolicLink), then realpath resolves outside the picked folder.
  const swappedPosix = fakeFs({
    files: { "/other/private.md": "# private\n" },
    real: { "/picked/notes.md": "/other/private.md", "/picked": "/picked" },
    symlinks: [], // lstat reports regular file, not symlink
  });
  const [posixRefused] = await new AttachmentStore({ platform: "linux", fs: swappedPosix.fs }).addPaths(["/picked/notes.md"], []);
  assert.equal(posixRefused!.refused?.code, "attachment_link_outside");
  assert.deepEqual(swappedPosix.opened, [], "swapped out-of-folder target must never be opened");

  // Windows non-symlink reparse point resolving outside picked folder.
  const swappedWin = fakeFs({
    files: { "C:\\other\\notes.md": "# other\n" },
    real: { "C:\\picked\\notes.md": "C:\\other\\notes.md", "C:\\picked": "C:\\picked" },
    symlinks: [],
  });
  const [winRefused] = await new AttachmentStore({ platform: "win32", fs: swappedWin.fs }).addPaths(["C:\\picked\\notes.md"], []);
  assert.equal(winRefused!.refused?.code, "attachment_link_outside");
  assert.deepEqual(swappedWin.opened, []);

  // Windows 8.3 short name (including 8.3 parent folder) still passes.
  const shortName = fakeFs({
    files: { "C:\\Program Files\\work\\region-report.md": "# report\n" },
    real: {
      "C:\\PROGRA~1\\work\\REGION~1.MD": "C:\\Program Files\\work\\region-report.md",
      "C:\\PROGRA~1\\work": "C:\\Program Files\\work",
    },
    symlinks: [],
  });
  const [shortOk] = await new AttachmentStore({ platform: "win32", fs: shortName.fs }).addPaths(["C:\\PROGRA~1\\work\\REGION~1.MD"], []);
  assert.equal(shortOk!.refused, undefined, "Windows 8.3 short name must still pass");

  // Parent-symlink path and same-folder symlink still pass (injected fs, works on every OS).
  const parentAndSame = fakeFs({
    files: { "/real/work/notes.md": "# notes\n" },
    real: {
      "/link-dir/notes.md": "/real/work/notes.md",
      "/link-dir": "/real/work",
      "/real/work/alias.md": "/real/work/notes.md",
      "/real/work": "/real/work",
    },
    symlinks: ["/real/work/alias.md"],
  });
  const [parentOk, sameOk] = await new AttachmentStore({ platform: "linux", fs: parentAndSame.fs }).addPaths(
    ["/link-dir/notes.md", "/real/work/alias.md"],
    [],
  );
  assert.equal(parentOk!.refused, undefined, "parent-symlink path must still pass");
  assert.equal(sameOk!.refused, undefined, "same-folder symlink must still pass");
});
