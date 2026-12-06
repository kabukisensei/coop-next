import crypto from "node:crypto";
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

/** A preview made in the main process: decoded, scaled down, re-encoded as PNG, and capped. */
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

/** Largest clipboard image read at all. Between the image limit and this, a PNG is re-encoded as JPEG. */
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
): Promise<{ name: string; size: number; bytes?: Buffer } | undefined> {
  const two = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`;
  for (const item of items) {
    const found = CLIPBOARD_TYPES.find(([type]) => item.types.includes(type));
    if (!found) continue;
    const [type, ext] = found;
    const blob = (await item.getType(type)) as { size?: unknown; arrayBuffer?: () => Promise<ArrayBuffer> } | null;
    if (!blob || typeof blob.size !== "number" || typeof blob.arrayBuffer !== "function") continue;
    const name = `screenshot-${stamp}.${ext}`;
    if (blob.size > MAX_CLIPBOARD_READ) return { name, size: blob.size };
    const bytes = Buffer.from(await blob.arrayBuffer());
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

  constructor(opts: AttachmentStoreOptions = {}) {
    this.platform = opts.platform ?? process.platform;
    this.fs = opts.fs ?? nodeFs;
    this.thumbnail = opts.thumbnail;
    this.newId = opts.newId ?? (() => `att_${crypto.randomBytes(8).toString("hex")}`);
    this.maxHeld = opts.maxHeld ?? MAX_HELD;
    this.maxHeldBytes = opts.maxHeldBytes ?? MAX_HELD_BYTES;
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
   * Takes files by path (picked in the dialog, or dropped). `draft`: the ids the message being written
   * already holds. One chip per path, in order; a refused file is not held and its chip says why.
   */
  async addPaths(rawPaths: unknown, rawDraft: unknown): Promise<AttachmentView[]> {
    if (!Array.isArray(rawPaths)) throw new IpcRefusal("paths must be a list.");
    const draft = this.draftOf(rawDraft);
    const chips: AttachmentView[] = [];
    for (const [index, p] of rawPaths.entries()) {
      const name = typeof p === "string" && p !== "" ? (this.platform === "win32" ? path.win32.basename(p) : path.posix.basename(p)) : "";
      if (index >= MAX_FILES_PER_CALL) {
        chips.push(this.refused(name || "file", undefined, new Refusal("attachment_too_many", `At most ${MAX_FILES_PER_CALL} files at once.`)));
        continue;
      }
      chips.push(await this.addPath(p, name, draft));
    }
    return chips;
  }

  /**
   * Takes an image from the clipboard (`clipboardImage`). Judged like a file, without the path steps;
   * one without `bytes` was too large to read, and is refused by its size.
   */
  async addImage(image: { name: string; size: number; bytes?: Buffer }, rawDraft: unknown): Promise<AttachmentView[]> {
    const draft = this.draftOf(rawDraft);
    const { mediaType, kind } = declaredType(image.name);
    try {
      await this.probe(image.name, mediaType);
      this.limits(kind, image.size, draft);
      if (!image.bytes) throw new Refusal("attachment_too_large", "This image is too large to attach.");
      return [await this.accept(image.name, mediaType, kind, image.bytes, draft)];
    } catch (error) {
      return [this.refused(image.name, image.size, fromDaemon(error), kind)];
    }
  }

  /** Forgets attachments (a chip removed, a queued message removed, a message sent). Unknown ids are ignored. */
  release(rawIds: unknown): void {
    for (const id of attachmentIds(rawIds)) this.held.delete(id);
  }

  /** Forgets everything (the window started over). */
  clear(): void {
    this.held.clear();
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
  private async addPath(p: unknown, name: string, draft: Held[]): Promise<AttachmentView> {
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
      const real = await this.realFile(p, lib);
      // The name the file really has is judged too: a link's target (notes.txt -> .env), or the long
      // name behind a Windows 8.3 short name (MY_SEC~1.TXT -> my_secret.txt).
      const realName = lib.basename(real);
      if (!samePath(realName, name, this.platform)) await this.probe(realName, declaredType(realName).mediaType);
      const stat = await this.fs.stat(real);
      if (stat.isDirectory()) throw new Refusal("attachment_not_file", "This is a folder: attach the files in it one by one.");
      if (!stat.isFile()) throw new Refusal("attachment_not_file", "This item cannot be attached: it is not a regular file (a device, pipe or socket).");
      size = stat.size;
      this.limits(kind, stat.size, draft);
      const bytes = await this.readCapped(real, stat, kind === "image" ? MAX_IMAGE_BYTES : MAX_TEXT_DOCUMENT_BYTES);
      size = bytes.length;
      return await this.accept(name, mediaType, kind, bytes, draft);
    } catch (error) {
      return this.refused(name, size, fromDaemon(error), kind);
    }
  }

  /**
   * The file a picked path reaches. A folder is refused. A link is followed only to a file in the same
   * folder as the link (`a.txt` -> `b.txt`); a link out of it (a home directory, another drive, a share)
   * is refused. The real path must be a local path too (a junction above it may lead to a share).
   */
  private async realFile(p: string, lib: typeof path.posix): Promise<string> {
    let link: Awaited<ReturnType<IntakeFs["lstat"]>>;
    try {
      link = await this.fs.lstat(p);
    } catch {
      throw new Refusal("attachment_unreadable", "This file cannot be attached: it is not there, or it cannot be read.");
    }
    if (link.isDirectory()) throw new Refusal("attachment_not_file", "This is a folder: attach the files in it one by one.");
    let real: string;
    let realParent: string;
    try {
      real = await this.fs.realpath(p);
      realParent = await this.fs.realpath(lib.dirname(p));
    } catch {
      throw new Refusal("attachment_unreadable", "This file cannot be attached: the place it links to cannot be read.");
    }
    // The canonical path is kept as realpath gives it (on Windows the long name, not an 8.3 alias).
    if (link.isSymbolicLink() && !samePath(lib.dirname(real), realParent, this.platform)) {
      throw new Refusal("attachment_link_outside", "This file is a link to a file outside the folder it was picked from. Attach the file itself.");
    }
    const problem = clientPathProblem(real, this.platform);
    if (problem) throw new Refusal("attachment_not_local", `This file cannot be attached: it leads to a path that ${problem}.`);
    return real;
  }

  /** Reads at most `cap + 1` bytes from the file that was judged (same file, still a regular file, not grown past the cap). */
  private async readCapped(real: string, judged: { dev: number; ino: number }, cap: number): Promise<Buffer> {
    const handle = await this.fs.open(real, "r");
    try {
      const now = await handle.stat();
      if (!now.isFile() || now.dev !== judged.dev || now.ino !== judged.ino) {
        throw new Refusal("attachment_changed", "This file changed while it was being attached. Attach it again.");
      }
      const buffer = Buffer.alloc(Math.min(now.size, cap) + 1);
      let read = 0;
      while (read < buffer.length) {
        const { bytesRead } = await handle.read(buffer, read, buffer.length - read, read);
        if (bytesRead === 0) break;
        read += bytesRead;
      }
      if (read > cap) throw new Refusal("attachment_too_large", `This file is larger than ${cap} bytes (${mb(cap)}).`);
      return buffer.subarray(0, read);
    } finally {
      await handle.close();
    }
  }

  /** The daemon's full check on the bytes (type, UTF-8, secret content), then held under a new id. */
  private async accept(name: string, mediaType: string, kind: "image" | "text", bytes: Buffer, draft: Held[]): Promise<AttachmentView> {
    this.limits(kind, bytes.length, draft);
    const data = bytes.toString("base64");
    await prepareAttachmentsAsync([{ name, mediaType, data }]);
    const id = this.newId();
    const held: Held = { id, name, mediaType, kind, size: bytes.length, data };
    this.held.set(id, held);
    draft.push(held);
    const thumbnail = kind === "image" ? checkedThumbnail(this.thumbnail?.(bytes)) : undefined;
    return { id, name: shownName(name), kind, size: bytes.length, ...(thumbnail ? { thumbnail } : {}) };
  }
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
