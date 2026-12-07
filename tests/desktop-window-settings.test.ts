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
    assert.equal(await saveTheme(file, theme), theme);
    assert.equal(fs.readFileSync(file, "utf8"), JSON.stringify({ theme }));
  }
  for (const bad of ["Dark", "dark ", "purple", "", null, undefined, 1, ["light"], { theme: "light", style: "custom" }]) {
    await assert.rejects(() => saveTheme(file, bad), { message: "Invalid window theme." });
    assert.equal(fs.readFileSync(file, "utf8"), '{"theme":"tokyo-night"}');
    assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);
  }
});

test("window settings replace the complete file atomically and remove the temporary file on failure", async (t) => {
  const file = profile(t);
  const { saveTheme } = await settings();
  await saveTheme(file, "light");
  const spy = t.mock.method(fs.promises, "rename", async (from: string, to: string) => {
    assert.equal(path.dirname(from), path.dirname(file));
    assert.notEqual(from, to);
    assert.equal(to, file);
    assert.equal(fs.readFileSync(from, "utf8"), '{"theme":"dark"}');
    assert.equal(fs.readFileSync(to, "utf8"), '{"theme":"light"}');
    throw new Error("rename failed");
  });
  await assert.rejects(() => saveTheme(file, "dark"), { message: "Could not save the window theme.", cause: new Error("rename failed") });
  assert.equal(spy.mock.callCount(), 1);
  assert.equal(fs.readFileSync(file, "utf8"), '{"theme":"light"}');
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);
  spy.mock.restore();
  await saveTheme(file, "dark");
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

test("window settings refuse a theme inherited from Object.prototype", async (t) => {
  const file = profile(t);
  const { loadTheme } = await settings();
  fs.writeFileSync(file, '{"x":1}');

  const prototype = Object.prototype as { theme?: string };
  const original = Object.getOwnPropertyDescriptor(prototype, "theme");
  const restore = () => {
    if (original) Object.defineProperty(prototype, "theme", original);
    else delete prototype.theme;
    assert.deepEqual(Object.getOwnPropertyDescriptor(prototype, "theme"), original);
  };
  t.after(restore);

  let theme;
  try {
    prototype.theme = "dark";
    theme = loadTheme(file);
  } finally {
    restore();
  }
  assert.equal(theme, "system");
});

test("theme saves retry a transient Windows rename and clean up after persistent EPERM", async (t) => {
  const file = profile(t);
  const { saveTheme } = await settings();
  fs.writeFileSync(file, '{"theme":"light"}');
  const platform = process.platform;
  Object.defineProperty(process, "platform", { value: "win32" });
  t.after(() => Object.defineProperty(process, "platform", { value: platform }));

  const rename = fs.promises.rename;
  const rm = fs.promises.rm;
  let attempts = 0;
  let cleanup = 0;
  let blocked = false;
  function checkRename() {
    attempts++;
    if (blocked || attempts < 3) throw Object.assign(new Error("rename EPERM"), { code: "EPERM" });
  }
  t.mock.method(fs.promises, "rename", async (from: string, to: string) => {
    checkRename();
    await rename(from, to);
  });
  t.mock.method(fs.promises, "rm", async (temp: string, options: Parameters<typeof rm>[1]) => {
    if (++cleanup === 1) throw Object.assign(new Error("cleanup EPERM"), { code: "EPERM" });
    await rm(temp, options);
  });
  assert.equal(await saveTheme(file, "dark"), "dark", "transient Windows EPERM should be retried");
  assert.equal(attempts, 3);
  assert.equal(fs.readFileSync(file, "utf8"), '{"theme":"dark"}');

  blocked = true;
  attempts = 0;
  await assert.rejects(async () => saveTheme(file, "light"), { message: "Could not save the window theme." });
  assert.equal(attempts, 6);
  assert.equal(cleanup, 2, "the transient cleanup error is retried");
  assert.equal(fs.readFileSync(file, "utf8"), '{"theme":"dark"}');
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);
});

test("saving a theme writes, syncs, then closes its temporary file", async (t) => {
  const file = profile(t);
  const { saveTheme } = await settings();
  const open = fs.promises.open;
  const order: string[] = [];
  const opened = t.mock.method(fs.promises, "open", async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    const write = handle.writeFile.bind(handle);
    t.mock.method(handle, "writeFile", async (...args: Parameters<typeof write>) => {
      await write(...args);
      order.push("write");
    });
    const sync = handle.sync.bind(handle);
    const close = handle.close.bind(handle);
    t.mock.method(handle, "sync", async () => {
      await sync();
      order.push("sync");
    });
    t.mock.method(handle, "close", async () => {
      order.push("close");
      await close();
    });
    return handle;
  });
  assert.equal(await saveTheme(file, "dark"), "dark");
  assert.equal(opened.mock.callCount(), 1);
  assert.deepEqual(order, ["write", "sync", "close"]);
});

for (const { platform, code, attempts } of [
  { platform: "win32", code: "EBUSY", attempts: 2 },
  { platform: "win32", code: "EACCES", attempts: 2 },
  { platform: "win32", code: "EINVAL", attempts: 1 },
  { platform: "win32", code: "EPERM", attempts: 6 },
  { platform: "linux", code: "EPERM", attempts: 1 },
]) {
  test(`theme save cleanup makes ${attempts} removal attempt(s) on ${platform} ${code}`, async (t) => {
    const file = profile(t);
    const { saveTheme } = await settings();
    const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: platform });
    t.after(() => Object.defineProperty(process, "platform", originalPlatform));

    const renameError = new Error("rename failed");
    t.mock.method(fs.promises, "rename", async () => { throw renameError; });
    const rm = fs.promises.rm;
    let removals = 0;
    const remove = t.mock.method(fs.promises, "rm", async (...args: Parameters<typeof rm>) => {
      if (attempts === 6) throw Object.assign(new Error(`cleanup ${code}`), { code });
      if (++removals === 1) throw Object.assign(new Error(`cleanup ${code}`), { code });
      await rm(...args);
    });
    await assert.rejects(() => saveTheme(file, "dark"), { message: "Could not save the window theme.", cause: renameError });
    assert.equal(remove.mock.callCount(), attempts);
    if (attempts === 2) assert.deepEqual(fs.readdirSync(path.dirname(file)), []);
  });
}

test("loading a theme uses the available nonblocking and no-follow open flags", async (t) => {
  const file = profile(t);
  const { loadTheme } = await settings();
  fs.writeFileSync(file, '{"theme":"dark"}');
  const open = t.mock.method(fs, "openSync");
  assert.equal(loadTheme(file), "dark");
  const calls = open.mock.calls.filter(({ arguments: [target] }) => target === file);
  assert.equal(calls.length, 1);
  const flags = calls[0]!.arguments[1];
  assert.equal(typeof flags, "number");
  for (const name of ["O_NOFOLLOW", "O_NONBLOCK"] as const) {
    const flag = fs.constants[name];
    if (flag !== undefined) assert.equal((flags as number) & flag, flag, name);
  }

  if (fs.constants.O_NOFOLLOW === undefined) {
    // On platforms such as Windows, the lstat check refuses a symlink before opening it.
    const lstat = t.mock.method(fs, "lstatSync", () => ({ isFile: () => false, isSymbolicLink: () => true }));
    open.mock.resetCalls();
    assert.equal(loadTheme(file), "system");
    assert.equal(lstat.mock.callCount(), 1);
    assert.equal(open.mock.callCount(), 0);
  }
});
