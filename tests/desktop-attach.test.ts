import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

import {
  AttachmentStore,
  checkedThumbnail,
  clipboardImage,
  declaredType,
  makeThumbnail,
  MAX_CLIPBOARD_READ,
  MAX_FILES_PER_CALL,
  MAX_THUMBNAIL_CHARS,
  sendWithAttachments,
  THUMBNAIL_EDGE,
  thumbnailSize,
  type ImageLike,
  type IntakeFs,
} from "../apps/desktop/src/main/attach.ts";
import { IpcRefusal, validateDaemonRequest } from "../apps/desktop/src/main/ipc.ts";
import { shownName } from "../apps/desktop/src/shared/hidden-chars.ts";
import type { AttachmentView, DaemonRequest } from "../apps/desktop/src/shared/bridge.ts";

// A3: the main process takes attachments in (picker, drop path, clipboard), judges them by the daemon's
// rules before reading them, holds the bytes, and puts them into the window's turn or steer on the way
// to its own daemon. The window only ever sees chips.

const MB = 1024 * 1024;
const SID = "s_0000aaaa-bbbb-cccc-dddd-eeeeffff0000";

/** node:fs/promises, with every call recorded by path (`open` records the paths actually read). */
function recordingFs(): { fs: IntakeFs; calls: Array<{ call: string; path: string }> } {
  const calls: Array<{ call: string; path: string }> = [];
  const wrap = <F extends (p: never, ...rest: never[]) => unknown>(call: string, fn: F): F =>
    ((p: string, ...rest: unknown[]) => {
      calls.push({ call, path: String(p) });
      return (fn as unknown as (...a: unknown[]) => unknown)(p, ...rest);
    }) as unknown as F;
  return { fs: { lstat: wrap("lstat", fs.lstat), stat: wrap("stat", fs.stat), realpath: wrap("realpath", fs.realpath), open: wrap("open", fs.open) }, calls };
}

/** An fs that fails the test if the intake touches the filesystem at all. */
const untouchable: IntakeFs = {
  lstat: (() => assert.fail("lstat called")) as never,
  stat: (() => assert.fail("stat called")) as never,
  realpath: (() => assert.fail("realpath called")) as never,
  open: (() => assert.fail("open called")) as never,
};

async function tmpDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

/** A PNG-shaped file of `size` bytes (magic bytes, then zeros; sparse where the OS allows). */
async function pngOfSize(file: string, size: number): Promise<void> {
  await fs.writeFile(file, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  await fs.truncate(file, size);
}

/** A small valid PNG (4 x 3, RGB). */
function smokePng(): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(zlib.crc32(body) >>> 0, body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(4, 0);
  header.writeUInt32BE(3, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.alloc(3 * (1 + 4 * 3), 90);
  for (let y = 0; y < 3; y++) rows[y * 13] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", zlib.deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

/** A fake secret value, made at run time so no key-shaped text sits in the source. */
const fakeSecretValue = () => `FAKE${"0".repeat(36)}`;

const ok = (chips: AttachmentView[]) => chips.filter((c) => !c.refused);
const refusedCodes = (chips: AttachmentView[]) => chips.map((c) => c.refused?.code ?? "ok");

// ---------------------------------------------------------------- limits before reading

test("desktop attach: an image over 5 MB and a document over 200 KB are refused from their size, never opened", async () => {
  const dir = await tmpDir("coop-attach-size-");
  try {
    await pngOfSize(path.join(dir, "big.png"), 5 * MB + 1);
    await fs.writeFile(path.join(dir, "big.md"), "a".repeat(200 * 1024 + 1));
    await pngOfSize(path.join(dir, "fits.png"), 5 * MB);
    await fs.writeFile(path.join(dir, "fits.md"), "a".repeat(200 * 1024));
    const { fs: recorded, calls } = recordingFs();
    const store = new AttachmentStore({ fs: recorded, platform: process.platform === "win32" ? "win32" : "linux" });
    const chips = await store.addPaths(["big.png", "big.md", "fits.png", "fits.md"].map((n) => path.join(dir, n)), []);
    assert.deepEqual(refusedCodes(chips), ["attachment_too_large", "attachment_too_large", "ok", "ok"]);
    assert.match(chips[0]!.refused!.message, /larger than 5242880 bytes \(5 MB\)/);
    assert.match(chips[1]!.refused!.message, /larger than 204800 bytes/);
    assert.equal(chips[0]!.size, 5 * MB + 1, "a refused chip still says how large the file is");
    const opened = calls.filter((c) => c.call === "open").map((c) => path.basename(c.path));
    assert.deepEqual(opened, ["fits.png", "fits.md"], "only files within their limit are opened");
    assert.equal(store.count, 2);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("desktop attach: at most 5 images and 5 documents per message, and 12 MB together, counted from what the host holds", async () => {
  const dir = await tmpDir("coop-attach-count-");
  try {
    const files: string[] = [];
    for (let i = 0; i < 6; i++) {
      files.push(path.join(dir, `shot-${i}.png`));
      await pngOfSize(files[i]!, 1024);
    }
    const store = new AttachmentStore();
    const first = await store.addPaths(files, []);
    assert.deepEqual(refusedCodes(first), ["ok", "ok", "ok", "ok", "ok", "attachment_too_many"]);
    assert.equal(first[5]!.refused!.message, "At most 5 images per message.");
    // A new message (empty draft) may hold five again; the window cannot make the host forget its count
    // by naming ids it does not hold.
    const draft = ok(first).map((c) => c.id);
    const again = await store.addPaths([files[5]!], draft);
    assert.equal(again[0]!.refused?.code, "attachment_too_many");
    const fresh = await store.addPaths([files[5]!], ["att_0000000000000000"]);
    assert.equal(fresh[0]!.refused, undefined, "an id the host does not hold counts for nothing");

    const big = [path.join(dir, "a.png"), path.join(dir, "b.png"), path.join(dir, "c.png")];
    for (const f of big) await pngOfSize(f, 4.5 * MB);
    const total = await new AttachmentStore().addPaths(big, []);
    assert.deepEqual(refusedCodes(total), ["ok", "ok", "attachment_too_large"]);
    assert.match(total[2]!.refused!.message, /^Attachments together are larger than 12582912 bytes/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("desktop attach: a file that grows past its limit between the size check and the read is refused, and never read past its limit", async () => {
  const dir = await tmpDir("coop-attach-grow-");
  try {
    const file = path.join(dir, "notes.md");
    await fs.writeFile(file, "small");
    const base: IntakeFs = { lstat: fs.lstat, stat: fs.stat, realpath: fs.realpath, open: fs.open };
    let bytesRead = 0;
    const growing: IntakeFs = {
      ...base,
      open: (async (p: string, flags: string) => {
        await fs.writeFile(file, "a".repeat(8 * MB));
        const handle = await fs.open(p, flags);
        const read = handle.read.bind(handle) as (...args: unknown[]) => Promise<{ bytesRead: number }>;
        (handle as unknown as { read: unknown }).read = async (...args: unknown[]) => {
          const result = await read(...args);
          bytesRead += result.bytesRead;
          return result;
        };
        return handle;
      }) as never,
    };
    const [chip] = await new AttachmentStore({ fs: growing }).addPaths([file], []);
    assert.equal(chip!.refused?.code, "attachment_too_large");
    assert.ok(bytesRead <= 200 * 1024 + 1, `read ${bytesRead} bytes of a document whose limit is 200 KB`);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- what is not a local file

test("desktop attach: folders, FIFOs and links out of their folder are refused; a link inside its folder is followed", { skip: process.platform === "win32" ? "symlinks and FIFOs need POSIX" : false }, async () => {
  const dir = await tmpDir("coop-attach-kind-");
  const elsewhere = await tmpDir("coop-attach-elsewhere-");
  try {
    await fs.mkdir(path.join(dir, "folder.md"));
    await fs.writeFile(path.join(elsewhere, "private.md"), "# not for the model\n");
    await fs.symlink(path.join(elsewhere, "private.md"), path.join(dir, "shortcut.md"));
    await fs.writeFile(path.join(dir, "real.md"), "# real\n");
    await fs.symlink(path.join(dir, "real.md"), path.join(dir, "alias.md"));
    await fs.symlink("/dev/null", path.join(dir, "device.md"));
    execFileSync("mkfifo", [path.join(dir, "pipe.md")]);
    const store = new AttachmentStore({ platform: "linux" });
    const chips = await store.addPaths(["folder.md", "shortcut.md", "alias.md", "device.md", "pipe.md"].map((n) => path.join(dir, n)), []);
    assert.deepEqual(refusedCodes(chips), ["attachment_not_file", "attachment_link_outside", "ok", "attachment_link_outside", "attachment_not_file"]);
    assert.match(chips[0]!.refused!.message, /folder/);
    assert.match(chips[4]!.refused!.message, /not a regular file/);
    assert.equal(store.count, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(elsewhere, { recursive: true, force: true });
  }
});

test("desktop attach: a character device the OS reports is refused before it is read (injected stat)", async () => {
  const device = { isFile: () => false, isDirectory: () => false, isSymbolicLink: () => false, size: 0, dev: 1, ino: 1 };
  const deviceFs: IntakeFs = {
    lstat: (async () => device) as never,
    stat: (async () => device) as never,
    realpath: (async (p: string) => p) as never,
    open: (() => assert.fail("a device was opened")) as never,
  };
  const [chip] = await new AttachmentStore({ fs: deviceFs, platform: "linux" }).addPaths(["/srv/data/tty.txt"], []);
  assert.equal(chip!.refused?.code, "attachment_not_file");
});

test("desktop attach: Windows rules on Linux: UNC, device, drive-relative and rootless paths are refused from their text, before any filesystem call", async () => {
  const store = new AttachmentStore({ platform: "win32", fs: untouchable });
  const paths = [
    "\\\\fileserver\\share\\report.png",
    "//fileserver/share/report.png",
    "\\\\?\\C:\\work\\report.png",
    "\\\\.\\COM1",
    "C:report.png",
    "\\work\\report.png",
    "C:\\work\\CON.txt",
    "C:\\work\\NUL.png",
    "relative\\report.png",
  ];
  const chips = await store.addPaths(paths, []);
  for (const [i, chip] of chips.entries()) assert.equal(chip.refused?.code, "attachment_not_local", paths[i]);
  assert.match(chips[0]!.refused!.message, /network \(UNC\) or device path/);
  for (const chip of chips) assert.ok(!chip.name.includes("\\") && !chip.name.includes("fileserver"), `no path in the chip: ${chip.name}`);
});

test("desktop attach: Windows: a path whose real place is a network share (a mapped drive, a junction) is refused before it is read", async () => {
  const file = { isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false, size: 10, dev: 1, ino: 2 };
  const mapped: IntakeFs = {
    lstat: (async () => file) as never,
    stat: (async () => file) as never,
    realpath: (async (p: string) => (p.toLowerCase().startsWith("z:") ? `\\\\fileserver\\share${p.slice(2)}` : p)) as never,
    open: (() => assert.fail("a network file was opened")) as never,
  };
  const [chip] = await new AttachmentStore({ platform: "win32", fs: mapped }).addPaths(["Z:\\team\\notes.md"], []);
  assert.equal(chip!.refused?.code, "attachment_not_local");
  assert.match(chip!.refused!.message, /leads to a path that is a network \(UNC\) or device path/);
});

// ---------------------------------------------------------------- the daemon's rules, before and after reading

test("desktop attach: a secret file's name and PDF/Office/SVG types are refused with the daemon's words, without touching the file", async () => {
  const store = new AttachmentStore({ platform: "linux", fs: untouchable });
  const chips = await store.addPaths(["/home/p/.env", "/home/p/id_rsa.txt", "/home/p/spec.docx", "/home/p/report.pdf", "/home/p/logo.svg", "/home/p/tool.exe"], []);
  assert.deepEqual(refusedCodes(chips), [
    "attachment_secret_name",
    "attachment_secret_name",
    "attachment_not_supported_yet",
    "attachment_not_supported_yet",
    "attachment_svg_refused",
    "attachment_type_unsupported",
  ]);
  assert.match(chips[0]!.refused!.message, /^This file was refused: its name looks like an environment file/);
  assert.match(chips[2]!.refused!.message, /PDF and Office documents are not supported yet/);
  assert.deepEqual(chips.map((c) => c.kind), ["text", "text", "file", "file", "file", "file"]);
});

test("desktop attach: content is checked after the read: a secret, image bytes of another type, and non-UTF-8 text are refused; the reason never holds the secret", async () => {
  const dir = await tmpDir("coop-attach-content-");
  try {
    const secret = fakeSecretValue();
    await fs.writeFile(path.join(dir, "settings.txt"), `REGION=dev\n${["AWS", "SECRET", "ACCESS", "KEY"].join("_")}=${secret}\n`);
    await fs.writeFile(path.join(dir, "fake.png"), "not a png at all");
    await fs.writeFile(path.join(dir, "latin1.csv"), Buffer.from([0x61, 0xe9, 0x0a]));
    await fs.writeFile(path.join(dir, "chart.png"), smokePng());
    const store = new AttachmentStore();
    const chips = await store.addPaths(["settings.txt", "fake.png", "latin1.csv", "chart.png"].map((n) => path.join(dir, n)), []);
    assert.deepEqual(refusedCodes(chips), ["attachment_secret_content", "attachment_type_mismatch", "attachment_not_text", "ok"]);
    assert.match(chips[0]!.refused!.message, /^This file was refused: it seems to hold an AWS secret access key/);
    assert.ok(!JSON.stringify(chips).includes(secret), "no chip carries the secret");
    assert.equal(store.count, 1, "refused files are not held");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("desktop attach: the window gets chips only: no path, no bytes; names are display text with hidden characters written out", async () => {
  const dir = await tmpDir("coop-attach-view-");
  try {
    await fs.writeFile(path.join(dir, "region-notes.md"), "# Orders by region\nNothing secret.\n");
    await fs.writeFile(path.join(dir, "chart.png"), smokePng());
    const tricky = "invoice\u202Etxt.exe.md";
    await fs.writeFile(path.join(dir, tricky), "x");
    const store = new AttachmentStore({ thumbnail: () => "data:image/png;base64,AAAA" });
    const chips = await store.addPaths([path.join(dir, "region-notes.md"), path.join(dir, "chart.png"), path.join(dir, tricky)], []);
    const shown = JSON.stringify(chips);
    assert.ok(!shown.includes(dir), "a chip names the folder");
    assert.ok(!shown.includes(Buffer.from("# Orders by region").toString("base64").slice(0, 12)) && !shown.includes("Orders by region"), "a chip carries the bytes");
    assert.deepEqual(Object.keys(chips[0]!).sort(), ["id", "kind", "name", "size"]);
    assert.deepEqual(Object.keys(chips[1]!).sort(), ["id", "kind", "name", "size", "thumbnail"]);
    assert.equal(chips[2]!.refused?.code, "attachment_name_invalid", "a bidi control in a name is refused by the daemon's rule");
    assert.equal(chips[2]!.name, "invoice<U+202E>txt.exe.md", "and shown with the control written out");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("desktop attach: shownName writes out bidi, zero-width, control, tab and line characters, and cuts very long names", () => {
  assert.equal(shownName("photo\u202Egnp.exe"), "photo<U+202E>gnp.exe");
  assert.equal(shownName("a\u200Bb\u00A0c\td\ne\u0007"), "a<U+200B>b<U+00A0>c<U+0009>d<U+000A>e<U+0007>");
  assert.equal(shownName("<img src=x>.png"), "<img src=x>.png", "markup stays text (the page mounts it as a text node)");
  const long = shownName("x".repeat(500));
  assert.equal([...long].length, 160);
  assert.ok(long.endsWith("…"));
});

test("desktop attach: more files than one message can take are refused one by one, not read", async () => {
  const paths = Array.from({ length: MAX_FILES_PER_CALL + 3 }, (_, i) => `/nowhere/f${i}.exe`);
  const chips = await new AttachmentStore({ platform: "linux", fs: untouchable }).addPaths(paths, []);
  assert.equal(chips.length, paths.length);
  assert.deepEqual(chips.slice(MAX_FILES_PER_CALL).map((c) => c.refused?.code), ["attachment_too_many", "attachment_too_many", "attachment_too_many"]);
});

test("desktop attach: the host holds a bounded amount unsent", async () => {
  const dir = await tmpDir("coop-attach-held-");
  try {
    const files: string[] = [];
    for (let i = 0; i < 4; i++) {
      files.push(path.join(dir, `n${i}.md`));
      await fs.writeFile(files[i]!, `note ${i}\n`);
    }
    const store = new AttachmentStore({ maxHeld: 3 });
    const chips = await store.addPaths(files, []);
    assert.deepEqual(refusedCodes(chips), ["ok", "ok", "ok", "attachment_too_many"]);
    assert.match(chips[3]!.refused!.message, /waiting to be sent/);
    store.release([chips[0]!.id]);
    assert.equal(store.count, 2);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- previews and the clipboard

test("desktop attach: a preview is scaled down to 64 px and re-encoded as PNG; anything else, or anything too long, is dropped", () => {
  assert.deepEqual(thumbnailSize(1920, 1080), { width: THUMBNAIL_EDGE, height: 36 });
  assert.deepEqual(thumbnailSize(10, 400), { width: 2, height: THUMBNAIL_EDGE });
  assert.deepEqual(thumbnailSize(20, 10), { width: 20, height: 10 }, "never scaled up");
  assert.equal(thumbnailSize(0, 10), undefined);

  const asked: Array<{ width: number; height: number }> = [];
  const fake = (url: string, size = { width: 1600, height: 900 }): ImageLike => ({
    isEmpty: () => false,
    getSize: () => size,
    resize: (o) => (asked.push({ width: o.width, height: o.height }), fake(url, o)),
    toDataURL: () => url,
  });
  const small = `data:image/png;base64,${"A".repeat(100)}`;
  assert.equal(makeThumbnail(() => fake(small), Buffer.alloc(1)), small);
  assert.deepEqual(asked.at(-1), { width: 64, height: 36 });
  assert.equal(makeThumbnail(() => fake(`data:image/png;base64,${"A".repeat(MAX_THUMBNAIL_CHARS)}`), Buffer.alloc(1)), undefined, "an oversize preview is dropped");
  assert.equal(makeThumbnail(() => fake("data:image/svg+xml;base64,PHN2Zz4="), Buffer.alloc(1)), undefined, "only PNG");
  assert.equal(makeThumbnail(() => ({ ...fake(small), isEmpty: () => true }), Buffer.alloc(1)), undefined, "undecodable: none");
  assert.equal(
    makeThumbnail(() => {
      throw new Error("decoder");
    }, Buffer.alloc(1)),
    undefined,
  );
  assert.equal(checkedThumbnail("data:image/png;base64,AAAA\" onerror=\"x"), undefined);
  assert.equal(checkedThumbnail("javascript:alert(1)"), undefined);
});

test("desktop attach: a pasted screenshot is sized before it is read; a PNG over 5 MB becomes JPEG; over 64 MB is not read", async () => {
  const now = new Date(2026, 11, 6, 14, 5, 9);
  let read = 0;
  const blob = (size: number) => ({ size, arrayBuffer: async () => (read++, new ArrayBuffer(size)) });
  const item = (types: string[], size: number) => ({ types, getType: async () => blob(size) });
  assert.equal(await clipboardImage([item(["text/plain"], 10)], () => undefined, now), undefined, "no image: nothing");
  const png = await clipboardImage([item(["text/html"], 5), item(["image/png"], 2048)], () => assert.fail("no JPEG needed"), now);
  assert.equal(png?.name, "screenshot-20261206-140509.png");
  assert.equal(png?.bytes?.length, 2048);
  const jpeg = await clipboardImage([item(["image/png"], 6 * MB)], () => Buffer.alloc(900_000), now);
  assert.equal(jpeg?.name, "screenshot-20261206-140509.jpg");
  assert.equal(jpeg?.size, 900_000);
  read = 0;
  const huge = await clipboardImage([item(["image/png"], MAX_CLIPBOARD_READ + 1)], () => assert.fail("not read"), now);
  assert.equal(read, 0, "an image over the read cap is not read");
  assert.equal(huge?.bytes, undefined);
  const [refused] = await new AttachmentStore().addImage(huge!, []);
  assert.equal(refused!.refused?.code, "attachment_too_large");
  const [taken] = await new AttachmentStore().addImage({ name: "screenshot-1.png", size: smokePng().length, bytes: smokePng() }, []);
  assert.equal(taken!.refused, undefined);
  assert.equal(taken!.kind, "image");
});

test("desktop attach: the type sent comes from the name: images by extension, text otherwise (the daemon judges the rest)", () => {
  assert.deepEqual(declaredType("Shot.PNG"), { mediaType: "image/png", kind: "image" });
  assert.deepEqual(declaredType("a.jpeg"), { mediaType: "image/jpeg", kind: "image" });
  assert.deepEqual(declaredType("notes.md"), { mediaType: "text/plain", kind: "text" });
  assert.deepEqual(declaredType(".png"), { mediaType: "text/plain", kind: "text" });
});

// ---------------------------------------------------------------- crossing to the daemon

test("desktop IPC: a turn or steer body may name a mode and attachment ids, nothing else; a steer is only the exact word", () => {
  const turn = `/v1/sessions/${SID}/turns`;
  const ids = ["att_0123456789abcdef", "att_fedcba9876543210"];
  assert.deepEqual(validateDaemonRequest({ method: "POST", path: turn, body: { requestId: "r1", text: "hi", mode: "steer", attachments: ids } }, SID).body, {
    requestId: "r1",
    text: "hi",
    mode: "steer",
    attachments: ids,
  });
  assert.deepEqual(validateDaemonRequest({ method: "POST", path: turn, body: { requestId: "r1", text: "hi", attachments: [] } }, SID).body, { requestId: "r1", text: "hi" });
  const refused = (body: unknown, why: RegExp) => assert.throws(() => validateDaemonRequest({ method: "POST", path: turn, body }, SID), (e: unknown) => e instanceof IpcRefusal && why.test(e.message));
  refused({ requestId: "r", text: "x", mode: "Steer" }, /mode must be/);
  refused({ requestId: "r", text: "x", mode: true }, /mode must be/);
  refused({ requestId: "r", text: "x", attachments: [{ name: "a.png", mediaType: "image/png", data: "AAAA" }] }, /attachment ids/);
  refused({ requestId: "r", text: "x", attachments: ["/etc/passwd"] }, /attachment ids/);
  refused({ requestId: "r", text: "x", attachments: "att_0123456789abcdef" }, /attachment ids/);
  refused({ requestId: "r", text: "x", attachments: Array.from({ length: 31 }, (_, i) => `att_${String(i).padStart(16, "0")}`) }, /attachment ids/);
  refused({ requestId: "r", text: "x", paths: ["C:\\x"] }, /may not carry "paths"/);
});

test("desktop attach: ids become the held bytes on the way to the daemon; taken ones are forgotten, refused ones kept for a retry", async () => {
  const dir = await tmpDir("coop-attach-send-");
  try {
    await fs.writeFile(path.join(dir, "notes.md"), "# notes\n");
    const store = new AttachmentStore();
    const [chip] = await store.addPaths([path.join(dir, "notes.md")], []);
    const req = validateDaemonRequest({ method: "POST", path: `/v1/sessions/${SID}/turns`, body: { requestId: "r1", text: "hi", attachments: [chip!.id] } }, SID);
    const sent: DaemonRequest[] = [];
    const answer = (status: number) => async (r: DaemonRequest) => (sent.push(r), { status, body: {} });
    assert.equal((await sendWithAttachments(req, store, answer(409))).status, 409);
    assert.deepEqual(sent[0]!.body!.attachments, [{ name: "notes.md", mediaType: "text/plain", data: Buffer.from("# notes\n").toString("base64") }]);
    assert.equal(store.count, 1, "a 409 keeps the attachment for the retry");
    await sendWithAttachments(req, store, answer(422));
    assert.equal(store.count, 1);
    await sendWithAttachments(req, store, answer(200));
    assert.equal(store.count, 0, "the daemon took it: forgotten");
    await assert.rejects(sendWithAttachments(req, store, answer(200)), (e: unknown) => e instanceof IpcRefusal && /no longer held/.test(e.message));
    const plain = validateDaemonRequest({ method: "POST", path: `/v1/sessions/${SID}/turns`, body: { requestId: "r2", text: "hi" } }, SID);
    await sendWithAttachments(plain, store, answer(200));
    assert.deepEqual(sent.at(-1)!.body, { requestId: "r2", text: "hi" }, "a body without attachments goes as it is");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
