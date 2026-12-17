import type { ChangeSetDecisionResult, ChangeSetPreview, SessionSnapshot } from "@coop/daemon";
import { DEMO_CHANGES, DEMO_CHANGE_PROMPT, seedDemoChanges } from "./change-set-demo.ts";
import fs from "node:fs/promises";
import { topBarSmoke } from "./top-bar-smoke.ts";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import type { BrowserWindow, Menu } from "electron";
import type { AuthState, AuthUpdate, DaemonRequest, DaemonResponse } from "../shared/bridge.ts";
import { SafeStorageCredentialStore, type SafeStorageLike } from "./credential-store.ts";
import type { PasteTally } from "./paste-gate.ts";
import { PASTE_MENU_ID } from "./window.ts";
import { DEMO_COMMAND, DEMO_LONG_COMMAND, DEMO_LONG_PROMPT, DEMO_PROD_COMMAND, DEMO_PROMPT } from "./fake-model.ts";
import { DEMO_STEER_PROMPT } from "./fake-model.ts";

/** A small, valid PNG (an 8 x 6 gradient), so the host can make a real preview of it. */
export function smokePng(): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(zlib.crc32(body) >>> 0, body.length + 4);
    return out;
  };
  const width = 8;
  const height = 6;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8); // 8-bit RGB
  const rows: number[] = [];
  for (let y = 0; y < height; y++) {
    rows.push(0);
    for (let x = 0; x < width; x++) rows.push(40 + x * 20, 60 + y * 25, 160);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", zlib.deflateSync(Buffer.from(rows))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** A fake secret value, made at run time so no key-shaped text sits in the source. Never real. */
export function fakeSecretValue(): string {
  return `FAKE${"0".repeat(36)}`;
}

/**
 * Throwaway clients: a repository with a nonprod-only pack, one whose pack declares no environment
 * (refused), and their own client and machine dirs.
 */
export interface SmokeAttachFiles {
  image: string;
  document: string;
  /** Refused by its name (`.env`). */
  secretName: string;
  /** Refused by its content: .env-style lines holding a fake key (`fakeSecretValue`). */
  secretContent: string;
}

export async function makeSmokeFixture(): Promise<{
  tmp: string;
  repoRoot: string;
  bareRoot: string;
  clientBaseDir: string;
  machineDir: string;
  attach: SmokeAttachFiles;
  cleanup(): Promise<void>;
}> {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "coop-desktop-smoke-"));
  const bareRoot = path.join(tmp, "bare-repo");
  await fs.mkdir(path.join(bareRoot, ".coop"), { recursive: true });
  await fs.writeFile(path.join(bareRoot, ".coop", "project.yml"), "schema_version: 1\nclient_id: acme-bare\nrepositories: []\n", "utf8");
  const repoRoot = path.join(tmp, "acme-repo");
  await fs.mkdir(path.join(repoRoot, ".coop"), { recursive: true });
  await fs.mkdir(path.join(repoRoot, "docs"), { recursive: true });
  await fs.writeFile(
    path.join(repoRoot, ".coop", "project.yml"),
    [
      "schema_version: 1",
      "client_id: acme-dw",
      "theme: tokyo-night",
      "stylesheet: ./window.css",
      "repositories:",
      "  - name: docs",
      "    path: ./docs",
      "    role: docs",
      "fabric:",
      "  environments:",
      "    dev: { workspace: Acme-Dev, tier: nonprod }",
      "",
    ].join("\n"),
    "utf8",
  );
  await seedDemoChanges(repoRoot);
  await fs.writeFile(path.join(repoRoot, "window.css"), ":root { --bg: #ff00ff; }");
  // Files to attach, outside the client folder (as a person's Downloads would be).
  const attachDir = path.join(tmp, "to-attach");
  await fs.mkdir(attachDir, { recursive: true });
  const attach: SmokeAttachFiles = {
    image: path.join(attachDir, "region-chart.png"),
    document: path.join(attachDir, "region-notes.md"),
    secretName: path.join(attachDir, ".env"),
    secretContent: path.join(attachDir, "deploy-settings.txt"),
  };
  await fs.writeFile(attach.image, smokePng());
  await fs.writeFile(attach.document, "# Region notes\n\nOrders are reported by region. Nothing secret here.\n", "utf8");
  await fs.writeFile(attach.secretName, "GREETING=hello\n", "utf8");
  await fs.writeFile(attach.secretContent, `REGION=dev\n${["AWS", "SECRET", "ACCESS", "KEY"].join("_")}=${fakeSecretValue()}\n`, "utf8");
  return {
    tmp,
    repoRoot,
    bareRoot,
    attach,
    clientBaseDir: path.join(tmp, "clients"),
    machineDir: path.join(tmp, "machine"),
    // Windows may hold a just-closed SQLite file for a moment.
    cleanup: () => fs.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
  };
}

function check(ok: unknown, what: string): void {
  if (!ok) throw new Error(what);
}

/**
 * The real credential store on this machine's safeStorage (DPAPI, Keychain, or the Linux keyring):
 * a random credential round-trips through a file, encrypted. Where the OS gives no secure storage
 * (Linux without a keyring), it says so; sign-in is then off in the app, as the window shows.
 * Passing in `safeStorage` lets unit tests import `makeSmokeFixture` under plain Node.
 */
export async function smokeSecureStorage(file: string, safeStorage: SafeStorageLike): Promise<void> {
  const store = new SafeStorageCredentialStore({ file, safeStorage });
  const available = store.availability();
  if (!available.ok) {
    console.log(`smoke: secure storage: not available on this machine (${available.reason})`);
    return;
  }
  const credential = { type: "oauth" as const, access: crypto.randomBytes(24).toString("hex"), refresh: crypto.randomBytes(24).toString("hex"), expires: Date.now() + 60_000 };
  await store.modify("smoke-check", async () => credential);
  const bytes = await fs.readFile(file);
  check(!bytes.includes(Buffer.from(credential.access)), "the credential file holds the token in plain text");
  const back = await new SafeStorageCredentialStore({ file, safeStorage }).read("smoke-check");
  check(JSON.stringify(back) === JSON.stringify(credential), "the credential did not round-trip through safeStorage");
  await store.delete("smoke-check");
  check(!(await fs.access(file).then(() => true, () => false)), "sign out left the file");
  console.log(`smoke: secure storage round trip ok (${process.platform})`);
}

/** A view-only preview with 400 visible lines and one folded hop. Keep the daemon's hash for Reject all. */
export function longSmokeReview(set: ChangeSetPreview): ChangeSetPreview {
  const hops: ChangeSetPreview["hops"] = Array.from({ length: 9 }, (_, i) => ({
    id: `hop_${i}`, path: `docs/file-${i}.txt`, kind: "create", added: i === 4 ? 61 : 50, removed: 0,
    approximate: false, omitted: 0, formatChange: [],
  }));
  const parts = hops.map(({ id, added }) => ({
    hopIds: [id],
    hunks: [{
      hopId: id, oldStart: 0, oldLines: 0, newStart: 1, newLines: added,
      lines: Array.from({ length: added }, (_, i) => ({ op: "add" as const, text: `line ${i + 1}`, newNo: i + 1 })),
    }],
  }));
  return { ...set, hops, parts };
}

export interface SmokeOptions {
  screenshot?: string;
  /** A directory for captures of the first-run card and each sign-in state. */
  captures?: string;
  themeFile: string;
  initialTheme: string;
  expectedBackground(): string;
  /** Lets the fake sign-in finish (it waits, so the window can be checked mid-flow). */
  releaseSignIn(): void;
  /** The host's sign-in state and its revision. */
  authUpdate(): AuthUpdate;
  /** Whether this run is a packaged build (`packagedBuild` in packaged.ts): DevTools must not open. */
  packaged: boolean;
  /** A request to the open client's daemon from outside the window, as another client (the TUI) would send it. */
  daemon(req: DaemonRequest): Promise<DaemonResponse>;
  /** The open session's id. */
  sessionId(): string;
  /** Where the person's own settings for the smoke client are saved (the picker's pick). */
  userConfigFile: string;
  repoRoot: string;
  /** Marks the next real review frame incomplete at the smoke window's delivery boundary. */
  incompleteReview(on: boolean): void;
  /** Substitutes a long preview at the same delivery boundary. */
  longReview(on: boolean): void;
  /** The last structured review result received from the daemon. */
  reviewResult(): ChangeSetDecisionResult | undefined;
  /** Approval requests sent from the window across IPC. */
  approvalPosts(): number;
  /** The attachment and steer steps' hooks (main.ts). */
  attach: {
    files: SmokeAttachFiles;
    /** What the next attach pick answers, in place of the native file picker. */
    pickNext(paths: string[]): void;
    /** Lets the steer demo's held first answer go (fake-model.ts `DEMO_STEER_PROMPT`). */
    releaseModel(): void;
    /** Holds the stream's frames back from the window (true), or sends what was held, in order (false). */
    holdFrames(on: boolean): void;
    /** Whether the daemon itself says a turn runs (its snapshot). */
    daemonBusy(): Promise<boolean>;
    /** How many attachments the host holds unsent. */
    held(): number;
    /** Files in the app profile: picking them is refused. */
    denied: string[];
    /** Keeps the next pick's stand-in open, as a picker on top of the window (true), or lets it answer (false). */
    holdPick(on: boolean): void;
    /** Puts a small PNG on the system clipboard (and nothing else). */
    imageOnClipboard(): Promise<void>;
    /** The application menu (`Menu.getApplicationMenu()`): on macOS the paste step clicks its Edit > Paste item. */
    appMenu(): Menu | null;
    /** What the paste gate has done so far (paste-gate.ts), to say which side failed when a paste does not arrive. */
    pasteTally(): PasteTally;
  };
}

/** The DevTools calls of a web contents (structural, so the unit tests can hand in a fake). */
export interface DevToolsLike {
  openDevTools(options: { mode: "detach"; activate: boolean }): void;
  isDevToolsOpened(): boolean;
  closeDevTools(): void;
}

/**
 * Asks the window to open DevTools. A packaged build must keep them closed for the whole wait. A
 * development run must open them (and they are closed again): that is the proof the packaged check
 * can see DevTools at all.
 */
export async function checkDevTools(wc: DevToolsLike, packaged: boolean, times: { closedForMs?: number; openWithinMs?: number } = {}): Promise<string> {
  const { closedForMs = 3_000, openWithinMs = 15_000 } = times;
  const settle = async (want: boolean, ms: number): Promise<boolean> => {
    const deadline = Date.now() + ms;
    for (;;) {
      if (wc.isDevToolsOpened() === want) return true;
      if (Date.now() > deadline) return false;
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  wc.openDevTools({ mode: "detach", activate: false });
  if (packaged) {
    const opened = await settle(true, closedForMs);
    if (opened) wc.closeDevTools();
    check(!opened, "DevTools opened in a packaged build");
    return "DevTools stay closed (packaged build)";
  }
  check(await settle(true, openWithinMs), "DevTools did not open in a development run, so the packaged check would prove nothing");
  wc.closeDevTools();
  check(await settle(false, openWithinMs), "DevTools did not close again");
  return "DevTools open in a development run, and close again";
}

/**
 * Drives the real window as a person would (typing, Enter, a mouse click on the Approve button, card
 * keys) through one echo turn with hostile text, one demo turn with an ordinary approval and a
 * production card, a queued message, and a stopped turn; asserts the DOM after each step.
 */
export async function runSmoke(win: BrowserWindow, opts: SmokeOptions): Promise<void> {
  const wc = win.webContents;
  const rendererErrors: string[] = [];
  wc.on("console-message", (event) => {
    if (event.level === "error") rendererErrors.push(event.message);
  });
  wc.on("render-process-gone", (_event, details) => rendererErrors.push(`renderer gone: ${details.reason}`));

  const js = <T>(code: string) => wc.executeJavaScript(code) as Promise<T>;
  const step = (name: string) => console.log(`smoke: ${name}`);
  const until = async (what: string, code: string, ms = 30_000) => {
    const deadline = Date.now() + ms;
    for (;;) {
      if (await js<boolean>(`Boolean(${code})`)) return;
      if (rendererErrors.length > 0) throw new Error(`renderer error while waiting for ${what}: ${rendererErrors.join("; ")}`);
      if (Date.now() > deadline) {
        const tail = await js<string>(`document.body.dataset.busy + " | " + document.getElementById("stream").innerText.slice(-800)`);
        throw new Error(`timed out waiting for ${what}; busy | stream tail: ${tail}`);
      }
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  const bar = topBarSmoke(win, js, until);
  const wideWidth = 1440;
  const { screen } = await import("electron");
  const workArea = screen.getDisplayMatching(win.getBounds()).workArea;
  step(`ambient content width ${bar.contentWidth} px, display work area ${workArea.width}×${workArea.height} px at (${workArea.x}, ${workArea.y})`);
  const count = (selector: string) => js<number>(`document.querySelectorAll(${JSON.stringify(selector)}).length`);
  const text = (selector: string) => js<string>(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? ""`);
  const key = (keyCode: string) => {
    wc.sendInputEvent({ type: "keyDown", keyCode });
    if (keyCode.length === 1) wc.sendInputEvent({ type: "char", keyCode });
    wc.sendInputEvent({ type: "keyUp", keyCode });
  };
  const typeAndSend = async (message: string) => {
    await js(`document.getElementById("composer").focus()`);
    await wc.insertText(message);
    // insertText and sendInputEvent reach the page by different routes, and neither waits for the
    // page: the next message's text can overtake this Enter and land in this box. So wait until the
    // text is in the box, and after Enter until the page took it (the box is empty again).
    await until("the typed text", `document.getElementById("composer").value === ${JSON.stringify(message)}`);
    key("Enter");
    await until("Enter to take the typed text", `document.getElementById("composer").value === ""`);
  };
  const click = async (selector: string) => {
    const at = await js<{ x: number; y: number } | null>(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      el.scrollIntoView({ block: "center" });
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    check(at, `no element to click: ${selector}`);
    wc.sendInputEvent({ type: "mouseDown", x: at!.x, y: at!.y, button: "left", clickCount: 1 });
    wc.sendInputEvent({ type: "mouseUp", x: at!.x, y: at!.y, button: "left", clickCount: 1 });
  };
  /**
   * Click an element once it has stopped moving and is what sits under its centre. This also waits
   * for menu rows to become hit targets after drawing: two measurements one frame pair apart must agree.
   */
  const clickStable = async (selector: string) => {
    const measure = () => js<{ x: number; y: number; hit: boolean } | null>(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      el.scrollIntoView({ block: "center" });
      const r = el.getBoundingClientRect();
      const x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2);
      const top = document.elementFromPoint(x, y);
      return { x, y, hit: Boolean(top && el.contains(top)) };
    })()`);
    const frames = () => js<boolean>(`new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))`);
    const deadline = Date.now() + 10_000;
    for (;;) {
      const first = await measure();
      await frames();
      const second = await measure();
      if (first && second && first.x === second.x && first.y === second.y && second.hit) {
        wc.sendInputEvent({ type: "mouseDown", x: second.x, y: second.y, button: "left", clickCount: 1 });
        wc.sendInputEvent({ type: "mouseUp", x: second.x, y: second.y, button: "left", clickCount: 1 });
        return;
      }
      if (Date.now() > deadline) throw new Error(`${selector} did not hold still under the pointer: ${JSON.stringify({ first, second })}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  /**
   * Sign-in steps wait on state, not on time: first for the host to reach the state, then for the
   * window to have drawn that revision (or a later one). The caller then checks what the window shows.
   */
  const authSettles = async (what: string, ok: (auth: AuthState) => boolean, ms = 30_000): Promise<AuthUpdate> => {
    const deadline = Date.now() + ms;
    let host = opts.authUpdate();
    while (!ok(host.auth)) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for the host: ${what} (host: ${host.auth.state}, revision ${host.revision})`);
      await new Promise((r) => setTimeout(r, 25));
      host = opts.authUpdate();
    }
    await until(`the window at auth revision ${host.revision} (${what})`, `Number(document.body.dataset.authRevision) >= ${host.revision}`);
    return host;
  };
  const windowAuth = () => js<string>(`document.body.dataset.auth + " r" + document.body.dataset.authRevision + " | " + document.getElementById("auth").innerText`);
  /** Waits until the keys may act on the active card of `selector` (it has been on screen a full frame). */
  const armed = (what: string, selector: string) =>
    until(`${what} to take keys`, `document.body.dataset.keysFor !== "" && document.body.dataset.keysFor === document.querySelector(${JSON.stringify(selector)})?.dataset.id`);
  const idle = () => until("the turn to end", `document.body.dataset.busy === "0" && !document.querySelector("[data-streaming='1']")`);
  const ctrl = (keyCode: string) => {
    wc.sendInputEvent({ type: "keyDown", keyCode, modifiers: ["control"] });
    wc.sendInputEvent({ type: "keyUp", keyCode, modifiers: ["control"] });
  };
  const menuOpen = () => until("the model menu to open", `document.body.dataset.menu === "open" && document.activeElement?.id === "model-menu" && document.querySelector("#model-menu [data-model-row]")`);
  const menuClosed = () => until("the model menu to close", `document.body.dataset.menu === "closed" && document.getElementById("model-menu").hidden`);
  const levelRow = (level: string) => until(`the keys on level ${level}`, `document.querySelector("#model-menu .mrow.kf")?.dataset.levelRow === ${JSON.stringify(level)}`);

  win.focus();
  step("window security");
  // The options themselves are asserted by the unit test on the real BrowserWindow options; here the
  // page shows their effect: no Node, and a bridge that exists only because contextIsolation is on.
  check(await js<boolean>(`typeof require === "undefined" && typeof process === "undefined"`), "the page can reach Node");
  const csp = await js<string>(`document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content ?? ""`);
  check(csp.includes("default-src 'none'") && csp.includes("connect-src 'none'"), "the CSP is missing or weak");
  check(await js<boolean>(`window.open("https://example.invalid/") === null`), "window.open was allowed");
  const bridge =
    "attachClipboard,attachDropped,attachPick,attachPicked,auth,cancelSignIn,copy,onAuth,onEvent,openClient,openRecent,releaseAttachments,request,reveal,signIn,signOut,start,themeGet,themeSet";
  check((await js<string>("Object.keys(window.coop).sort().join()")) === bridge, "the bridge exposes an unexpected set of calls");
  const refused = await js<{ status: number }>(`window.coop.request({ method: "GET", path: "/v1/health" })`);
  check(refused.status === 0, "the window reached a daemon route outside its allowlist");
  const revealWithoutSession = await js<{ ok: boolean; message?: string }>(`window.coop.reveal("docs/acme.sql")`);
  check(!revealWithoutSession.ok && revealWithoutSession.message === "No session is open.", "reveal worked without an open session");
  check(await js<boolean>(`document.querySelector("#artifacts-tab").disabled`), "artifacts were enabled without a session");

  const capture = async (name: string) => {
    if (!opts.captures) return;
    await js(`document.activeElement?.blur()`);
    await js(`document.fonts.ready.then(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))`);
    await fs.mkdir(opts.captures, { recursive: true });
    await fs.writeFile(path.join(opts.captures, `${name}.png`), (await wc.capturePage()).toPNG());
    step(`captured ${name}`);
  };

  const checkFirstPaint = async (id: string) => {
    await until("Chromium to record first paint", `performance.getEntriesByName("first-paint", "paint").length === 1`);
    const paint = await js<{ theme?: string; background?: string; applied?: string; first: number }>(`({
      theme: document.documentElement.dataset.smokePaintTheme,
      background: document.documentElement.dataset.smokePaintBackground,
      applied: document.documentElement.dataset.smokePaintTime,
      first: performance.getEntriesByName("first-paint", "paint")[0].startTime,
    })`);
    const expected = opts.expectedBackground();
    check(paint.theme === id && paint.applied !== undefined && Number(paint.applied) < paint.first && paint.background === expected,
      `Theme ${id} did not have background ${expected} before first paint: ${JSON.stringify(paint)}`);
    step(`first paint ${id}: ${paint.background} at ${paint.applied} ms, first paint at ${paint.first} ms`);
  };
  await checkFirstPaint(opts.initialTheme);

  const checkBackground = async (id: string) => {
    const expected = opts.expectedBackground();
    const actual = win.getBackgroundColor();
    const css = await js<string>(`getComputedStyle(document.documentElement).getPropertyValue("--bg").trim()`);
    check(actual.toLowerCase() === expected && css === expected, `Theme ${id} background: expected ${expected}, native ${actual}, CSS ${css}`);
    console.log(`smoke: theme background ${id}: native ${actual}, CSS ${css}`);
  };
  await checkBackground(opts.initialTheme);

  const themeChip = "#theme";
  const checkMenuLayout = async (id: string) => {
    const fits = await js<boolean>(`(() => {
      const menu = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect();
      const theme = document.querySelector("#theme").getBoundingClientRect();
      const model = document.querySelector("#model").getBoundingClientRect();
      const overlapsChip = [theme, model].some((chip) =>
        menu.left < chip.right && chip.left < menu.right && menu.top < chip.bottom && chip.top < menu.bottom);
      return !overlapsChip && menu.left >= 0 && menu.right <= innerWidth && menu.top >= theme.bottom &&
        menu.bottom <= innerHeight && theme.right <= innerWidth &&
        (${JSON.stringify(id)} !== "theme-menu" || Math.abs(menu.right - theme.right) < 1);
    })()`);
    check(fits, `The ${id} is clipped or overlaps a picker chip.`);
  };
  const hasTheme = (id: string) => `document.documentElement.dataset.theme === ${JSON.stringify(id)}`;
  const lightBackground = `getComputedStyle(document.documentElement).getPropertyValue("--bg").trim() === "#fafafa"`;
  const themeMenuOpen = () => until("the theme menu and item focus", `document.activeElement?.matches("#theme-menu [role=menuitemradio]")`);
  const themeMenuClosed = (after: string) => until(`the theme menu to close after ${after}`, `document.querySelector("#theme-menu").hidden`);
  const selectTheme = async (id: string) => {
    check(await count(themeChip) === 1, "The window has no theme menu.");
    await clickStable(themeChip);
    await themeMenuOpen();
    await clickStable(`[data-pick-theme="${id}"]`);
    await until(`theme ${id} to apply`, hasTheme(id));
    check(await js<boolean>(`document.activeElement?.id === "theme"`), "A theme selection did not return focus to the chip.");
    await themeMenuClosed("choosing a theme");
    await checkBackground(id);
  };
  const readThemeFile = () => fs.readFile(opts.themeFile, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });

  step("theme menu: focus, Escape, click outside, and selecting Light");
  await authSettles("signed out before the theme step", (a) => a.state === "signedOut");
  await until("the selected theme at boot", hasTheme(opts.initialTheme));
  await bar.atWidth(wideWidth, async () => {
    await clickStable(themeChip);
    await themeMenuOpen();
    await checkMenuLayout("theme-menu");
    check((await js<string>(`[...document.querySelectorAll("#theme-menu [role=menuitemradio]")].map((item) => item.textContent).join("|")`)) === "System|Light|Dark|Tokyo Night", "The theme menu has unexpected labels.");
    key("Escape");
    await themeMenuClosed("Escape");
    check(await js<boolean>(`document.activeElement?.id === "theme"`), "Escape did not return focus to the theme chip.");
  });
  await clickStable(themeChip);
  await themeMenuOpen();
  await clickStable("#stream");
  await themeMenuClosed("clicking outside");
  await clickStable(themeChip);
  await themeMenuOpen();
  key("Home");
  await until("focus on System", `document.activeElement?.dataset.pickTheme === "system"`);
  key("Down");
  await until("focus moves to Light", `document.activeElement?.dataset.pickTheme === "light"`);
  key("Enter");
  await themeMenuClosed("Enter");
  await until("Light to apply from the keyboard", hasTheme("light"));
  check(await js<boolean>(lightBackground), "Selecting Light did not apply the Light background.");

  await checkBackground("light");

  step("Light survives reloading the window");
  await win.loadURL(wc.getURL());
  await checkFirstPaint("light");
  await checkBackground("light");
  await until("Light at boot after reload", `${hasTheme("light")} && ${lightBackground}`);
  check(await js<string>("window.coop.themeGet()") === "light", "theme:get did not return the saved theme after reload.");

  for (const id of ["system", "dark", "tokyo-night"]) {
    await selectTheme(id);
    await win.loadURL(wc.getURL());
    await checkFirstPaint(id);
  }
  await selectTheme("light");

  step("the theme bridge refuses invalid values and the settings file holds just the enum");
  const invalidThemeRefused = () => js<boolean>(`(async () => {
    if (typeof window.coop.themeSet !== "function") return false;
    for (const value of ["purple", { theme: "dark", stylesheet: ":root { --bg: #ff00ff; }" }, 1, null, ["dark"], undefined]) {
      const message = await window.coop.themeSet(value).then(() => "", (error) => error.message);
      if (!message.endsWith("Invalid window theme.")) return false;
    }
    return true;
  })()`);
  check(await invalidThemeRefused(), "The window bridge did not refuse invalid theme values with the validation error.");
  check(await readThemeFile() === '{"theme":"light"}', "The settings file does not hold exactly the selected enum.");
  check(await js<string>("window.coop.themeGet()") === "light", "An invalid bridge call changed the selection.");

  step("first run: the open-a-client card, with the remembered folders");
  await until("the first-run card", `document.querySelector("[data-item=no-client]")`);
  const recentLabels = () => js<string>(`[...document.querySelectorAll("[data-action=open-recent]")].map((b) => b.textContent).join("|")`);
  // The card can be drawn before the host's answer to app:start (with the remembered folders) arrives.
  await until("the remembered folders", `document.querySelectorAll("[data-action=open-recent]").length > 0`);
  check((await recentLabels()) === "acme-repo 1|bare-repo 2", `recent buttons: ${await recentLabels()}`);
  check((await text("[data-action=open-client]")).includes("^O"), "the open button shows Ctrl+O");
  check(await js<boolean>(`document.getElementById("composer").disabled`), "the composer is usable with no client");
  // The window's own starting value is also signedOut: wait until it has drawn the host's revision.
  await authSettles("signed out at first", (a) => a.state === "signedOut");
  check((await js<string>("document.body.dataset.auth")) === "signedOut", "signed out at first");
  check((await text("#auth [data-action=sign-in] kbd")) === "^S", "the Sign in button shows its key");
  check(await js<boolean>(`document.querySelector("#model").title.includes("Ctrl+M")`), "The first-run model title lost its Ctrl+M hint.");
  await capture("a2-first-run");
  step(`top bar matrix passed ${await bar.sweep("first-run")}`);
  const page = () => js<string>(`document.body.innerText`);
  check(!(await page()).includes(path.sep + "acme-repo") && !(await page()).includes(os.tmpdir()), "a folder path is shown in the window");

  const fitCount = () => js<number>("window.topBarSmoke.fitCount");
  const beforeClient = await fitCount();
  step("a remembered pack with no nonprod environment is refused, with its reason");
  await js(`document.getElementById("stream").focus()`);
  key("2");
  await until("the refusal", `document.querySelector("[data-item=refusal]")`);
  check((await text("[data-item=refusal] .h")).includes("no nonprod environment"), "the refusal names its reason");
  check((await text("[data-item=refusal]")).includes("declares no nonprod environment"), "the refusal shows the gate's message");
  check((await text("[data-client]")) === "acme-bare", "the refused pack's client id");
  const clientFits = await fitCount() - beforeClient;
  check(clientFits === 1, `A real client chip change fitted the top bar ${clientFits} times (expected 1).`);
  await capture("a2-refused-no-nonprod");
  step(`top bar matrix passed ${await bar.sweep("refused")}`);

  step("open the nonprod client from the recent list, by mouse");
  await click("[data-action=open-recent][data-id='0']");

  step("session opens");
  await until("the first snapshot", `document.body.dataset.ready === "1"`);
  check((await text("[data-client]")) === "acme-dw", "client chip");
  check((await text("[data-env]")) === "DEV", "environment pill");
  // From the snapshot's model field: the fake model does not reason, so its level is off.
  check((await text("#model")) === "faux-1 · off", "the top bar shows the session's model and reasoning level");
  check((await count(".tab.off[title='soon']")) === 3, "the three later tabs are disabled with a 'soon' tooltip");

  step("artifacts open by keyboard, show the empty project, and return to chat");
  await js(`document.querySelector("#artifacts-tab").focus()`);
  await until("the artifacts tab to have focus", `document.activeElement?.id === "artifacts-tab"`);
  key("Space");
  await until("the empty artifacts view", `document.querySelector("#stream .artifact-feedback")?.textContent.startsWith("No files yet.")`);
  check(await js<boolean>(`document.querySelector("#composer-section").hidden && document.querySelector("#artifacts-tab").getAttribute("aria-current") === "page"`),
    "artifacts did not hide the composer and select the tab");
  await clickStable("#chat-tab");
  await until("the chat view", `!document.querySelector("#composer-section").hidden && document.querySelector("#chat-tab").getAttribute("aria-current") === "page"`);

  step("pack theme and stylesheet fields cannot style the window or change its settings");
  check(await js<boolean>(`${hasTheme("light")} && ${lightBackground}`), "The Light palette is not isolated from the pack stylesheet.");
  check(await readThemeFile() === '{"theme":"light"}', "The pack changed the settings file.");

  step("signed out: the first turn ends with the sign-in line, and Sign in right there");
  await typeAndSend("hello before signing in");
  await until("the sign-in notice", `document.querySelector("[data-item=notice][data-sign-in='1'] [data-action=sign-in]")`);
  await idle();
  check((await text("[data-sign-in='1']")).includes("sign-in"), "the notice carries the daemon's sign-in line");
  check((await text("#status")).includes("signed out"), "the status bar says signed out");
  await capture("a2-signed-out");
  step(`top bar matrix passed ${await bar.sweep("signed-out")}`);
  await bar.checkResize();
  step("top bar refit on resize alone from 1300 to 900 to 1300 px");
  await bar.checkShrinkGrow("signed-out", selectTheme);
  step("top bar shrink then grow passed for signed-out in Tokyo Night and Light");

  step("sign in: the fake flow shows a code; nothing opens a browser");
  await bar.atWidth(wideWidth, async () => {
    const topBar = () => js<{ themeX: number; authWidth: number }>(`({
      themeX: document.querySelector("#theme").getBoundingClientRect().x,
      authWidth: document.querySelector("#auth").getBoundingClientRect().width,
    })`);
    const beforeSignIn = await topBar();
    await click("[data-item=notice][data-sign-in='1'] [data-action=sign-in]");
    const signing = await authSettles("signing in, with a code", (a) => a.state === "signingIn" && a.userCode !== undefined);
    const code = signing.auth.state === "signingIn" ? signing.auth.userCode : undefined;
    check(/^FAKE-[0-9A-F]{4}$/.test(code ?? ""), `the fake code: ${code}`);
    check(
      (await js<string>("document.body.dataset.auth")) === "signingIn" && (await text("[data-user-code]")) === code,
      `the window does not show signing in with the host's code: ${await windowAuth()}`,
    );
    check((await text("#auth [data-action=cancel-sign-in] kbd")) === "esc", "Cancel shows esc");
    const duringSignIn = await topBar();
    check(beforeSignIn.authWidth !== duringSignIn.authWidth, "The smoke sign-in did not change the auth width.");
    check(beforeSignIn.themeX === duringSignIn.themeX,
      `The theme chip moved when auth resized: x=${beforeSignIn.themeX} to ${duringSignIn.themeX}.`);
  });
  await capture("a2-signing-in");
  step(`top bar matrix passed ${await bar.sweep("signing-in")}`);
  await bar.checkShrinkGrow("signing-in", selectTheme);
  step("top bar shrink then grow passed for signing-in in Tokyo Night and Light");
  const beforeAuth = await fitCount();
  opts.releaseSignIn();
  await authSettles("signed in", (a) => a.state === "signedIn");
  check((await js<string>("document.body.dataset.auth")) === "signedIn" && (await count("#auth [data-signed-in]")) === 1, `the window does not show signed in: ${await windowAuth()}`);
  check((await text("#status")).includes("signed in"), "the status bar says signed in");
  check(!/fake-refresh|eyJ|access/i.test(await page()), "something token-like is shown in the window");
  await until("the notice's signed-in line", `document.querySelector("[data-sign-in='1'] .na.g")`);
  const authFits = await fitCount() - beforeAuth;
  check(authFits === 1, `A real auth change fitted the top bar ${authFits} times (expected 1).`);
  check(await js<boolean>(`document.querySelector("#model").title.includes("Ctrl+M")`), "The signed-in model title lost its Ctrl+M hint.");
  await capture("a2-signed-in");

  step(`top bar matrix passed ${await bar.sweep("signed-in")}`);
  await bar.checkShrinkGrow("signed-in", selectTheme);
  step("top bar shrink then grow passed for signed-in in Tokyo Night and Light");

  const unchangedFits = await js<number>(`(async () => {
    const probe = window.topBarSmoke;
    const before = probe.fitCount;
    for (let i = 0; i < 200; i++) {
      probe.render();
      await Promise.resolve();
    }
    return probe.fitCount - before;
  })()`);
  check(unchangedFits <= 2, `200 identical renders fitted the top bar ${unchangedFits} times (expected at most 2).`);
  await bar.atWidth(wideWidth, async () => {
    check(await js<boolean>(`(() => {
      const top = document.querySelector(".top");
      return !top.hasAttribute("data-tight") && ![...top.style].some((key) => key.startsWith("--"));
    })()`), "The top bar retained tight layout properties after it grew.");
  });
  step(`top bar render stability passed (200 identical renders, ${unchangedFits} fits; 1 client fit and 1 auth fit)`);

  await bar.checkMeasurementFailure();
  step("top bar cleared its inline width after a throwing measurement and fit again");
  await bar.checkThemeSwitch(selectTheme, step);
  await bar.checkHiddenChanges();
  step("top bar refit once per hidden attribute change on the model note and session");
  await bar.atWidth(wideWidth, async () => {
    step(`top bar refit after a real late font load (${await bar.checkFontLoad()})`);
    await bar.checkThemeEdge();
  });
  await bar.atWidth(bar.minContentWidth, async () => {
    for (const id of ["light", "system", "dark", "tokyo-night"]) {
      if (id !== "light") await selectTheme(id);
      await clickStable(themeChip);
      await themeMenuOpen();
      await checkMenuLayout("theme-menu");
      key("Escape");
      await themeMenuClosed("Escape at the native minimum");
      ctrl("M");
      await menuOpen();
      await checkMenuLayout("model-menu");
      key("Escape");
      await menuClosed();
    }
  });
  await bar.atWidth(wideWidth, async () => {
    await selectTheme("light");
    await clickStable(themeChip);
    await themeMenuOpen();
    await checkMenuLayout("theme-menu");
    key("Escape");
    await themeMenuClosed("Escape at 1440 px");
  });
  step("both pickers fit at the native minimum and the theme picker fits at 1440 px");

  step("hostile text stays text");
  const title = await js<string>("document.title");
  const hostile = `<img src=x onerror="document.title='owned'"><script>document.title='owned'</script> [x](javascript:alert(1)) ${"A".repeat(5_000)}`;
  await typeAndSend(hostile);
  await until("the echo", `[...document.querySelectorAll("[data-role=assistant]")].some((e) => e.textContent.includes("You said:"))`);
  await idle();
  check((await count("#stream img, #stream script, #stream a, #stream iframe")) === 0, "hostile text became elements");
  check((await js<string>("document.title")) === title, "hostile text ran");
  check((await js<string>(`[...document.querySelectorAll("[data-role=user]")].at(-1)?.textContent ?? ""`)) === hostile, "the user message is not shown verbatim");

  step("model picker: Ctrl+M opens the menu on the catalog; Esc closes it and changes nothing");
  await bar.atWidth(wideWidth, async () => {
    await js(`document.activeElement?.blur(); document.getElementById("stream").focus()`);
    ctrl("M");
    await menuOpen();
    await checkMenuLayout("model-menu");
    const rows = await js<string>(`[...document.querySelectorAll("#model-menu [data-model-row]")].map((r) => r.dataset.modelRow + "=" + r.querySelector("[data-clarity]").textContent + (r.textContent.includes(" default") ? " (default)" : "")).join("|")`);
    check(rows === "faux-1=128k-token context · no reasoning (default)|faux-2=200k-token context · reasoning off, minimal, low, medium, high", `menu rows: ${rows}`);
    check((await text("[data-menu-applies]")).includes("next message"), "the menu does not say the pick applies to the next message");
    check((await text("#model-menu .mrow.kf")).includes("faux-1"), "the keys do not start on the model in use");
    key("Escape");
    await menuClosed();
    check((await text("#model")) === "faux-1 · off" && (await js<string>(`document.body.dataset.busy`)) === "0", "Esc changed the model or the session");
  });

  step("model picker: choose faux-2 at high by keyboard; the bar shows it pending, then confirmed; it is remembered");
  await js(`window.__chip = []; new MutationObserver(() => window.__chip.push(document.getElementById("model").textContent)).observe(document.getElementById("model"), { childList: true, characterData: true, subtree: true })`);
  ctrl("M");
  await menuOpen();
  key("Down");
  await until("the keys on faux-2", `document.querySelector("#model-menu .mrow.kf")?.dataset.modelRow === "faux-2"`);
  key("Enter");
  await levelRow("off");
  for (const level of ["minimal", "low", "medium", "high"]) {
    key("Down");
    await levelRow(level);
  }
  await capture("a3-model-picker");
  await js(`document.getElementById("model-menu").focus()`);
  // Read in the same key event, right after the page's own handler (window listeners run after the
  // document's): no frame has been drawn and no answer can have come yet.
  await js(`window.addEventListener("keydown", () => { window.__chipAtKey = document.getElementById("model").textContent; }, { once: true })`);
  key("Enter");
  await menuClosed();
  await until("the confirmed pick", `document.getElementById("model").textContent === "faux-2 · high" && document.getElementById("model").dataset.pending === "0"`);
  check((await js<string>(`window.__chipAtKey`)) === "faux-2 · high · pending", `the bar did not show the pick pending at once: ${await js<string>(`window.__chipAtKey`)}`);
  const chip = await js<string[]>(`window.__chip`);
  check(chip.includes("faux-2 · high · pending") && chip.indexOf("faux-2 · high · pending") < chip.lastIndexOf("faux-2 · high"), `the bar did not show the pick pending first: ${chip.join(" > ")}`);
  await until("the settings panel", `document.querySelector("[data-setting=in-use]")?.textContent.includes("faux-2 · high")`);
  const saved = JSON.parse(await fs.readFile(opts.userConfigFile, "utf8")) as { models?: { default?: string; reasoning_default?: string } };
  check(saved.models?.default === "faux-2" && saved.models.reasoning_default === "high", `the pick was not remembered: ${JSON.stringify(saved)}`);
  await until("the panel to show the remembered default as yours", `document.querySelector("[data-setting=default]")?.textContent.includes("faux-2 · yours")`);
  // The default and roles are drawn together from the same models reply.
  check((await count("[data-role-row]")) === 4 && (await text("[data-role-row=explorer]")).endsWith("· off"), "the roles are not listed as configuration");

  step("demo turn: production card and ordinary approval");
  await typeAndSend(DEMO_PROMPT);
  await until("the production card", `document.querySelector("[data-kind=prod][data-state=pending]")`);
  await until("the approval card", `document.querySelector("[data-kind=approval][data-state=pending]")`);
  await until("the waiting answer", `[...document.querySelectorAll("[data-role=assistant][data-streaming='0']")].some((e) => e.textContent.includes("Two calls wait"))`);
  const actions = (sel: string) => js<string>(`[...document.querySelectorAll(${JSON.stringify(sel + " button")})].map((b) => b.dataset.action + ":" + b.querySelector("kbd").textContent).join()`);
  check((await actions("[data-kind=prod]")) === "copy:c,decline:n,dismiss:esc", `production card buttons: ${await actions("[data-kind=prod]")}`);
  check((await actions("[data-kind=approval]")) === "approve:y,deny:n", `approval card buttons: ${await actions("[data-kind=approval]")}`);
  check((await text("[data-kind=approval] .command")) === DEMO_COMMAND, "the approval does not show the exact command");
  check((await text("[data-kind=prod] .command")) === DEMO_PROD_COMMAND, "the production card does not show the exact request");
  const blocked = await js<DaemonResponse>(`(() => {
    const card = document.querySelector("[data-kind=prod]");
    return window.coop.request({ method: "POST", path: ${JSON.stringify(`/v1/sessions/${opts.sessionId()}/approvals/`)} + card.dataset.id,
      body: { approved: true, changeSetHash: "a".repeat(64) } });
  })()`);
  check(blocked.status === 403, `production with review data answered ${blocked.status} instead of 403`);

  const keysStayInThemeMenu = async (card: string) => {
    await armed("the card beside the theme menu", card);
    check(await count(themeChip) === 1, "The window has no theme menu to keep card keys isolated.");
    for (const [input, expected] of [["y", "y"], ["n", "n"], ["c", "c"], ["Escape", "Escape"], ["Enter", "Enter"], ["Space", " "]] as const) {
      if (await js<boolean>(`document.querySelector("#theme-menu").hidden`)) await clickStable(themeChip);
      await themeMenuOpen();
      await js(`window.__themeKey = null; window.addEventListener("keydown", (event) => {
        window.__themeKey = { key: event.key, trusted: event.isTrusted, consumed: event.defaultPrevented };
      }, { once: true }); true`);
      key(input);
      await until(`the native ${input} key to reach the menu`, `window.__themeKey !== null`);
      check(await js<boolean>(`window.__themeKey.key === ${JSON.stringify(expected)} &&
        window.__themeKey.trusted && window.__themeKey.consumed`), `Theme menu did not consume native ${input} with a card waiting.`);
      if (input === "Escape" || input === "Enter" || input === "Space") await themeMenuClosed(input);
      else await themeMenuOpen();
      check(await js<boolean>(`document.body.dataset.keysFor === document.querySelector(${JSON.stringify(card)})?.dataset.id`), "The menu keys changed the waiting card.");
    }
  };
  step("theme menu keys cannot copy, decline, or dismiss the waiting production card");
  await keysStayInThemeMenu("[data-kind=prod][data-state=pending]");
  check(!(await js<boolean>(`document.querySelector("[data-kind=prod][data-dismissed='1']") || document.querySelector("#stream").textContent.includes("Request copied.")`)), "Theme menu keys acted on the production card.");

  if (opts.captures) {
    for (const id of ["system", "light", "dark", "tokyo-night"]) {
      await selectTheme(id);
      await capture(`theme-${id}-chat`);
    }
    await selectTheme("light");
  }

  step("queue while busy; edit and remove queued rows by keyboard");
  await typeAndSend("after the demo, say hello");
  await typeAndSend("remove me");
  await until("two queued messages", `document.querySelectorAll("[data-queued]").length === 2`);
  check((await text("#send")).startsWith("Queue"), "the send button does not say Queue while busy");
  await js(`document.querySelectorAll("[data-queued]")[1].focus()`);
  key("Delete");
  await until("the second row removed", `document.querySelectorAll("[data-queued]").length === 1`);
  await js(`document.querySelector("[data-queued]").focus()`);
  key("e");
  await until("the edit box", `document.activeElement?.matches("[data-queue-edit] textarea")`);
  await js(`document.activeElement.select()`);
  // Two lines: the editor keeps the line break through Save (an input used to drop it).
  await wc.insertText("after the demo, say hi\nthen stop");
  await until("the edited text", `document.activeElement?.value === "after the demo, say hi\\nthen stop"`);
  key("Enter");
  await until("the edited row", `document.querySelector("[data-queued] .qt")?.textContent === "after the demo, say hi\\nthen stop"`);
  if (opts.screenshot) {
    await js(`document.getElementById("composer").blur()`);
    const image = await wc.capturePage();
    await fs.writeFile(opts.screenshot, image.toPNG());
    step("screenshot saved");
  }

  step("card keys never fire while typing in the composer");
  await js(`document.getElementById("composer").focus()`);
  key("y");
  await until("the typed y", `document.getElementById("composer").value === "y"`);
  check((await count("[data-kind=approval][data-state=pending]")) === 1, "y in the composer approved the card");
  await js(`document.getElementById("composer").value = ""`);

  step("approve once, by mouse");
  await click("[data-kind=approval] [data-action=approve]");
  await until("the approval resolved", `document.querySelector("[data-kind=approval][data-state=approved]")`);
  await until("the approved run", `[...document.querySelectorAll("[data-role=assistant][data-streaming='0']")].some((e) => e.textContent.includes("once, as approved"))`);

  step("an auto-repeated key does nothing; decline the production card with n");
  await js(`document.activeElement?.blur(); document.getElementById("stream").focus()`);
  await armed("the production card", "[data-kind=prod][data-state=pending]");
  wc.sendInputEvent({ type: "keyDown", keyCode: "n", modifiers: ["isautorepeat"] });
  wc.sendInputEvent({ type: "char", keyCode: "n", modifiers: ["isautorepeat"] });
  wc.sendInputEvent({ type: "keyUp", keyCode: "n" });
  await new Promise((r) => setTimeout(r, 300));
  check((await count("[data-kind=prod][data-state=pending]")) === 1, "an auto-repeated n declined the production card");
  key("n");
  await until("the production card declined", `document.querySelector("[data-kind=prod][data-state=declined]")`);

  step("the queued message goes out when the turn ends");
  await until("the queue to drain", `document.querySelectorAll("[data-queued]").length === 0`);
  await until("the queued message's answer", `[...document.querySelectorAll("[data-role=assistant]")].some((e) => e.textContent.includes("You said: after the demo, say hi"))`);
  await idle();

  step("dismiss with esc, then stop with esc");
  await typeAndSend(DEMO_PROMPT);
  await until("a new production card", `document.querySelectorAll("[data-kind=prod][data-state=pending]").length === 1`);
  await armed("the new production card", "[data-kind=prod][data-state=pending]");
  key("Escape"); // leaves the composer
  key("Escape"); // dismisses the active production card
  await until("the card dismissed", `document.querySelector("[data-kind=prod][data-dismissed='1']")`);
  await until("the next approval", `document.querySelector("[data-kind=approval][data-state=pending]")`);
  await armed("the next approval", "[data-kind=approval][data-state=pending]");
  check(await js<boolean>(`!document.getElementById("working").hidden`), "the working strip is hidden while busy");
  key("Escape"); // stops the turn
  await idle();
  await until("the stop notice", `[...document.querySelectorAll("[data-item=notice]")].some((e) => e.textContent.startsWith("Stopped"))`);
  check((await count("[data-state=pending]")) === 0, "a card still waits after Stop");
  check(await js<boolean>(`document.getElementById("working").hidden`), "the working strip stays after the turn");

  step("a long request is cut short; neither y nor a click approves it until Show all (a)");
  await typeAndSend(DEMO_LONG_PROMPT);
  const longCard = "[data-kind=approval][data-state=pending]";
  await until("the long approval card", `document.querySelector("${longCard} pre[data-clipped]")`);
  await until("its waiting answer", `[...document.querySelectorAll("[data-role=assistant][data-streaming='0']")].some((e) => e.textContent.includes("A long check waits"))`);
  await js(`document.activeElement?.blur(); document.getElementById("stream").focus()`);
  await armed("the long approval", longCard);
  const longId = await js<string>(`document.querySelector("${longCard}").dataset.id`);
  check((await text(`${longCard} .command`)) === DEMO_LONG_COMMAND, "the long request is not all in the box");
  check(await js<boolean>(`(() => { const pre = document.querySelector("${longCard} .command"); return pre.scrollHeight > pre.clientHeight + 20; })()`), "the long request is not cut short on screen");
  check(/^⚠ 21 lines, \d+ characters: only the start is shown/.test(await text(`${longCard} [data-long]`)), `no notice on the long request: ${await text(`${longCard} [data-long]`)}`);
  check((await js<string>(`getComputedStyle(document.querySelector("${longCard} [data-blank-run]"), "::before").content`)).includes("19 blank lines"), "the run of blank lines is not marked");
  check(await js<boolean>(`document.querySelector("${longCard} [data-action=approve]").disabled`), "Approve is not disabled on a request cut short");
  key("y");
  await click(`${longCard} [data-action=approve]`);
  await new Promise((r) => setTimeout(r, 300));
  check((await count(longCard)) === 1, "y or a click approved a request cut short");
  await js(`document.activeElement?.blur(); document.getElementById("stream").focus()`);
  key("a");
  await until("the request shown whole", `document.querySelector("${longCard} .command:not([data-clipped])")`);
  check(await js<boolean>(`(() => { const pre = document.querySelector("${longCard} .command"); return pre.scrollHeight <= pre.clientHeight + 1; })()`), "the whole request still scrolls inside its box");
  check(!(await js<boolean>(`document.querySelector("${longCard} [data-action=approve]").disabled`)), "Approve stays disabled after Show all");
  await armed("the long approval, shown whole", longCard);
  step("theme menu keys cannot approve, deny, or stop the waiting approval");
  await keysStayInThemeMenu(longCard);
  await js(`document.getElementById("stream").focus()`);
  key("y");
  await until("the long approval resolved", `document.querySelector('[data-id="${longId}"][data-state=approved]')`);
  await until("the long run", `[...document.querySelectorAll("[data-role=assistant][data-streaming='0']")].some((e) => e.textContent.includes("Ran the long check once"))`);
  await idle();

  step("model picker: a change while a turn waits is refused (409) and shown; the bar keeps the model");
  await typeAndSend(DEMO_PROMPT);
  await until("the production card", `document.querySelector("[data-kind=prod][data-state=pending]")`);
  await until("the approval card", `document.querySelector("[data-kind=approval][data-state=pending]")`);
  await armed("the production card", "[data-kind=prod][data-state=pending]");
  key("Escape"); // leaves the composer
  key("Escape"); // dismisses the production card: it still holds the turn
  await until("the card dismissed", `document.querySelector("[data-kind=prod][data-dismissed='1']")`);
  await armed("the approval", "[data-kind=approval][data-state=pending]");
  const declines = `[...document.querySelectorAll("[data-role=assistant][data-streaming='0']")].filter((e) => e.textContent.includes("Nothing was run for that request")).length`;
  const declinesBefore = await js<number>(declines);
  key("n");
  await until("the decline's answer", `${declines} > ${declinesBefore}`);
  await until("the turn waiting on the dismissed card, with no card taking keys", `document.body.dataset.busy === "1" && document.body.dataset.keysFor === "" && !document.querySelector("[data-kind=approval][data-state=pending]")`);
  ctrl("M");
  await menuOpen();
  await until("the menu's busy line", `document.querySelector("[data-menu-busy]")`);
  key("Up");
  await until("the keys on faux-1", `document.querySelector("#model-menu .mrow.kf")?.dataset.modelRow === "faux-1"`);
  key("Enter");
  await levelRow("off");
  key("Enter");
  await menuClosed();
  await until("the refusal", `[...document.querySelectorAll("[data-item=notice]")].some((e) => e.textContent.startsWith("Model not changed (409)"))`);
  await until("the bar back on the model in use", `document.getElementById("model").textContent === "faux-2 · high" && document.getElementById("model").dataset.pending === "0"`);
  check((await count("[data-kind=prod][data-state=pending]")) === 1, "the refused change touched the production card");
  await js(`document.getElementById("stream").focus()`);
  key("Escape"); // stops the turn
  await idle();

  step("model picker: a card that arrives while the menu is open closes it, and its keys reach the card");
  await js(`document.activeElement?.blur(); document.getElementById("stream").focus()`);
  ctrl("M");
  await menuOpen();
  // Another client starts a turn: the window learns of it from the stream only.
  const other = await opts.daemon({ method: "POST", path: `/v1/sessions/${opts.sessionId()}/turns`, body: { requestId: "smoke-other-client", text: DEMO_PROMPT } });
  check(other.status === 200, `the other client's turn: ${other.status}`);
  await until("the production card", `document.querySelector("[data-kind=prod][data-state=pending]")`);
  await menuClosed();
  await until("the closing notice", `[...document.querySelectorAll("[data-item=notice]")].some((e) => e.textContent.startsWith("The model menu closed: a card is waiting"))`);
  await armed("the production card", "[data-kind=prod][data-state=pending]");
  ctrl("M");
  await until("the refusal to open over the card", `[...document.querySelectorAll("[data-item=notice]")].some((e) => e.textContent.startsWith("A card is waiting for you: answer it first"))`);
  check((await js<string>("document.body.dataset.menu")) === "closed", "the menu opened over a card");
  key("n");
  await until("the production card declined by its key", `document.querySelector("[data-kind=prod][data-state=declined]")`);
  await armed("the next approval", "[data-kind=approval][data-state=pending]");
  key("n");
  await until("the approval declined by its key", `[...document.querySelectorAll("[data-kind=approval]")].every((e) => e.dataset.state !== "pending")`);
  await idle();
  check((await text("#model")) === "faux-2 · high", "the model changed without a pick");

  await reviewChanges();

  await attachAndSteer();

  step("sign out, then cancel a sign-in with esc");
  await click("#auth [data-action=sign-out]");
  await authSettles("signed out", (a) => a.state === "signedOut");
  check((await js<string>("document.body.dataset.auth")) === "signedOut", `the window does not show signed out: ${await windowAuth()}`);
  await js(`document.getElementById("stream").focus()`);
  wc.sendInputEvent({ type: "keyDown", keyCode: "S", modifiers: ["control"] });
  wc.sendInputEvent({ type: "keyUp", keyCode: "S", modifiers: ["control"] });
  await authSettles("signing in again", (a) => a.state === "signingIn");
  check((await js<string>("document.body.dataset.auth")) === "signingIn", `the window does not show signing in: ${await windowAuth()}`);
  key("Escape");
  await authSettles("cancelled", (a) => a.state === "signedOut" && (a.message ?? "").includes("cancelled"));
  check(
    (await js<string>("document.body.dataset.auth")) === "signedOut" && (await text("[data-auth-message]")).includes("cancelled"),
    `the window does not show the cancelled sign-in: ${await windowAuth()}`,
  );

  step("a file attached and not sent stays held until the app shuts down (main checks it is forgotten then)");
  opts.attach.pickNext([opts.attach.files.document]);
  await click("#attach");
  await until("the unsent chip", `[...document.querySelectorAll("#chips [data-chip]")].filter((c) => !c.dataset.refused).length === 1`);
  check(opts.attach.held() === 1, `the host holds ${opts.attach.held()} attachments before shutdown, not 1`);

  step(await checkDevTools(wc, opts.packaged));

  if (rendererErrors.length > 0) throw new Error(`renderer errors: ${rendererErrors.join("; ")}`);

  /** A3: attachments (picked through the test's stand-in for the picker, never a native dialog) and steer. */
  async function reviewChanges(): Promise<void> {
    const card = '[data-kind=change-set][data-state=pending]';
    const query = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`;
    const outcome = (name: string) => `[data-kind=change-set] [data-outcome=${name}]`;
    const focusStream = () => js(`document.getElementById("stream").focus()`);
    const read = (relative: string) => fs.readFile(path.join(opts.repoRoot, relative));
    const absent = (relative: string) => read(relative).then(() => false, (error: NodeJS.ErrnoException) => error.code === "ENOENT");
    const reviewContrast = `(elements) => {
      const luminance = (rgb) => rgb.match(/[0-9.]+/g).slice(0, 3).map((v) => {
        const x = Number(v) / 255;
        return x <= .04045 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4;
      }).reduce((sum, value, i) => sum + value * [.2126, .7152, .0722][i], 0);
      const background = (el) => {
        for (let node = el; node; node = node.parentElement) {
          const color = getComputedStyle(node).backgroundColor;
          if (color !== "rgba(0, 0, 0, 0)") return color;
        }
      };
      for (const el of elements) {
        const input = el instanceof HTMLInputElement;
        if (!input && ![...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.textContent.trim())) continue;
        const colors = [getComputedStyle(el).color];
        if (input) colors.push(getComputedStyle(el, "::placeholder").color);
        for (const color of colors) {
          const a = luminance(color), b = luminance(background(el));
          const ratio = (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
          if (ratio < 4.5) return el.textContent + " has contrast " + ratio.toFixed(2);
        }
      }
      return "";
    }`;
    const [measure, note, sql] = DEMO_CHANGES;
    const start = async () => {
      await typeAndSend(DEMO_CHANGE_PROMPT);
      await armed("the staged change-set card", card);
    };
    const snapshot = async () => {
      const res = await opts.daemon({ method: "GET", path: `/v1/sessions/${opts.sessionId()}/snapshot` });
      check(res.status === 200, `daemon snapshot: ${res.status}`);
      return res.body as SessionSnapshot;
    };
    const decide = (id: string, body: Record<string, unknown>) =>
      js<DaemonResponse>(`window.coop.request(${JSON.stringify({
        method: "POST", path: `/v1/sessions/${opts.sessionId()}/approvals/${id}`, body,
      })})`);

    step("change-set demo: three staged files, real columns, tab, escaped text and format notes");
    await start();
    const pending = (await snapshot()).pendingApprovals.find((approval) => approval.changeSet);
    check(pending?.changeSet?.complete, "the daemon did not stage a complete change set");
    const preview = pending!.changeSet!;
    const header = await text(`${card} .h`);
    const added = preview.hops.reduce((n, hop) => n + hop.added, 0);
    const removed = preview.hops.reduce((n, hop) => n + hop.removed, 0);
    check(header.includes(`review · 3 files, +${added} −${removed}`) && header.includes("demo · temp folder"), `review header: ${header}`);
    check(await count(`${card} [data-hop]`) === 3, "three proposal hops were not drawn");
    check((await text(`${card} .review-file b`)).endsWith("Sales.tmdl.txt"), "first hop is not the measure");
    check(await js<boolean>(`[...${query(card)}.querySelectorAll(".review-line")].some((row) =>
      row.dataset.diffOp === "add" && row.children[0].textContent === "" && row.children[1].textContent === "2" &&
      row.children[2].textContent === "+" && row.children[3].textContent.startsWith("\tmeasure"))`), "the real tab, line 2, or addition marker was lost");
    const content = await text(card);
    check(content.includes("BOM added") && content.includes("CRLF") && content.includes("new file") && content.includes("unchanged lines not shown"), "format, new-file or hunk gap text is missing");
    check(content.includes("sales<U+200B>activity") && !content.includes("sales​activity"), "hidden diff characters did not stay escaped");
    const tab = await bar.atWidth(1024, () => js<string>(`(() => {
      const style = getComputedStyle(${query(`${card} .review-text`)});
      return style.whiteSpace + "/" + style.tabSize;
    })()`));
    check(tab === "pre/4", `diff whitespace and tab size: ${tab}`);
    check((await read(measure.path)).equals(Buffer.from(measure.before)) && (await read(sql.path)).equals(Buffer.from(sql.before)) &&
      await absent(note.path), "demo staged changes touched disk before approval");

    step("artifacts list the staged files and explain when a proposed file cannot be revealed");
    await clickStable("#artifacts-tab");
    await until("three proposed artifacts", `document.querySelectorAll('.artifact-status[data-status="proposed"]').length === 3`);
    const revealNote = `button[aria-label="Show ${note.path} in folder"]`;
    await clickStable(revealNote);
    await until("the inline reveal refusal", `document.querySelector(".artifact-notice")?.textContent === "That file is unavailable in this project."`);
    await clickStable("#chat-tab");
    await armed("the restored staged change-set card", card);

    step("change-set layout and contrast: System, Light, Dark and Tokyo Night at 744, 1024 and 1440 px");
    for (const theme of ["system", "light", "dark", "tokyo-night"]) {
      await bar.atWidth(1024, () => selectTheme(theme));
      for (const width of [744, 1024, 1440]) {
        await bar.atWidth(width, async () => {
          const problem = await js<string>(`(() => {
            const card = ${query(card)};
            const stream = document.getElementById("stream");
            const diffs = [...card.querySelectorAll(".review-diff")];
            if (document.documentElement.scrollWidth > innerWidth || document.body.scrollWidth > innerWidth ||
                stream.scrollWidth > stream.clientWidth) return "page or stream overflows";
            if (!diffs.some((diff) => diff.scrollWidth > diff.clientWidth && getComputedStyle(diff).overflowX === "auto")) {
              return "the long line does not scroll inside its own diff";
            }
            return (${reviewContrast})(card.querySelectorAll("*"));
          })()`);
          check(!problem, `change-set ${theme}, ${width} px: ${problem}`);
        });
      }
    }
    await bar.atWidth(1024, () => selectTheme("light"));

    await bar.atWidth(1024, async () => {
      step("change-set decision: reject one hop and comment, then approve the two-file replacement");
      const sqlHop = preview.hops.find((hop) => hop.path.endsWith("sales_activity.sql.txt"))!;
      const toggle = `${card} [data-action=review-toggle][data-hop-id="${sqlHop.id}"]`;
      await clickStable(toggle);
      await until("the third file marked for rejection", `${query(toggle)}?.getAttribute("aria-pressed") === "true"`);
      step("change-set shortcut: y with a file toggled posts no decision and leaves all files untouched");
      await armed("the review with a rejected file", card);
      await focusStream();
      const postsBefore = opts.approvalPosts();
      await js(`window.__reviewY = null; document.addEventListener("keydown", (e) => {
        window.__reviewY = e.key;
      }, { once: true }); true`);
      key("y");
      await until("y to reach the review with a rejected file", `window.__reviewY === "y"`);
      // A renderer IPC round trip follows the key handler's request, if it made one.
      await js(`window.coop.request(${JSON.stringify({ method: "GET", path: `/v1/sessions/${opts.sessionId()}/snapshot` })})`);
      check(opts.approvalPosts() === postsBefore, "y posted a decision with a file toggled");
      check((await read(measure.path)).equals(Buffer.from(measure.before)) && (await read(sql.path)).equals(Buffer.from(sql.before)) &&
        await absent(note.path), "y changed files with a file toggled");
      const comment = `${card} [data-review-comment]`;
      await clickStable(comment);
      await until("the comment field to take focus", `document.activeElement === ${query(comment)}`);
      key("n");
      await until("n to type in the comment", `${query(comment)}?.value === "n"`);
      await wc.insertText("eed the SQL kept as-is");
      await until("the review comment typed", `${query(comment)}?.value === "need the SQL kept as-is"`);
      const primary = `${card} [data-action=review-approve]`;
      check((await text(primary)).trim() === "Approve 2 of 3", "the partial approval count is wrong");
      await clickStable(primary);
      await until("the revised result", query(outcome("revised")));
      check((await text(outcome("revised"))).includes("2 of 3 files kept; coop was told what you changed"), "the revised outcome is missing the count or feedback");
      const revised = opts.reviewResult();
      check(revised?.rejectedHopIds?.join() === sqlHop.id && revised.comment?.text === "need the SQL kept as-is", "the daemon lost the hop rejection or comment");
      await armed("the replacement review", card);
      check(await count(`${card} [data-hop]`) === 2, "the rejection did not open a two-file card");
      check((await read(measure.path)).equals(Buffer.from(measure.before)) && await absent(note.path), "a partial approval wrote before reapproval");
      const stale = await decide(pending!.approvalId, { approved: true, changeSetHash: preview.hash });
      check(stale.status === 409, `the superseded card answered ${stale.status} instead of 409`);
      const replacement = (await snapshot()).pendingApprovals.find((approval) => approval.changeSet)!;
      const invalidBody = { approved: true, changeSetHash: replacement.changeSet!.hash, rejectedHopIds: ["unknown-hop"] };
      const deadline = Date.now() + 10_000;
      let invalid = await decide(replacement.approvalId, invalidBody);
      // The replacement can be shown while the model is still processing the earlier decision.
      while (invalid.status === 409 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        invalid = await decide(replacement.approvalId, invalidBody);
      }
      check(invalid.status === 400, `the invalid hop answered ${invalid.status} instead of 400`);
      await focusStream();
      key("y");
      await until("the applied result", query(outcome("applied")));
      await idle();
      check((await text(outcome("applied"))) === "applied 2 files", "the applied outcome is missing the file count");
      check((await read(measure.path)).equals(Buffer.from(measure.after)), "the approved CRLF measure bytes differ");
      check((await read(note.path)).equals(Buffer.from(note.after)), "the approved note bytes differ");
      check((await read(sql.path)).equals(Buffer.from(sql.before)), "the rejected SQL file was changed");

      step("change-set preflight failure: a stale base names the file and no proposed bytes are written");
      await fs.writeFile(path.join(opts.repoRoot, measure.path), measure.before);
      await fs.rm(path.join(opts.repoRoot, note.path));
      await start();
      const changed = measure.before.replace("Gross", "Subtotal");
      await fs.writeFile(path.join(opts.repoRoot, measure.path), changed);
      await clickStable(primary);
      await until("the preflight failure", query(outcome("preflight_failed")));
      const failed = await text(outcome("preflight_failed"));
      check(failed.includes("not applied:") && failed.includes("Sales.tmdl.txt") && failed.includes("restage") && failed.includes("nothing was written"), `preflight message: ${failed}`);
      check((await read(measure.path)).equals(Buffer.from(changed)) && (await read(sql.path)).equals(Buffer.from(sql.before)) &&
        await absent(note.path), "the stale review wrote a proposed file");
      await armed("the retained review", card);
      await focusStream();
      key("n");
      await until("the rejected result", query(outcome("rejected")));
      await idle();

      step("change-set incomplete frame: no Approve button or y action; Reject all still works");
      opts.incompleteReview(true);
      try {
        await start();
      } finally {
        opts.incompleteReview(false);
      }
      check((await text(card)).includes("The full change set is unavailable") && await count(primary) === 0, "an incomplete review offered Approve");
      await focusStream();
      await js(`window.__reviewY = null; document.addEventListener("keydown", (e) => {
        window.__reviewY = { key: e.key, prevented: e.defaultPrevented };
      }, { once: true }); true`);
      key("y");
      await until("y to reach the incomplete card", `window.__reviewY?.key === "y"`);
      check(await js<boolean>(`!window.__reviewY.prevented && Boolean(${query(card)})`), "y approved an incomplete review");
      const rejectedBefore = await count(outcome("rejected"));
      await clickStable(`${card} [data-action=review-reject]`);
      await until("the incomplete review rejected", `document.querySelectorAll(${JSON.stringify(outcome("rejected"))}).length > ${rejectedBefore}`);
      await idle();
    });

    step("change-set sticky bars, focus clearance and contrast: System, Light, Dark and Tokyo Night at 744, 1024 and 1440 px");
    opts.longReview(true);
    try {
      await start();
    } finally {
      opts.longReview(false);
    }
    check(await count(`${card} .review-line`) === 400, "the long review did not draw 400 lines");
    for (const theme of ["system", "light", "dark", "tokyo-night"]) {
      await bar.atWidth(1024, () => selectTheme(theme));
      for (const width of [744, 1024, 1440]) {
        await bar.atWidth(width, async () => {
          const problem = await js<string>(`(() => {
            const card = ${query(card)};
            const stream = document.getElementById("stream");
            const header = card.querySelector(".h");
            const actions = card.querySelector(".actions");
            const rows = card.querySelectorAll(".review-line");
            const rect = (el) => el.getBoundingClientRect();
            const viewport = rect(stream);
            const visible = (el) => rect(el).top >= viewport.top - 1 && rect(el).bottom <= viewport.bottom + 1;
            const clear = (el) => rect(el).top >= rect(header).bottom && rect(el).bottom <= rect(actions).top;

            stream.scrollTop += rect(card).top - viewport.top;
            if (!visible(header) || !visible(actions)) return "a bar is out of view at the top of the review";
            if (!visible(rows[0]) || !clear(rows[0])) return "the first diff line is covered";
            stream.scrollTop = stream.scrollHeight;
            if (!visible(header) || !visible(actions)) return "a bar is out of view at the bottom of the stream";
            if (!visible(rows[rows.length - 1]) || !clear(rows[rows.length - 1])) return "the last diff line is covered";
            // A small control that focus scrolls into view (scrollIntoView, block "nearest") lands clear of
            // both bars: the stream's scroll-padding is taller than each sticky bar, at every width.
            const toggles = card.querySelectorAll("[data-action=review-toggle]");
            const small = toggles[Math.floor(toggles.length / 2)];
            if (!small) return "the long review has no Reject this file button";
            stream.scrollTop += rect(small).bottom - viewport.top + 200; // 200 px above the view
            small.scrollIntoView({ block: "nearest" });
            if (!visible(header) || !visible(small) || !clear(small)) {
              return "a button scrolled into view from above is under the header (" + rect(small).top + " < " + rect(header).bottom + ")";
            }
            stream.scrollTop += rect(small).top - viewport.bottom - 200; // 200 px below the view
            small.scrollIntoView({ block: "nearest" });
            if (!visible(actions) || !visible(small) || !clear(small)) {
              return "a button scrolled into view from below is under the actions (" + rect(small).bottom + " > " + rect(actions).top + ")";
            }
            if ([header, actions].some((bar) => !getComputedStyle(bar).backgroundColor.startsWith("rgb("))) return "a sticky bar is not opaque";
            return (${reviewContrast})(card.querySelectorAll(".h *, .actions *"));
          })()`);
          check(!problem, `long change-set ${theme}, ${width} px: ${problem}`);
        });
      }
    }
    await bar.atWidth(1024, async () => {
      await selectTheme("light");
      const folded = `${card} [data-action=review-expand]`;
      await clickStable(folded);
      await until("the folded hop to open under the sticky bars", `${query(folded)}?.getAttribute("aria-expanded") === "true"`);
      // Reverse tab from the Hide diff button to its open diff.
      wc.sendInputEvent({ type: "keyDown", keyCode: "Tab", modifiers: ["shift"] });
      wc.sendInputEvent({ type: "keyUp", keyCode: "Tab", modifiers: ["shift"] });
      await until("keyboard focus to reach the open diff", `document.activeElement?.classList.contains("review-diff")`);
      check(await js<boolean>(`(() => {
        const focused = document.activeElement.getBoundingClientRect();
        const header = ${query(`${card} .h`)}.getBoundingClientRect();
        const actions = ${query(`${card} .actions`)}.getBoundingClientRect();
        return Math.min(focused.bottom, actions.top) > Math.max(focused.top, header.bottom);
      })()`), "keyboard focus hid the diff behind a sticky bar");
      await clickStable(`${card} [data-action=review-reject]`);
      await idle();
    });
  }

  async function attachAndSteer(): Promise<void> {
    const A = opts.attach;
    const answered = (words: string) => `[...document.querySelectorAll("[data-role=assistant][data-streaming='0']")].some((e) => e.textContent.includes(${JSON.stringify(words)}))`;
    const altEnter = () => {
      wc.sendInputEvent({ type: "keyDown", keyCode: "Enter", modifiers: ["alt"] });
      wc.sendInputEvent({ type: "keyUp", keyCode: "Enter", modifiers: ["alt"] });
    };
    const typeOnly = async (message: string) => {
      await js(`document.getElementById("composer").focus()`);
      await wc.insertText(message);
      await until("the typed text", `document.getElementById("composer").value === ${JSON.stringify(message)}`);
    };
    const chipsShown = `[...document.querySelectorAll("#chips [data-chip]")]`;

    step("Ctrl+U and + close the model menu before the file picker, without a card notice");
    const modelMenuClosed = `document.body.dataset.menu === "closed" && document.getElementById("model-menu").hidden`;
    const cardNotices = `[...document.querySelectorAll("[data-item=notice]")].filter((e) => e.textContent.startsWith("The model menu closed: a card is waiting")).length`;
    for (const [label, openPicker] of [["Ctrl+U", () => ctrl("U")], ["+", () => click("#attach")]] as const) {
      ctrl("M");
      await menuOpen();
      const before = await js<number>(cardNotices);
      A.holdPick(true);
      A.pickNext([]);
      try {
        await openPicker();
        await until(`the picker opened by ${label}`, `document.body.dataset.dialog === "1"`);
        check(await js<boolean>(modelMenuClosed), `${label} left the model menu open behind the picker`);
      } finally {
        A.holdPick(false);
      }
      await until("the picker closed", `document.body.dataset.dialog === "0"`);
      check(await js<boolean>(modelMenuClosed), `${label} left the model menu open after the picker`);
      check((await js<number>(cardNotices)) === before, `${label} showed a card notice`);
    }

    step("attach an image and a document with the + button: chips with a preview, and no path in the window");
    check((await text("#attach kbd")) === "^U", "the attach button shows ^U");
    check(/images are not scanned/.test(await text("#attach-hint")) && /split secrets/.test(await text("#attach-hint")), "the line on what is not checked is missing");
    A.pickNext([A.files.image, A.files.document]);
    await click("#attach");
    await until("two chips", `${chipsShown}.filter((c) => !c.dataset.refused).length === 2`);
    const names = await js<string>(`${chipsShown}.map((c) => c.querySelector(".nm").textContent + ":" + c.dataset.kind).join("|")`);
    check(names === "region-chart.png:image|region-notes.md:text", `chips: ${names}`);
    check(await js<boolean>(`(document.querySelector("#chips [data-kind=image] img.th")?.getAttribute("src") ?? "").startsWith("data:image/png;base64,")`), "the image chip has no preview");
    check(A.held() === 2, `the host holds ${A.held()} attachments, not 2`);
    const folder = path.dirname(A.files.image);
    check(!(await js<string>(`document.documentElement.outerHTML`)).includes(folder), "a file's folder is in the window");

    step("while the file picker is on top, nothing on the page acts: Send is disabled, a chip's ✕ does nothing");
    A.holdPick(true);
    A.pickNext([]);
    await click("#attach");
    await until("the picker on top", `document.body.dataset.dialog === "1"`);
    check(await js<boolean>(`document.getElementById("send").disabled`), "Send is enabled while the picker is on top");
    await js(`document.querySelector("#chips [data-chip] button[data-action=remove-chip]").click()`);
    A.holdPick(false);
    await until("the picker closed", `document.body.dataset.dialog === "0"`);
    check((await count("#chips [data-chip]")) === 2 && A.held() === 2, "a click under the picker removed a chip");
    check(!(await js<boolean>(`document.getElementById("send").disabled`)), "Send stays disabled after the picker closed");

    step("while the file picker is on top, Ctrl+M and a click on the model chip leave the model menu closed; once it closes, Ctrl+M opens it");
    A.holdPick(true);
    A.pickNext([]);
    await click("#attach");
    await until("the picker on top", `document.body.dataset.dialog === "1"`);
    await js(`window.__smokeCtrlM = 0; document.addEventListener("keydown", (e) => { if (e.ctrlKey && e.key.toLowerCase() === "m") window.__smokeCtrlM++; }, true); true`);
    await js(`document.getElementById("stream").focus()`);
    ctrl("M");
    await until("Ctrl+M to reach the page", `window.__smokeCtrlM === 1`);
    await js(`document.getElementById("model").click()`);
    // Two frames: what the key or the click did is drawn by then.
    await js(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))`);
    check((await js<string>("document.body.dataset.menu")) === "closed" && (await js<boolean>(`document.getElementById("model-menu").hidden`)), "the model menu opened under the file picker");
    A.holdPick(false);
    await until("the picker closed", `document.body.dataset.dialog === "0"`);
    check((await js<string>("document.body.dataset.menu")) === "closed", "the model menu opened when the file picker closed");
    ctrl("M");
    await menuOpen();
    key("Escape");
    await menuClosed();

    step("a secret file is refused before anything is sent: red chips with the daemon's reason (Ctrl+U)");
    A.pickNext([A.files.secretName, A.files.secretContent]);
    await js(`document.getElementById("composer").focus()`);
    wc.sendInputEvent({ type: "keyDown", keyCode: "U", modifiers: ["control"] });
    wc.sendInputEvent({ type: "keyUp", keyCode: "U", modifiers: ["control"] });
    await until("two refused chips", `document.querySelectorAll("#chips [data-refused]").length === 2`);
    const codes = await js<string>(`[...document.querySelectorAll("#chips [data-refused]")].map((c) => c.dataset.refused).join()`);
    check(codes === "attachment_secret_name,attachment_secret_content", `refused chips: ${codes}`);
    check((await text("#chips [data-refused=attachment_secret_content] [data-why]")).includes("Remove the secret"), "the refused chip does not say why");
    check(!(await page()).includes(fakeSecretValue()), "the secret is shown in the window");
    check(A.held() === 2, "the host holds a refused file");
    await capture("a3-attachments");

    step("a dropped item that is not a file on this computer is refused; Delete removes a focused chip");
    await js(`(() => {
      const dt = new DataTransfer();
      dt.items.add(new File(["x"], "made-up.txt", { type: "text/plain" }));
      document.getElementById("stream").dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
    })()`);
    await until("the refused drop", `document.querySelector("#chips [data-refused=attachment_not_local]")`);
    await js(`document.querySelector("#chips [data-refused=attachment_not_local]").focus()`);
    key("Delete");
    await until("the chip removed", `!document.querySelector("#chips [data-refused=attachment_not_local]")`);

    step("a file dropped as the OS drops it (Chromium's own drag) crosses as bytes Chromium read: an accepted chip, no path");
    const at = await js<{ x: number; y: number }>(`(() => { const r = document.getElementById("stream").getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
    wc.debugger.attach("1.3");
    try {
      const data = { items: [], files: [A.files.document], dragOperationsMask: 1 };
      for (const type of ["dragEnter", "dragOver", "drop"]) await wc.debugger.sendCommand("Input.dispatchDragEvent", { type, x: at.x, y: at.y, data });
    } finally {
      wc.debugger.detach();
    }
    await until("the dropped chip", `${chipsShown}.filter((c) => !c.dataset.refused).length === 3`);
    check(A.held() === 3, `the host holds ${A.held()} attachments after the drop, not 3`);
    check(!(await js<string>(`document.documentElement.outerHTML`)).includes(path.dirname(A.files.document)), "a dropped file's folder is in the window");
    await js(`${chipsShown}.filter((c) => !c.dataset.refused).at(-1).focus()`);
    key("Delete");
    await until("the dropped chip removed", `${chipsShown}.filter((c) => !c.dataset.refused).length === 2`);
    // The window tells the host to forget it (attach:release): wait on the host, with a bound.
    for (let i = 0; i < 200 && A.held() !== 2; i++) await new Promise((r) => setTimeout(r, 25));
    check(A.held() === 2, `the host still holds the removed drop (${A.held()})`);

    step("a pasted screenshot is read only right after a real paste key: the page's own call reads nothing, Ctrl+V (macOS: Edit > Paste, where Cmd+V goes) attaches it");
    await A.imageOnClipboard();
    const shots = `${chipsShown}.filter((c) => c.querySelector(".nm").textContent.startsWith("screenshot-"))`;
    const direct = await js<number>(`window.coop.attachClipboard([]).then((chips) => chips.length)`);
    check(direct === 0 && A.held() === 2, `the host read the clipboard for a call with no paste key (${direct} chips, ${A.held()} held)`);
    win.focus();
    await js(`document.getElementById("composer").focus()`);
    const pastedChip = `${shots}.length === 1 && !${shots}[0].dataset.refused`;
    if (process.platform === "darwin") {
      // On macOS AppKit hands Cmd+V to the Edit > Paste menu item; a key from sendInputEvent goes
      // straight to the page and skips that menu, and Chromium's page does not paste on Cmd+V by itself.
      // So the self-test clicks that item, as Cmd+V and Edit > Paste do: the path a person's paste takes.
      const before = A.pasteTally();
      const item = A.appMenu()?.getMenuItemById(PASTE_MENU_ID);
      if (!item) throw new Error(`macOS: the application menu has no Edit > Paste item (id ${PASTE_MENU_ID})`);
      item.click();
      const clicked = A.pasteTally();
      check(
        clicked.armed === before.armed + 1,
        `macOS: the Edit > Paste item did not arm the paste gate (armed ${clicked.armed - before.armed} times; window focused: ${win.isFocused()}, minimized: ${win.isMinimized()})`,
      );
      try {
        await until("the pasted screenshot's chip", pastedChip);
      } catch (error) {
        const after = A.pasteTally();
        const asked = after.asked - before.asked;
        const granted = after.granted - before.granted;
        const side =
          asked === 0
            ? "the paste did not reach the page (no paste event in the composer asked the host)"
            : granted === 0
              ? "the page asked but the gate refused (window focus lost, or more than 2 s)"
              : "the gate allowed the read, but no chip came of it";
        // The diagnosis first, on the FAILED line itself: the wait's own message ends in the stream's text.
        throw new Error(
          `macOS paste: ${side} (the Edit > Paste item armed the gate; then the page asked ${asked} time(s), granted ${granted}; window focused: ${win.isFocused()}) | ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } else {
      wc.sendInputEvent({ type: "keyDown", keyCode: "V", modifiers: ["control"] });
      wc.sendInputEvent({ type: "keyUp", keyCode: "V", modifiers: ["control"] });
      await until("the pasted screenshot's chip", pastedChip);
    }
    check(A.held() === 3, `the host holds ${A.held()} after the paste, not 3`);
    check((await js<number>(`window.coop.attachClipboard([]).then((chips) => chips.length)`)) === 0, "one paste key allowed a second read");
    await js(`${shots}[0].focus()`);
    key("Delete");
    await until("the pasted chip removed", `${shots}.length === 0`);
    for (let i = 0; i < 200 && A.held() !== 2; i++) await new Promise((r) => setTimeout(r, 25));
    check(A.held() === 2, `the host still holds the removed paste (${A.held()})`);

    step("a file in a place the app keeps to itself (its profile) is refused with one plain reason");
    for (const file of A.denied) {
      A.pickNext([file]);
      await click("#attach");
      await until("the refused pick", `document.querySelector("#chips [data-refused=attachment_unavailable]")`);
      check((await text("#chips [data-refused=attachment_unavailable] [data-why]")).includes("This file cannot be attached."), "the refusal says more than one plain line");
      check(A.held() === 2, "the host holds a file from the app's own profile");
      await js(`document.querySelector("#chips [data-refused=attachment_unavailable]").focus()`);
      key("Delete");
      await until("the refused chip removed", `!document.querySelector("#chips [data-refused=attachment_unavailable]")`);
    }

    step("send: the message carries its two attachments; the refused files never leave");
    await typeAndSend("what is in these?");
    await until("the answer to the attachments", answered("Attachments seen: 1 image, 1 document"));
    await idle();
    check((await count("#chips [data-chip]")) === 0, "chips stay in the composer after sending");
    check(
      (await js<string>(`[...[...document.querySelectorAll("[data-role=user]")].at(-1).querySelectorAll("[data-sent-chip]")].map((c) => c.dataset.sentChip).join()`)) === "image,text",
      "the sent message does not show its two chips",
    );
    check(!(await page()).includes(fakeSecretValue()), "the secret reached the window");
    check(A.held() === 0, `the host still holds ${A.held()} sent attachments`);

    step("steer while the fake model runs (Alt+Enter, with an image): accepted, then placed and answered in the same turn");
    await typeAndSend(DEMO_STEER_PROMPT);
    await until("Steer offered while the turn runs", `document.body.dataset.busy === "1" && !document.getElementById("steer").hidden`);
    const steerKey = await text("#steer kbd");
    check(steerKey === (process.platform === "darwin" ? "⌥↵" : "Alt+↵"), `the Steer button shows ${steerKey}`);
    check((await text("#send")).startsWith("Queue"), "Enter does not read Queue while a turn runs");
    A.pickNext([A.files.image]);
    await click("#attach");
    await until("the image chip", `${chipsShown}.length === 1`);
    await typeOnly("steer: skip the retired view");
    altEnter();
    await until("the steer taken from the box", `document.getElementById("composer").value === ""`);
    await until("the steer accepted", `document.querySelector("#steers [data-steer-status=accepted]")`);
    check((await count("[data-queued]")) === 0, "the steer was queued instead");
    check((await count("#steers [data-item], #steers [data-action=approve], #steers [data-action=deny]")) === 0, "a steer row looks like a card");
    await capture("a3-steer-accepted");
    A.releaseModel();
    await until("the steer placed in the transcript", `document.querySelector("[data-role=user][data-steer=placed]")`);
    await until("the steer's answer, with its image", answered("You said: steer: skip the retired view\nAttachments seen: 1 image, 0 documents"));
    await idle();
    check((await count("#steers [data-steer]")) === 0, "a placed steer stays in the strip after the turn");

    step("a steer the daemon refuses (the turn already ended) offers Send as a new message and Queue it, and sends nothing by itself");
    await typeAndSend(DEMO_STEER_PROMPT);
    await until("Steer offered", `document.body.dataset.busy === "1" && !document.getElementById("steer").hidden`);
    // The window has not heard the turn end yet: its frames wait while the daemon finishes the turn.
    A.holdFrames(true);
    A.releaseModel();
    const deadline = Date.now() + 30_000;
    while (await A.daemonBusy()) {
      check(Date.now() < deadline, "the daemon's turn did not end");
      await new Promise((r) => setTimeout(r, 50));
    }
    await typeOnly("too late for this turn");
    altEnter();
    await until("the refused steer", `document.querySelector("#steers [data-steer-status=refused][data-can-resend='1']")`);
    A.holdFrames(false);
    await idle();
    const refusedRow = "#steers [data-steer-status=refused]";
    check((await actions(refusedRow)) === "steer-send:↵,steer-queue:q,steer-dismiss:del", `refused steer buttons: ${await actions(refusedRow)}`);
    check(/No turn is running|turn ended/.test(await text(`${refusedRow} [data-steer-words]`)), `the refusal's line: ${await text(`${refusedRow} [data-steer-words]`)}`);
    await capture("a3-steer-refused");
    const sentAgain = `[...document.querySelectorAll("[data-role=user]")].some((e) => e.textContent.includes("too late for this turn"))`;
    check(!(await js<boolean>(sentAgain)) && (await count("[data-queued]")) === 0, "the refused steer was sent again by itself");
    await click(`${refusedRow} [data-action=steer-send]`);
    await until("sent as a new message", sentAgain);
    await until("its answer", answered("You said: too late for this turn"));
    await idle();
    check((await count("#steers [data-steer]")) === 0, "the refused steer's row stays after it was sent");
  }
}
