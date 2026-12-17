import type { ArtifactsResponse, StreamFrame } from "@coop/daemon";

/**
 * The IPC channels between the renderer and the host, and the shapes that cross them. The renderer
 * never learns the daemon's address or token: it names a method, a daemon path and a body, and the
 * host decides whether to forward it (`validateDaemonRequest`).
 */
export const CHANNELS = {
  themeBoot: "theme:boot",
  themeGet: "theme:get",
  themeSet: "theme:set",
  /** invoke: host status; (re)starts the event stream for this window. */
  start: "app:start",
  /** invoke: pick a client folder (only while no client is open). */
  openClient: "app:open-client",
  /** invoke: put text on the clipboard (Copy request). */
  copy: "app:copy",
  /** invoke: show a repo-relative artifact in the system file manager. */
  reveal: "app:reveal",
  /** invoke: one daemon request, `{ method, path, body }`. */
  request: "daemon:request",
  /** send (host -> renderer): a stream frame or a connection change. */
  event: "daemon:event",
  /** invoke: open a remembered client folder, by its place in the recent list (only while none is open). */
  openRecent: "app:open-recent",
  /** invoke: the sign-in state (an `AuthUpdate`); also sent (host -> renderer) on every change. */
  authState: "auth:state",
  /** invoke: start the provider sign-in in the system browser (no arguments). */
  signIn: "auth:signIn",
  /** invoke: cancel a sign-in in progress (no arguments). */
  cancelSignIn: "auth:cancel",
  /** invoke: delete the stored sign-in (no arguments). */
  signOut: "auth:signOut",
  /** invoke: the file picker for attachments (`+`, Ctrl+U); answers when it closes, with an id for what was picked (never a path). */
  attachPick: "attach:pick",
  /** invoke: `(id, draft)`: the host reads the files `attach:pick` answered `id` for, and answers one chip per file. */
  attachPicked: "attach:picked",
  /** invoke: room for a drop, `(count, bytes)` from the sizes Chromium knows, asked before the preload reads any of it. */
  attachReserve: "attach:reserve",
  /** invoke: files dropped on the window, `(ticket, items, draft)`: `{ name, bytes }` the preload read through Chromium (never a path). */
  attachDrop: "attach:drop",
  /** invoke: the image on the clipboard (a pasted screenshot), read by the host. */
  attachPaste: "attach:paste",
  /** invoke: forget attachments the window no longer holds (a removed chip or queued message). */
  attachRelease: "attach:release",
} as const;

export type WindowTheme = "system" | "light" | "dark" | "tokyo-night";

export function isWindowTheme(value: unknown): value is WindowTheme {
  return value === "system" || value === "light" || value === "dark" || value === "tokyo-night";
}

/**
 * An attachment as the window sees it: never its bytes or its path. The host holds the bytes under
 * `id` until they are sent with a message (the window names the ids in a turn or steer body).
 */
export interface AttachmentView {
  id: string;
  /** Display text only (hidden and direction characters written out as <U+XXXX>), never a path. */
  name: string;
  kind: "image" | "text" | "file";
  /** Bytes, when known. */
  size?: number;
  /** A small PNG preview (`data:image/png;base64,...`), images only. */
  thumbnail?: string;
  /** Why it is not sent (the daemon's rule and reason, never the file's content). Never sent. */
  refused?: { code: string; message: string };
}

/**
 * The sign-in as the window sees it. Never a token, a code from a redirect, or a URL: `userCode` is the
 * device code a person types on the provider's page, `accountLabel` the account's email at most.
 */
export type AuthState =
  | { state: "signedOut"; message?: string; unreadable?: true }
  | { state: "signingIn"; userCode?: string }
  | { state: "signedIn"; accountLabel?: string }
  | { state: "unavailable"; reason: string };

/**
 * The sign-in state as it crosses to the window. `revision` rises by one on every change in the host,
 * and every change is pushed; replies to calls carry the revision current when they were made. A reply
 * and a push can arrive in either order, so the window keeps the highest revision it has seen.
 */
export interface AuthUpdate {
  revision: number;
  auth: AuthState;
}

/** A remembered client folder as a button shows it: its folder name, never the whole path. */
export interface RecentClient {
  label: string;
}

export interface EnvironmentLabel {
  name: string;
  tier: "nonprod" | "production";
}

/** What the window shows about the host. Never a path, a port or the token. */
export type HostStatus =
  | { state: "none"; message?: string; recent?: RecentClient[] }
  | { state: "refused"; clientId: string; environments: EnvironmentLabel[]; message: string; reason?: "no-nonprod"; recent?: RecentClient[] }
  | { state: "open"; clientId: string; environments: EnvironmentLabel[]; sessionId: string; model: string; changeSetDemo?: true };

export interface DaemonRequest {
  method: "GET" | "POST";
  path: string;
  body?: Record<string, unknown>;
}

export interface DaemonResponse {
  status: number;
  body: unknown;
}

export type ArtifactsPage = ArtifactsResponse;
export type ArtifactRow = ArtifactsPage["artifacts"][number];
export type RevealResult = { ok: true } | { ok: false; message: string };

export type HostEvent =
  | { kind: "frame"; frame: StreamFrame }
  | { kind: "connection"; state: "connected" | "reconnecting" };

/** What the preload exposes as `window.coop`. */
export interface CoopBridge {
  themeGet(): Promise<WindowTheme>;
  themeSet(theme: WindowTheme): Promise<WindowTheme>;
  start(): Promise<HostStatus>;
  openClient(): Promise<HostStatus>;
  copy(text: string): Promise<void>;
  reveal(path: string): Promise<RevealResult>;
  request(req: DaemonRequest): Promise<DaemonResponse>;
  onEvent(listener: (event: HostEvent) => void): void;
  openRecent(index: number): Promise<HostStatus>;
  auth(): Promise<AuthUpdate>;
  signIn(): Promise<AuthUpdate>;
  cancelSignIn(): Promise<AuthUpdate>;
  signOut(): Promise<AuthUpdate>;
  onAuth(listener: (update: AuthUpdate) => void): void;
  /**
   * The file picker: resolves when the dialog closes, with an id for what was picked ("" for nothing).
   * No path crosses. The window is under the dialog only until then.
   */
  attachPick(): Promise<string>;
  /**
   * The files picked under `id`, read by the host. `draft` names the attachments the message being
   * written already holds (the host counts them against the per-message limits); one chip per file.
   */
  attachPicked(id: string, draft: string[]): Promise<AttachmentView[]>;
  /**
   * Files dropped on the window: the preload asks the host for room first (count and sizes), then reads
   * each one's bytes through Chromium (only what a person really dropped) and sends name and bytes to the
   * host. No path crosses, to the host or to the page. Rejects, reading nothing, when there is no room.
   */
  attachDropped(files: ArrayLike<unknown>, draft: string[]): Promise<AttachmentView[]>;
  attachClipboard(draft: string[]): Promise<AttachmentView[]>;
  releaseAttachments(ids: string[]): Promise<void>;
}
