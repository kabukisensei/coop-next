// Sandboxed preload: runs as a plain script with only `require("electron")`, so the channel names are
// spelled here rather than imported (they match CHANNELS in ../shared/bridge.ts; the smoke run proves it).
import type { AuthUpdate, CoopBridge, DaemonRequest, HostEvent } from "../shared/bridge.ts";

const { contextBridge, ipcRenderer, webUtils } = require("electron") as typeof import("electron");

/** Ids as a plain list of strings (the host checks them again). */
const ids = (list: unknown): string[] => (Array.isArray(list) ? list.slice(0, 64).map((id) => String(id)) : []);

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
  // Attachments: the host picks, reads and holds the files; the page gets chips (id, name, kind, size).
  attachPick: (draft: string[]) => ipcRenderer.invoke("attach:pick", ids(draft)),
  // A dropped File's path is looked up here, in the isolated preload, and sent to the host: it is never
  // returned to the page. A File the page made itself has no path ("") and is refused by the host.
  attachDropped: (files: ArrayLike<unknown>, draft: string[]) => {
    const paths: string[] = [];
    for (let i = 0; i < Math.min(files?.length ?? 0, 32); i++) paths.push(webUtils.getPathForFile(files[i] as File));
    return ipcRenderer.invoke("attach:drop", paths, ids(draft));
  },
  attachClipboard: (draft: string[]) => ipcRenderer.invoke("attach:paste", ids(draft)),
  releaseAttachments: (list: string[]) => ipcRenderer.invoke("attach:release", ids(list)),
};

contextBridge.exposeInMainWorld("coop", bridge);
