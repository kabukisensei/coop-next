import type { StreamFrame } from "@coop/daemon";

/**
 * The IPC channels between the renderer and the host, and the shapes that cross them. The renderer
 * never learns the daemon's address or token: it names a method, a daemon path and a body, and the
 * host decides whether to forward it (`validateDaemonRequest`).
 */
export const CHANNELS = {
  /** invoke: host status; (re)starts the event stream for this window. */
  start: "app:start",
  /** invoke: pick a client folder (only while no client is open). */
  openClient: "app:open-client",
  /** invoke: put text on the clipboard (Copy request). */
  copy: "app:copy",
  /** invoke: one daemon request, `{ method, path, body }`. */
  request: "daemon:request",
  /** send (host -> renderer): a stream frame or a connection change. */
  event: "daemon:event",
} as const;

export interface EnvironmentLabel {
  name: string;
  tier: "nonprod" | "production";
}

/** What the window shows about the host. Never a path, a port or the token. */
export type HostStatus =
  | { state: "none"; message?: string }
  | { state: "refused"; clientId: string; environments: EnvironmentLabel[]; message: string; reason?: "no-nonprod" }
  | { state: "open"; clientId: string; environments: EnvironmentLabel[]; sessionId: string; model: string };

export interface DaemonRequest {
  method: "GET" | "POST";
  path: string;
  body?: Record<string, unknown>;
}

export interface DaemonResponse {
  status: number;
  body: unknown;
}

export type HostEvent =
  | { kind: "frame"; frame: StreamFrame }
  | { kind: "connection"; state: "connected" | "reconnecting" };

/** What the preload exposes as `window.coop`. */
export interface CoopBridge {
  start(): Promise<HostStatus>;
  openClient(): Promise<HostStatus>;
  copy(text: string): Promise<void>;
  request(req: DaemonRequest): Promise<DaemonResponse>;
  onEvent(listener: (event: HostEvent) => void): void;
}
