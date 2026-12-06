import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import type { BrowserWindow } from "electron";
import type { AuthState, AuthUpdate, DaemonRequest, DaemonResponse } from "../shared/bridge.ts";
import { SafeStorageCredentialStore, type SafeStorageLike } from "./credential-store.ts";
import { DEMO_COMMAND, DEMO_LONG_COMMAND, DEMO_LONG_PROMPT, DEMO_PROD_COMMAND, DEMO_PROMPT } from "./fake-model.ts";

/**
 * Throwaway clients: a repository with a nonprod-only pack, one whose pack declares no environment
 * (refused), and their own client and machine dirs.
 */
export async function makeSmokeFixture(): Promise<{ tmp: string; repoRoot: string; bareRoot: string; clientBaseDir: string; machineDir: string; cleanup(): Promise<void> }> {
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
  return {
    tmp,
    repoRoot,
    bareRoot,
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
 * `safeStorage` is handed in by main.ts: this module imports no value from `electron`, so the unit
 * tests can import `makeSmokeFixture` under plain Node.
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

export interface SmokeOptions {
  screenshot?: string;
  /** A directory for captures of the first-run card and each sign-in state. */
  captures?: string;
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
  const bridge = "auth,cancelSignIn,copy,onAuth,onEvent,openClient,openRecent,request,signIn,signOut,start";
  check((await js<string>("Object.keys(window.coop).sort().join()")) === bridge, "the bridge exposes more than its eleven calls");
  const refused = await js<{ status: number }>(`window.coop.request({ method: "GET", path: "/v1/health" })`);
  check(refused.status === 0, "the window reached a daemon route outside its allowlist");

  const capture = async (name: string) => {
    if (!opts.captures) return;
    await js(`document.activeElement?.blur()`);
    await new Promise((r) => setTimeout(r, 150));
    await fs.mkdir(opts.captures, { recursive: true });
    await fs.writeFile(path.join(opts.captures, `${name}.png`), (await wc.capturePage()).toPNG());
    step(`captured ${name}`);
  };

  step("first run: the open-a-client card, with the remembered folders");
  await until("the first-run card", `document.querySelector("[data-item=no-client]")`);
  const recentLabels = () => js<string>(`[...document.querySelectorAll("[data-action=open-recent]")].map((b) => b.textContent).join("|")`);
  check((await recentLabels()) === "acme-repo 1|bare-repo 2", `recent buttons: ${await recentLabels()}`);
  check((await text("[data-action=open-client]")).includes("^O"), "the open button shows Ctrl+O");
  check(await js<boolean>(`document.getElementById("composer").disabled`), "the composer is usable with no client");
  // The window's own starting value is also signedOut: wait until it has drawn the host's revision.
  await authSettles("signed out at first", (a) => a.state === "signedOut");
  check((await js<string>("document.body.dataset.auth")) === "signedOut", "signed out at first");
  check((await text("#auth [data-action=sign-in] kbd")) === "^S", "the Sign in button shows its key");
  await capture("a2-first-run");
  const page = () => js<string>(`document.body.innerText`);
  check(!(await page()).includes(path.sep + "acme-repo") && !(await page()).includes(os.tmpdir()), "a folder path is shown in the window");

  step("a remembered pack with no nonprod environment is refused, with its reason");
  await js(`document.getElementById("stream").focus()`);
  key("2");
  await until("the refusal", `document.querySelector("[data-item=refusal]")`);
  check((await text("[data-item=refusal] .h")).includes("no nonprod environment"), "the refusal names its reason");
  check((await text("[data-item=refusal]")).includes("declares no nonprod environment"), "the refusal shows the gate's message");
  check((await text("[data-client]")) === "acme-bare", "the refused pack's client id");
  await capture("a2-refused-no-nonprod");

  step("open the nonprod client from the recent list, by mouse");
  await click("[data-action=open-recent][data-id='0']");

  step("session opens");
  await until("the first snapshot", `document.body.dataset.ready === "1"`);
  check((await text("[data-client]")) === "acme-dw", "client chip");
  check((await text("[data-env]")) === "DEV", "environment pill");
  // From the snapshot's model field: the fake model does not reason, so its level is off.
  check((await text("#model")) === "faux-1 · off", "the top bar shows the session's model and reasoning level");
  check((await count(".tab.off[title='soon']")) === 3, "the three later tabs are disabled with a 'soon' tooltip");

  step("signed out: the first turn ends with the sign-in line, and Sign in right there");
  await typeAndSend("hello before signing in");
  await until("the sign-in notice", `document.querySelector("[data-item=notice][data-sign-in='1'] [data-action=sign-in]")`);
  await idle();
  check((await text("[data-sign-in='1']")).includes("sign-in"), "the notice carries the daemon's sign-in line");
  check((await text("#status")).includes("signed out"), "the status bar says signed out");
  await capture("a2-signed-out");

  step("sign in: the fake flow shows a code; nothing opens a browser");
  await click("[data-item=notice][data-sign-in='1'] [data-action=sign-in]");
  const signing = await authSettles("signing in, with a code", (a) => a.state === "signingIn" && a.userCode !== undefined);
  const code = signing.auth.state === "signingIn" ? signing.auth.userCode : undefined;
  check(/^FAKE-[0-9A-F]{4}$/.test(code ?? ""), `the fake code: ${code}`);
  check(
    (await js<string>("document.body.dataset.auth")) === "signingIn" && (await text("[data-user-code]")) === code,
    `the window does not show signing in with the host's code: ${await windowAuth()}`,
  );
  check((await text("#auth [data-action=cancel-sign-in] kbd")) === "esc", "Cancel shows esc");
  await capture("a2-signing-in");
  opts.releaseSignIn();
  await authSettles("signed in", (a) => a.state === "signedIn");
  check((await js<string>("document.body.dataset.auth")) === "signedIn" && (await count("#auth [data-signed-in]")) === 1, `the window does not show signed in: ${await windowAuth()}`);
  check((await text("#status")).includes("signed in"), "the status bar says signed in");
  check(!/fake-refresh|eyJ|access/i.test(await page()), "something token-like is shown in the window");
  await until("the notice's signed-in line", `document.querySelector("[data-sign-in='1'] .na.g")`);
  await capture("a2-signed-in");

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
  await js(`document.activeElement?.blur(); document.getElementById("stream").focus()`);
  ctrl("M");
  await menuOpen();
  const rows = await js<string>(`[...document.querySelectorAll("#model-menu [data-model-row]")].map((r) => r.dataset.modelRow + "=" + r.querySelector("[data-clarity]").textContent + (r.textContent.includes(" default") ? " (default)" : "")).join("|")`);
  check(rows === "faux-1=128k-token context · no reasoning (default)|faux-2=200k-token context · reasoning off, minimal, low, medium, high", `menu rows: ${rows}`);
  check((await text("[data-menu-applies]")).includes("next message"), "the menu does not say the pick applies to the next message");
  check((await text("#model-menu .mrow.kf")).includes("faux-1"), "the keys do not start on the model in use");
  key("Escape");
  await menuClosed();
  check((await text("#model")) === "faux-1 · off" && (await js<string>(`document.body.dataset.busy`)) === "0", "Esc changed the model or the session");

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
  check((await text("[data-setting=default]")).includes("faux-2 · yours"), `the panel does not show the remembered default as yours: ${await text("[data-setting=default]")}`);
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
  await until("the edit box", `document.activeElement?.matches("[data-queue-edit] input")`);
  await js(`document.activeElement.select()`);
  await wc.insertText("after the demo, say hi");
  await until("the edited text", `document.activeElement?.value === "after the demo, say hi"`);
  key("Enter");
  await until("the edited row", `document.querySelector("[data-queued] .qt")?.textContent === "after the demo, say hi"`);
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

  step(await checkDevTools(wc, opts.packaged));

  if (rendererErrors.length > 0) throw new Error(`renderer errors: ${rendererErrors.join("; ")}`);
}
