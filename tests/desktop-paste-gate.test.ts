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
