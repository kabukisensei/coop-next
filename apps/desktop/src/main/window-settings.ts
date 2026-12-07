import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { replaceFile } from "@coop/config";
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

async function removeTemp(file: string): Promise<void> {
  // fs.rm only applies its built-in retries in recursive mode. This path is a single file.
  for (let attempt = 0; ; attempt++) {
    try {
      return await fs.promises.rm(file, { force: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== "win32" || attempt >= 5 || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) throw error;
      await delay(50 * (attempt + 1));
    }
  }
}

export async function saveTheme(file: string, theme: unknown): Promise<WindowTheme> {
  if (!isWindowTheme(theme)) throw new Error("Invalid window theme.");
  const temp = `${file}.${randomUUID()}.tmp`;
  let created = false;
  try {
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    const handle = await fs.promises.open(temp, "wx", 0o600);
    created = true;
    try {
      await handle.writeFile(JSON.stringify({ theme }));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await replaceFile(temp, file);
  } catch (error) {
    if (created) {
      try {
        await removeTemp(temp);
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

export function windowBackground(theme: WindowTheme, osIsDark: boolean): string {
  if (theme === "tokyo-night") return "#1a1b26";
  if (theme === "dark" || (theme === "system" && osIsDark)) return "#1b1b1d";
  return "#fafafa";
}
