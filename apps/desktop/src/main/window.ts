import type { BrowserWindow, BrowserWindowConstructorOptions, WebContents } from "electron";

/**
 * The window's options. The renderer is a sandboxed page with no Node and an isolated preload; it
 * reaches the host through the preload's IPC calls only. `webSecurity` is left at its default (on).
 */
export function windowOptions(preload: string, show: boolean): BrowserWindowConstructorOptions {
  return {
    width: 1280,
    height: 820,
    minWidth: 760,
    minHeight: 480,
    show,
    backgroundColor: "#1a1b26",
    title: "coop·next",
    webPreferences: {
      preload,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      sandbox: true,
      webviewTag: false,
      spellcheck: false,
      navigateOnDragDrop: false,
    },
  };
}

/** The parts of Electron the window needs, injected so a test can hand in recording fakes. */
export interface WindowDeps {
  BrowserWindow: new (options: BrowserWindowConstructorOptions) => BrowserWindow;
}

/**
 * Denies everything a page could use to leave its file: navigation, redirects, new windows, webviews,
 * and every permission request (camera, notifications, clipboard reads, ...).
 */
export function hardenWebContents(contents: WebContents): void {
  contents.on("will-navigate", (event) => event.preventDefault());
  contents.on("will-redirect", (event) => event.preventDefault());
  contents.on("will-attach-webview", (event) => event.preventDefault());
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  contents.session.setPermissionCheckHandler(() => false);
}

export function createMainWindow(deps: WindowDeps, preload: string, show: boolean): BrowserWindow {
  const win = new deps.BrowserWindow(windowOptions(preload, show));
  hardenWebContents(win.webContents);
  return win;
}
