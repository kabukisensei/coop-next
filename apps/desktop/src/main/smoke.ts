import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { BrowserWindow } from "electron";
import { DEMO_COMMAND, DEMO_LONG_COMMAND, DEMO_LONG_PROMPT, DEMO_PROD_COMMAND, DEMO_PROMPT } from "./fake-model.ts";

/** A throwaway client: a repository with a nonprod-only pack, and its own client and machine dirs. */
export async function makeSmokeFixture(): Promise<{ repoRoot: string; clientBaseDir: string; machineDir: string; cleanup(): Promise<void> }> {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "coop-desktop-smoke-"));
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
    repoRoot,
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
 * Drives the real window as a person would (typing, Enter, a mouse click on the Approve button, card
 * keys) through one echo turn with hostile text, one demo turn with an ordinary approval and a
 * production card, a queued message, and a stopped turn; asserts the DOM after each step.
 */
export async function runSmoke(win: BrowserWindow, opts: { screenshot?: string }): Promise<void> {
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
  /** Waits until the keys may act on the active card of `selector` (it has been on screen a full frame). */
  const armed = (what: string, selector: string) =>
    until(`${what} to take keys`, `document.body.dataset.keysFor !== "" && document.body.dataset.keysFor === document.querySelector(${JSON.stringify(selector)})?.dataset.id`);
  const idle = () => until("the turn to end", `document.body.dataset.busy === "0" && !document.querySelector("[data-streaming='1']")`);

  win.focus();
  step("window security");
  // The options themselves are asserted by the unit test on the real BrowserWindow options; here the
  // page shows their effect: no Node, and a bridge that exists only because contextIsolation is on.
  check(await js<boolean>(`typeof require === "undefined" && typeof process === "undefined"`), "the page can reach Node");
  const csp = await js<string>(`document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content ?? ""`);
  check(csp.includes("default-src 'none'") && csp.includes("connect-src 'none'"), "the CSP is missing or weak");
  check(await js<boolean>(`window.open("https://example.invalid/") === null`), "window.open was allowed");
  check((await js<string>("Object.keys(window.coop).sort().join()")) === "copy,onEvent,openClient,request,start", "the bridge exposes more than its five calls");
  const refused = await js<{ status: number }>(`window.coop.request({ method: "GET", path: "/v1/health" })`);
  check(refused.status === 0, "the window reached a daemon route outside its allowlist");

  step("session opens");
  await until("the first snapshot", `document.body.dataset.ready === "1"`);
  check((await text("[data-client]")) === "acme-dw", "client chip");
  check((await text("[data-env]")) === "DEV", "environment pill");
  check((await count(".tab.off[title='soon']")) === 3, "the three later tabs are disabled with a 'soon' tooltip");

  step("hostile text stays text");
  const title = await js<string>("document.title");
  const hostile = `<img src=x onerror="document.title='owned'"><script>document.title='owned'</script> [x](javascript:alert(1)) ${"A".repeat(5_000)}`;
  await typeAndSend(hostile);
  await until("the echo", `[...document.querySelectorAll("[data-role=assistant]")].some((e) => e.textContent.includes("You said:"))`);
  await idle();
  check((await count("#stream img, #stream script, #stream a, #stream iframe")) === 0, "hostile text became elements");
  check((await js<string>("document.title")) === title, "hostile text ran");
  check((await text("[data-role=user]")) === hostile, "the user message is not shown verbatim");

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

  if (rendererErrors.length > 0) throw new Error(`renderer errors: ${rendererErrors.join("; ")}`);
}
