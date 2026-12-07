import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import * as windowSettings from "../apps/desktop/src/main/window-settings.ts";

// The approved Tokyo Night colors at acf9c33, including the colors originally in individual rules.
const tokyoNight = {
  bg: "#1a1b26", bg2: "#16161e", hl: "#292e42", bd: "#3b4261", fg: "#c0caf5", fg2: "#a9b1d6", dim: "#6c76a0",
  blue: "#7aa2f7", cyan: "#7dcfff", green: "#9ece6a", yellow: "#e0af68", orange: "#ff9e64", red: "#f7768e", mag: "#bb9af7",
  "env-bg": "#1f2a22", "ok-bd": "#3b5a3a", "danger-bg": "#2a1a20", "danger-bd": "#6b2f3c", "danger-deep": "#1d1620",
  "primary-bg": "#243257", "primary-bd": "#3d59a1", "primary-key-bg": "#1e2640", "ok-bg": "#1f2d27", "ok-key-bg": "#18221c",
  "menu-shadow": "#0008",
};

const css = fs.readFileSync(new URL("../apps/desktop/static/app.css", import.meta.url), "utf8");
const palette = (block: string) => Object.fromEntries([...block.matchAll(/--([\w-]+):\s*(#[\da-f]+);/gi)].map(([, name, value]) => [name!, value!]));
const themes = Object.fromEntries([...css.matchAll(/\[data-theme="(light|dark|tokyo-night)"\]\s*\{([^}]+)\}/g)].map(([, id, block]) => [id!, palette(block!)]));

function luminance(hex: string): number {
  assert.match(hex, /^#[\da-f]{6}$/i);
  const rgb = [1, 3, 5].map((i) => {
    const value = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * rgb[0]! + 0.7152 * rgb[1]! + 0.0722 * rgb[2]!;
}

function contrast(a: string, b: string): number {
  const x = luminance(a);
  const y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

test("window palettes share all variables, preserve the approved Tokyo Night literals, and own every color literal", () => {
  assert.deepEqual(Object.keys(themes).sort(), ["dark", "light", "tokyo-night"]);
  assert.deepEqual(themes["tokyo-night"], tokyoNight);
  for (const theme of Object.values(themes)) assert.deepEqual(Object.keys(theme).sort(), Object.keys(tokyoNight).sort());
  const paletteBlocks = /(?:\[data-theme="(?:system|light|dark|tokyo-night)"\])\s*\{([^}]+)\}/g;
  for (const [, block] of css.matchAll(paletteBlocks)) {
    assert.deepEqual([...block!.matchAll(/--([\w-]+):/g)].map(([, name]) => name).sort(), Object.keys(tokyoNight).sort());
  }
  assert.doesNotMatch(css.replace(paletteBlocks, ""), /#[\da-f]{3,8}\b|\b(?:rgba?|hsla?)\(/i);
  assert.match(css, /@media \(prefers-color-scheme: dark\)\s*\{\s*:root:not\(\[data-theme\]\), \[data-theme="system"\]/);
  const system = [...css.matchAll(/\[data-theme="system"\]\s*(?:,\s*\[data-theme="light"\])?\s*\{([^}]+)\}/g)];
  assert.deepEqual(system.map(([, block]) => palette(block!)), [themes.light, themes.dark]);
});

test("foregrounds and accents meet window contrast targets", () => {
  assert.deepEqual(Object.keys(themes).sort(), ["dark", "light", "tokyo-night"]);
  for (const [id, colors] of Object.entries(themes)) {
    for (const ground of ["bg", "hl"]) {
      for (const ink of ["fg", "fg2", "dim", "blue", "cyan", "green", "yellow", "orange", "red", "mag"]) {
        const ratio = contrast(colors[ink]!, colors[ground]!);
        const pair = `${id} ${ink}/${ground}`;
        if (id === "tokyo-night" && ink === "dim") {
          // The approved muted text is the only exception to the 4.5:1 target for dim.
          assert.equal(ratio.toFixed(2), ground === "bg" ? "3.86" : "3.03", pair);
          continue;
        }
        const minimum = id === "tokyo-night" && ink !== "fg" && ink !== "fg2" ? 3 : 4.5;
        assert.ok(ratio >= minimum, `${pair} is ${ratio.toFixed(2)}:1, below ${minimum}:1`);
      }
    }
  }
});

test("Light and Dark text remains readable on component fills and the composer focus ring is visible", () => {
  const textPairs = [
    [".env", "green", "env-bg"], [".envp", "red", "danger-bg"],
    [".btn.p", "fg", "primary-bg"], [".btn.p kbd", "blue", "primary-key-bg"],
    [".btn.ok", "green", "ok-bg"], [".btn.ok kbd", "green", "ok-key-bg"],
    [".btn.dg", "red", "danger-bg"], [".btn.dg kbd", "red", "danger-deep"],
    [".chipf.bad", "red", "danger-bg"],
    [".card.prod .b", "fg", "danger-deep"], [".card.prod .h", "red", "danger-deep"],
    [".card.prod .dim", "dim", "danger-deep"],
    ["menu row", "fg2", "bg2"], ["selected menu row", "fg", "bg2"],
    ["focused menu row", "fg2", "hl"], ["focused selected menu row", "fg", "hl"],
    [".tab.on", "fg", "bg2"],
  ] as const;
  const focusColor = css.match(/\n\.field:focus-within\s*\{[^}]*border-color:\s*var\(--([\w-]+)\)/)?.[1];
  assert.ok(focusColor, "the composer uses a palette color for its focus ring");
  for (const id of ["light", "dark"]) {
    const colors = themes[id]!;
    for (const [component, ink, fill] of textPairs) {
      const ratio = contrast(colors[ink]!, colors[fill]!);
      assert.ok(ratio >= 4.5, `${id} ${component} ${ink}/${fill} is ${ratio.toFixed(2)}:1, below 4.5:1`);
    }
    for (const fill of ["bg", "bg2"]) {
      const ratio = contrast(colors[focusColor]!, colors[fill]!);
      assert.ok(ratio >= 3, `${id} composer focus ${focusColor}/${fill} is ${ratio.toFixed(3)}:1, below 3:1`);
    }
  }
});

test("native window backgrounds match the effective CSS palette", () => {
  assert.equal(typeof windowSettings.windowBackground, "function", "the window needs a palette-matched native background");
  for (const osIsDark of [false, true]) {
    assert.equal(windowSettings.windowBackground("system", osIsDark), themes[osIsDark ? "dark" : "light"]!.bg);
    for (const id of ["light", "dark", "tokyo-night"] as const) {
      assert.equal(windowSettings.windowBackground(id, osIsDark), themes[id]!.bg, id);
    }
  }
});
