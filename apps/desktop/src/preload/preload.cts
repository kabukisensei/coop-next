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
  // A drop crosses as bytes, never as a path: Chromium decides what this page may read (only files a
  // person really dropped), and the host opens nothing for it. The path is asked for here only to tell a
  // file on this computer from one the page made ("") or one on a network share, and never leaves here.
  attachDropped: async (files: ArrayLike<unknown>, draft: string[]) => {
    const items: Array<{ name: string; bytes?: Uint8Array; problem?: "not_local" | "unreadable" }> = [];
    // At most MAX_LIST_LENGTH entries, and the bytes of the first MAX_FILES_PER_CALL (main/attach.ts);
    // each read stops at the image limit plus one byte. The host checks all of it again.
    for (let i = 0; i < Math.min(files?.length ?? 0, 64); i++) {
      const file = files[i] as File;
      const name = String(file?.name ?? "").slice(0, 1024);
      let where = "";
      try {
        where = webUtils.getPathForFile(file);
      } catch {
        // not a File: as one the page made
      }
      if (where === "" || /^[\\/]{2}/.test(where)) {
        items.push({ name, problem: "not_local" });
      } else if (i >= 10) {
        items.push({ name });
      } else {
        try {
          items.push({ name, bytes: new Uint8Array(await file.slice(0, 5 * 1024 * 1024 + 1).arrayBuffer()) });
        } catch {
          items.push({ name, problem: "unreadable" }); // a folder, or a file gone since the drop
        }
      }
    }
    return ipcRenderer.invoke("attach:drop", items, ids(draft));
  },
  attachClipboard: (draft: string[]) => ipcRenderer.invoke("attach:paste", ids(draft)),
  releaseAttachments: (list: string[]) => ipcRenderer.invoke("attach:release", ids(list)),
};

contextBridge.exposeInMainWorld("coop", bridge);
