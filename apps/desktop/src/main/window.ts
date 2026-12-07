import type { BrowserWindow, BrowserWindowConstructorOptions, MenuItemConstructorOptions, WebContents } from "electron";
import { windowBackground } from "./window-settings.ts";

/**
 * The window's options. The renderer is a sandboxed page with no Node and an isolated preload; it
 * reaches the host through the preload's IPC calls only. `webSecurity` is left at its default (on).
 */
export function windowOptions(preload: string, show: boolean, devTools = false, backgroundColor = windowBackground("system", false)): BrowserWindowConstructorOptions {
  return {
    width: 1280,
    height: 820,
    minWidth: 760,
    minHeight: 480,
    show,
    backgroundColor,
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
/** The id of the macOS Edit > Paste item, so the self-test can click it as the menu does (`Menu.getMenuItemById`). */
export const PASTE_MENU_ID = "edit-paste";

export function appMenuTemplate(platform: string, onPaste?: () => void): MenuItemConstructorOptions[] | null {
  if (platform !== "darwin") return null;
  const pasteItem: MenuItemConstructorOptions = onPaste
    ? { id: PASTE_MENU_ID, label: "Paste", accelerator: "CmdOrCtrl+V", click: () => onPaste() }
    : { role: "paste" };
  return [
    { label: "coop·next", submenu: [{ role: "hide" }, { role: "hideOthers" }, { role: "unhide" }, { type: "separator" }, { role: "quit" }] },
    {
      label: "Edit",
      submenu: [{ role: "undo" }, { role: "redo" }, { type: "separator" }, { role: "cut" }, { role: "copy" }, pasteItem, { role: "selectAll" }],
    },
  ];
}

export function createMainWindow(deps: WindowDeps, preload: string, show: boolean, devTools = false, backgroundColor?: string, smoke = false): BrowserWindow {
  const options = windowOptions(preload, show, devTools, backgroundColor);
  // A small macOS runner display must not cap the widest smoke matrix cell.
  if (smoke) options.enableLargerThanScreen = true;
  const win = new deps.BrowserWindow(options);
  hardenWebContents(win.webContents);
  return win;
}

/** What `fromOurPage` reads of the window (Electron's `BrowserWindow`, or a test's fake). */
export interface PageWindow {
  isDestroyed(): boolean;
  readonly webContents: { isDestroyed(): boolean; readonly mainFrame: unknown } | null | undefined;
}

/**
 * Whether an IPC call comes from `win`'s own page, in its main frame (`isOurPage` judges the frame's
 * URL). False, never a throw, for a window that is gone or closing: Electron throws "Object has been
 * destroyed" on a destroyed window's `webContents`, and a call may race the window's teardown. A null
 * sender frame or main frame refuses here, without asking `isOurPage`.
 */
export function fromOurPage(
  win: PageWindow | undefined,
  event: { readonly sender: unknown; readonly senderFrame: { readonly url?: string } | null | undefined },
  isOurPage: (url: string | undefined) => boolean,
): boolean {
  if (win === undefined || win.isDestroyed()) return false;
  const contents = win.webContents;
  if (!contents || contents.isDestroyed()) return false;
  // A frame that is gone (null on both sides during teardown) is not our page, whatever `isOurPage` says.
  if (event.senderFrame == null || contents.mainFrame == null) return false;
  return event.sender === contents && event.senderFrame === contents.mainFrame && isOurPage(event.senderFrame?.url);
}
