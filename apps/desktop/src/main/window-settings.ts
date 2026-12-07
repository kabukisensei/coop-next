import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isWindowTheme, type WindowTheme } from "../shared/bridge.ts";

export const WINDOW_SETTINGS_FILE = "window-settings.json";
const MAX_SETTINGS_BYTES = 1024;

export function loadTheme(file: string): WindowTheme {
  try {
    if (!fs.lstatSync(file).isFile()) return "system";
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      if (!fs.fstatSync(fd).isFile()) return "system";
      const bytes = Buffer.alloc(MAX_SETTINGS_BYTES + 1);
      let size = 0;
      while (size < bytes.length) {
        const read = fs.readSync(fd, bytes, size, bytes.length - size, null);
        if (!read) break;
        size += read;
      }
      if (size > MAX_SETTINGS_BYTES) return "system";
      const settings = JSON.parse(bytes.toString("utf8", 0, size));
      return settings && Object.getPrototypeOf(settings) === Object.prototype
        && Object.keys(settings).length === 1 && Object.hasOwn(settings, "theme") && isWindowTheme(settings.theme)
        ? settings.theme : "system";
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "system";
  }
}

export function saveTheme(file: string, theme: unknown): WindowTheme {
  if (!isWindowTheme(theme)) throw new Error("Invalid window theme.");
  const temp = `${file}.${randomUUID()}.tmp`;
  let created = false;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const fd = fs.openSync(temp, "wx", 0o600);
    created = true;
    try {
      fs.writeFileSync(fd, JSON.stringify({ theme }));
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, file);
  } catch (error) {
    if (created) {
      try {
        fs.rmSync(temp, { force: true });
      } catch {
        // The original write error still takes precedence.
      }
    }
    throw new Error("Could not save the window theme.", { cause: error });
  }
  return theme;
}

export function nativeThemeSource(theme: WindowTheme): "system" | "light" | "dark" {
  return theme === "tokyo-night" ? "dark" : theme;
}
