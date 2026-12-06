/**
 * Model settings as they apply: the built-in default, then the client pack's `models:` section, then a
 * person's own (`user-config.json` in the client directory). A pack may only restrict; a person's
 * settings may only restrict further. Every value says where it came from, and every setting that was
 * set but could not apply says why (`notes`): nothing is decided without a word.
 *
 * Roles other than `main` are configuration only in this version: they are resolved and shown, and no
 * explorer, reviewer or light subagent is ever started from them.
 */
import { getSupportedThinkingLevels, type Api, type Model, type Models } from "@earendil-works/pi-ai";
import { levelAtMost, MODEL_ID_PATTERN, MODEL_ROLE_NAMES, REASONING_LEVEL_NAMES, type ModelRoleName, type ModelsSettings } from "@coop/config";
import { orderByDefaultPolicy, type ReasoningLevel } from "./model-router.ts";

/** One model of a catalog, as the picker and the checks need it. */
export interface CatalogModel {
  modelId: string;
  /** Reasoning levels the model supports (pi-ai's `getSupportedThinkingLevels`), lowest first. */
  levels: ReasoningLevel[];
  /** Context window in tokens, when the catalog gives one. */
  contextWindow?: number;
}

export function catalogEntry(model: Model<Api>): CatalogModel {
  const levels = getSupportedThinkingLevels(model);
  return {
    modelId: model.id,
    levels: REASONING_LEVEL_NAMES.filter((l) => levels.includes(l)),
    ...(Number.isFinite(model.contextWindow) && model.contextWindow > 0 ? { contextWindow: model.contextWindow } : {}),
  };
}

/**
 * A catalog's models as the picker may use them. Catalog text is untrusted: an entry whose id is not a
 * model id (`MODEL_ID_PATTERN`: no line break, escape, invisible or direction character, at most 128) is
 * left out, fail closed, so it is never offered, never a fallback, and never echoed. `seen.dropped`
 * counts what was left out (the settings panel gives the count, never the text).
 */
function usableCatalog(list: readonly Model<Api>[], seen: { dropped: number } | undefined): CatalogModel[] {
  const out: CatalogModel[] = [];
  for (const model of list) {
    if (typeof model.id === "string" && MODEL_ID_PATTERN.test(model.id)) out.push(catalogEntry(model));
    else if (seen) seen.dropped++;
  }
  return out;
}

/** The provider's last-known catalog (sync; the full list, whoever is signed in). */
export function lastKnownCatalog(models: Models, provider: string, seen?: { dropped: number }): CatalogModel[] {
  return usableCatalog(models.getModels(provider), seen);
}

/**
 * The live catalog for the signed-in account: pi-ai's `getAvailable` (the provider's models once its
 * sign-in is configured, filtered by the provider's own per-credential policy when it has one). Empty
 * when nobody is signed in or the sign-in cannot be read.
 */
export async function accountCatalog(models: Models, provider: string, seen?: { dropped: number }): Promise<CatalogModel[]> {
  try {
    return usableCatalog((await models.getAvailable(provider)).filter((m) => m.provider === provider), seen);
  } catch {
    return [];
  }
}

export type SettingSource = "default" | "pack" | "user";

export interface Setting<T> {
  value: T;
  source: SettingSource;
}

export interface RoleSetting {
  /** The role's model; for a role that names none, the main role's model. */
  model: Setting<string | undefined>;
  reasoning: Setting<ReasoningLevel>;
  enabled: Setting<boolean>;
}

export interface EffectiveModelSettings {
  /** Model ids that may be picked; `null`: every model of the catalog. */
  allow: Setting<string[] | null>;
  /**
   * The default model of a new session (the main role's): `wanted` is the first one a layer named, `value`
   * the one used. When they differ, `why` says so in words ("gpt-6.2-sol unavailable; using gpt-6.1-sol").
   * Undefined when no model of the catalog may be used.
   */
  defaultModel: (Setting<string> & { wanted: string; why?: string }) | undefined;
  reasoningDefault: Setting<ReasoningLevel>;
  reasoningMax: Setting<ReasoningLevel>;
  roles: Record<ModelRoleName, RoleSetting>;
  /** Settings that were set and could not apply, each with why. */
  notes: string[];
  /**
   * Why no model of the catalog can be used, when none can (and the catalog is not empty): none is
   * allowed (`allow`), or every allowed one has no level within `reasoning_max` (`cap`). In words.
   */
  noModel?: { cause: "allow" | "cap"; why: string };
}

/** Built-in levels of the roles that are configuration only (their intended use: docs/DESIGN.md §8). */
const ROLE_REASONING_DEFAULT: Record<Exclude<ModelRoleName, "main">, ReasoningLevel> = { explorer: "low", reviewer: "high", light: "low" };

export interface ResolveModelSettingsInput {
  catalog: readonly CatalogModel[];
  /** The host's own default: its model (wanted, before any fallback) and reasoning level. */
  builtIn: { model?: string | undefined; reasoning?: ReasoningLevel | undefined };
  pack?: ModelsSettings | undefined;
  user?: ModelsSettings | undefined;
}

const nonEmpty = (list: string[] | undefined) => (list && list.length > 0 ? list : undefined);

export function resolveModelSettings(input: ResolveModelSettingsInput): EffectiveModelSettings {
  const { catalog, builtIn } = input;
  const pack = input.pack ?? {};
  const user = input.user ?? {};
  const notes: string[] = [];

  // allow: the pack's list, narrowed by the person's; never widened.
  let allow: Setting<string[] | null> = { value: null, source: "default" };
  const packAllow = nonEmpty(pack.allow);
  const userAllow = nonEmpty(user.allow);
  if (packAllow) allow = { value: packAllow, source: "pack" };
  if (userAllow) {
    const inPack = packAllow ? userAllow.filter((id) => packAllow.includes(id)) : userAllow;
    const outside = userAllow.filter((id) => !inPack.includes(id));
    if (inPack.length === 0) {
      notes.push(`Your allow list (${userAllow.join(", ")}) names no model the pack allows: it is ignored.`);
    } else {
      allow = { value: inPack, source: "user" };
      if (outside.length > 0) notes.push(`Your allow list names ${outside.join(", ")}, which the pack does not allow: ignored.`);
    }
  }
  const allowed = (id: string) => allow.value === null || allow.value.includes(id);
  const inCatalog = (id: string) => catalog.some((m) => m.modelId === id);

  // reasoning_max: the lowest cap set; a person's higher cap does not lift the pack's.
  let reasoningMax: Setting<ReasoningLevel> = { value: "max", source: "default" };
  if (pack.reasoning_max) reasoningMax = { value: pack.reasoning_max, source: "pack" };
  // The same cap as the pack's stays the pack's: the person's setting changes nothing, so it is not its source.
  if (user.reasoning_max && !(reasoningMax.source === "pack" && user.reasoning_max === reasoningMax.value)) {
    if (levelAtMost(user.reasoning_max, reasoningMax.value)) reasoningMax = { value: user.reasoning_max, source: "user" };
    else notes.push(`Your reasoning_max ${user.reasoning_max} is above the pack's ${reasoningMax.value}: the pack's applies.`);
  }
  // A level above the cap becomes the cap, and then comes from wherever the cap does. Only a level a
  // layer set gets a note: a built-in level under a lower cap is the cap's doing, which its source shows.
  const cap = (level: Setting<ReasoningLevel>, what: string): Setting<ReasoningLevel> => {
    if (levelAtMost(level.value, reasoningMax.value)) return level;
    if (level.source !== "default") notes.push(`${what} ${level.value} is above reasoning_max ${reasoningMax.value}: ${reasoningMax.value} is used.`);
    return { value: reasoningMax.value, source: reasoningMax.source };
  };
  // A model fits when it supports at least one level within the cap: one that does not (gpt-6.2-sol
  // under reasoning_max off: it has no "off") is never a default, never offered, and never run.
  const fits = (id: string) => (catalog.find((m) => m.modelId === id)?.levels ?? []).some((l) => levelAtMost(l, reasoningMax.value));
  const noLevel = `has no level within reasoning_max ${reasoningMax.value}`;
  const allowedInCatalog = catalog.map((m) => m.modelId).filter(allowed);
  const unfit = allowedInCatalog.filter((id) => !fits(id));

  // The default model: the person's, then the pack's, then the built-in one; then the fallback order.
  const layers: { source: SettingSource; id: string | undefined; field: string }[] = [
    { source: "user", id: user.roles?.main?.model ?? user.default, field: user.roles?.main?.model ? "Your roles.main.model" : "Your default" },
    { source: "pack", id: pack.roles?.main?.model ?? pack.default, field: pack.roles?.main?.model ? "The pack's roles.main.model" : "The pack's default" },
    { source: "default", id: builtIn.model, field: "The built-in default" },
  ];
  let defaultModel: EffectiveModelSettings["defaultModel"];
  let firstMiss: { id: string; reason: string } | undefined;
  for (const layer of layers) {
    if (layer.id === undefined) continue;
    const reason = !allowed(layer.id)
      ? `not allowed by ${allow.source === "user" ? "your allow list" : "the pack"}`
      : !inCatalog(layer.id)
        ? "unavailable"
        : !fits(layer.id)
          ? noLevel
          : undefined;
    if (reason === undefined) {
      defaultModel = { value: layer.id, source: layer.source, wanted: firstMiss?.id ?? layer.id };
      break;
    }
    firstMiss ??= { id: layer.id, reason };
    const said = reason === "unavailable" ? "is not in the live catalog" : reason === noLevel ? reason : `is ${reason}`;
    if (layer.source !== "default") notes.push(`${layer.field} ${layer.id} ${said}: it is not used.`);
  }
  let noModel: EffectiveModelSettings["noModel"];
  if (defaultModel === undefined) {
    const candidates = orderByDefaultPolicy(allowedInCatalog.filter(fits));
    if (candidates[0] !== undefined) defaultModel = { value: candidates[0], source: "default", wanted: firstMiss?.id ?? candidates[0] };
    else if (allowedInCatalog.length > 0) {
      noModel = { cause: "cap", why: `reasoning_max ${reasoningMax.value} leaves no level for any model the settings allow (${allowedInCatalog.join(", ")}): nothing can be picked.` };
      notes.push(noModel.why);
    } else if (catalog.length > 0) {
      noModel = { cause: "allow", why: "No model of the live catalog is allowed: nothing can be picked." };
      notes.push(noModel.why);
    }
  }
  if (noModel === undefined && unfit.length > 0) {
    notes.push(`reasoning_max ${reasoningMax.value} leaves no level for ${unfit.join(", ")}: ${unfit.length === 1 ? "it is" : "they are"} not offered.`);
  }
  if (defaultModel && firstMiss && defaultModel.wanted !== defaultModel.value) {
    defaultModel.why = `${firstMiss.id} ${firstMiss.reason}; using ${defaultModel.value}`;
  }

  // The default reasoning level (the main role's), capped.
  let reasoningDefault: Setting<ReasoningLevel> = { value: builtIn.reasoning ?? "off", source: "default" };
  const packLevel = pack.roles?.main?.reasoning ?? pack.reasoning_default;
  const userLevel = user.roles?.main?.reasoning ?? user.reasoning_default;
  if (packLevel) reasoningDefault = { value: packLevel, source: "pack" };
  if (userLevel) reasoningDefault = { value: userLevel, source: "user" };
  reasoningDefault = cap(reasoningDefault, "The default reasoning");

  const roles = {} as Record<ModelRoleName, RoleSetting>;
  for (const name of MODEL_ROLE_NAMES) {
    if (name === "main") {
      roles.main = {
        model: { value: defaultModel?.value, source: defaultModel?.source ?? "default" },
        reasoning: reasoningDefault,
        enabled: { value: true, source: "default" },
      };
      continue;
    }
    const p = pack.roles?.[name] ?? {};
    const u = user.roles?.[name] ?? {};
    let model: Setting<string | undefined> = { value: defaultModel?.value, source: "default" };
    for (const [source, id] of [["pack", p.model], ["user", u.model]] as const) {
      if (id === undefined) continue;
      if (!allowed(id)) notes.push(`roles.${name}.model ${id} (${source}) is not allowed: the main model is shown instead.`);
      else if (!inCatalog(id)) notes.push(`roles.${name}.model ${id} (${source}) is not in the live catalog: the main model is shown instead.`);
      else if (!fits(id)) notes.push(`roles.${name}.model ${id} (${source}) ${noLevel}: the main model is shown instead.`);
      else model = { value: id, source };
    }
    let reasoning: Setting<ReasoningLevel> = { value: ROLE_REASONING_DEFAULT[name], source: "default" };
    if (p.reasoning) reasoning = { value: p.reasoning, source: "pack" };
    if (u.reasoning) reasoning = { value: u.reasoning, source: "user" };
    reasoning = cap(reasoning, `roles.${name}.reasoning`);
    // A person may turn a role off; never on where the pack turned it off.
    let enabled: Setting<boolean> = { value: false, source: "default" };
    if (p.enabled !== undefined) enabled = { value: p.enabled, source: "pack" };
    if (u.enabled !== undefined) {
      if (u.enabled && p.enabled === false) notes.push(`roles.${name}.enabled true (yours) is ignored: the pack turns ${name} off.`);
      else enabled = { value: u.enabled, source: "user" };
    }
    roles[name] = { model, reasoning, enabled };
  }

  return { allow, defaultModel, reasoningDefault, reasoningMax, roles, notes, ...(noModel ? { noModel } : {}) };
}

/**
 * The level used for `wanted` on a model that supports `levels`, at most `max`: `wanted` when it is
 * supported and within the cap, else the nearest such level (the lower one on a tie), as
 * `chooseReasoningLevel` does. Undefined when the model supports no level within the cap: such a model
 * cannot be used at all (never a level it does not support).
 */
export function fitReasoning(levels: readonly ReasoningLevel[], wanted: ReasoningLevel, max: ReasoningLevel): ReasoningLevel | undefined {
  const usable = levels.filter((l) => levelAtMost(l, max));
  if (usable.includes(wanted)) return wanted;
  const at = REASONING_LEVEL_NAMES.indexOf(wanted);
  let best: ReasoningLevel | undefined;
  let bestDistance = Infinity;
  for (const level of usable) {
    const distance = Math.abs(REASONING_LEVEL_NAMES.indexOf(level) - at);
    if (distance < bestDistance) {
      best = level;
      bestDistance = distance;
    }
  }
  return best;
}

/**
 * The model and level a new session starts with: the effective default model, and the effective default
 * level fitted to it (`fitReasoning`). The level is left unset when nothing named one (the host gave
 * none and no layer set one): such a session sends no reasoning option, as before.
 */
export function sessionStartChoice(
  settings: EffectiveModelSettings,
  catalog: readonly CatalogModel[],
  hostReasoning: ReasoningLevel | undefined,
): { modelId: string; reasoning?: ReasoningLevel } | undefined {
  const modelId = settings.defaultModel?.value;
  if (modelId === undefined) return undefined;
  if (settings.reasoningDefault.source === "default" && hostReasoning === undefined) return { modelId };
  const levels = catalog.find((m) => m.modelId === modelId)?.levels ?? ["off"];
  const reasoning = fitReasoning(levels, settings.reasoningDefault.value, settings.reasoningMax.value);
  return reasoning === undefined ? undefined : { modelId, reasoning };
}

/**
 * What may be picked now: the allowed models of `catalog`, in its order, each with its levels up to the
 * cap. A model with no level within the cap is not offered (never a row with no level to pick).
 */
export interface ModelOffer extends CatalogModel {
  isDefault: boolean;
}

export function offeredModels(catalog: readonly CatalogModel[], settings: EffectiveModelSettings): ModelOffer[] {
  return catalog
    .filter((m) => settings.allow.value === null || settings.allow.value.includes(m.modelId))
    .map((m) => ({ ...m, levels: m.levels.filter((l) => levelAtMost(l, settings.reasoningMax.value)), isDefault: m.modelId === settings.defaultModel?.value }))
    .filter((m) => m.levels.length > 0);
}

export type ModelChoiceRefusal = { status: 403 | 422; code: string; message: string };

/**
 * Whether `modelId` at `reasoning` may be picked: in `catalog` (the live catalog for the account),
 * allowed, and the level supported by that model and within the cap. A refusal says which, and that
 * nothing was changed.
 */
export function checkModelChoice(
  catalog: readonly CatalogModel[],
  settings: EffectiveModelSettings,
  modelId: string,
  reasoning: ReasoningLevel,
): ModelChoiceRefusal | undefined {
  const entry = catalog.find((m) => m.modelId === modelId);
  if (!entry) {
    return { status: 422, code: "model_unavailable", message: `${modelId} is not in the live catalog for this account; nothing was changed.` };
  }
  if (settings.allow.value !== null && !settings.allow.value.includes(modelId)) {
    const by = settings.allow.source === "user" ? "your own allow list" : "the pack";
    return { status: 403, code: "model_not_allowed", message: `${modelId} is not allowed by ${by} (allowed: ${settings.allow.value.join(", ")}); nothing was changed.` };
  }
  if (!entry.levels.includes(reasoning)) {
    return { status: 422, code: "reasoning_unsupported", message: `${modelId} does not support reasoning ${reasoning} (it supports ${entry.levels.join(", ")}); nothing was changed.` };
  }
  if (!levelAtMost(reasoning, settings.reasoningMax.value)) {
    const by = settings.reasoningMax.source === "user" ? "your own settings" : "the pack";
    return { status: 403, code: "reasoning_above_max", message: `Reasoning ${reasoning} is above the cap ${settings.reasoningMax.value} set by ${by}; nothing was changed.` };
  }
  return undefined;
}
