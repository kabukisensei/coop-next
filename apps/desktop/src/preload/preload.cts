/// <reference lib="dom" />
/// <reference lib="dom.asynciterable" />

// Sandboxed preload: runs as a plain script with only `require("electron")`, so the channel names are
// spelled here rather than imported (they match CHANNELS in ../shared/bridge.ts; the smoke run proves it).
import type { AuthUpdate, CoopBridge, DaemonRequest, HostEvent, WindowTheme } from "../shared/bridge.ts";

const { contextBridge, ipcRenderer, webUtils } = require("electron") as typeof import("electron");

const appearance = typeof document === "undefined"
  ? null
  : ipcRenderer.sendSync("theme:boot") as { theme: WindowTheme; measurePaint: boolean } | null;
if (appearance?.measurePaint) contextBridge.exposeInMainWorld("coopSmoke", true);
if (appearance) {
  const measureTheme = (root: HTMLElement) => {
    let frame = 0;
    const record = () => {
      if (root.dataset.theme !== appearance.theme) return false;
      const background = getComputedStyle(root).getPropertyValue("--bg").trim();
      if (background === "") return false;
      root.dataset.smokePaintTheme = root.dataset.theme;
      root.dataset.smokePaintBackground = background;
      root.dataset.smokePaintTime = String(performance.now());
      cancelAnimationFrame(frame);
      themeObserver.disconnect();
      document.removeEventListener("load", onStylesheetLoad, true);
      return true;
    };
    const themeObserver = new MutationObserver(record);
    const onStylesheetLoad = (event: Event) => {
      if (event.target instanceof HTMLLinkElement && event.target.rel === "stylesheet") record();
    };
    // The stylesheet can become usable in a frame before its load handler runs.
    const beforeFrame = () => {
      if (!record()) frame = requestAnimationFrame(beforeFrame);
    };
    // The root attribute can arrive before the render-blocking stylesheet.
    document.addEventListener("load", onStylesheetLoad, true);
    themeObserver.observe(root, { attributes: true, attributeFilter: ["data-theme"] });
    beforeFrame();
  };
  const applyTheme = () => {
    const root = document.documentElement;
    if (!root) return false;
    root.dataset.theme = appearance.theme;
    return true;
  };
  const start = () => {
    const root = document.documentElement;
    if (!root) return false;
    if (appearance.measurePaint) measureTheme(root);
    applyTheme();
    return true;
  };
  if (!start()) {
    const rootObserver = new MutationObserver(() => {
      if (start()) rootObserver.disconnect();
    });
    rootObserver.observe(document, { childList: true });
  }
}

/** Ids as a plain list of strings (the host checks them again). */
const ids = (list: unknown): string[] => (Array.isArray(list) ? list.slice(0, 64).map((id) => String(id)) : []);

const bridge: CoopBridge = {
  themeGet: () => ipcRenderer.invoke("theme:get"),
  themeSet: (theme) => ipcRenderer.invoke("theme:set", theme),
  start: () => ipcRenderer.invoke("app:start"),
  openClient: () => ipcRenderer.invoke("app:open-client"),
  copy: (text: string) => ipcRenderer.invoke("app:copy", String(text)),
  reveal: (path) => ipcRenderer.invoke("app:reveal", path),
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
  attachPick: () => ipcRenderer.invoke("attach:pick"),
  attachPicked: (id: string, draft: string[]) => ipcRenderer.invoke("attach:picked", String(id), ids(draft)),
  // A drop crosses as bytes, never as a path: Chromium decides what this page may read (only files a
  // person really dropped), and the host opens nothing for it. The path is asked for here only to tell a
  // file on this computer from one the page made ("") or one on a network share, and never leaves here.
  attachDropped: async (files: ArrayLike<unknown>, draft: string[]) => {
    // The draft's ids first: a draft that cannot be read fails here, before any room is reserved.
    const draftIds = ids(draft);
    type Item = { name: string; bytes?: Uint8Array; problem?: "not_local" | "unreadable" };
    // At most MAX_LIST_LENGTH entries, and the bytes of the first MAX_FILES_PER_CALL (main/attach.ts);
    // each read stops at the image limit plus one byte. The host checks all of it again.
    const plan: Array<{ item: Item; file?: File; read: number }> = [];
    for (let i = 0; i < Math.min(files?.length ?? 0, 64); i++) {
      const file = files[i] as File;
      const name = String(file?.name ?? "").slice(0, 1024);
      let where = "";
      try {
        where = webUtils.getPathForFile(file);
      } catch {
        // not a File: as one the page made
      }
      const size = Number(file?.size);
      if (where === "" || /^[\\/]{2}/.test(where)) {
        plan.push({ item: { name, problem: "not_local" }, read: 0 });
      } else if (i >= 10) {
        plan.push({ item: { name }, read: 0 });
      } else if (!Number.isSafeInteger(size) || size < 0) {
        plan.push({ item: { name, problem: "unreadable" }, read: 0 });
      } else {
        plan.push({ item: { name }, file, read: Math.min(size, 5 * 1024 * 1024 + 1) });
      }
    }
    // Room first, from the sizes Chromium knows without reading: nothing is read, and nothing large
    // crosses, until the host has said it can take it (main/attach.ts `reserve`).
    const reading = plan.filter((p) => p.file !== undefined);
    const room = (await ipcRenderer.invoke("attach:reserve", reading.length, reading.reduce((sum, p) => sum + p.read, 0))) as { ticket?: unknown; refused?: unknown };
    if (typeof room?.ticket !== "string") throw new Error(typeof room?.refused === "string" ? room.refused : "The host took no files.");
    for (const p of reading) {
      try {
        // The same slice as ever (a folder's read fails here); more than was reserved is not sent.
        const bytes = new Uint8Array(await p.file!.slice(0, 5 * 1024 * 1024 + 1).arrayBuffer());
        if (bytes.byteLength > p.read) throw new Error("grew");
        p.item.bytes = bytes;
      } catch {
        p.item.problem = "unreadable"; // a folder, or a file gone or changed since the drop
      }
    }
    return ipcRenderer.invoke("attach:drop", room.ticket, plan.map((p) => p.item), draftIds);
  },
  attachClipboard: (draft: string[]) => ipcRenderer.invoke("attach:paste", ids(draft)),
  releaseAttachments: (list: string[]) => ipcRenderer.invoke("attach:release", ids(list)),
};

contextBridge.exposeInMainWorld("coop", bridge);
