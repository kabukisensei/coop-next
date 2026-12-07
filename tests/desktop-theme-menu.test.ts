import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ThemeMenu } from "../apps/desktop/src/renderer/theme-menu.ts";
import type { WindowTheme } from "../apps/desktop/src/shared/bridge.ts";

class Button extends EventTarget {
  textContent = "";
  readonly attributes = new Map<string, string>();
  readonly dataset: { pickTheme?: WindowTheme };

  constructor(theme?: WindowTheme) {
    super();
    this.dataset = theme === undefined ? {} : { pickTheme: theme };
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  focus(): void {}

  click(): void {
    this.dispatchEvent(new Event("click"));
  }
}

function fixture() {
  const chip = new Button();
  const items = { light: new Button("light"), dark: new Button("dark"), "tokyo-night": new Button("tokyo-night") };
  const menu = Object.assign(new EventTarget(), {
    hidden: true,
    querySelectorAll: () => Object.values(items),
    querySelector: () => Object.values(items).find((item) => item.attributes.get("aria-checked") === "true"),
  });
  const doc = Object.assign(new EventTarget(), {
    querySelector: (selector: string) => selector === "#theme" ? chip : null,
    getElementById: (id: string) => id === "theme-menu" ? menu : null,
    documentElement: { dataset: {} as { theme?: WindowTheme } },
  });
  const reads: ReturnType<typeof Promise.withResolvers<WindowTheme>>[] = [];
  const writes = new Map<WindowTheme, ReturnType<typeof Promise.withResolvers<WindowTheme>>>();
  let errors = 0;
  const picker = new ThemeMenu(doc as unknown as Document, {
    themeGet() {
      const reply = Promise.withResolvers<WindowTheme>();
      reads.push(reply);
      return reply.promise;
    },
    themeSet(theme) {
      const reply = Promise.withResolvers<WindowTheme>();
      writes.set(theme, reply);
      return reply.promise;
    },
  }, () => true, () => { errors++; });

  return {
    picker, reads, errors: () => errors,
    clickHidden: () => items.dark.click(),
    writeCount: () => writes.size,
    theme: () => doc.documentElement.dataset.theme,
    pick(theme: keyof typeof items) {
      chip.click();
      items[theme].click();
      const reply = writes.get(theme);
      assert.ok(reply, `Selecting ${theme} called themeSet`);
      return reply;
    },
    assertTheme(theme: keyof typeof items) {
      assert.equal(doc.documentElement.dataset.theme, theme);
      assert.equal(chip.textContent, `theme: ${theme}`);
      for (const [id, item] of Object.entries(items)) {
        assert.equal(item.attributes.get("aria-checked"), String(theme === id));
      }
    },
  };
}

test("theme menu keeps the later pick when save replies arrive out of order", async () => {
  const menu = fixture();
  const earlier = menu.pick("dark");
  const later = menu.pick("tokyo-night");
  later.resolve("tokyo-night");
  await later.promise;
  menu.assertTheme("tokyo-night");
  earlier.resolve("dark");
  await earlier.promise;
  menu.assertTheme("tokyo-night");
});

test("theme menu ignores a load reply after a user pick", async () => {
  const menu = fixture();
  const loaded = menu.picker.load();
  const picked = menu.pick("dark");
  picked.resolve("dark");
  await picked.promise;
  menu.reads[0]!.resolve("light");
  await loaded;
  menu.assertTheme("dark");
});

test("theme menu reconciles a rejected save with the persisted selection", async () => {
  const menu = fixture();
  const picked = menu.pick("tokyo-night");
  picked.reject(new Error("could not save"));
  await assert.rejects(picked.promise, /could not save/);
  assert.equal(menu.errors(), 1);
  assert.equal(menu.reads.length, 1);
  const read = menu.reads[0]!;
  read.resolve("dark");
  const deadline = Date.now() + 1_000;
  while (menu.theme() !== "dark" && Date.now() < deadline) await delay(10);
  menu.assertTheme("dark");
});

test("theme menu ignores an earlier save rejection after a newer pick", async () => {
  const menu = fixture();
  const earlier = menu.pick("dark");
  const later = menu.pick("tokyo-night");
  later.resolve("tokyo-night");
  await later.promise;
  earlier.reject(new Error("stale failure"));
  await assert.rejects(earlier.promise, /stale failure/);
  assert.equal(menu.errors(), 0);
  assert.equal(menu.reads.length, 0);
  menu.assertTheme("tokyo-night");
});

test("theme menu ignores a reconcile reply after a newer pick", async () => {
  const menu = fixture();
  const earlier = menu.pick("dark");
  earlier.reject(new Error("could not save"));
  await assert.rejects(earlier.promise, /could not save/);
  assert.equal(menu.reads.length, 1);

  const later = menu.pick("tokyo-night");
  later.resolve("tokyo-night");
  await later.promise;
  const read = menu.reads[0]!;
  // Wait through the same rejection-handling chain that the menu awaits.
  const reconciled = read.promise.catch(() => undefined);
  read.resolve("light");
  await reconciled;
  menu.assertTheme("tokyo-night");
});

test("theme menu ignores clicks on an item while hidden", () => {
  const menu = fixture();
  menu.clickHidden();
  assert.equal(menu.writeCount(), 0);
  assert.equal(menu.theme(), undefined);
});
