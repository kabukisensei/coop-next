import test from "node:test";
import assert from "node:assert/strict";

import { clipboardImage } from "../apps/desktop/src/main/attach.ts";
import { PasteGate, type PasteInput } from "../apps/desktop/src/main/paste-gate.ts";
import { pastedImageOnly } from "../apps/desktop/src/renderer/composer.ts";

// A3 fix round 1 (Neon Major 2): the host reads the clipboard for a pasted screenshot only right after
// a real paste in its own focused window, once per paste.

/** A stand-in for the BrowserWindow: focus, minimized, and its web contents' before-input-event. */
function fakeWindow() {
  const listeners: Array<(event: unknown, input: PasteInput) => void> = [];
  const win = {
    focused: true,
    minimized: false,
    destroyed: false,
    isDestroyed: () => win.destroyed,
    isFocused: () => win.focused,
    isMinimized: () => win.minimized,
    webContents: {
      on(event: "before-input-event", listener: (event: unknown, input: PasteInput) => void) {
        assert.equal(event, "before-input-event");
        listeners.push(listener);
      },
    },
    /** A key as the OS delivers it to the window (main sees it before the page). */
    press(input: Partial<PasteInput>) {
      for (const l of listeners) l({}, { type: "keyDown", key: "", code: "", control: false, meta: false, shift: false, alt: false, ...input });
    },
  };
  return win;
}

const ctrlV: Partial<PasteInput> = { key: "v", code: "KeyV", control: true };

test("desktop paste: no paste key, no read; a paste key allows one read within 2 s; a second read needs a second paste", () => {
  let now = 1_000;
  const gate = new PasteGate({ platform: "win32", now: () => now });
  const win = fakeWindow();
  gate.watch(win);
  assert.equal(gate.take(win), false, "no allowance: refused");
  win.press(ctrlV);
  now += 1_500;
  assert.equal(gate.take(win), true, "a real Ctrl+V, 1.5 s ago");
  assert.equal(gate.take(win), false, "used up: a second read is refused");
  win.press(ctrlV);
  now += 2_001;
  assert.equal(gate.take(win), false, "expired after 2 s");
  win.press(ctrlV);
  assert.equal(gate.take(undefined), false, "no window");
  assert.equal(gate.take(win), false, "a refused read uses the allowance up too");
});

test("desktop paste: the window must be focused and not minimized", () => {
  const gate = new PasteGate({ platform: "linux", now: () => 0 });
  const win = fakeWindow();
  gate.watch(win);
  win.press(ctrlV);
  win.focused = false;
  assert.equal(gate.take(win), false, "unfocused: refused");
  win.focused = true;
  win.press(ctrlV);
  win.minimized = true;
  assert.equal(gate.take(win), false, "minimized: refused");
  win.minimized = false;
  win.press(ctrlV);
  win.destroyed = true;
  assert.equal(gate.take(win), false, "a window being closed: refused");
});

test("desktop paste: only a real paste key arms it: Ctrl+V and Shift+Insert (Windows, Linux), Cmd+V (macOS); not a key up, AltGr+V or a plain v", () => {
  const armedBy = (platform: NodeJS.Platform, input: Partial<PasteInput>) => {
    const gate = new PasteGate({ platform, now: () => 0 });
    const win = fakeWindow();
    gate.watch(win);
    win.press(input);
    return gate.take(win);
  };
  assert.equal(armedBy("win32", ctrlV), true);
  assert.equal(armedBy("win32", { key: "V", code: "KeyV", control: true, shift: true }), true, "Ctrl+Shift+V pastes too");
  assert.equal(armedBy("win32", { key: "м", code: "KeyV", control: true }), true, "a Cyrillic layout: the key's place counts");
  assert.equal(armedBy("linux", { key: "Insert", code: "Insert", shift: true }), true);
  assert.equal(armedBy("darwin", { key: "v", code: "KeyV", meta: true }), true);
  assert.equal(armedBy("darwin", ctrlV), false, "Ctrl+V is not paste on macOS");
  assert.equal(armedBy("win32", { ...ctrlV, type: "keyUp" }), false);
  assert.equal(armedBy("win32", { ...ctrlV, alt: true }), false, "AltGr (Ctrl+Alt) + V types a character");
  assert.equal(armedBy("win32", { key: "v", code: "KeyV" }), false);
  assert.equal(armedBy("win32", { key: "Insert", code: "Insert", control: true }), false, "Ctrl+Insert is copy");
});

test("desktop paste: the host takes no image from a clipboard that also holds text (the page's rule, in main)", async () => {
  const blob = { size: 10, arrayBuffer: async () => new ArrayBuffer(10) };
  const item = (types: string[]) => ({ types, getType: async () => blob });
  assert.equal(await clipboardImage([item(["text/plain", "image/png"])], () => undefined), undefined, "one item with both");
  assert.equal(await clipboardImage([item(["image/png"]), item(["text/plain"])], () => undefined), undefined, "text in a later item");
  assert.equal((await clipboardImage([item(["text/html"]), item(["image/png"])], () => undefined))?.bytes?.length, 10, "HTML alone is not text the person would paste");
});

test("desktop paste: the page asks the host only for a trusted paste event of an image with no text", () => {
  const data = (types: string[], items: Array<{ kind: string; type: string }>) => ({ types, items });
  const image = data(["Files"], [{ kind: "file", type: "image/png" }]);
  assert.equal(pastedImageOnly({ isTrusted: true, clipboardData: image }), true);
  assert.equal(pastedImageOnly({ isTrusted: false, clipboardData: image }), false, "a paste event the page made itself");
  assert.equal(pastedImageOnly({ isTrusted: true, clipboardData: data(["text/plain", "Files"], [{ kind: "file", type: "image/png" }]) }), false);
  assert.equal(pastedImageOnly({ isTrusted: true, clipboardData: data(["text/plain"], [{ kind: "string", type: "text/plain" }]) }), false);
  assert.equal(pastedImageOnly({ isTrusted: true, clipboardData: null }), false);
});

test("desktop paste: a clipboard that cannot be read (locked by another program on Windows) gives one clean refused chip, not the OS's error text", async () => {
  const { AttachmentStore } = await import("../apps/desktop/src/main/attach.ts");
  const store = new AttachmentStore();
  const chips = await store.addClipboard(async () => {
    throw new Error("OpenClipboard failed (0x800401D0) C:\\Users\\Pat\\AppData\\Local\\Temp\\clip");
  }, () => undefined, []);
  assert.equal(chips.length, 1);
  assert.equal(chips[0]!.refused?.code, "attachment_unreadable");
  assert.equal(chips[0]!.refused?.message, "The clipboard could not be read. Try again.");
  assert.ok(!JSON.stringify(chips).includes("OpenClipboard") && !JSON.stringify(chips).includes("Pat"));
  assert.deepEqual(await store.addClipboard(async () => [], () => undefined, []), [], "nothing on the clipboard: nothing");
  assert.equal(store.count, 0);
});

// ---------------------------------------------------------------- macOS Edit > Paste (the smoke clicks it by its id)

/** The fake window with a `webContents.paste()` that counts, and DevTools that may have the keys. */
function pasteWindow() {
  const base = fakeWindow();
  const counts = { pastedInPage: 0, devToolsFocused: false };
  const win = Object.assign(base, {
    webContents: { ...base.webContents, paste: () => void counts.pastedInPage++, isDevToolsFocused: () => counts.devToolsFocused },
  });
  return { win, counts };
}

test("desktop paste: the macOS menu has exactly one custom Paste item, with an id the menu finds; Windows and Linux have no menu", async () => {
  const { appMenuTemplate, PASTE_MENU_ID } = await import("../apps/desktop/src/main/window.ts");
  assert.equal(appMenuTemplate("win32", () => undefined), null);
  assert.equal(appMenuTemplate("linux", () => undefined), null);
  assert.equal(appMenuTemplate("darwin")!.flatMap((m) => (Array.isArray(m.submenu) ? m.submenu : [])).some((i) => i.id === PASTE_MENU_ID), false, "no id without our own Paste action");

  const template = appMenuTemplate("darwin", () => undefined)!;
  // A stand-in for Menu.buildFromTemplate(template).getMenuItemById(id): every item of every submenu, by id.
  const items = template.flatMap((m) => [m, ...(Array.isArray(m.submenu) ? m.submenu : [])]);
  assert.equal(items.filter((i) => i.id === PASTE_MENU_ID).length, 1, "exactly one item carries the Paste id");
  const item = items.find((i) => i.id === PASTE_MENU_ID)!;
  assert.equal(item.label, "Paste");
  assert.equal(item.accelerator, "CmdOrCtrl+V");
  assert.equal(item.role, undefined, "our own action, not the built-in paste role");
  assert.equal(typeof item.click, "function");
  assert.ok(
    items.filter((i) => i !== item).every((i) => i.click === undefined && i.accelerator === undefined),
    "only the Paste item may carry a click/accelerator",
  );
});

test("desktop paste: the macOS Paste click arms the gate once and pastes once; the page's own calls never arm it", async () => {
  const { appMenuTemplate, PASTE_MENU_ID } = await import("../apps/desktop/src/main/window.ts");
  let now = 1_000;
  const gate = new PasteGate({ platform: "darwin", now: () => now });
  const { win, counts } = pasteWindow();
  gate.watch(win);
  const template = appMenuTemplate("darwin", () => gate.pasteFromMenu(win))!;
  const item = template.flatMap((m) => (Array.isArray(m.submenu) ? m.submenu : [])).find((i) => i.id === PASTE_MENU_ID)!;

  // The page's bridge (attach:paste) only ever calls take(): however often, it neither reads nor arms.
  for (let i = 0; i < 3; i++) assert.equal(gate.take(win), false, "the page's call with no paste");
  assert.deepEqual(gate.tally(), { armed: 0, asked: 3, granted: 0 });
  assert.equal(counts.pastedInPage, 0);

  // The menu's click (Cmd+V on macOS, or Edit > Paste) arms once and pastes once.
  (item.click as () => void)();
  assert.equal(counts.pastedInPage, 1, "webContents.paste() once");
  assert.deepEqual(gate.tally(), { armed: 1, asked: 3, granted: 0 });
  now += 300;
  assert.equal(gate.take(win), true, "the paste the click made may read the clipboard");
  assert.equal(gate.take(win), false, "and only once");
  assert.deepEqual(gate.tally(), { armed: 1, asked: 5, granted: 1 });

  // The tally is a copy: a caller cannot change what the gate counts.
  const copy = gate.tally();
  copy.armed = 99;
  copy.granted = 99;
  assert.deepEqual(gate.tally(), { armed: 1, asked: 5, granted: 1 });
});

test("desktop paste: window blur and minimize clear an unused paste allowance so a later refocus cannot consume it", () => {
  let now = 1_000;
  const gate = new PasteGate({ platform: "win32", now: () => now });
  const winListeners = new Map<string, Array<() => void>>();
  const base = fakeWindow();
  const win = Object.assign(base, {
    on(event: "blur" | "minimize", listener: () => void) {
      const list = winListeners.get(event) ?? [];
      list.push(listener);
      winListeners.set(event, list);
    },
    emit(event: "blur" | "minimize") {
      for (const l of winListeners.get(event) ?? []) l();
    },
  });
  gate.watch(win);

  // User pastes plain text (allowance unused), switches away (blur), copies an image elsewhere, refocuses within 2 s.
  win.press(ctrlV);
  now += 100;
  win.emit("blur");
  now += 100;
  assert.equal(gate.take(win), false, "blur must clear any unused paste allowance");

  // Same for minimize.
  win.press(ctrlV);
  now += 100;
  win.emit("minimize");
  now += 100;
  assert.equal(gate.take(win), false, "minimize must clear any unused paste allowance");
});

test("desktop paste: a paste key also counts in the tally (Windows, Linux)", () => {
  const gate = new PasteGate({ platform: "linux", now: () => 0 });
  const win = fakeWindow();
  gate.watch(win);
  win.press({ key: "v", code: "KeyV" });
  assert.equal(gate.tally().armed, 0, "a plain v");
  win.press(ctrlV);
  assert.deepEqual(gate.tally(), { armed: 1, asked: 0, granted: 0 });
  assert.equal(gate.take(win), true);
  assert.deepEqual(gate.tally(), { armed: 1, asked: 1, granted: 1 });
});

test("desktop paste: macOS Paste with our page not the one with the keys (a file picker sheet, DevTools docked or not) is the ordinary paste there, and the gate stays shut", async () => {
  const { appMenuTemplate, PASTE_MENU_ID } = await import("../apps/desktop/src/main/window.ts");
  const { menuPaste } = await import("../apps/desktop/src/main/paste-gate.ts");
  let now = 1_000;
  const gate = new PasteGate({ platform: "darwin", now: () => now });
  let pastedElsewhere = 0;
  const { win, counts } = pasteWindow();
  let target: typeof win | undefined = win;
  const template = appMenuTemplate("darwin", () => menuPaste(gate, target, () => pastedElsewhere++))!;
  const item = template.flatMap((m) => (Array.isArray(m.submenu) ? m.submenu : [])).find((i) => i.id === PASTE_MENU_ID)!;
  const click = item.click as () => void;

  // Our focused window: through the gate, never the first responder's paste.
  click();
  assert.deepEqual([counts.pastedInPage, pastedElsewhere, gate.tally().armed], [1, 0, 1]);
  assert.equal(gate.take(win), true);

  // A sheet or DevTools has the keys: AppKit's paste goes there; nothing is armed for the page.
  for (const [what, set, unset] of [
    ["unfocused (a sheet, undocked DevTools)", () => (win.focused = false), () => (win.focused = true)],
    ["docked DevTools (the window stays focused)", () => (counts.devToolsFocused = true), () => (counts.devToolsFocused = false)],
    ["minimized", () => (win.minimized = true), () => (win.minimized = false)],
    ["destroyed", () => (win.destroyed = true), () => (win.destroyed = false)],
    ["no window yet", () => (target = undefined), () => (target = win)],
  ] as const) {
    const elsewhereBefore = pastedElsewhere;
    set();
    click();
    unset();
    now += 100;
    assert.equal(pastedElsewhere, elsewhereBefore + 1, `${what}: the ordinary paste`);
    assert.equal(counts.pastedInPage, 1, `${what}: nothing pasted into the page`);
    assert.equal(gate.tally().armed, 1, `${what}: the gate is not armed`);
    assert.equal(gate.take(win), false, `${what}: and back in focus the page still cannot read`);
  }

  // A window whose contents cannot say where DevTools is (no isDevToolsFocused) still pastes into the page.
  const plain = fakeWindow();
  let plainPasted = 0;
  const bare = Object.assign(plain, { webContents: { ...plain.webContents, paste: () => void plainPasted++ } });
  assert.equal(gate.pasteFromMenu(bare), true);
  assert.equal(plainPasted, 1);
});

test("desktop paste: macOS Edit > Paste custom item arms PasteGate and triggers webContents.paste(); unfocused/minimized/destroyed does neither", async () => {
  const { appMenuTemplate } = await import("../apps/desktop/src/main/window.ts");
  let now = 1_000;
  const gate = new PasteGate({ platform: "darwin", now: () => now });
  let pasted = 0;
  const base = fakeWindow();
  const win = Object.assign(base, {
    webContents: { ...base.webContents, paste: () => (pasted++, undefined) },
  });
  const menu = appMenuTemplate("darwin", () => gate.pasteFromMenu(win));
  assert.ok(menu);
  assert.equal(appMenuTemplate("win32", () => gate.pasteFromMenu(win)), null);
  assert.equal(appMenuTemplate("linux", () => gate.pasteFromMenu(win)), null);

  const items = menu.flatMap((m) => (Array.isArray(m.submenu) ? m.submenu : []));
  const pasteItem = items.find((i) => i.label === "Paste");
  assert.ok(pasteItem, "macOS Edit menu must include a custom Paste item");
  assert.equal(pasteItem.accelerator, "CmdOrCtrl+V");
  assert.equal(pasteItem.role, undefined);
  assert.equal(typeof pasteItem.click, "function");
  assert.ok(
    items.filter((i) => i !== pasteItem).every((i) => i.click === undefined && i.accelerator === undefined),
    "only the Paste item may carry a click/accelerator",
  );

  // Focused window: menu click (Cmd+V or Edit > Paste) arms gate and calls webContents.paste().
  (pasteItem.click as () => void)();
  assert.equal(pasted, 1);
  now += 500;
  assert.equal(gate.take(win), true, "Paste menu click must arm the gate");
  assert.equal(gate.take(win), false, "single-use allowance");

  // Unfocused, minimized, or destroyed window: neither arms nor calls paste().
  win.focused = false;
  (pasteItem.click as () => void)();
  win.focused = true;
  assert.equal(pasted, 1);
  assert.equal(gate.take(win), false);

  win.minimized = true;
  (pasteItem.click as () => void)();
  win.minimized = false;
  assert.equal(pasted, 1);
  assert.equal(gate.take(win), false);

  win.destroyed = true;
  (pasteItem.click as () => void)();
  win.destroyed = false;
  assert.equal(pasted, 1);
  assert.equal(gate.take(win), false);
});

test("desktop paste: the macOS Paste item has an id the menu finds; its click arms the gate once and pastes once; the page's own calls never arm it", async () => {
  const { appMenuTemplate, PASTE_MENU_ID } = await import("../apps/desktop/src/main/window.ts");
  let now = 1_000;
  const gate = new PasteGate({ platform: "darwin", now: () => now });
  let pasted = 0;
  const base = fakeWindow();
  const win = Object.assign(base, {
    webContents: { ...base.webContents, paste: () => (pasted++, undefined) },
  });
  gate.watch(win);
  const template = appMenuTemplate("darwin", () => gate.pasteFromMenu(win))!;
  assert.equal(appMenuTemplate("darwin")!.flatMap((m) => (Array.isArray(m.submenu) ? m.submenu : [])).some((i) => i.id === PASTE_MENU_ID), false, "no id without our own Paste action");

  // A stand-in for Menu.buildFromTemplate(template).getMenuItemById(id): every item of every submenu, by id.
  const items = template.flatMap((m) => [m, ...(Array.isArray(m.submenu) ? m.submenu : [])]);
  const withId = items.filter((i) => i.id === PASTE_MENU_ID);
  assert.equal(withId.length, 1, "exactly one item carries the Paste id");
  const menu = { getMenuItemById: (id: string) => items.find((i) => i.id === id) ?? null };
  const item = menu.getMenuItemById(PASTE_MENU_ID);
  assert.ok(item);
  assert.equal(item.label, "Paste");
  assert.equal(item.accelerator, "CmdOrCtrl+V");
  assert.equal(item.role, undefined, "our own action, not the built-in paste role");

  // The page's bridge (attach:paste) only ever calls take(): however often, it neither reads nor arms.
  for (let i = 0; i < 3; i++) assert.equal(gate.take(win), false, "the page's call with no paste");
  assert.deepEqual(gate.tally(), { armed: 0, asked: 3, granted: 0 });
  assert.equal(pasted, 0);

  // The menu's click (Cmd+V on macOS, or Edit > Paste) arms once and pastes once.
  (item.click as () => void)();
  assert.equal(pasted, 1, "webContents.paste() once");
  assert.deepEqual(gate.tally(), { armed: 1, asked: 3, granted: 0 });
  now += 300;
  assert.equal(gate.take(win), true, "the paste the click made may read the clipboard");
  assert.equal(gate.take(win), false, "and only once");
  assert.deepEqual(gate.tally(), { armed: 1, asked: 5, granted: 1 });

  // Unfocused: the click neither arms nor pastes, and the tally says so.
  win.focused = false;
  (item.click as () => void)();
  win.focused = true;
  assert.equal(pasted, 1);
  assert.equal(gate.tally().armed, 1);
  assert.equal(gate.take(win), false);

  // The tally is a copy: a caller cannot change what the gate counts.
  const copy = gate.tally();
  copy.armed = 99;
  copy.granted = 99;
  assert.equal(gate.tally().armed, 1);
  assert.equal(gate.tally().granted, 1);
});

test("desktop paste: macOS Paste with our window not focused (a file picker sheet, DevTools) is the ordinary paste there, and the gate stays shut", async () => {
  const { appMenuTemplate, PASTE_MENU_ID } = await import("../apps/desktop/src/main/window.ts");
  const { menuPaste } = await import("../apps/desktop/src/main/paste-gate.ts");
  let now = 1_000;
  const gate = new PasteGate({ platform: "darwin", now: () => now });
  let pastedInPage = 0;
  let pastedElsewhere = 0;
  const base = fakeWindow();
  const win = Object.assign(base, {
    webContents: { ...base.webContents, paste: () => (pastedInPage++, undefined) },
  });
  let target: typeof win | undefined = win;
  const template = appMenuTemplate("darwin", () => menuPaste(gate, target, () => pastedElsewhere++))!;
  const item = template.flatMap((m) => (Array.isArray(m.submenu) ? m.submenu : [])).find((i) => i.id === PASTE_MENU_ID)!;
  const click = item.click as () => void;

  // Our focused window: through the gate, never the first responder's paste.
  click();
  assert.deepEqual([pastedInPage, pastedElsewhere, gate.tally().armed], [1, 0, 1]);
  assert.equal(gate.take(win), true);

  // A sheet or DevTools has focus: AppKit's paste goes there; nothing is armed for the page.
  for (const [what, set, unset] of [
    ["unfocused", () => (win.focused = false), () => (win.focused = true)],
    ["minimized", () => (win.minimized = true), () => (win.minimized = false)],
    ["destroyed", () => (win.destroyed = true), () => (win.destroyed = false)],
    ["no window yet", () => (target = undefined), () => (target = win)],
  ] as const) {
    const elsewhereBefore = pastedElsewhere;
    set();
    click();
    unset();
    now += 100;
    assert.equal(pastedElsewhere, elsewhereBefore + 1, `${what}: the ordinary paste`);
    assert.equal(pastedInPage, 1, `${what}: nothing pasted into the page`);
    assert.equal(gate.tally().armed, 1, `${what}: the gate is not armed`);
    assert.equal(gate.take(win), false, `${what}: and back in focus the page still cannot read`);
  }
});
