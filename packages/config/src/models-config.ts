import crypto from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { shownValue } from "./shown.ts";

/** Reasoning levels as pi-ai names them, lowest first. */
export const REASONING_LEVEL_NAMES = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ReasoningLevelName = (typeof REASONING_LEVEL_NAMES)[number];

/**
 * The model roles a pack or a person may configure. Configuration only in this version: the main
 * conversation uses `main`; no explorer, reviewer or light subagent is ever started.
 */
export const MODEL_ROLE_NAMES = ["main", "explorer", "reviewer", "light"] as const;
export type ModelRoleName = (typeof MODEL_ROLE_NAMES)[number];

export interface ModelRoleSettings {
  model?: string;
  reasoning?: ReasoningLevelName;
  enabled?: boolean;
}

/**
 * The `models:` section of a client pack (`.coop/project.yml`) or of a person's own settings for a
 * client (`user-config.json` in the client directory). Same shape in both; a person's settings can only
 * narrow what the pack allows (resolved in `@coop/runtime`).
 */
export interface ModelsSettings {
  /** Model ids that may be picked; absent or empty: every model of the live catalog. */
  allow?: string[];
  default?: string;
  reasoning_default?: ReasoningLevelName;
  reasoning_max?: ReasoningLevelName;
  roles?: Partial<Record<ModelRoleName, ModelRoleSettings>>;
}

/** A model id as packs and requests may spell it. */
export const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const SECTION_KEYS = ["allow", "default", "reasoning_default", "reasoning_max", "roles"] as const;
const ROLE_KEYS = ["model", "reasoning", "enabled"] as const;

/** `a` is at most `b` in the order of `REASONING_LEVEL_NAMES`. */
export function levelAtMost(a: ReasoningLevelName, b: ReasoningLevelName): boolean {
  return REASONING_LEVEL_NAMES.indexOf(a) <= REASONING_LEVEL_NAMES.indexOf(b);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function keyShown(key: string): string {
  return /^[A-Za-z0-9_-]{1,64}$/.test(key) ? key : shownValue(key);
}

/**
 * Checks a `models:` section and returns a copy holding only its known fields. Fails closed: an unknown
 * key, an unknown role name, a value of the wrong type, a malformed model id, or a section that
 * contradicts itself (a default outside its own `allow`, a reasoning default above its own
 * `reasoning_max`, a disabled main role) throws `fail(detail)`. `at` names the section in messages.
 */
export function validateModelsSection(raw: unknown, at: string, fail: (detail: string) => Error): ModelsSettings {
  if (!isRecord(raw)) throw fail(`${at} must be a mapping`);
  for (const key of Object.keys(raw)) {
    if (!(SECTION_KEYS as readonly string[]).includes(key)) {
      throw fail(`${at}.${keyShown(key)} is not a known setting (${SECTION_KEYS.join(", ")})`);
    }
  }
  const modelId = (value: unknown, field: string): string => {
    if (typeof value !== "string" || !MODEL_ID_PATTERN.test(value)) {
      throw fail(`${field} must be a model id (letters, digits, '.', '_', ':' or '-'; at most 128)`);
    }
    return value;
  };
  const level = (value: unknown, field: string): ReasoningLevelName => {
    if (typeof value !== "string" || !(REASONING_LEVEL_NAMES as readonly string[]).includes(value)) {
      throw fail(`${field} must be one of ${REASONING_LEVEL_NAMES.join(", ")}`);
    }
    return value as ReasoningLevelName;
  };
  const out: ModelsSettings = {};
  if (raw.allow !== undefined) {
    if (!Array.isArray(raw.allow)) throw fail(`${at}.allow must be a list of model ids`);
    out.allow = [...new Set(raw.allow.map((v, i) => modelId(v, `${at}.allow[${i}]`)))];
  }
  if (raw.default !== undefined) out.default = modelId(raw.default, `${at}.default`);
  if (raw.reasoning_default !== undefined) out.reasoning_default = level(raw.reasoning_default, `${at}.reasoning_default`);
  if (raw.reasoning_max !== undefined) out.reasoning_max = level(raw.reasoning_max, `${at}.reasoning_max`);
  const allowed = (id: string) => out.allow === undefined || out.allow.length === 0 || out.allow.includes(id);
  const capped = (l: ReasoningLevelName) => out.reasoning_max === undefined || levelAtMost(l, out.reasoning_max);
  if (out.default !== undefined && !allowed(out.default)) {
    throw fail(`${at}.default ${shownValue(out.default)} is not in ${at}.allow`);
  }
  if (out.reasoning_default !== undefined && !capped(out.reasoning_default)) {
    throw fail(`${at}.reasoning_default ${out.reasoning_default} is above ${at}.reasoning_max ${out.reasoning_max}`);
  }
  if (raw.roles !== undefined) {
    if (!isRecord(raw.roles)) throw fail(`${at}.roles must be a mapping`);
    const roles: NonNullable<ModelsSettings["roles"]> = {};
    for (const [name, value] of Object.entries(raw.roles)) {
      if (!(MODEL_ROLE_NAMES as readonly string[]).includes(name)) {
        throw fail(`${at}.roles.${keyShown(name)} is not a known role (${MODEL_ROLE_NAMES.join(", ")})`);
      }
      const field = `${at}.roles.${name}`;
      if (!isRecord(value)) throw fail(`${field} must be a mapping`);
      for (const key of Object.keys(value)) {
        if (!(ROLE_KEYS as readonly string[]).includes(key)) {
          throw fail(`${field}.${keyShown(key)} is not a known role setting (${ROLE_KEYS.join(", ")})`);
        }
      }
      const role: ModelRoleSettings = {};
      if (value.model !== undefined) role.model = modelId(value.model, `${field}.model`);
      if (value.reasoning !== undefined) role.reasoning = level(value.reasoning, `${field}.reasoning`);
      if (value.enabled !== undefined) {
        if (typeof value.enabled !== "boolean") throw fail(`${field}.enabled must be true or false`);
        role.enabled = value.enabled;
      }
      if (role.model !== undefined && !allowed(role.model)) throw fail(`${field}.model ${shownValue(role.model)} is not in ${at}.allow`);
      if (role.reasoning !== undefined && !capped(role.reasoning)) {
        throw fail(`${field}.reasoning ${role.reasoning} is above ${at}.reasoning_max ${out.reasoning_max}`);
      }
      if (name === "main" && role.enabled === false) throw fail(`${field}.enabled cannot be false: the main role is the conversation itself`);
      roles[name as ModelRoleName] = role;
    }
    out.roles = roles;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// A person's own settings for one client: `<client dir>/user-config.json`
// ---------------------------------------------------------------------------------------------

/** The file name of a person's own settings, in the client directory (never in the repository). */
export const USER_CONFIG_FILE = "user-config.json";

/** Largest `user-config.json` read. */
export const MAX_USER_CONFIG_BYTES = 64 * 1024;

/** Why a person's own settings file could not be used. Fails closed like the pack. */
export class UserConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UserConfigError";
  }
}

export interface UserConfig {
  models?: ModelsSettings;
}

const userInvalid = (detail: string) => new UserConfigError(`Invalid ${USER_CONFIG_FILE} in this client's folder: ${detail}`);

/** Checks a parsed `user-config.json`: a mapping whose only key is `models`. */
export function validateUserConfig(raw: unknown): UserConfig {
  if (!isRecord(raw)) throw userInvalid("the file must hold a JSON object");
  for (const key of Object.keys(raw)) {
    if (key !== "models") throw userInvalid(`${keyShown(key)} is not a known setting (models)`);
  }
  return raw.models === undefined ? {} : { models: validateModelsSection(raw.models, "models", userInvalid) };
}

/**
 * Reads `<clientDir>/user-config.json`: absent is empty; anything unreadable or invalid throws
 * `UserConfigError`. Read as the pack is (`readPackFile`): only a regular file (a link, FIFO or device is
 * refused before it is opened, and checked again on the open handle, so a swap in between is caught),
 * and never more than `MAX_USER_CONFIG_BYTES` bytes, however the file changed since it was checked.
 */
export async function loadUserConfig(clientDir: string): Promise<UserConfig> {
  const file = path.join(clientDir, USER_CONFIG_FILE);
  const tooLarge = () => userInvalid(`it is larger than ${MAX_USER_CONFIG_BYTES} bytes`);
  let text: string;
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile()) throw userInvalid("it is not a regular file");
    if (stat.size > MAX_USER_CONFIG_BYTES) throw tooLarge();
    // O_NONBLOCK: a FIFO swapped in does not wait for a writer. O_NOFOLLOW (POSIX): nor is a link followed.
    const handle = await fs.open(file, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0) | (fsConstants.O_NOFOLLOW ?? 0));
    try {
      if (!(await handle.stat()).isFile()) throw userInvalid("it is not a regular file");
      const buf = Buffer.alloc(MAX_USER_CONFIG_BYTES + 1);
      let total = 0;
      for (;;) {
        const { bytesRead } = await handle.read(buf, total, buf.length - total, null);
        if (bytesRead === 0) break;
        total += bytesRead;
        if (total > MAX_USER_CONFIG_BYTES) throw tooLarge();
      }
      text = buf.subarray(0, total).toString("utf8");
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof UserConfigError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return {};
    if (code === "ELOOP") throw userInvalid("it is not a regular file");
    throw new UserConfigError(`Cannot read ${USER_CONFIG_FILE} in this client's folder (${code ?? "unreadable"}).`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw userInvalid("it is not valid JSON");
  }
  return validateUserConfig(raw);
}

/**
 * Remembers a person's model pick for this client: `models.default` and `models.reasoning_default` in
 * `<clientDir>/user-config.json`, every other setting kept as it is. `roles.main.model` and
 * `roles.main.reasoning` stand for `default` and `reasoning_default` and come first, so when the person
 * set them they are updated to the pick too (a remembered pick is never shadowed). Never touches the
 * pack. The file is read and validated first (an invalid file is left alone and the save fails), then
 * replaced whole (write, then rename).
 */
export async function saveUserModelChoice(
  clientDir: string,
  choice: { modelId: string; reasoning: ReasoningLevelName },
  io: ReplaceFileIo = {},
): Promise<void> {
  const current = await loadUserConfig(clientDir);
  const models: ModelsSettings = { ...(current.models ?? {}), default: choice.modelId, reasoning_default: choice.reasoning };
  const main = models.roles?.main;
  if (main && (main.model !== undefined || main.reasoning !== undefined)) {
    models.roles = {
      ...models.roles,
      main: { ...main, ...(main.model !== undefined ? { model: choice.modelId } : {}), ...(main.reasoning !== undefined ? { reasoning: choice.reasoning } : {}) },
    };
  }
  // What is written must load again: a person's own allow or cap the pick does not fit is refused here
  // (the daemon checks the pick against the effective settings first, so this is a last guard).
  validateUserConfig({ models });
  const file = path.join(clientDir, USER_CONFIG_FILE);
  await fs.mkdir(clientDir, { recursive: true });
  const tmp = `${file}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  try {
    await fs.writeFile(tmp, `${JSON.stringify({ ...current, models }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await replaceFile(tmp, file, io);
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** How `replaceFile` renames, on which platform, and how it waits between tries (tests replace them). */
export interface ReplaceFileIo {
  rename?: (from: string, to: string) => Promise<void>;
  platform?: NodeJS.Platform;
  wait?: (ms: number) => Promise<void>;
}

/** Waits between tries on Windows, in milliseconds: about a third of a second in all. */
const REPLACE_RETRY_MS = [10, 20, 40, 80, 160];

/**
 * Renames `from` over `to`. On Windows a rename over a file another process holds for a moment (a virus
 * scanner, an indexer, a concurrent read) fails with EPERM, EBUSY or EACCES; it is tried again a few
 * times before the error is the answer. Elsewhere, and for any other error, the first answer stands.
 */
export async function replaceFile(from: string, to: string, io: ReplaceFileIo = {}): Promise<void> {
  const rename = io.rename ?? ((a: string, b: string) => fs.rename(a, b));
  const platform = io.platform ?? process.platform;
  const wait = io.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 0; ; attempt++) {
    try {
      return await rename(from, to);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const transient = platform === "win32" && (code === "EPERM" || code === "EBUSY" || code === "EACCES");
      const delay = REPLACE_RETRY_MS[attempt];
      if (!transient || delay === undefined) throw error;
      await wait(delay);
    }
  }
}
