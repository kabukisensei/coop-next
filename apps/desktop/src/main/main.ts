import type { ChangeSetDecisionResult } from "@coop/daemon";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, clipboard, ClipboardItem, dialog, ipcMain, Menu, nativeImage, nativeTheme, safeStorage, shell, type IpcMainInvokeEvent } from "electron";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { CHANNELS, type AttachmentView, type AuthUpdate, type HostEvent, type HostStatus } from "../shared/bridge.ts";
import { defaultClientBaseDir, defaultMachineDir } from "@coop/config";
import { AttachmentStore, clipboardJpeg, createFilePicker, makeThumbnail, sendWithAttachments } from "./attach.ts";
import { AuthController, codexLogin, fakeLogin } from "./auth.ts";
import { makeDemoRepo } from "./change-set-demo.ts";
import { authIpcHandlers } from "./auth-ipc.ts";
import { memoryCredentialStore, SafeStorageCredentialStore } from "./credential-store.ts";
import { fakeFlagsRefusal, parseArgs, themeFlagRefusal } from "./flags.ts";
import { openHost, type HostOptions, type OpenHost } from "./host.ts";
import { IpcRefusal, validateDaemonRequest } from "./ipc.ts";
import { Latch } from "./latch.ts";
import { oneAtATime } from "./one-at-a-time.ts";
import { packagedBuild } from "./packaged.ts";
import { menuPaste, PasteGate } from "./paste-gate.ts";
import { MAX_RECENT, RecentClients } from "./recent.ts";
import { revealArtifact } from "./reveal.ts";
import { closeSession } from "./shutdown.ts";
import { claimSingleInstance } from "./single-instance.ts";
import { longSmokeReview, makeSmokeFixture, runSmoke, smokePng, smokeSecureStorage } from "./smoke.ts";
import { loadTheme, nativeThemeSource, saveTheme, windowBackground, WINDOW_SETTINGS_FILE } from "./window-settings.ts";
import { appMenuTemplate, createMainWindow, fromOurPage, hardenEveryWebContents } from "./window.ts";

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const preload = path.join(appDir, "dist", "preload", "preload.cjs");
const indexFile = path.join(appDir, "static", "index.html");
// Read once, from this process's own command line. Nothing else (the window, a pack, a URL, a second
// launch) can set or change them.
const args = parseArgs(process.argv.slice(1));
const tempDemo = args.fakeModel && !args.client && !args.smoke;
const fakeAuth = args.fakeAuth || args.smoke || tempDemo;
// Packaged: Electron's flag OR the build stamp the package script wrote (packaged.ts). Asked once;
// every packaged-only rule below (the fakes' refusal, its dialog, DevTools) uses this answer.
const packaged = packagedBuild(app);

const refusal = fakeFlagsRefusal(args, { isPackaged: packaged, env: process.env });
const stopReason = refusal ?? themeFlagRefusal(args, packaged);
if (stopReason) {
  console.error(`coop-desktop: ${stopReason}`);
  if (packaged && !args.smoke) dialog.showErrorBox("coop·next", stopReason);
  app.exit(2);
} else {
  start();
}

function start(): void {
  // Demo and smoke use temporary profiles, separate from the ordinary app.
  let smokeProfile: string | undefined;
  if (args.smoke && !process.argv.some((a) => a.startsWith("--user-data-dir"))) {
    smokeProfile = fs.mkdtempSync(path.join(os.tmpdir(), "coop-desktop-smoke-profile-"));
    app.setPath("userData", smokeProfile);
  }

  const demoTmp = tempDemo ? fs.mkdtempSync(path.join(os.tmpdir(), "coop-desktop-review-")) : undefined;
  if (demoTmp) {
    const profile = path.join(demoTmp, "profile");
    fs.mkdirSync(profile);
    app.setPath("userData", profile);
    app.setPath("crashDumps", profile);
  }

  let win: BrowserWindow | undefined;
  if (!claimSingleInstance(app, () => focusWindow())) return;
  if (demoTmp) app.on("quit", () => {
    try {
      fs.rmSync(demoTmp, { recursive: true, force: true, maxRetries: 4, retryDelay: 75 });
    } catch {
      // Chromium may still hold profile files on Windows; the demo stays under the temp directory.
    }
  });

  function focusWindow(): void {
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }

  let host: OpenHost | undefined;
  let openedRepoRoot: string | undefined;
  let attachments: AttachmentStore | undefined;
  let opening = false;
  let status: HostStatus = { state: "none" };
  let stopStream: (() => void) | undefined;
  const failures: string[] = [];

  // The self-test fails on any unhandled rejection in the host (outside it, Electron reports them as usual).
  if (args.smoke) {
    process.on("unhandledRejection", (reason) => {
      failures.push(`unhandled rejection: ${reason instanceof Error ? reason.message : String(reason)}`);
    });
  }

  function send(channel: string, payload: HostEvent | AuthUpdate): void {
    if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
  }

  /** Whether a frame URL is our index.html, compared as a path (Windows spells drive and case freely). */
  function isOurPage(url: string | undefined): boolean {
    if (!url?.startsWith("file:")) return false;
    try {
      const file = fileURLToPath(url);
      return process.platform === "win32" ? file.toLowerCase() === indexFile.toLowerCase() : file === indexFile;
    } catch {
      return false;
    }
  }

  function handle(channel: string, fn: (...args: unknown[]) => unknown): void {
    ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...args) => {
      // Only this window's own page, in its main frame, may call the host (window.ts).
      if (!fromOurPage(win, event, isOurPage)) throw new Error("Refused: not the coop window.");
      return fn(...args);
    });
  }

  async function main(): Promise<void> {
    await app.whenReady();
    const userData = app.getPath("userData");
    const themeFile = path.join(userData, WINDOW_SETTINGS_FILE);
    // Publish each choice only once it is saved, in the order the requests arrived.
    let theme = args.theme === undefined ? loadTheme(themeFile) : await saveTheme(themeFile, args.theme);
    let themeSaves = Promise.resolve();
    nativeTheme.themeSource = nativeThemeSource(theme);
    const background = () => windowBackground(theme, nativeTheme.shouldUseDarkColors);
    const refreshBackground = () => {
      if (win && !win.isDestroyed()) win.setBackgroundColor(background());
    };
    nativeTheme.on("updated", refreshBackground);
    // Preload needs the current in-memory choice before the document paints, including after reload.
    ipcMain.on(CHANNELS.themeBoot, (event) => {
      event.returnValue = fromOurPage(win, event, isOurPage) ? { theme, measurePaint: args.smoke } : null;
    });
    handle(CHANNELS.themeGet, () => theme);
    handle(CHANNELS.themeSet, (...values) => {
      if (values.length !== 1) throw new Error("Invalid window theme.");
      const saved = themeSaves.then(async () => {
        theme = await saveTheme(themeFile, values[0]);
        nativeTheme.themeSource = nativeThemeSource(theme);
        refreshBackground();
        return theme;
      });
      themeSaves = saved.then(() => undefined, () => undefined);
      return saved;
    });

    // Sign-in: one encrypted file under userData (fake credentials stay in memory).
    const credentials = fakeAuth ? memoryCredentialStore() : new SafeStorageCredentialStore({ file: path.join(userData, "sign-in.bin"), safeStorage });
    let releaseSignIn: (() => void) | undefined;
    const auth = new AuthController({
      store: credentials,
      login: fakeAuth
        ? fakeLogin(args.smoke ? { release: () => new Promise<void>((r) => (releaseSignIn = r)) } : { delayMs: 1500 })
        : codexLogin({ loadOAuth: () => openaiCodexProvider().auth.oauth! }),
      // The fake flow's URL is validated like a real one, then not opened.
      openExternal: fakeAuth ? async () => undefined : (url) => shell.openExternal(url),
      // Every change is pushed, with its revision.
      onChange: (state, revision) => send(CHANNELS.authState, { revision, auth: state }),
    });
    await auth.init();

    const recent = new RecentClients(path.join(userData, "recent-clients.json"));
    await recent.load();
    // The steer demo's first answer waits: in the self-test until the test lets it go; otherwise a few
    // seconds, so a person trying --fake-model can steer it.
    const modelHold = new Latch();
    const fakeHold = args.smoke ? () => modelHold.wait() : () => new Promise<void>((resolve) => setTimeout(resolve, 4_000));
    const hostOptions: Omit<HostOptions, "repoRoot"> = {
      fakeModel: args.fakeModel || args.smoke, fakeHold,
      ...(!tempDemo || args.fakeAuth ? { credentials } : {}),
    };
    let temporaryScope: Pick<HostOptions, "clientBaseDir" | "machineDir"> = {};
    let reviewDemoRepo: string | undefined;
    // Places the app keeps to itself: no file in them is attached (its profile, where Chromium and the
    // sign-in live; the client store, other clients included; the machine folder).
    const appDirs: string[] = [userData];
    for (const name of ["sessionData", "logs", "crashDumps"] as const) {
      try {
        appDirs.push(app.getPath(name));
      } catch {
        // not known on this platform
      }
    }
    // Attachments the window has not sent yet: bytes stay here, the window holds ids (attach.ts).
    const store = new AttachmentStore({
      thumbnail: (bytes) => makeThumbnail((b) => nativeImage.createFromBuffer(b), bytes),
      deniedDirs: () => [...appDirs, temporaryScope.clientBaseDir ?? defaultClientBaseDir(), temporaryScope.machineDir ?? defaultMachineDir()],
    });
    attachments = store;
    // A pasted screenshot is read from the clipboard only right after a real paste key (paste-gate.ts).
    const pasteGate = new PasteGate({ platform: process.platform });
    // The self-test's stand-in for the file picker: the paths the next pick answers (never a native dialog).
    const smokePicks: string[][] = [];
    // The self-test can keep that stand-in "open" (a picker on top of the window) until it lets it go.
    const pickHold = new Latch();
    let holdPicks = false;
    // The self-test can hold the stream's frames back (a window that has not heard the turn end yet).
    let heldEvents: HostEvent[] | undefined;
    let incompleteReview = false;
    let longReview = false;
    let reviewResult: ChangeSetDecisionResult | undefined;
    let approvalPosts = 0;
    const forward = (event: HostEvent) => {
      if (args.smoke && event.kind === "frame" && event.frame.type === "delta") {
        const { op } = event.frame;
        if (op.kind === "approval_resolved" && op.changeSetResult) reviewResult = op.changeSetResult;
        if ((incompleteReview || longReview) && op.kind === "approval_requested" && op.approval.changeSet) {
          const set = op.approval.changeSet;
          const approval = { ...op.approval, changeSet: longReview ? longSmokeReview(set) : { ...set, complete: false } };
          event = { ...event, frame: { ...event.frame, op: { ...op, approval } } };
        }
      }
      return heldEvents ? heldEvents.push(event) : send(CHANNELS.event, event);
    };

    const withRecent = (s: HostStatus): HostStatus => (s.state === "open" ? s : { ...s, recent: recent.labels() });

    async function openClient(repoRoot: string): Promise<void> {
      if (host || opening) return;
      opening = true;
      try {
        const result = await openHost({
          ...hostOptions, ...temporaryScope, repoRoot,
          ...(repoRoot === reviewDemoRepo ? { changeSetDemo: true } : {}),
        });
        if (result.kind === "open" && host) {
          await result.host.close(); // one client per run: never replace (and orphan) the open one
          return;
        }
        if (result.kind === "open") {
          host = result.host;
          openedRepoRoot = result.repoRoot;
          status = host.status;
          await recent.add(repoRoot);
        } else {
          status = result.status;
        }
      } finally {
        opening = false;
      }
    }

    handle(CHANNELS.start, () => {
      stopStream?.();
      // A window that starts over holds no draft: what it attached before is forgotten.
      store.clear();
      stopStream = host?.subscribe(
        (frame) => forward({ kind: "frame", frame }),
        (state) => forward({ kind: "connection", state }),
      );
      return withRecent(status);
    });
    /** The folder picker, then the open: one at a time, so a second Open while one runs is ignored. */
    const pickAndOpen = oneAtATime(
      async (): Promise<HostStatus> => {
        if (tempDemo || host || opening || !win) return withRecent(status); // one client per run
        const picked = await dialog.showOpenDialog(win, { title: "Open a client folder", properties: ["openDirectory"] });
        const dir = picked.filePaths[0];
        if (!picked.canceled && dir) await openClient(dir);
        return withRecent(status);
      },
      () => withRecent(status),
    );
    handle(CHANNELS.openClient, () => pickAndOpen());
    handle(CHANNELS.openRecent, async (index) => {
      if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= MAX_RECENT) throw new IpcRefusal("No such recent client.");
      const dir = recent.get(index);
      if (dir && !host && !tempDemo) await openClient(dir);
      return withRecent(status);
    });
    handle(CHANNELS.copy, (text) => {
      if (typeof text === "string" && text.length <= 64 * 1024) clipboard.writeText(text);
    });
    handle(CHANNELS.reveal, (raw) => revealArtifact(openedRepoRoot, raw, (file) => shell.showItemInFolder(file)));
    handle(CHANNELS.request, async (req) => {
      if (!host) return { status: 0, body: { error: "No session is open." } };
      const open = host;
      try {
        // Attachment ids become the held bytes here, on the way to this host's own daemon.
        const request = validateDaemonRequest(req, open.status.sessionId);
        if (args.smoke && request.method === "POST" && request.path.includes("/approvals/")) approvalPosts++;
        return await sendWithAttachments(request, store, (r) => open.request(r));
      } catch (error) {
        if (error instanceof IpcRefusal) return { status: 0, body: { error: error.message } };
        return { status: 0, body: { error: "The daemon could not be reached." } };
      }
    });
    for (const [channel, fn] of authIpcHandlers(auth)) handle(channel, fn);

    // Attachments: chosen and read here, never in the window. Only while a session is open.
    // oneAtATime spans only the dialog itself (createFilePicker), not addPaths.
    const pickFiles = createFilePicker<unknown, AttachmentView>(
      async () => {
        if (!host || !win) return undefined;
        if (args.smoke) {
          if (holdPicks) await pickHold.wait();
          return smokePicks.shift() ?? [];
        }
        const picked = await dialog.showOpenDialog(win, { title: "Attach files", properties: ["openFile", "multiSelections"] });
        return picked.canceled ? [] : picked.filePaths;
      },
      (paths, draft, gen) => (host ? store.addPaths(paths, draft, gen) : Promise.resolve([])),
      // The generation when the pick started, before the dialog: a window that started over meanwhile gets nothing.
      () => store.epoch,
    );
    // Two steps, so the window is under the dialog only while it is open: the dialog answers an id
    // (the paths stay here), then the window asks for those files to be read.
    handle(CHANNELS.attachPick, () => pickFiles.open());
    handle(CHANNELS.attachPicked, (id, draft) => pickFiles.take(id, draft));
    // A drop is name and bytes the preload read through Chromium; the host opens no path for it. Room is
    // reserved first (count and sizes), so nothing is read or sent that the host could not take.
    handle(CHANNELS.attachReserve, (count, bytes) => (host ? store.reserve(count, bytes) : { refused: "No session is open." }));
    handle(CHANNELS.attachDrop, (ticket, items, draft) => (host ? store.addReserved(ticket, items, draft) : []));
    handle(CHANNELS.attachPaste, async (draft) => {
      // Only right after a real paste key in this focused window, once per paste (paste-gate.ts).
      if (!host || !pasteGate.take(win)) return [];
      return store.addClipboard(() => clipboard.read(), (png) => clipboardJpeg((b) => nativeImage.createFromBuffer(b), png), draft);
    });
    handle(CHANNELS.attachRelease, (ids) => {
      store.release(ids);
    });

    let fixture: Awaited<ReturnType<typeof makeSmokeFixture>> | undefined;
    if (args.smoke) {
      fixture = await makeSmokeFixture();
      temporaryScope = { clientBaseDir: fixture.clientBaseDir, machineDir: fixture.machineDir };
      reviewDemoRepo = fixture.repoRoot;
      // First run, as a person would meet it: two remembered folders, nothing open.
      await recent.add(fixture.bareRoot);
      await recent.add(fixture.repoRoot);
    } else if (demoTmp) {
      temporaryScope = { clientBaseDir: path.join(demoTmp, "clients"), machineDir: path.join(demoTmp, "machine") };
      reviewDemoRepo = await makeDemoRepo(demoTmp);
      await openClient(reviewDemoRepo);
    } else if (args.client) {
      await openClient(args.client);
    }
    // No default menu (Reload, Toggle Developer Tools, Learn More): on macOS only the app and Edit menus
    // (with a custom Paste item so Cmd+V and Edit > Paste both arm PasteGate before webContents.paste();
    // in any other focused window, such as the file picker's sheet, it is AppKit's ordinary paste).
    const menu = appMenuTemplate(process.platform, () => menuPaste(pasteGate, win, () => Menu.sendActionToFirstResponder("paste:")));
    Menu.setApplicationMenu(menu ? Menu.buildFromTemplate(menu) : null);
    win = createMainWindow({ BrowserWindow }, preload, true, !packaged, background(), args.smoke);
    if (args.smoke && args.theme !== undefined) {
      const expected = background();
      const actual = win.getBackgroundColor().toLowerCase();
      if (actual !== expected) throw new Error(`Smoke boot background for ${theme}: expected ${expected}, got ${actual}.`);
      console.log(`smoke: boot background ${theme}: ${actual}`);
    }
    pasteGate.watch(win);
    win.removeMenu();
    await win.loadFile(indexFile);
    if (!fixture) return;

    let code = 0;
    try {
      await smokeSecureStorage(path.join(fixture.tmp, "secure-storage-check.bin"), safeStorage);
      await runSmoke(win, {
        themeFile,
        initialTheme: theme,
        expectedBackground: background,
        ...(args.screenshot ? { screenshot: args.screenshot } : {}),
        ...(args.captures ? { captures: args.captures } : {}),
        releaseSignIn: () => releaseSignIn?.(),
        authUpdate: () => auth.update,
        packaged,
        daemon: (req) => (host ? host.request(req) : Promise.reject(new Error("no client is open"))),
        sessionId: () => host?.status.sessionId ?? "",
        userConfigFile: path.join(fixture.clientBaseDir, "acme-dw", "user-config.json"),
        repoRoot: fixture.repoRoot,
        incompleteReview: (on) => { incompleteReview = on; },
        longReview: (on) => { longReview = on; },
        reviewResult: () => reviewResult,
        approvalPosts: () => approvalPosts,
        attach: {
          files: fixture.attach,
          pickNext: (paths: string[]) => smokePicks.push(paths),
          releaseModel: () => modelHold.open(),
          holdFrames: (on: boolean) => {
            if (on) {
              heldEvents ??= [];
              return;
            }
            const held = heldEvents ?? [];
            heldEvents = undefined;
            for (const event of held) send(CHANNELS.event, event);
          },
          daemonBusy: async () => {
            const open = host;
            if (!open) return false;
            const res = await open.request({ method: "GET", path: `/v1/sessions/${open.status.sessionId}/snapshot` });
            return (res.body as { busy?: unknown } | null)?.busy === true;
          },
          held: () => store.count,
          denied: [path.join(userData, "recent-clients.json"), themeFile],
          holdPick: (on: boolean) => {
            holdPicks = on;
            if (!on) pickHold.open();
          },
          imageOnClipboard: () => clipboard.write([new ClipboardItem({ "image/png": new Blob([new Uint8Array(smokePng())], { type: "image/png" }) })]),
          appMenu: () => Menu.getApplicationMenu(),
          pasteTally: () => pasteGate.tally(),
        },
      });
    } catch (error) {
      code = 1;
      console.error(`smoke: FAILED: ${error instanceof Error ? error.message : String(error)}`);
    }
    const closing = host;
    const heldAtEnd = store.count;
    await shutdown();
    // What the window had attached and not sent is forgotten at shutdown (the self-test leaves one).
    if (heldAtEnd === 0) failures.push("the self-test left no attachment for shutdown to forget");
    if (store.count !== 0) failures.push(`the host still holds ${store.count} attachments after shutdown`);
    // The daemon must be gone: a request to it now fails to connect.
    if (closing && (await closing.request({ method: "GET", path: "/v1/health" }).then(() => true, () => false))) {
      failures.push("the daemon still answers after shutdown");
    }
    win.destroy();
    await fixture.cleanup();
    if (smokeProfile) {
      try {
        fs.rmSync(smokeProfile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      } catch {
        // Windows: Chromium may still hold a file in the profile for a moment; it is a temp directory.
      }
    }
    for (const failure of failures) console.error(`smoke: FAILED: ${failure}`);
    if (failures.length > 0) code = 1;
    if (code === 0) console.log("smoke: ok");
    app.exit(code);
  }

  async function shutdown(): Promise<void> {
    const parts = { stopStream, attachments, host };
    stopStream = undefined;
    host = undefined;
    openedRepoRoot = undefined;
    await closeSession(parts);
  }

  // Every web contents, this window's and any later one, gets the same denials from the moment it exists.
  hardenEveryWebContents(app);

  app.on("window-all-closed", () => {
    if (!args.smoke) void shutdown().finally(() => app.quit());
  });

  main().catch((error: unknown) => {
    console.error(`coop-desktop: ${error instanceof Error ? error.message : String(error)}`);
    app.exit(1);
  });
}
