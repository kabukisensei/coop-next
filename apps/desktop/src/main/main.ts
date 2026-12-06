import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, type IpcMainInvokeEvent } from "electron";
import { CHANNELS, type HostEvent, type HostStatus } from "../shared/bridge.ts";
import { openHost, type HostOptions, type OpenHost } from "./host.ts";
import { IpcRefusal, validateDaemonRequest } from "./ipc.ts";
import { oneAtATime } from "./one-at-a-time.ts";
import { makeSmokeFixture, runSmoke } from "./smoke.ts";
import { appMenuTemplate, createMainWindow, hardenEveryWebContents } from "./window.ts";

interface Args {
  client?: string | undefined;
  fakeModel: boolean;
  smoke: boolean;
  screenshot?: string | undefined;
}

/** Our flags, wherever they are among Electron's and Chromium's own. */
function parseArgs(argv: string[]): Args {
  const args: Args = { fakeModel: false, smoke: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const [flag, inline] = arg.split(/=(.*)/s, 2) as [string, string | undefined];
    const value = () => inline ?? argv[++i];
    if (flag === "--client") args.client = value();
    else if (flag === "--screenshot") args.screenshot = value();
    else if (arg === "--fake-model") args.fakeModel = true;
    else if (arg === "--smoke") args.smoke = true;
  }
  return args;
}

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const preload = path.join(appDir, "dist", "preload", "preload.cjs");
const indexFile = path.join(appDir, "static", "index.html");
const args = parseArgs(process.argv.slice(1));

let win: BrowserWindow | undefined;
let host: OpenHost | undefined;
let status: HostStatus = { state: "none" };
let stopStream: (() => void) | undefined;
let hostOptions: Omit<HostOptions, "repoRoot"> = { fakeModel: args.fakeModel || args.smoke };
const failures: string[] = [];

// The self-test fails on any unhandled rejection in the host (outside it, Electron reports them as usual).
if (args.smoke) {
  process.on("unhandledRejection", (reason) => {
    failures.push(`unhandled rejection: ${reason instanceof Error ? reason.message : String(reason)}`);
  });
}

async function openClient(repoRoot: string): Promise<void> {
  const result = await openHost({ ...hostOptions, repoRoot });
  if (result.kind === "open" && host) {
    await result.host.close(); // one client per run: never replace (and orphan) the open one
    return;
  }
  if (result.kind === "open") {
    host = result.host;
    status = host.status;
  } else {
    status = result.status;
  }
}

/** The folder picker, then the open: one at a time, so a second Open while one runs is ignored. */
const pickAndOpen = oneAtATime(
  async (): Promise<HostStatus> => {
    if (host || !win) return status; // one client per run in A1
    const picked = await dialog.showOpenDialog(win, { title: "Open a client folder", properties: ["openDirectory"] });
    const dir = picked.filePaths[0];
    if (!picked.canceled && dir) await openClient(dir);
    return status;
  },
  () => status,
);

function send(event: HostEvent): void {
  if (win && !win.isDestroyed()) win.webContents.send(CHANNELS.event, event);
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

/** Only this window's own page, in its main frame, may call the host. */
function fromOurPage(event: IpcMainInvokeEvent): boolean {
  return win !== undefined && event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame && isOurPage(event.senderFrame?.url);
}

function handle(channel: string, fn: (...args: unknown[]) => unknown): void {
  ipcMain.handle(channel, (event, ...args) => {
    if (!fromOurPage(event)) throw new Error("Refused: not the coop window.");
    return fn(...args);
  });
}

function registerIpc(): void {
  handle(CHANNELS.start, () => {
    stopStream?.();
    stopStream = host?.subscribe(
      (frame) => send({ kind: "frame", frame }),
      (state) => send({ kind: "connection", state }),
    );
    return status;
  });
  handle(CHANNELS.openClient, () => pickAndOpen());
  handle(CHANNELS.copy, (text) => {
    if (typeof text === "string" && text.length <= 64 * 1024) clipboard.writeText(text);
  });
  handle(CHANNELS.request, async (req) => {
    if (!host) return { status: 0, body: { error: "No session is open." } };
    try {
      return await host.request(validateDaemonRequest(req, host.status.sessionId));
    } catch (error) {
      if (error instanceof IpcRefusal) return { status: 0, body: { error: error.message } };
      return { status: 0, body: { error: "The daemon could not be reached." } };
    }
  });
}

async function shutdown(): Promise<void> {
  stopStream?.();
  stopStream = undefined;
  const h = host;
  host = undefined;
  await h?.close();
}

async function main(): Promise<void> {
  await app.whenReady();
  registerIpc();
  let fixture: Awaited<ReturnType<typeof makeSmokeFixture>> | undefined;
  if (args.smoke) {
    fixture = await makeSmokeFixture();
    hostOptions = { ...hostOptions, clientBaseDir: fixture.clientBaseDir, machineDir: fixture.machineDir };
    await openClient(fixture.repoRoot);
  } else if (args.client) {
    await openClient(args.client);
  }
  // No default menu (Reload, Toggle Developer Tools, Learn More): on macOS only the app and Edit menus.
  const menu = appMenuTemplate(process.platform);
  Menu.setApplicationMenu(menu ? Menu.buildFromTemplate(menu) : null);
  win = createMainWindow({ BrowserWindow }, preload, true, !app.isPackaged);
  win.removeMenu();
  if (!args.smoke && !args.client) await pickAndOpen();
  await win.loadFile(indexFile);
  if (!fixture) return;

  let code = 0;
  try {
    await runSmoke(win, { ...(args.screenshot ? { screenshot: args.screenshot } : {}) });
  } catch (error) {
    code = 1;
    console.error(`smoke: FAILED: ${error instanceof Error ? error.message : String(error)}`);
  }
  const closing = host;
  await shutdown();
  // The daemon must be gone: a request to it now fails to connect.
  if (closing && (await closing.request({ method: "GET", path: "/v1/health" }).then(() => true, () => false))) {
    failures.push("the daemon still answers after shutdown");
  }
  win.destroy();
  await fixture.cleanup();
  for (const failure of failures) console.error(`smoke: FAILED: ${failure}`);
  if (failures.length > 0) code = 1;
  if (code === 0) console.log("smoke: ok");
  app.exit(code);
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
