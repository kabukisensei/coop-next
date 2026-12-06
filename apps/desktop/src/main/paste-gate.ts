/**
 * When the host may read the system clipboard for a pasted screenshot (`attach:paste`). The page can
 * call that channel at any time, so the host does not take its word for a paste: it reads the clipboard
 * only when its own window is focused and not minimized, and a real paste key reached that window in
 * the last `PASTE_WINDOW_MS`. Main sees the key before the page does (`before-input-event`), and a page
 * cannot make one. Each paste key allows one read.
 *
 * The macOS Edit menu's Paste (a `role` item, clicked with the mouse) does not arm it: a role item
 * cannot run code of ours. Cmd+V does, as its key reaches the window first.
 */

/** How long after a paste key the host may read the clipboard. */
export const PASTE_WINDOW_MS = 2_000;

/** A key as Electron's `before-input-event` gives it. */
export interface PasteInput {
  type: string;
  key: string;
  code: string;
  control: boolean;
  meta: boolean;
  shift: boolean;
  alt: boolean;
}

/** What the gate reads of the window (Electron's `BrowserWindow`, or a test's fake). */
export interface PasteWindow {
  isDestroyed(): boolean;
  isFocused(): boolean;
  isMinimized(): boolean;
  readonly webContents: { on(event: "before-input-event", listener: (event: unknown, input: PasteInput) => void): unknown };
}

/** Whether a key is the platform's paste: Cmd+V on macOS; Ctrl+V (also with Shift) or Shift+Insert elsewhere. */
export function isPasteKey(input: PasteInput, platform: NodeJS.Platform): boolean {
  if (input.type !== "keyDown" && input.type !== "rawKeyDown") return false;
  // The key's place on the keyboard (`KeyV`) counts, so a Cyrillic or Greek layout pastes too.
  const v = input.code === "KeyV" || input.key.toLowerCase() === "v";
  if (platform === "darwin") return v && input.meta && !input.control && !input.alt;
  if (input.meta || input.alt) return false; // Ctrl+Alt is AltGr on Windows: it types a character
  if (v && input.control) return true;
  return input.key === "Insert" && input.shift && !input.control;
}

export class PasteGate {
  private armedAt: number | undefined;
  private readonly platform: NodeJS.Platform;
  private readonly now: () => number;

  constructor(opts: { platform: NodeJS.Platform; now?: () => number }) {
    this.platform = opts.platform;
    this.now = opts.now ?? Date.now;
  }

  /** Watches the window's own key input for a paste key. */
  watch(win: PasteWindow): void {
    win.webContents.on("before-input-event", (_event, input) => {
      if (isPasteKey(input, this.platform)) this.armedAt = this.now();
    });
  }

  /** Whether the clipboard may be read now. Uses the allowance up, whatever the answer. */
  take(win: PasteWindow | undefined): boolean {
    const armedAt = this.armedAt;
    this.armedAt = undefined;
    if (armedAt === undefined || !win || win.isDestroyed() || !win.isFocused() || win.isMinimized()) return false;
    const age = this.now() - armedAt;
    return age >= 0 && age <= PASTE_WINDOW_MS;
  }
}
