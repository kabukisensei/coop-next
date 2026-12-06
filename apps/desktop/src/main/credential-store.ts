import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { AuthOperationOptions, Credential, CredentialInfo, CredentialStore } from "@earendil-works/pi-ai";

/** The part of Electron's `safeStorage` the store uses (a test hands in a fake). */
export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
  /** Linux only: which OS secret service holds the key. `basic_text` means a key written in Chromium's source. */
  getSelectedStorageBackend?(): string;
}

/** What the window says when the sign-in cannot be stored safely. */
export const NO_SECURE_STORAGE = "No secure storage on this machine, so sign-in is turned off.";

export type StorageAvailability = { ok: true } | { ok: false; reason: string };

/**
 * Whether a credential may be stored here. Refused when the OS gives no encryption, and on Linux when
 * Chromium fell back to `basic_text` (no keyring: the "encryption" key is a constant).
 */
export function storageAvailability(safe: SafeStorageLike, platform: NodeJS.Platform): StorageAvailability {
  if (platform === "linux" && safe.getSelectedStorageBackend?.() === "basic_text") {
    return { ok: false, reason: `${NO_SECURE_STORAGE} (Linux: no keyring such as GNOME Keyring or KWallet is running.)` };
  }
  if (!safe.isEncryptionAvailable()) return { ok: false, reason: NO_SECURE_STORAGE };
  return { ok: true };
}

/** A store write refused because it cannot be done safely; the message is one line for the window. */
export class CredentialStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CredentialStoreError";
  }
}

export const UNREADABLE_SIGN_IN =
  "The stored sign-in cannot be read on this machine, so you are signed out. Press Sign out to remove it, then sign in again.";

export type StoredState = { kind: "none" } | { kind: "stored"; credential: Credential } | { kind: "unreadable" };

interface FileShape {
  v: 1;
  credentials: Record<string, Credential>;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function isCredential(v: unknown): v is Credential {
  if (!isRecord(v)) return false;
  if (v.type === "oauth") return typeof v.access === "string" && typeof v.refresh === "string" && typeof v.expires === "number";
  return v.type === "api_key";
}

export interface SafeStorageCredentialStoreOptions {
  /** The one encrypted file, under the app's userData directory. */
  file: string;
  safeStorage: SafeStorageLike;
  platform?: NodeJS.Platform;
  /** Replaces `fs.rename` (a test makes the final step fail). */
  rename?: (from: string, to: string) => Promise<void>;
}

/**
 * pi-ai's `CredentialStore` on Electron `safeStorage`: every credential in one file, encrypted as a
 * whole (DPAPI on Windows, the Keychain on macOS, the keyring on Linux).
 *
 * - Writes are serialized in this process (`modify` and `delete` share one chain) and the app holds
 *   the single-instance lock, so exactly one process reads, refreshes and writes the file.
 * - A write is atomic: a new file (mode 0600 where the OS has modes) is written and synced beside the
 *   old one, then renamed over it. A failed write leaves the old file whole.
 * - A file that cannot be decrypted or parsed reads as "signed out" and is never deleted or
 *   overwritten, except by `delete` (the person pressing Sign out).
 * - Nothing is stored when `storageAvailability` refuses.
 */
export class SafeStorageCredentialStore implements CredentialStore {
  readonly file: string;
  private readonly safe: SafeStorageLike;
  private readonly platform: NodeJS.Platform;
  private readonly rename: (from: string, to: string) => Promise<void>;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(opts: SafeStorageCredentialStoreOptions) {
    this.file = opts.file;
    this.safe = opts.safeStorage;
    this.platform = opts.platform ?? process.platform;
    this.rename = opts.rename ?? ((from, to) => fs.rename(from, to));
  }

  availability(): StorageAvailability {
    try {
      return storageAvailability(this.safe, this.platform);
    } catch {
      return { ok: false, reason: NO_SECURE_STORAGE };
    }
  }

  /** The file's contents, or `unreadable` (never thrown: a bad file is "signed out"). */
  private async load(): Promise<{ unreadable: true } | { unreadable: false; credentials: Record<string, Credential> }> {
    let bytes: Buffer;
    try {
      bytes = await fs.readFile(this.file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { unreadable: false, credentials: {} };
      return { unreadable: true };
    }
    if (!this.availability().ok) return { unreadable: true };
    try {
      const parsed: unknown = JSON.parse(this.safe.decryptString(bytes));
      if (!isRecord(parsed) || parsed.v !== 1 || !isRecord(parsed.credentials)) return { unreadable: true };
      const credentials: Record<string, Credential> = {};
      for (const [id, credential] of Object.entries(parsed.credentials)) {
        if (!isCredential(credential)) return { unreadable: true };
        credentials[id] = credential;
      }
      return { unreadable: false, credentials };
    } catch {
      return { unreadable: true };
    }
  }

  /** Writes the whole map: temp file, sync, rename. Removes the temp file when any step fails. */
  private async write(credentials: Record<string, Credential>): Promise<void> {
    const available = this.availability();
    if (!available.ok) throw new CredentialStoreError(available.reason);
    const body: FileShape = { v: 1, credentials };
    const encrypted = this.safe.encryptString(JSON.stringify(body));
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    try {
      const handle = await fs.open(temp, "wx", 0o600);
      try {
        await handle.writeFile(encrypted);
        await handle.sync();
      } finally {
        await handle.close();
      }
      // Windows: an antivirus or indexer may hold the target for a moment.
      for (let attempt = 0; ; attempt++) {
        try {
          await this.rename(temp, this.file);
          break;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (attempt >= 9 || !(code === "EPERM" || code === "EBUSY" || code === "EACCES")) throw error;
          await new Promise((r) => setTimeout(r, 50));
        }
      }
    } catch (error) {
      await fs.rm(temp, { force: true }).catch(() => undefined);
      throw error instanceof CredentialStoreError ? error : new CredentialStoreError("The sign-in could not be saved on this machine.");
    }
  }

  private enqueue<T>(task: () => Promise<T>, options?: AuthOperationOptions): Promise<T> {
    const run = this.chain.then(
      () => {
        options?.signal?.throwIfAborted();
        return task();
      },
      () => {
        options?.signal?.throwIfAborted();
        return task();
      },
    );
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** What is stored for `providerId`, telling a missing credential from an unreadable file. */
  async inspect(providerId: string): Promise<StoredState> {
    const loaded = await this.load();
    if (loaded.unreadable) return { kind: "unreadable" };
    const credential = loaded.credentials[providerId];
    return credential ? { kind: "stored", credential } : { kind: "none" };
  }

  async read(providerId: string, options?: AuthOperationOptions): Promise<Credential | undefined> {
    options?.signal?.throwIfAborted();
    const loaded = await this.load();
    return loaded.unreadable ? undefined : loaded.credentials[providerId];
  }

  async list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
    options?.signal?.throwIfAborted();
    const loaded = await this.load();
    if (loaded.unreadable) return [];
    return Object.entries(loaded.credentials).map(([providerId, credential]) => ({ providerId, type: credential.type }));
  }

  /** The only write path (login and token refresh). Refused on an unreadable file: Sign out first. */
  modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    options?: AuthOperationOptions,
  ): Promise<Credential | undefined> {
    return this.enqueue(async () => {
      const available = this.availability();
      if (!available.ok) throw new CredentialStoreError(available.reason);
      const loaded = await this.load();
      if (loaded.unreadable) throw new CredentialStoreError(UNREADABLE_SIGN_IN);
      const current = loaded.credentials[providerId];
      const next = await fn(current);
      options?.signal?.throwIfAborted();
      if (next === undefined) return current;
      await this.write({ ...loaded.credentials, [providerId]: next });
      return next;
    }, options);
  }

  /**
   * Sign out: removes the credential. The file goes when nothing else is in it, and also when it cannot
   * be read (the only way an unreadable file is ever deleted).
   */
  delete(providerId: string, options?: AuthOperationOptions): Promise<void> {
    return this.enqueue(async () => {
      const loaded = await this.load();
      if (loaded.unreadable) {
        await fs.rm(this.file, { force: true });
        return;
      }
      if (!(providerId in loaded.credentials)) return;
      const { [providerId]: _gone, ...rest } = loaded.credentials;
      if (Object.keys(rest).length === 0) await fs.rm(this.file, { force: true });
      else await this.write(rest);
    }, options);
  }
}

/**
 * `--fake-auth`: an in-memory store with the same surface, so fake credentials never reach the disk
 * (and the self-test does not depend on the machine's keyring).
 */
export function memoryCredentialStore(): CredentialStore & { availability(): StorageAvailability; inspect(providerId: string): Promise<StoredState> } {
  const credentials = new Map<string, Credential>();
  let chain: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const run = chain.then(task, task);
    chain = run.catch(() => undefined);
    return run;
  };
  return {
    availability: () => ({ ok: true }),
    inspect: async (id) => {
      const credential = credentials.get(id);
      return credential ? { kind: "stored", credential } : { kind: "none" };
    },
    read: async (id) => credentials.get(id),
    list: async () => [...credentials].map(([providerId, c]) => ({ providerId, type: c.type })),
    modify: (id, fn, options) =>
      enqueue(async () => {
        const current = credentials.get(id);
        const next = await fn(current);
        options?.signal?.throwIfAborted();
        if (next !== undefined) credentials.set(id, next);
        return next ?? current;
      }),
    delete: (id) =>
      enqueue(async () => {
        credentials.delete(id);
      }),
  };
}
