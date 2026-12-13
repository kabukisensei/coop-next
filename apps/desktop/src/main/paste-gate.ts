/**
 * When the host may read the system clipboard for a pasted screenshot (`attach:paste`). The page can
 * call that channel at any time, so the host does not take its word for a paste: it reads the clipboard
 * only when its own window is focused and not minimized, and a real paste reached that window in the
 * last `PASTE_WINDOW_MS`. Main sees the paste before the page does (`before-input-event` on Windows and
 * Linux; our custom Edit > Paste menu item on macOS, where AppKit handles Cmd+V via the menu before
 * `before-input-event`), and a page cannot make one. Each paste allows one read; losing focus (`blur`)
 * or minimizing clears any unused allowance.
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
  on?(event: "blur" | "minimize", listener: () => void): unknown;
  readonly webContents: {
    on(event: "before-input-event", listener: (event: unknown, input: PasteInput) => void): unknown;
    paste?(): void;
    /** Whether DevTools has the keys (a development run; docked DevTools leaves the window focused). */
    isDevToolsFocused?(): boolean;
  };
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

/**
 * What the gate has done so far, read-only (the self-test reports it when a paste does not arrive):
 * how often a real paste armed it, how often the page asked, and how often it said yes.
 */
export interface PasteTally {
  armed: number;
  asked: number;
  granted: number;
}

export class PasteGate {
  private armedAt: number | undefined;
  private readonly counts: PasteTally = { armed: 0, asked: 0, granted: 0 };
  private readonly platform: NodeJS.Platform;
  private readonly now: () => number;

  constructor(opts: { platform: NodeJS.Platform; now?: () => number }) {
    this.platform = opts.platform;
    this.now = opts.now ?? Date.now;
  }

  /** Watches the window's own key input for a paste key, and clears any unused allowance on blur or minimize. */
  watch(win: PasteWindow): void {
    win.webContents.on("before-input-event", (_event, input) => {
      if (isPasteKey(input, this.platform)) this.arm();
    });
    const clear = () => {
      this.armedAt = undefined;
    };
    win.on?.("blur", clear);
    win.on?.("minimize", clear);
  }

  /**
   * Arms one paste allowance from the host's own Edit > Paste menu item (macOS, where AppKit intercepts
   * Cmd+V before `before-input-event`) and triggers native paste into `win`. Not while DevTools has the
   * keys: docked DevTools keeps `win.isFocused()` true, and its paste belongs to DevTools, not the page.
   */
  pasteFromMenu(win: PasteWindow | undefined): boolean {
    if (!win || win.isDestroyed() || !win.isFocused() || win.isMinimized()) return false;
    if (win.webContents.isDevToolsFocused?.() === true) return false;
    this.arm();
    win.webContents.paste?.();
    return true;
  }

  /** Whether the clipboard may be read now. Uses the allowance up, whatever the answer. */
  take(win: PasteWindow | undefined): boolean {
    this.counts.asked++;
    const armedAt = this.armedAt;
    this.armedAt = undefined;
    if (armedAt === undefined || !win || win.isDestroyed() || !win.isFocused() || win.isMinimized()) return false;
    const age = this.now() - armedAt;
    const ok = age >= 0 && age <= PASTE_WINDOW_MS;
    if (ok) this.counts.granted++;
    return ok;
  }

  /** A copy of the tally (`PasteTally`); reading it changes nothing. */
  tally(): PasteTally {
    return { ...this.counts };
  }

  private arm(): void {
    this.armedAt = this.now();
    this.counts.armed++;
  }
}

/**
 * The macOS Edit > Paste item's action (Cmd+V comes here too). Into our own focused window it goes
 * through the gate (`pasteFromMenu`). When our window is not the focused one (a file picker sheet's text
 * field, a development run's DevTools, docked or not), it is the ordinary paste the item replaced (`role: "paste"`:
 * AppKit's `paste:` to the first responder), and the gate stays shut.
 */
export function menuPaste(gate: PasteGate, win: PasteWindow | undefined, pasteElsewhere: () => void): void {
  if (!gate.pasteFromMenu(win)) pasteElsewhere();
}
