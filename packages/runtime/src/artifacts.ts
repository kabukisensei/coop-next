import { createHash } from "node:crypto";
import { appendFile, mkdir, open, readFile } from "node:fs/promises";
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

function compareRows(a: ArtifactEvent, b: ArtifactEvent): number {
  return Date.parse(b.at) - Date.parse(a.at) ||
    compareText(a.sessionId, b.sessionId) || compareText(a.path, b.path);
}

function cursorFor(event: ArtifactEvent): string {
  return createHash("sha256").update(JSON.stringify([event.at, event.sessionId, event.path])).digest("base64url");
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

export class ArtifactLedger {
  private readonly filePath: string;
  private tail = Promise.resolve();
  private ready = false;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  async record(event: ArtifactEvent): Promise<void> {
    if (!validEvent(event)) throw new Error("Invalid artifact event.");
    const line = JSON.stringify({ v: 1, ...eventFields(event) }) + "\n";
    const write = this.tail.then(async () => {
      let prefix = "";
      if (!this.ready) {
        await mkdir(path.dirname(this.filePath), { recursive: true });
        // Preserve a valid or torn last line across a restart without rewriting the log.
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
      await appendFile(this.filePath, prefix + line);
      this.ready = true;
    });
    this.tail = write.catch(() => { this.ready = false; });
    return write;
  }

  async flush(): Promise<void> {
    await this.tail;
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
    const contents = await readFile(this.filePath, "utf8").catch((error: unknown) => {
      if (missing(error)) return "";
      throw error;
    });
    const rows = new Map<string, ArtifactRecord>();
    let anchor: ArtifactEvent | undefined;
    for (const line of contents.split("\n")) {
      if (!line.trim()) continue;
      let parsed: (ArtifactEvent & { v: number }) | null;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (!parsed || parsed.v !== 1 || !validEvent(parsed)) continue;
      const event = eventFields(parsed);
      // Old events stay in the log, so a cursor survives an update to its boundary row.
      if (before !== undefined && !anchor && cursorFor(event) === before) anchor = event;
      const key = JSON.stringify([event.sessionId, event.path]);
      rows.set(key, { ...event, firstAt: rows.get(key)?.firstAt ?? event.at });
    }
    if (before !== undefined && !anchor) throw new InvalidArtifactCursorError();
    const remaining = [...rows.values()].filter((row) => !anchor || compareRows(row, anchor) > 0).sort(compareRows);
    const artifacts = remaining.slice(0, limit);
    return { artifacts, total: rows.size,
      ...(remaining.length > limit ? { nextCursor: cursorFor(artifacts[limit - 1]!) } : {}) };
  }
}
