import type { BrowserWindow, BrowserWindowConstructorOptions, MenuItemConstructorOptions, WebContents } from "electron";

/**
 * The window's options. The renderer is a sandboxed page with no Node and an isolated preload; it
 * reaches the host through the preload's IPC calls only. `webSecurity` is left at its default (on).
 */
export function windowOptions(preload: string, show: boolean, devTools = false): BrowserWindowConstructorOptions {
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
      // Only in a development run (not packaged); a packaged app has none.
      devTools,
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
  contents.on("will-frame-navigate", (event) => event.preventDefault());
  contents.on("will-redirect", (event) => event.preventDefault());
  contents.on("will-attach-webview", (event) => event.preventDefault());
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  contents.session.setPermissionCheckHandler(() => false);
  contents.session.setDevicePermissionHandler(() => false);
}

/** Applies `hardenWebContents` to every web contents the app creates, from the moment it exists. */
export function hardenEveryWebContents(app: { on(event: "web-contents-created", listener: (event: unknown, contents: WebContents) => void): unknown }): void {
  app.on("web-contents-created", (_event, contents) => hardenWebContents(contents));
}

/**
 * The application menu: none on Windows and Linux. On macOS (where a window cannot drop the app menu)
 * only the app menu (hide, quit) and Edit (so Cmd+C/V/X/A/Z work in text fields): no View menu with
 * Reload or Toggle Developer Tools, no Help menu opening web pages.
 */
export function appMenuTemplate(platform: string): MenuItemConstructorOptions[] | null {
  if (platform !== "darwin") return null;
  return [
    { label: "coop·next", submenu: [{ role: "hide" }, { role: "hideOthers" }, { role: "unhide" }, { type: "separator" }, { role: "quit" }] },
    {
      label: "Edit",
      submenu: [{ role: "undo" }, { role: "redo" }, { type: "separator" }, { role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "selectAll" }],
    },
  ];
}

export function createMainWindow(deps: WindowDeps, preload: string, show: boolean, devTools = false): BrowserWindow {
  const win = new deps.BrowserWindow(windowOptions(preload, show, devTools));
  hardenWebContents(win.webContents);
  return win;
}
