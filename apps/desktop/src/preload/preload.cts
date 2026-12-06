// Sandboxed preload: runs as a plain script with only `require("electron")`, so the channel names are
// spelled here rather than imported (they match CHANNELS in ../shared/bridge.ts; the smoke run proves it).
import type { AuthUpdate, CoopBridge, DaemonRequest, HostEvent } from "../shared/bridge.ts";

const { contextBridge, ipcRenderer } = require("electron") as typeof import("electron");

const bridge: CoopBridge = {
  start: () => ipcRenderer.invoke("app:start"),
  openClient: () => ipcRenderer.invoke("app:open-client"),
  copy: (text: string) => ipcRenderer.invoke("app:copy", String(text)),
  // Only the three fields cross; the host validates them again.
  request: (req: DaemonRequest) =>
    ipcRenderer.invoke("daemon:request", { method: req.method, path: req.path, body: req.body }),
  onEvent: (listener: (event: HostEvent) => void) => {
    ipcRenderer.on("daemon:event", (_event, payload: HostEvent) => listener(payload));
  },
  openRecent: (index: number) => ipcRenderer.invoke("app:open-recent", Number(index)),
  // The sign-in calls carry no arguments: the renderer can start, cancel or end a sign-in, never steer it.
  auth: () => ipcRenderer.invoke("auth:state"),
  signIn: () => ipcRenderer.invoke("auth:signIn"),
  cancelSignIn: () => ipcRenderer.invoke("auth:cancel"),
  signOut: () => ipcRenderer.invoke("auth:signOut"),
  onAuth: (listener: (update: AuthUpdate) => void) => {
    ipcRenderer.on("auth:state", (_event, update: AuthUpdate) => listener(update));
  },
};

contextBridge.exposeInMainWorld("coop", bridge);
