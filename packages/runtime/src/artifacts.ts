import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { appendFile, mkdir, open, readFile, stat } from "node:fs/promises";
import path from "node:path";

export type ArtifactStatus = "proposed" | "applied" | "discarded";
export type ArtifactDelivery = "staged" | "direct";
export type ArtifactKind = "create" | "edit" | "overwrite";

export interface ArtifactEvent {
  sessionId: string;
  path: string;
  kind: ArtifactKind;
  delivery: ArtifactDelivery;
  status: ArtifactStatus;
  at: string;
  hash: string;
  size: number;
  changeSetHash?: string;
}

export interface ArtifactRecord extends ArtifactEvent {
  firstAt: string;
}

export class InvalidArtifactCursorError extends Error {
  constructor() {
    super("Invalid artifacts cursor.");
  }
}

function eventFields(event: ArtifactEvent): ArtifactEvent {
  const { sessionId, path, kind, delivery, status, at, hash, size, changeSetHash } = event;
  return { sessionId, path, kind, delivery, status, at, hash, size,
    ...(changeSetHash === undefined ? {} : { changeSetHash }) };
}

function validEvent(event: ArtifactEvent): boolean {
  return typeof event.sessionId === "string" && event.sessionId.length > 0 &&
    typeof event.path === "string" && !/[:\\\0]/.test(event.path) &&
    event.path.split("/").every((part) => part !== "" && part !== "." && part !== "..") &&
    (event.kind === "create" || event.kind === "edit" || event.kind === "overwrite") &&
    (event.delivery === "staged" || event.delivery === "direct") &&
    (event.status === "proposed" || event.status === "applied" || event.status === "discarded") &&
    typeof event.at === "string" && Number.isFinite(Date.parse(event.at)) &&
    typeof event.hash === "string" && /^sha256:[0-9a-f]{64}$/.test(event.hash) &&
    Number.isSafeInteger(event.size) && event.size >= 0 &&
    (event.changeSetHash === undefined || typeof event.changeSetHash === "string");
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

type ArtifactAnchor = Pick<ArtifactEvent, "at" | "sessionId" | "path">;

function compareRows(a: ArtifactAnchor, b: ArtifactAnchor): number {
  return Date.parse(b.at) - Date.parse(a.at) ||
    compareText(a.sessionId, b.sessionId) || compareText(a.path, b.path);
}

function cursorFor(event: ArtifactAnchor): string {
  return createHash("sha256").update(JSON.stringify([event.at, event.sessionId, event.path])).digest("base64url");
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

interface ArtifactIndex {
  file: Stats;
  rows: Map<string, ArtifactRecord>;
  anchors: Map<string, ArtifactAnchor>;
  ordered: ArtifactRecord[] | undefined;
}

function sameFile(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function sameVersion(a: Stats, b: Stats): boolean {
  return sameFile(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

function indexEvent(index: ArtifactIndex, event: ArtifactEvent): void {
  const { sessionId, path, at } = event;
  const key = JSON.stringify([sessionId, path]);
  index.rows.set(key, { ...event, firstAt: index.rows.get(key)?.firstAt ?? at });
  // Keep historical anchors so a cursor survives an update to its boundary row.
  index.anchors.set(cursorFor(event), { sessionId, path, at });
  index.ordered = undefined;
}

function pageStart(rows: ArtifactRecord[], anchor: ArtifactAnchor): number {
  let start = 0;
  let end = rows.length;
  while (start < end) {
    const mid = Math.floor((start + end) / 2);
    if (compareRows(rows[mid]!, anchor) > 0) end = mid;
    else start = mid + 1;
  }
  return start;
}

export class ArtifactLedger {
  private readonly filePath: string;
  private tail = Promise.resolve();
  private lastAppend: Stats | undefined;
  private index: ArtifactIndex | undefined;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  private async fileStat(): Promise<Stats | undefined> {
    return stat(this.filePath).catch((error: unknown) => {
      if (!missing(error)) throw error;
      return undefined;
    });
  }

  async record(event: ArtifactEvent): Promise<void> {
    if (!validEvent(event)) throw new Error("Invalid artifact event.");
    const fields = eventFields(event);
    const line = JSON.stringify({ v: 1, ...fields }) + "\n";
    const write = this.tail.then(async () => {
      const before = await this.fileStat();
      let prefix = "";
      if (!before) await mkdir(path.dirname(this.filePath), { recursive: true });
      if (before && (!this.lastAppend || !sameVersion(before, this.lastAppend))) {
        // Separate a valid or torn last line after a restart or an external write.
        const file = await open(this.filePath, "r").catch((error: unknown) => {
          if (!missing(error)) throw error;
          return undefined;
        });
        if (file) {
          try {
            const { size } = await file.stat();
            const byte = Buffer.alloc(1);
            if (size && (await file.read(byte, 0, 1, size - 1)).bytesRead && byte[0] !== 10) prefix = "\n";
          } finally {
            await file.close();
          }
        }
      }
      const appended = prefix + line;
      await appendFile(this.filePath, appended);
      const after = await this.fileStat();
      const expectedAppend = after && (!before || sameFile(before, after)) &&
        after.size === (before?.size ?? 0) + Buffer.byteLength(appended);
      this.lastAppend = expectedAppend ? after : undefined;
      const index = this.index;
      if (expectedAppend && before && index && sameVersion(index.file, before)) {
        indexEvent(index, fields);
        index.file = after;
      } else {
        this.index = undefined;
      }
    });
    this.tail = write.catch(() => {
      this.lastAppend = undefined;
      this.index = undefined;
    });
    return write;
  }

  async flush(): Promise<void> {
    await this.tail;
  }

  private async readIndex(file: Stats): Promise<ArtifactIndex> {
    const contents = await readFile(this.filePath, "utf8").catch((error: unknown) => {
      if (missing(error)) return "";
      throw error;
    });
    const index: ArtifactIndex = { file, rows: new Map(), anchors: new Map(), ordered: undefined };
    for (const line of contents.split("\n")) {
      if (!line.trim()) continue;
      let parsed: (ArtifactEvent & { v: number }) | null;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (parsed?.v === 1 && validEvent(parsed)) indexEvent(index, eventFields(parsed));
    }
    return index;
  }

  /** Limits clamp to 1–500, with 200 as the default. */
  async list(options?: { limit?: number; before?: string }): Promise<{
    artifacts: ArtifactRecord[];
    total: number;
    nextCursor?: string;
  }> {
    const before = options?.before;
    if (before !== undefined && !/^[A-Za-z0-9_-]{43}$/.test(before)) throw new InvalidArtifactCursorError();
    const limit = Math.min(500, Math.max(1, Math.trunc(options?.limit ?? 200))) || 200;
    await this.tail;
    const file = await this.fileStat();
    if (!file) {
      this.index = undefined;
      if (before !== undefined) throw new InvalidArtifactCursorError();
      return { artifacts: [], total: 0 };
    }
    let index = this.index;
    if (!index || !sameVersion(file, index.file)) {
      // Associate the index with the stat from before the read. A concurrent append invalidates it.
      index = this.index = await this.readIndex(file);
    }
    const anchor = before === undefined ? undefined : index.anchors.get(before);
    if (before !== undefined && !anchor) throw new InvalidArtifactCursorError();
    const ordered = index.ordered ??= [...index.rows.values()].sort(compareRows);
    const start = anchor ? pageStart(ordered, anchor) : 0;
    const end = start + limit;
    const artifacts = ordered.slice(start, end).map((row) => ({ ...row }));
    return { artifacts, total: index.rows.size,
      ...(ordered.length > end ? { nextCursor: cursorFor(artifacts[limit - 1]!) } : {}) };
  }
}
