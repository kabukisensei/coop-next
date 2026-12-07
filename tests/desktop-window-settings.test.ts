import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

async function settings() {
  return import("../apps/desktop/src/main/window-settings.ts").catch((error) => {
    if (error.code === "ERR_MODULE_NOT_FOUND") assert.fail("The main process has no window settings implementation.");
    throw error;
  });
}

function profile(t: { after(fn: () => void): void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coop-window-settings-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "window-settings.json");
}

test("window settings fall back to System for missing, unreadable or invalid files", async (t) => {
  const file = profile(t);
  const { loadTheme } = await settings();
  assert.equal(loadTheme(file), "system", "missing");
  fs.mkdirSync(file);
  assert.equal(loadTheme(file), "system", "directory in place of a file");
  fs.rmdirSync(file);
  for (const [name, bytes] of [
    ["empty", ""],
    ["2 KiB with a valid theme at the start", '{"theme":"dark"}'.padEnd(2048)],
    ["garbage", "not json"],
    ["wrong id", '{"theme":"purple"}'],
    ["wrong type", '{"theme":["light"]}'],
    ["extra fields", '{"theme":"dark","style":"custom"}'],
    ["null", "null"],
  ]) {
    fs.writeFileSync(file, bytes);
    assert.equal(loadTheme(file), "system", name);
  }
  fs.writeFileSync(file, '{"theme":"light"}'.padEnd(1024));
  assert.equal(loadTheme(file), "light", "1 KiB is allowed");
  for (const theme of ["system", "light", "dark", "tokyo-night"]) {
    fs.writeFileSync(file, JSON.stringify({ theme }));
    assert.equal(loadTheme(file), theme);
  }
});

test("window settings writes contain only an enum and reject invalid input before touching the file", async (t) => {
  const file = profile(t);
  const { saveTheme } = await settings();
  for (const theme of ["system", "light", "dark", "tokyo-night"]) {
    assert.equal(saveTheme(file, theme), theme);
    assert.equal(fs.readFileSync(file, "utf8"), JSON.stringify({ theme }));
  }
  for (const bad of ["Dark", "dark ", "purple", "", null, undefined, 1, ["light"], { theme: "light", style: "custom" }]) {
    assert.throws(() => saveTheme(file, bad), { message: "Invalid window theme." });
    assert.equal(fs.readFileSync(file, "utf8"), '{"theme":"tokyo-night"}');
    assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);
  }
});

test("window settings replace the complete file atomically and remove the temporary file on failure", async (t) => {
  const file = profile(t);
  const { saveTheme } = await settings();
  saveTheme(file, "light");
  const spy = t.mock.method(fs, "renameSync", (from: string, to: string) => {
    assert.equal(path.dirname(from), path.dirname(file));
    assert.notEqual(from, to);
    assert.equal(to, file);
    assert.equal(fs.readFileSync(from, "utf8"), '{"theme":"dark"}');
    assert.equal(fs.readFileSync(to, "utf8"), '{"theme":"light"}');
    throw new Error("rename failed");
  });
  assert.throws(() => saveTheme(file, "dark"), { message: "Could not save the window theme.", cause: new Error("rename failed") });
  assert.equal(spy.mock.callCount(), 1);
  assert.equal(fs.readFileSync(file, "utf8"), '{"theme":"light"}');
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);
  spy.mock.restore();
  saveTheme(file, "dark");
  assert.equal(fs.readFileSync(file, "utf8"), '{"theme":"dark"}');
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);
});

test("native theme follows System and makes Tokyo Night dark", async () => {
  const { nativeThemeSource } = await settings();
  assert.equal(nativeThemeSource("system"), "system");
  assert.equal(nativeThemeSource("light"), "light");
  assert.equal(nativeThemeSource("dark"), "dark");
  assert.equal(nativeThemeSource("tokyo-night"), "dark");
});

test("window settings refuse a symbolic link", async (t) => {
  const file = profile(t);
  const { loadTheme } = await settings();
  const target = path.join(path.dirname(file), "target.json");
  fs.writeFileSync(target, '{"theme":"dark"}');
  try {
    fs.symlinkSync(target, file, "file");
  } catch (error) {
    if (!["EPERM", "EACCES", "ENOSYS", "ENOTSUP"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    t.skip("This platform cannot create the symlink.");
    return;
  }
  assert.equal(loadTheme(file), "system");
});

test("window settings recheck the opened file and require an own theme key", async (t) => {
  const file = profile(t);
  const { loadTheme } = await settings();
  for (const content of ['{"theme":"dark","__proto__":{}}', '{"theme":"dark","extra":true}']) {
    fs.writeFileSync(file, content);
    assert.equal(loadTheme(file), "system", content);
  }

  fs.writeFileSync(file, '{"theme":"dark"}');
  const stat = fs.statSync(file);
  const spy = t.mock.method(fs, "fstatSync", () => ({ ...stat, isFile: () => false }));
  assert.equal(loadTheme(file), "system", "the opened descriptor is not a regular file");
  spy.mock.restore();

  t.mock.method(JSON, "parse", () => Object.assign(Object.create({ theme: "dark" }), { extra: true }));
  assert.equal(loadTheme(file), "system", "an inherited theme is refused");
});
