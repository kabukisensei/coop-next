import crypto from "node:crypto";
import { constants as fsConstants } from "node:fs";
import nodeFs from "node:fs/promises";
import path from "node:path";
import {
  DaemonHttpError,
  MAX_ATTACHMENT_TOTAL_BYTES,
  MAX_IMAGE_BYTES,
  MAX_IMAGES,
  MAX_TEXT_DOCUMENT_BYTES,
  MAX_TEXT_DOCUMENTS,
  prepareAttachmentsAsync,
  type AttachmentInput,
} from "@coop/daemon";
import type { AttachmentView, DaemonRequest, DaemonResponse } from "../shared/bridge.ts";
import { shownName } from "../shared/hidden-chars.ts";
import { attachmentIdList as attachmentIds, IpcRefusal, MAX_ATTACHMENT_IDS } from "./ipc.ts";
import { oneAtATime } from "./one-at-a-time.ts";
import { clientPathProblem } from "./recent.ts";

/**
 * Attachments, taken in by the main process (the file picker, a dropped file's path, the clipboard) and
 * held here until the window sends them with a message. The window gets a chip (`AttachmentView`): an
 * id, the name as display text, the kind, the size, a small preview for an image, or why the file was
 * refused. Never the bytes, never the path. A turn or steer body names the ids; the host puts the bytes
 * in (`withAttachments`) on the way to its own daemon.
 *
 * Every file is judged before its content is read: the path from its text (a local path only, as for a
 * client folder), the name and type by the daemon's own rules, then the file itself (no folder, device
 * or link out of its folder) and its size against the daemon's limits. Only then is it read, and never
 * more than its limit plus one byte. What was read is checked again by the daemon's full check (type
 * bytes, UTF-8, secret content), so the window shows the daemon's refusal before anything is sent.
 */

/** Most files one pick, drop or paste takes; more are refused one by one. */
export const MAX_FILES_PER_CALL = MAX_IMAGES + MAX_TEXT_DOCUMENTS;
/** Most attachment intakes (running or waiting) the host queues at once; more are refused as busy. */
export const MAX_PENDING_INTAKES = 4;
/** Longest list one call may name at all (paths, or dropped files); a longer one is refused as a whole. */
export const MAX_LIST_LENGTH = 64;
/** Longest name a dropped file may cross with. */
const MAX_DROPPED_NAME = 1024;
/** Most attachments the host holds unsent (drafts, queued messages and refused steers together). */
export const MAX_HELD = MAX_ATTACHMENT_IDS;
/** Most bytes the host holds unsent. */
export const MAX_HELD_BYTES = 3 * MAX_ATTACHMENT_TOTAL_BYTES;
/** Longest side of an image preview, in pixels. */
export const THUMBNAIL_EDGE = 64;
/** Longest preview the window gets (the whole data: URL); a larger one is dropped, not cut. */
export const MAX_THUMBNAIL_CHARS = 24 * 1024;
const THUMBNAIL_URL = /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/;

const IMAGE_TYPES: Readonly<Record<string, string>> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };

/** The bytes an image type starts with: a name is judged by the daemon's rules before its file is read. */
const MAGIC: Readonly<Record<string, Buffer>> = {
  "image/png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  "image/jpeg": Buffer.from([0xff, 0xd8, 0xff]),
  "image/gif": Buffer.from("GIF89a", "latin1"),
  "image/webp": Buffer.from("RIFF\0\0\0\0WEBP", "latin1"),
};

/** The type a file is sent as, from its name: an image type by extension, plain text otherwise (the daemon judges which text extensions it takes). */
export function declaredType(name: string): { mediaType: string; kind: "image" | "text" } {
  const n = name.normalize("NFKC");
  const dot = n.lastIndexOf(".");
  const image = dot > 0 ? IMAGE_TYPES[n.slice(dot + 1).toLowerCase()] : undefined;
  return image ? { mediaType: image, kind: "image" } : { mediaType: "text/plain", kind: "text" };
}

/** Codes for a file whose type the daemon will not take: its chip says "file", not "text". */
const TYPE_CODES = new Set(["attachment_type_unsupported", "attachment_not_supported_yet", "attachment_svg_refused"]);

/** A refusal for one file, as its chip shows it. The daemon's wording, about "this file" rather than "Attachment 1". */
class Refusal extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

function fromDaemon(error: unknown): Refusal {
  if (error instanceof DaemonHttpError) {
    return new Refusal(error.code ?? "attachment_refused", error.message.replace(/^Attachment 1\b/, "This file"));
  }
  return error instanceof Refusal ? error : new Refusal("attachment_unreadable", "This file could not be read.");
}

/**
 * How a judged file is opened: read-only, without blocking on a FIFO swapped in since the check, and
 * without following a link swapped in (POSIX; Windows has neither flag, and they are 0 there).
 */
const OPEN_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0) | (fsConstants.O_NOFOLLOW ?? 0);

const changed = () => new Refusal("attachment_changed", "This file changed while it was being attached. Attach it again.");

const mb = (bytes: number) => `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;

/** The filesystem calls the intake makes (node:fs/promises; a test may wrap them). */
export interface IntakeFs {
  lstat: typeof nodeFs.lstat;
  stat: typeof nodeFs.stat;
  realpath: typeof nodeFs.realpath;
  open: typeof nodeFs.open;
}

export interface AttachmentStoreOptions {
  /** Whose path rules apply. Default this machine's; tests play Windows on Linux. */
  platform?: NodeJS.Platform;
  fs?: IntakeFs;
  /** A small PNG preview of an image as a `data:` URL (main.ts: Electron's nativeImage), or undefined. */
  thumbnail?: (bytes: Buffer) => string | undefined;
  newId?: () => string;
  /** Overrides for tests. */
  maxHeld?: number;
  maxHeldBytes?: number;
  readTimeoutMs?: number;
  reservationMs?: number;
  /**
   * Places the app keeps to itself (its profile, the client store, the machine folder): a file whose
   * real path is in one is refused, with one plain reason. Asked at each intake (the self-test's
   * folders are known only later).
   */
  deniedDirs?: () => readonly string[];
}

/** What the preload sends for one dropped file: its name, and the bytes Chromium read for the page, or why there are none. */
interface DroppedItem {
  name: string;
  bytes?: Uint8Array;
  problem?: "not_local" | "unreadable";
}

/** One dropped file as the preload sends it; anything else is refused (a real preload never sends it). */
function droppedItem(raw: unknown, index: number): DroppedItem {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw) || Object.getPrototypeOf(raw) !== Object.prototype) {
    throw new IpcRefusal("A dropped file must be a plain object.");
  }
  const r = raw as Record<string, unknown>;
  if (Object.keys(r).some((k) => k !== "name" && k !== "bytes" && k !== "problem")) throw new IpcRefusal("A dropped file is a name and its bytes only.");
  if (typeof r.name !== "string" || r.name.length > MAX_DROPPED_NAME) throw new IpcRefusal("A dropped file's name must be a short string.");
  if (index >= MAX_FILES_PER_CALL && r.bytes !== undefined) {
    throw new IpcRefusal(`Only the first ${MAX_FILES_PER_CALL} dropped files may carry bytes.`);
  }
  if (r.bytes !== undefined && (!(r.bytes instanceof Uint8Array) || r.bytes.byteLength > MAX_IMAGE_BYTES + 1)) {
    throw new IpcRefusal("A dropped file's bytes must be bytes, at most the image limit plus one.");
  }
  // What is kept is the whole buffer behind the view, not the view: a small view over a large buffer is refused.
  if (r.bytes !== undefined && (r.bytes as Uint8Array).buffer.byteLength !== (r.bytes as Uint8Array).byteLength) {
    throw new IpcRefusal("A dropped file's bytes must be exactly their own buffer.");
  }
  if (r.problem !== undefined && r.problem !== "not_local" && r.problem !== "unreadable") throw new IpcRefusal("Unknown problem with a dropped file.");
  return { name: r.name, ...(r.bytes !== undefined ? { bytes: r.bytes as Uint8Array } : {}), ...(r.problem !== undefined ? { problem: r.problem } : {}) };
}

/** The one reason given for a file the host will not say more about (missing, a folder, a place the app keeps). */
const unavailable = () => new Refusal("attachment_unavailable", "This file cannot be attached.");
/**
 * How long all of one file's filesystem calls together (lstat, realpath of the file, its folder and the
 * places the app keeps, stat, open, read) may take before it is given up (default `READ_TIMEOUT_MS`).
 * A OneDrive online-only file is downloaded by the read itself, and a disconnected mapped drive or a
 * hung filesystem provider can stall any of those calls; the intake (one at a time) must not wait for it.
 */
export const READ_TIMEOUT_MS = 30_000;
/**
 * Most filesystem calls given up on whose native call has not ended yet. Each one holds one of the few
 * threads every file call in this process shares (the daemon's included), so once this many are out no
 * path is looked at until one ends. Drops and pastes, which carry their bytes, go on.
 */
export const MAX_STALLED_FS = 1;

const tooSlow = () =>
  new Refusal("attachment_unreadable", "This file took too long to read (a cloud file that is not on this computer yet?). Try again once it is.");
const fsPaused = () =>
  new Refusal(
    "attachment_unreadable",
    "Files cannot be taken from a folder right now: an earlier one is still not answering (a disconnected drive, or a cloud file not on this computer yet?). Dropping or pasting a file still works.",
  );

/**
 * `fs` with `live` asked before and after every call, so an operation given up on (or from before a
 * `clear()`) makes no further call once its stalled one ends. A handle opened too late is closed.
 */
function guardedFs(fs: IntakeFs, live: () => void): IntakeFs {
  const guard =
    <A extends unknown[], R>(call: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      live();
      const result = await call(...args);
      live();
      return result;
    };
  return {
    lstat: guard((...a: Parameters<IntakeFs["lstat"]>) => fs.lstat(...a)) as IntakeFs["lstat"],
    stat: guard((...a: Parameters<IntakeFs["stat"]>) => fs.stat(...a)) as IntakeFs["stat"],
    realpath: guard((...a: Parameters<IntakeFs["realpath"]>) => fs.realpath(...a)) as IntakeFs["realpath"],
    open: (async (...a: Parameters<IntakeFs["open"]>) => {
      live();
      const handle = await fs.open(...a);
      try {
        live();
      } catch (error) {
        void handle.close().catch(() => undefined);
        throw error;
      }
      return handle;
    }) as IntakeFs["open"],
  };
}
/** How long room reserved for a drop is kept for the bytes to follow (`reserve`); then it lapses. */
export const RESERVATION_MS = 60_000;

/** Room reserved for one drop before the preload reads or sends a byte of it (`reserve`). */
interface Reservation {
  count: number;
  bytes: number;
  /** The generation when it was made: a drop that started before a `clear()` holds nothing after it. */
  gen: number;
  timer: NodeJS.Timeout;
}

const busy = () => "Too many attachment intakes are already in progress. Try again in a moment.";

/** A promise and the function that settles it. */
function settler(): { promise: Promise<void>; settle: () => void } {
  let settle: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => (settle = resolve));
  return { promise, settle };
}

/** The real folder a picked file was judged in: its name as realpath gave it, and its identity. */
interface Folder {
  path: string;
  dev: bigint;
  ino: bigint;
}

interface Held {
  id: string;
  name: string;
  mediaType: string;
  kind: "image" | "text";
  size: number;
  data: string;
}

/** Whether `a` and `b` name the same place (Windows compares without case). */
function samePath(a: string, b: string, platform: NodeJS.Platform): boolean {
  return platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * Whether `target` is `dir` or inside it, as paths (`relative`, not a string prefix: `coop-next-other`
 * is not inside `coop-next`), without case on Windows.
 */
function insideDir(dir: string, target: string, platform: NodeJS.Platform): boolean {
  const lib = platform === "win32" ? path.win32 : path.posix;
  const fold = (p: string) => (platform === "win32" ? lib.resolve(p).toLowerCase() : lib.resolve(p));
  const d = fold(dir);
  const t = fold(target);
  if (samePath(d, t, platform)) return true;
  const rel = lib.relative(d, t);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${lib.sep}`) && !lib.isAbsolute(rel);
}

/** A preview the window may show: a PNG data: URL no longer than `MAX_THUMBNAIL_CHARS`, or undefined. */
export function checkedThumbnail(url: unknown): string | undefined {
  return typeof url === "string" && url.length <= MAX_THUMBNAIL_CHARS && THUMBNAIL_URL.test(url) ? url : undefined;
}

/** The size of a preview: the image scaled down (never up) so its longer side is at most `THUMBNAIL_EDGE`. */
export function thumbnailSize(width: number, height: number): { width: number; height: number } | undefined {
  if (!(width > 0) || !(height > 0)) return undefined;
  const scale = Math.min(1, THUMBNAIL_EDGE / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** Electron's nativeImage, as `makeThumbnail` uses it (a test hands in a fake). */
export interface ImageLike {
  isEmpty(): boolean;
  getSize(): { width: number; height: number };
  resize(options: { width: number; height: number; quality?: "good" | "better" | "best" }): ImageLike;
  toDataURL(): string;
}

/**
 * Largest side, and largest area, of an image main hands to its decoder (a preview, a pasted PNG
 * re-encoded as JPEG): 16384 px, and 32 Mpx (128 MiB as RGBA). A small file can declare a huge image
 * (a decompression bomb); the header says so before anything is decoded.
 */
export const MAX_DECODE_EDGE = 16384;
export const MAX_DECODE_PIXELS = 33_554_432;

/** JPEG start-of-frame markers (SOF0-SOF3, SOF5-SOF7, SOF9-SOF11, SOF13-SOF15): DHT (C4), JPG (C8) and DAC (CC) are not frames. */
const JPEG_SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

/** Valid JPEG markers before SOS: SOF/DHT/DAC (C0-CF except C8), DQT-EXP (DB-DF), APP0-APP15 (E0-EF), COM (FE). */
function isPreSosJpegMarker(marker: number): boolean {
  return (
    (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc8) ||
    (marker >= 0xdb && marker <= 0xdf) ||
    (marker >= 0xe0 && marker <= 0xef) ||
    marker === 0xfe
  );
}

/**
 * The size a PNG (IHDR) or JPEG (SOF) header declares, read in plain JS without decoding anything.
 * Undefined for any other type (GIF and WebP are never decoded in main) or a header cut short or malformed.
 */
export function imageHeaderSize(bytes: Buffer): { width: number; height: number } | undefined {
  if (
    bytes.length >= 33 &&
    bytes.subarray(0, 8).equals(MAGIC["image/png"]!) &&
    bytes.readUInt32BE(8) === 13 &&
    bytes.toString("latin1", 12, 16) === "IHDR"
  ) {
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return undefined;
  let i = 2;
  while (i + 4 <= bytes.length) {
    if (bytes[i] !== 0xff) return undefined;
    // Fill bytes: any number of 0xFF before a marker is legal in JPEG.
    while (i + 1 < bytes.length && bytes[i + 1] === 0xff) i++;
    if (i + 4 > bytes.length) return undefined;
    const marker = bytes[i + 1]!;
    if (!isPreSosJpegMarker(marker)) return undefined;
    const length = bytes.readUInt16BE(i + 2);
    if (length < 2 || i + 2 + length > bytes.length) return undefined;
    if (JPEG_SOF.has(marker)) {
      if (length < 8) return undefined;
      return { width: bytes.readUInt16BE(i + 7), height: bytes.readUInt16BE(i + 5) };
    }
    i += 2 + length;
  }
  return undefined;
}

/** Whether main may hand these bytes to its image decoder: a PNG or JPEG whose header declares a size within the caps. */
export function decodable(bytes: Buffer): boolean {
  const size = imageHeaderSize(bytes);
  if (!size || !(size.width > 0) || !(size.height > 0)) return false;
  return size.width <= MAX_DECODE_EDGE && size.height <= MAX_DECODE_EDGE && size.width * size.height <= MAX_DECODE_PIXELS;
}

/** Electron's nativeImage, as `clipboardJpeg` uses it. */
export interface JpegSource {
  isEmpty(): boolean;
  toJPEG(quality: number): Buffer;
}

/** A pasted PNG re-encoded as JPEG, only if the bytes are a PNG whose header is within the decode caps. */
export function clipboardJpeg(createFromBuffer: (bytes: Buffer) => JpegSource, png: Buffer): Buffer | undefined {
  if (!png.subarray(0, 8).equals(MAGIC["image/png"]!) || !decodable(png)) return undefined;
  try {
    const decoded = createFromBuffer(png);
    return decoded.isEmpty() ? undefined : decoded.toJPEG(85);
  } catch {
    return undefined;
  }
}

/** A preview made in the main process: decoded, scaled down, re-encoded as PNG, and capped. The store calls it only for `decodable` bytes. */
export function makeThumbnail(createFromBuffer: (bytes: Buffer) => ImageLike, bytes: Buffer): string | undefined {
  try {
    const image = createFromBuffer(bytes);
    if (image.isEmpty()) return undefined;
    const size = thumbnailSize(image.getSize().width, image.getSize().height);
    if (!size) return undefined;
    return checkedThumbnail(image.resize({ ...size, quality: "good" }).toDataURL());
  } catch {
    return undefined;
  }
}

/** An entry of Electron's `clipboard.read()` (W3C-style `ClipboardItem`), as `clipboardImage` reads it. */
export interface ClipboardItemLike {
  readonly types: readonly string[];
  getType(type: string): Promise<unknown>;
}

/**
 * Largest clipboard PNG read at all. Between the image limit and this, a PNG is re-encoded as JPEG
 * (`clipboardJpeg`, only for a header within the decode caps). Other types are read up to the image limit.
 */
export const MAX_CLIPBOARD_READ = 64 * 1024 * 1024;

const CLIPBOARD_TYPES: ReadonlyArray<[string, string]> = [
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/webp", "webp"],
  ["image/gif", "gif"],
];

/**
 * The image on the clipboard (a pasted screenshot), as a file to attach, named `screenshot-<time>`. Its
 * size is known before it is read: over `MAX_CLIPBOARD_READ` it is not read at all (`bytes` absent, so
 * it is refused as too large). A PNG over the image limit (a full-screen screenshot can be) is re-encoded
 * as JPEG by `toJpeg`. Undefined when the clipboard holds no image.
 */
export async function clipboardImage(
  items: readonly ClipboardItemLike[],
  toJpeg: (png: Buffer) => Buffer | undefined,
  now = new Date(),
  live: () => boolean = () => true,
): Promise<{ name: string; size: number; bytes?: Buffer } | undefined> {
  const two = (n: number) => String(n).padStart(2, "0");
  // Pasting from Office puts text and a picture of it on the clipboard: text stays text (as in the page).
  if (items.some((item) => item.types.includes("text/plain"))) return undefined;
  const stamp = `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`;
  for (const item of items) {
    const found = CLIPBOARD_TYPES.find(([type]) => item.types.includes(type));
    if (!found) continue;
    const [type, ext] = found;
    const blob = (await item.getType(type)) as { size?: unknown; arrayBuffer?: () => Promise<ArrayBuffer> } | null;
    // The window started over while the clipboard answered: read nothing more for it.
    if (!live()) return undefined;
    if (!blob || typeof blob.size !== "number" || typeof blob.arrayBuffer !== "function") continue;
    const name = `screenshot-${stamp}.${ext}`;
    // Only a PNG can be made smaller (re-encoded as JPEG): any other type is not read past the image limit.
    if (blob.size > (type === "image/png" ? MAX_CLIPBOARD_READ : MAX_IMAGE_BYTES)) return { name, size: blob.size };
    const bytes = Buffer.from(await blob.arrayBuffer());
    // Again after the read: a window that started over meanwhile gets no re-encoding either.
    if (!live()) return undefined;
    if (bytes.length > MAX_IMAGE_BYTES && type === "image/png") {
      const jpeg = toJpeg(bytes);
      if (jpeg && jpeg.length <= MAX_IMAGE_BYTES) return { name: `screenshot-${stamp}.jpg`, size: jpeg.length, bytes: jpeg };
    }
    return { name, size: bytes.length, bytes };
  }
  return undefined;
}

/** The attachments the host holds for the window, by id. */
export class AttachmentStore {
  private readonly held = new Map<string, Held>();
  private readonly platform: NodeJS.Platform;
  private readonly fs: IntakeFs;
  private readonly thumbnail: ((bytes: Buffer) => string | undefined) | undefined;
  private readonly newId: () => string;
  private readonly maxHeld: number;
  private readonly maxHeldBytes: number;
  /** The intake in progress: one at a time, so the caps are checked against what is really held. */
  private queue: Promise<void> = Promise.resolve();
  /** Intakes currently running or queued behind `this.queue`. */
  private pending = 0;
  /** Dropped-item arrays currently retained by pending or running `addDropped` calls. */
  private readonly pendingBatches = new Set<DroppedItem[]>();
  /** Per batch, the bytes of the item being judged now: taken out of the batch, not held yet, still retained. */
  private readonly judging = new Map<DroppedItem[], number>();
  /** Incremented on `clear()` so in-flight or queued intakes from before a reload never insert into `held`. */
  private generation = 0;
  private readonly readTimeoutMs: number;
  /** Filesystem operations given up on whose native call has not ended yet (`MAX_STALLED_FS`). */
  private stalled = 0;
  /** Settled by `clear()`: intakes waiting in the queue stop waiting (and, being stale, end at once). */
  private cleared = settler();
  /** The running `fsInTime` operations, each by its give-up: `clear()` gives them all up (`MAX_STALLED_FS`). */
  private readonly fsRunning = new Set<() => void>();
  private readonly deniedDirs: () => readonly string[];
  /** Room reserved for drops whose bytes have not arrived yet, by ticket. Each one holds a pending place. */
  private readonly reservations = new Map<string, Reservation>();
  private readonly reservationMs: number;

  constructor(opts: AttachmentStoreOptions = {}) {
    this.platform = opts.platform ?? process.platform;
    this.fs = opts.fs ?? nodeFs;
    this.thumbnail = opts.thumbnail;
    this.newId = opts.newId ?? (() => `att_${crypto.randomBytes(8).toString("hex")}`);
    this.maxHeld = opts.maxHeld ?? MAX_HELD;
    this.maxHeldBytes = opts.maxHeldBytes ?? MAX_HELD_BYTES;
    this.readTimeoutMs = opts.readTimeoutMs ?? READ_TIMEOUT_MS;
    this.deniedDirs = opts.deniedDirs ?? (() => []);
    this.reservationMs = opts.reservationMs ?? RESERVATION_MS;
  }

  /** How many attachments, and bytes, are held. */
  get count(): number {
    return this.held.size;
  }
  get bytes(): number {
    let total = 0;
    for (const h of this.held.values()) total += h.size;
    return total;
  }
  /**
   * The window's generation now. An IPC entry (a pick, a paste) takes it before its first wait (the
   * dialog, the clipboard) and carries it through, so nothing started before a `clear()` is held after it.
   */
  get epoch(): number {
    return this.generation;
  }
  /** How many intakes are currently running or queued. */
  get pendingCount(): number {
    return this.pending;
  }
  /** Total dropped bytes currently referenced by queued or in-flight `addDropped` calls. */
  get pendingBytes(): number {
    let total = 0;
    for (const batch of this.pendingBatches) {
      for (const item of batch) total += item.bytes?.byteLength ?? 0;
    }
    for (const bytes of this.judging.values()) total += bytes;
    return total;
  }
  /** Bytes reserved for drops whose bytes have not arrived yet. */
  get reservedBytes(): number {
    let total = 0;
    for (const r of this.reservations.values()) total += r.bytes;
    return total;
  }

  /**
   * Room for one drop, asked for before the preload reads or sends a byte of it: `count` files that will
   * carry bytes, `bytes` in all (each at most the image limit plus one). Refused, with a line for the
   * window, when the intakes are full or when the bytes would not fit in the one budget shared by what
   * is held, what other drops are carrying and what they reserved. The ticket names the room in
   * `addReserved`, once; unused, it lapses after `reservationMs`.
   */
  reserve(rawCount: unknown, rawBytes: unknown): { ticket: string } | { refused: string } {
    if (typeof rawCount !== "number" || !Number.isSafeInteger(rawCount) || rawCount < 0 || rawCount > MAX_FILES_PER_CALL) {
      throw new IpcRefusal(`A drop reserves room for at most ${MAX_FILES_PER_CALL} files.`);
    }
    if (typeof rawBytes !== "number" || !Number.isSafeInteger(rawBytes) || rawBytes < 0 || rawBytes > rawCount * (MAX_IMAGE_BYTES + 1)) {
      throw new IpcRefusal("A drop reserves at most the image limit plus one byte per file.");
    }
    if (this.pending >= MAX_PENDING_INTAKES) return { refused: busy() };
    if (rawCount > 0 && this.held.size >= this.maxHeld) return { refused: "Too many attachments are waiting to be sent. Send or remove some first." };
    if (this.bytes + this.pendingBytes + this.reservedBytes + rawBytes > this.maxHeldBytes) {
      return {
        refused: `These files are more than the host can hold unsent right now (${mb(this.maxHeldBytes)} in all). Send or remove some attachments, or drop fewer files.`,
      };
    }
    const ticket = `r_${crypto.randomBytes(8).toString("hex")}`;
    const timer = setTimeout(() => this.endReservation(ticket), this.reservationMs);
    timer.unref?.();
    this.reservations.set(ticket, { count: rawCount, bytes: rawBytes, gen: this.generation, timer });
    this.pending++;
    return { ticket };
  }

  /** Gives a reservation's room back (used, lapsed, or refused). */
  private endReservation(ticket: string): Reservation | undefined {
    const r = this.reservations.get(ticket);
    if (!r) return undefined;
    clearTimeout(r.timer);
    this.reservations.delete(ticket);
    this.pending--;
    return r;
  }

  /**
   * A drop whose room was reserved (`reserve`): the ticket is used up, and the batch is checked against
   * it (no more files with bytes, no more bytes) and the draft's ids are checked, before anything is kept.
   */
  async addReserved(rawTicket: unknown, rawItems: unknown, rawDraft: unknown): Promise<AttachmentView[]> {
    const r = typeof rawTicket === "string" ? this.endReservation(rawTicket) : undefined;
    if (!r) throw new IpcRefusal("This drop had no room reserved, or it lapsed. Drop the files again.");
    const { items, draftIds } = this.droppedBatch(rawItems, rawDraft);
    const carrying = items.filter((item) => item.bytes !== undefined);
    if (carrying.length > r.count || carrying.reduce((sum, item) => sum + item.bytes!.byteLength, 0) > r.bytes) {
      throw new IpcRefusal("A drop carried more than it reserved room for.");
    }
    return this.dropBatch(items, draftIds, r.gen);
  }

  /** A dropped batch and its draft, checked whole before any of it is kept. */
  private droppedBatch(rawItems: unknown, rawDraft: unknown): { items: DroppedItem[]; draftIds: string[] } {
    if (!Array.isArray(rawItems) || rawItems.length > MAX_LIST_LENGTH) throw new IpcRefusal(`dropped files must be a list of at most ${MAX_LIST_LENGTH}.`);
    const items = rawItems.map((raw, index) => droppedItem(raw, index));
    return { items, draftIds: attachmentIds(rawDraft) };
  }

  /**
   * Takes files by path (picked in the dialog, or dropped). `draft`: the ids the message being written
   * already holds. One chip per path, in order; a refused file is not held and its chip says why.
   */
  async addPaths(rawPaths: unknown, rawDraft: unknown, gen: number = this.generation): Promise<AttachmentView[]> {
    if (!Array.isArray(rawPaths) || rawPaths.length > MAX_LIST_LENGTH) throw new IpcRefusal(`paths must be a list of at most ${MAX_LIST_LENGTH}.`);
    // Started before a clear(): nothing for the new window, and no place in the queue.
    if (gen !== this.generation) return [];
    return this.oneAtATime(
      async () => {
        const draft = this.draftOf(rawDraft);
        const chips: AttachmentView[] = [];
        for (const [index, p] of rawPaths.entries()) {
          const name = typeof p === "string" && p !== "" ? (this.platform === "win32" ? path.win32.basename(p) : path.posix.basename(p)) : "";
          if (index >= MAX_FILES_PER_CALL) {
            chips.push(this.refused(name || "file", undefined, new Refusal("attachment_too_many", `At most ${MAX_FILES_PER_CALL} files at once.`)));
            continue;
          }
          chips.push(await this.addPath(p, name, draft, gen));
        }
        return chips;
      },
      () =>
        rawPaths.map((p) => {
          const name = typeof p === "string" && p !== "" ? (this.platform === "win32" ? path.win32.basename(p) : path.posix.basename(p)) : "";
          return this.refused(name || "file", undefined, new Refusal("attachment_too_many", "Too many attachment intakes are already in progress. Try again in a moment."));
        }),
    );
  }

  /**
   * Takes dropped files as the preload sends them: each one's name and the bytes Chromium read for the
   * page (at most the image limit plus one), never a path. Chromium decides what a page may read; the
   * host reads nothing here. Judged like a picked file from the name on: name and type, size, the
   * daemon's full check. A refused chip says no size.
   */
  async addDropped(rawItems: unknown, rawDraft: unknown): Promise<AttachmentView[]> {
    const { items, draftIds } = this.droppedBatch(rawItems, rawDraft);
    return this.dropBatch(items, draftIds, this.generation);
  }

  private async dropBatch(items: DroppedItem[], draftIds: string[], gen: number): Promise<AttachmentView[]> {
    if (this.pending >= MAX_PENDING_INTAKES) {
      items.length = 0;
      throw new IpcRefusal(busy());
    }
    this.pendingBatches.add(items);
    return this.oneAtATime(
      async () => {
        try {
          const draft = this.draftOf(draftIds);
          const chips: AttachmentView[] = [];
          for (let index = 0; index < items.length; index++) {
            const item = items[index]!;
            // Drop the batch array's reference to this item's bytes as the loop advances.
            items[index] = { name: item.name };
            // Still retained while it is judged: counted until it is held (then the store counts it) or refused.
            this.judging.set(items, item.bytes?.byteLength ?? 0);
            try {
              chips.push(await this.addDroppedOne(item, index, draft, gen, () => this.judging.delete(items)));
            } finally {
              this.judging.delete(items);
            }
          }
          return chips;
        } finally {
          items.length = 0;
          this.pendingBatches.delete(items);
        }
      },
      () => {
        items.length = 0;
        this.pendingBatches.delete(items);
        throw new IpcRefusal(busy());
      },
    );
  }

  private async addDroppedOne(item: DroppedItem, index: number, draft: Held[], gen: number, onHeld: () => void): Promise<AttachmentView> {
    const { mediaType, kind } = declaredType(item.name);
    try {
      if (gen !== this.generation) throw changed();
      if (index >= MAX_FILES_PER_CALL) throw new Refusal("attachment_too_many", `At most ${MAX_FILES_PER_CALL} files at once.`);
      if (item.problem === "not_local") throw new Refusal("attachment_not_local", "This item cannot be attached: it is not a file on this computer.");
      if (item.problem === "unreadable" || !item.bytes) throw unavailable();
      await this.probe(item.name, mediaType);
      const cap = kind === "image" ? MAX_IMAGE_BYTES : MAX_TEXT_DOCUMENT_BYTES;
      if (item.bytes.byteLength > cap) {
        throw new Refusal("attachment_too_large", `This file is larger than ${cap} bytes (${mb(cap)}), the most one ${kind === "image" ? "image" : "document"} may be.`);
      }
      const bytes = Buffer.from(item.bytes.buffer, item.bytes.byteOffset, item.bytes.byteLength);
      this.limits(kind, bytes.length, draft);
      return await this.accept(item.name, mediaType, kind, bytes, draft, gen, onHeld);
    } catch (error) {
      return this.refused(item.name || "dropped item", undefined, fromDaemon(error), kind);
    }
  }

  /**
   * Takes an image from the clipboard (`clipboardImage`). Judged like a file, without the path steps;
   * one without `bytes` was too large to read, and is refused by its size.
   */
  async addImage(image: { name: string; size: number; bytes?: Buffer }, rawDraft: unknown, gen: number = this.generation): Promise<AttachmentView[]> {
    if (gen !== this.generation) return [];
    return this.oneAtATime(
      async () => {
        const draft = this.draftOf(rawDraft);
        const { mediaType, kind } = declaredType(image.name);
        try {
          if (gen !== this.generation) throw changed();
          await this.probe(image.name, mediaType);
          this.limits(kind, image.size, draft);
          if (!image.bytes) throw new Refusal("attachment_too_large", "This image is too large to attach.");
          return [await this.accept(image.name, mediaType, kind, image.bytes, draft, gen)];
        } catch (error) {
          return [this.refused(image.name, image.size, fromDaemon(error), kind)];
        }
      },
      () => [
        this.refused(
          image.name,
          image.size,
          new Refusal("attachment_too_many", "Too many attachment intakes are already in progress. Try again in a moment."),
          declaredType(image.name).kind,
        ),
      ],
    );
  }

  /**
   * Runs one intake after the ones before it (a pick, a drop, a paste, from any number of calls at once):
   * the caps are checked against what is held, not against a count that calls still reading will raise,
   * only one file's bytes are being read at a time, and at most `MAX_PENDING_INTAKES` may wait.
   */
  private oneAtATime<T>(work: () => Promise<T>, onBusy: () => T | Promise<T>): Promise<T> {
    if (this.pending >= MAX_PENDING_INTAKES) return Promise.resolve().then(onBusy);
    this.pending++;
    // Waits for the intakes before it, or for a clear(): then it is stale and ends without a call.
    const run = Promise.race([this.queue, this.cleared.promise]).then(work);
    const done = run.finally(() => {
      this.pending--;
    });
    this.queue = done.then(
      () => undefined,
      () => undefined,
    );
    return done;
  }

  /**
   * Takes the image on the system clipboard (`read`: Electron's `clipboard.read`). A clipboard that
   * cannot be read (on Windows, another program may hold it open) gives one refused chip with a plain
   * line, never the OS's error text. Nothing on it: no chip.
   */
  async addClipboard(read: () => Promise<readonly ClipboardItemLike[]>, toJpeg: (png: Buffer) => Buffer | undefined, rawDraft: unknown): Promise<AttachmentView[]> {
    // Taken here, before the clipboard is read: a clear() during any of its waits voids this paste.
    const gen = this.generation;
    const live = () => gen === this.generation;
    let image: Awaited<ReturnType<typeof clipboardImage>>;
    try {
      const items = await read();
      image = live() ? await clipboardImage(items, toJpeg, new Date(), live) : undefined;
    } catch {
      if (!live()) return [];
      return [this.refused("screenshot", undefined, new Refusal("attachment_unreadable", "The clipboard could not be read. Try again."), "image")];
    }
    return image && live() ? this.addImage(image, rawDraft, gen) : [];
  }

  /** Forgets attachments (a chip removed, a queued message removed, a message sent). Unknown ids are ignored. */
  release(rawIds: unknown): void {
    for (const id of attachmentIds(rawIds)) this.held.delete(id);
  }

  /** Forgets everything (the window started over or shut down); aborts any in-flight intake before holding. */
  clear(): void {
    this.generation++;
    this.held.clear();
    // A running file operation is given up now, not at its deadline: its native call is counted as
    // stalled until it ends, so the new window cannot start a second one beside it.
    for (const giveUp of [...this.fsRunning]) giveUp();
    this.fsRunning.clear();
    for (const ticket of [...this.reservations.keys()]) this.endReservation(ticket);
    // Queued intakes stop waiting; the new window's intakes do not queue behind a stale one still running.
    this.cleared.settle();
    this.cleared = settler();
    this.queue = Promise.resolve();
  }

  /** The attachments a body names, in its order, as the daemon takes them. An id not held is refused. */
  resolve(ids: string[]): AttachmentInput[] {
    return ids.map((id) => {
      const h = this.held.get(id);
      if (!h) throw new IpcRefusal("An attachment of this message is no longer held; attach it again.");
      return { name: h.name, mediaType: h.mediaType, data: h.data };
    });
  }

  /** The held attachments a draft names (unknown ids are not counted: the host decides, not the window). */
  private draftOf(rawDraft: unknown): Held[] {
    const out: Held[] = [];
    for (const id of attachmentIds(rawDraft)) {
      const h = this.held.get(id);
      if (h) out.push(h);
    }
    return out;
  }

  private refused(name: string, size: number | undefined, refusal: Refusal, kind: "image" | "text" = declaredType(name).kind): AttachmentView {
    return {
      id: this.newId(),
      name: shownName(name || "file"),
      kind: TYPE_CODES.has(refusal.code) ? "file" : kind,
      ...(size !== undefined ? { size } : {}),
      refused: { code: refusal.code, message: refusal.message },
    };
  }

  /** The daemon's name and type rules, before the file is touched (a stand-in body of the right type). */
  private async probe(name: string, mediaType: string): Promise<void> {
    await prepareAttachmentsAsync([{ name, mediaType, data: (MAGIC[mediaType] ?? Buffer.alloc(0)).toString("base64") }]);
  }

  /** The daemon's limits for one more file of `kind` and `size` in this draft, and what the host may hold. */
  private limits(kind: "image" | "text", size: number, draft: Held[]): void {
    const cap = kind === "image" ? MAX_IMAGE_BYTES : MAX_TEXT_DOCUMENT_BYTES;
    if (size > cap) {
      throw new Refusal("attachment_too_large", `This file is larger than ${cap} bytes (${mb(cap)}), the most one ${kind === "image" ? "image" : "document"} may be.`);
    }
    const same = draft.filter((h) => h.kind === kind).length;
    if (kind === "image" && same >= MAX_IMAGES) throw new Refusal("attachment_too_many", `At most ${MAX_IMAGES} images per message.`);
    if (kind === "text" && same >= MAX_TEXT_DOCUMENTS) throw new Refusal("attachment_too_many", `At most ${MAX_TEXT_DOCUMENTS} documents per message.`);
    const total = draft.reduce((sum, h) => sum + h.size, 0) + size;
    if (total > MAX_ATTACHMENT_TOTAL_BYTES) {
      throw new Refusal("attachment_too_large", `Attachments together are larger than ${MAX_ATTACHMENT_TOTAL_BYTES} bytes (${mb(MAX_ATTACHMENT_TOTAL_BYTES)}).`);
    }
    if (this.held.size >= this.maxHeld || this.bytes + size > this.maxHeldBytes) {
      throw new Refusal("attachment_too_many", "Too many attachments are waiting to be sent. Send or remove some first.");
    }
  }

  /** Judges one path; reads the file only once everything that can be judged without reading it passed. */
  private async addPath(p: unknown, name: string, draft: Held[], gen: number): Promise<AttachmentView> {
    if (gen !== this.generation) return this.refused(name || "file", undefined, changed());
    const lib = this.platform === "win32" ? path.win32 : path.posix;
    if (typeof p !== "string" || p === "" || p.length > 4096 || p.includes("\u0000") || !lib.isAbsolute(p)) {
      return this.refused(name || "dropped item", undefined, new Refusal("attachment_not_local", "This item cannot be attached: it is not a file on this computer."));
    }
    // From the text alone, before any filesystem call: a UNC share would be an SMB connection.
    const problem = clientPathProblem(p, this.platform);
    if (problem) return this.refused(name, undefined, new Refusal("attachment_not_local", `This file cannot be attached: its path ${problem}.`));
    const { mediaType, kind } = declaredType(name);
    let size: number | undefined;
    try {
      // The daemon's rules for the name and type (secret-file names, PDF/Office, SVG, ...): nothing read yet.
      await this.probe(name, mediaType);
      // Every filesystem call for this file, from lstat to the last read, under one deadline.
      const bytes = await this.fsInTime(gen, async (fs, live) => {
        const { real, folder } = await this.realFile(p, lib, fs);
        // The name the file really has is judged too: a link's target (notes.txt -> .env), or the long
        // name behind a Windows 8.3 short name (MY_SEC~1.TXT -> my_secret.txt).
        const realName = lib.basename(real);
        if (!samePath(realName, name, this.platform)) await this.probe(realName, declaredType(realName).mediaType);
        // 64-bit: a Windows file id can be beyond what a plain number holds exactly.
        const stat = await fs.stat(real, { bigint: true });
        if (stat.isDirectory()) throw new Refusal("attachment_not_file", "This is a folder: attach the files in it one by one.");
        if (!stat.isFile()) throw new Refusal("attachment_not_file", "This item cannot be attached: it is not a regular file (a device, pipe or socket).");
        size = Number(stat.size);
        this.limits(kind, size, draft);
        return this.readCapped(real, folder, stat, kind === "image" ? MAX_IMAGE_BYTES : MAX_TEXT_DOCUMENT_BYTES, fs, live);
      });
      size = bytes.length;
      return await this.accept(name, mediaType, kind, bytes, draft, gen);
    } catch (error) {
      return this.refused(name, size, fromDaemon(error), kind);
    }
  }

  /**
   * The file a picked path reaches. A folder is refused. A link is followed only to a file in the same
   * folder as the link (`a.txt` -> `b.txt`); a link out of it (a home directory, another drive, a share)
   * is refused. The real path must be a local path too (a junction above it may lead to a share).
   */
  private async realFile(p: string, lib: typeof path.posix, fs: IntakeFs): Promise<{ real: string; folder: Folder }> {
    let link: Awaited<ReturnType<IntakeFs["lstat"]>>;
    try {
      link = await fs.lstat(p);
    } catch (error) {
      if (error instanceof Refusal) throw error; // given up on (`live`): not a file that cannot be read
      throw new Refusal("attachment_unreadable", "This file cannot be attached: it is not there, or it cannot be read.");
    }
    if (link.isDirectory()) throw new Refusal("attachment_not_file", "This is a folder: attach the files in it one by one.");
    let real: string;
    let folder: Folder;
    try {
      real = await fs.realpath(p);
      const realParent = await fs.realpath(lib.dirname(p));
      // The folder's identity as well as its name: names alone cannot tell two folders apart whose names
      // differ only in case (a case-sensitive NTFS folder may hold both).
      const id = await fs.stat(realParent, { bigint: true });
      folder = { path: realParent, dev: BigInt(id.dev), ino: BigInt(id.ino) };
    } catch (error) {
      if (error instanceof Refusal) throw error;
      throw new Refusal("attachment_unreadable", "This file cannot be attached: the place it links to cannot be read.");
    }
    // A place the app keeps to itself (its profile, the client store, the machine folder): one plain
    // reason, whatever is there. The places are compared as they are named and as they really are.
    for (const dir of this.deniedDirs()) {
      // A place that cannot be resolved is compared by its name; an operation given up on stops here.
      const realDir = await fs.realpath(dir).catch((error: unknown) => {
        if (error instanceof Refusal) throw error;
        return dir;
      });
      if (insideDir(dir, real, this.platform) || insideDir(realDir, real, this.platform)) throw unavailable();
    }
    // The canonical path is kept as realpath gives it (on Windows the long name, not an 8.3 alias).
    // Containment is enforced unconditionally (not gated on lstat.isSymbolicLink), covering TOCTOU swaps
    // between lstat and realpath and Windows non-symlink reparse points.
    // On Windows a name that differs only in case is the same folder only if it is the same folder
    // (its identity); exactly the same name needs no second look.
    if (lib.dirname(real) !== folder.path && !(await this.sameFolder(lib.dirname(real), folder, fs))) {
      throw new Refusal("attachment_link_outside", "This file is a link to a file outside the folder it was picked from. Attach the file itself.");
    }
    const problem = clientPathProblem(real, this.platform);
    if (problem) throw new Refusal("attachment_not_local", `This file cannot be attached: it leads to a path that ${problem}.`);
    return { real, folder };
  }

  /**
   * Whether `dir` is `folder`: the same name (on Windows, without case) and the same identity (dev and
   * ino as 64-bit numbers), so a case-only sibling in a case-sensitive folder, or a folder swapped for
   * another of the same name, is not taken for it.
   */
  private async sameFolder(dir: string, folder: Folder, fs: IntakeFs): Promise<boolean> {
    if (!samePath(dir, folder.path, this.platform)) return false;
    const id = await fs.stat(dir, { bigint: true });
    return BigInt(id.dev) === folder.dev && BigInt(id.ino) === folder.ino;
  }

  /**
   * Where the opened file is now. Windows has no O_NOFOLLOW, and a file can be moved or replaced between
   * the check and the open: its real place, asked again after the open, must still be in the folder
   * judged before (the same folder, by identity), and the file there must be the one opened (dev and ino).
   * Node has no "final path of this handle" call, so the path is asked by name and tied to the handle by
   * its identity.
   */
  private async stillInFolder(real: string, folder: Folder, opened: { dev: number | bigint; ino: number | bigint }, fs: IntakeFs): Promise<void> {
    const lib = this.platform === "win32" ? path.win32 : path.posix;
    let there: { dev: number | bigint; ino: number | bigint };
    try {
      const again = await fs.realpath(real);
      if (!(await this.sameFolder(lib.dirname(again), folder, fs))) throw changed();
      there = await fs.stat(again, { bigint: true });
    } catch (error) {
      if (error instanceof Refusal) throw error;
      throw changed();
    }
    if (BigInt(there.dev) !== BigInt(opened.dev) || BigInt(there.ino) !== BigInt(opened.ino)) throw changed();
  }

  /**
   * One file's filesystem operation (`op`), given up after `readTimeoutMs` in all. A native call cannot
   * be cancelled: the one that stalled is counted (`stalled`) until it ends, and while `MAX_STALLED_FS`
   * are out no path is looked at. A `clear()` gives it up too, at once: the intake ends and its call is
   * counted the same way. `op` gets the filesystem guarded by `live`, which fails once the operation was
   * given up on or the window started over, so it makes no further call after that.
   */
  private async fsInTime<T>(gen: number, op: (fs: IntakeFs, live: () => void) => Promise<T>): Promise<T> {
    if (this.stalled >= MAX_STALLED_FS) throw fsPaused();
    let abandoned = false;
    const live = () => {
      if (abandoned || gen !== this.generation) throw changed();
    };
    const running = op(guardedFs(this.fs, live), live);
    let timer: NodeJS.Timeout | undefined;
    let stop: (() => void) | undefined;
    try {
      return await Promise.race([
        running,
        new Promise<never>((_, reject) => {
          const giveUp = (why: Refusal) => {
            if (abandoned) return;
            abandoned = true;
            this.stalled++;
            const ended = () => {
              this.stalled--;
            };
            running.then(ended, ended);
            reject(why);
          };
          timer = setTimeout(() => giveUp(tooSlow()), this.readTimeoutMs);
          stop = () => giveUp(changed());
          this.fsRunning.add(stop);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      if (stop) this.fsRunning.delete(stop);
    }
  }

  /**
   * Reads the file that was judged: the same file (dev and ino, as 64-bit numbers), still a regular file,
   * within the cap when opened, and exactly the size it had then. Never more than `cap + 1` bytes.
   */
  private async readCapped(
    real: string,
    folder: Folder,
    judged: { dev: number | bigint; ino: number | bigint },
    cap: number,
    fs: IntakeFs,
    live: () => void,
  ): Promise<Buffer> {
    let handle: Awaited<ReturnType<IntakeFs["open"]>>;
    try {
      handle = await fs.open(real, OPEN_FLAGS);
    } catch (error) {
      // A link swapped in since the check (O_NOFOLLOW).
      if ((error as NodeJS.ErrnoException).code === "ELOOP") throw changed();
      throw error;
    }
    try {
      const now = await handle.stat({ bigint: true });
      live();
      if (!now.isFile() || BigInt(now.dev) !== BigInt(judged.dev) || BigInt(now.ino) !== BigInt(judged.ino)) throw changed();
      await this.stillInFolder(real, folder, now, fs);
      live();
      const size = Number(now.size);
      if (size > cap) throw new Refusal("attachment_too_large", `This file is larger than ${cap} bytes (${mb(cap)}).`);
      const buffer = Buffer.alloc(size + 1);
      let read = 0;
      while (read < buffer.length) {
        live();
        const { bytesRead } = await handle.read(buffer, read, buffer.length - read, read);
        if (bytesRead === 0) break;
        read += bytesRead;
      }
      // Grew or shrank since it was opened: what was read is not the file, so nothing is attached.
      if (read !== size) throw changed();
      return buffer.subarray(0, read);
    } finally {
      await handle.close();
    }
  }

  /** The daemon's full check on the bytes (type, UTF-8, secret content), then held under a new id. */
  private async accept(
    name: string,
    mediaType: string,
    kind: "image" | "text",
    bytes: Buffer,
    draft: Held[],
    gen: number,
    onHeld: () => void = () => undefined,
  ): Promise<AttachmentView> {
    this.limits(kind, bytes.length, draft);
    const data = bytes.toString("base64");
    await prepareAttachmentsAsync([{ name, mediaType, data }]);
    // Again, with nothing awaited between these checks and holding it (nor a clear() in between).
    if (gen !== this.generation) throw changed();
    this.limits(kind, bytes.length, draft);
    const id = this.newId();
    const held: Held = { id, name, mediaType, kind, size: bytes.length, data };
    this.held.set(id, held);
    onHeld();
    draft.push(held);
    // A preview only from a PNG or JPEG whose header is within the decode caps (never a GIF or WebP).
    const thumbnail = kind === "image" && decodable(bytes) ? checkedThumbnail(this.thumbnail?.(bytes)) : undefined;
    return { id, name: shownName(name), kind, size: bytes.length, ...(thumbnail ? { thumbnail } : {}) };
  }
}

/** Most picks whose files the window has not asked to be read yet; an older one is forgotten. */
const MAX_OPEN_PICKS = 4;
/** How long a pick's paths wait for the window to ask for them (`take`). */
const PICK_MS = 60_000;

/** A file picker in two steps: the dialog (`open`), then the read (`take`). Called with a draft, both at once. */
export interface FilePicker<D, R> {
  (draft: D): Promise<R[]>;
  /** The dialog, one at a time: resolves when it closes, with an id for what was picked ("" for nothing). The paths stay here. */
  open(): Promise<string>;
  /** The files picked under `id`, handed to `addPaths` (once; an unknown or used id reads nothing). */
  take(id: unknown, draft: D): Promise<R[]>;
}

/**
 * Runs a file-picker dialog one at a time, then hands the chosen paths to `addPaths` after the dialog
 * lock is released so a slow read (e.g. a cloud placeholder) never locks out the picker. `epoch` (the
 * store's generation) is taken when the pick starts, before the dialog, and goes with the paths: a
 * window that started over while the dialog was open gets nothing from it. `open` answers as soon as
 * the dialog closes, so the window is not held under it while the files are read (`take`).
 */
export function createFilePicker<D, R>(
  choose: () => Promise<string[] | undefined>,
  addPaths: (paths: string[], draft: D, gen: number | undefined) => Promise<R[]>,
  epoch?: () => number,
): FilePicker<D, R> {
  const dialog = oneAtATime(choose, () => undefined);
  const picks = new Map<string, { paths: string[]; gen: number | undefined; timer: NodeJS.Timeout }>();
  const forget = (id: string) => {
    const pick = picks.get(id);
    if (pick) clearTimeout(pick.timer);
    picks.delete(id);
    return pick;
  };
  const open = async (): Promise<string> => {
    const gen = epoch?.();
    const paths = await dialog();
    if (!paths || paths.length === 0) return "";
    if (gen !== undefined && gen !== epoch?.()) return "";
    const id = `p_${crypto.randomBytes(8).toString("hex")}`;
    const timer = setTimeout(() => forget(id), PICK_MS);
    timer.unref?.();
    picks.set(id, { paths: paths.slice(0, MAX_LIST_LENGTH), gen, timer });
    while (picks.size > MAX_OPEN_PICKS) forget(picks.keys().next().value!);
    return id;
  };
  const take = async (id: unknown, draft: D): Promise<R[]> => {
    const pick = typeof id === "string" ? forget(id) : undefined;
    if (!pick) return [];
    if (pick.gen !== undefined && pick.gen !== epoch?.()) return [];
    return addPaths(pick.paths, draft, pick.gen);
  };
  return Object.assign(async (draft: D) => take(await open(), draft), { open, take });
}

/**
 * A validated window request, with its attachment ids replaced by the attachments themselves, sent to
 * the daemon. Attachments the daemon took (200) are forgotten; any other answer keeps them, so a queued
 * message, or a refused steer sent again as a new message, still has them.
 */
export async function sendWithAttachments(
  req: DaemonRequest,
  store: AttachmentStore,
  send: (req: DaemonRequest) => Promise<DaemonResponse>,
): Promise<DaemonResponse> {
  const ids = req.body && Array.isArray(req.body.attachments) ? (req.body.attachments as string[]) : [];
  if (ids.length === 0) return send(req);
  const forwarded: DaemonRequest = { ...req, body: { ...req.body, attachments: store.resolve(ids) } };
  const res = await send(forwarded);
  if (res.status === 200) store.release(ids);
  return res;
}
