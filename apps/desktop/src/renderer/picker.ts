import type { ModelOptionInfo, ModelSettingSource, SessionModelsInfo } from "@coop/daemon";
import { displayText, NOTE_TEXT_MAX } from "./display-text.ts";
import { h, type VNode } from "./dom.ts";
import { activeCard, type ViewState } from "./state.ts";

/**
 * The model picker: a small menu under the top bar's model chip, and the read-only "model settings"
 * listing in the side panel. Pure state and views; app.ts binds them to the page.
 *
 * The menu never sits over an approval card: it does not open while a card is waiting, and it closes the
 * moment one is drawn (app.ts). Its keys act only while no card is on screen (keys.ts). Picking never
 * answers anything: it posts `{ modelId, reasoning }` for the next turn, and the daemon refuses it while a
 * turn runs.
 */

/**
 * Whether the menu may not be open now: a card waits in the live state, or one is drawn and settling,
 * or one takes keys. The page then refuses to open the menu, or closes it, so it never covers a card.
 */
export function menuBlocked(live: ViewState, keys: { settling: boolean; keysFor: string }): boolean {
  return activeCard(live) !== null || keys.settling || keys.keysFor !== "";
}

/** An open menu: which list the keys move in, where, and the model whose levels are listed. */
export interface MenuState {
  section: "model" | "level";
  modelIndex: number;
  levelIndex: number;
  /** The model the level list belongs to (not picked until a level is chosen). */
  draft: string | undefined;
}

export type MenuKey = "up" | "down" | "left" | "right" | "enter" | "escape";

export interface Pick {
  modelId: string;
  reasoning: string;
}

const LEVEL_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** The model and level the window shows as in use: the pending pick, else the session's. */
function shown(state: ViewState): { modelId: string; reasoning: string } | undefined {
  return state.pendingModel ?? state.model;
}

/** The level of `option` to put the keys on: the one in use when it has it, else the nearest (lower on a tie). */
function levelIndexFor(option: ModelOptionInfo | undefined, wanted: string | undefined): number {
  if (!option || option.levels.length === 0) return 0;
  const exact = wanted === undefined ? -1 : option.levels.indexOf(wanted);
  if (exact >= 0) return exact;
  const at = LEVEL_ORDER.indexOf(wanted ?? "medium");
  let best = 0;
  let bestDistance = Infinity;
  option.levels.forEach((level, i) => {
    const d = Math.abs(LEVEL_ORDER.indexOf(level) - at);
    if (d < bestDistance) {
      best = i;
      bestDistance = d;
    }
  });
  return best;
}

/** A menu opened on the model in use (or the first one offered), on the level in use. */
export function openMenu(info: SessionModelsInfo | undefined, state: ViewState): MenuState {
  const options = info?.options ?? [];
  const current = shown(state);
  const at = Math.max(0, options.findIndex((o) => o.modelId === current?.modelId));
  return { section: "model", modelIndex: at, levelIndex: levelIndexFor(options[at], current?.reasoning), draft: options[at]?.modelId };
}

/** The menu again after the offered list changed (a fresh models answer): it keeps its model when still offered. */
export function reconcileMenu(menu: MenuState, info: SessionModelsInfo | undefined, state: ViewState): MenuState {
  const options = info?.options ?? [];
  const at = options.findIndex((o) => o.modelId === menu.draft);
  if (at < 0) return openMenu(info, state);
  const levels = options[at]!.levels;
  return { ...menu, modelIndex: at, levelIndex: Math.min(menu.levelIndex, Math.max(0, levels.length - 1)) };
}

/** Puts the level list on `modelId` (a click on a model row, or Enter on one). */
export function selectModel(menu: MenuState, info: SessionModelsInfo | undefined, modelId: string, state: ViewState): MenuState {
  const options = info?.options ?? [];
  const at = options.findIndex((o) => o.modelId === modelId);
  if (at < 0) return menu;
  return { section: "level", modelIndex: at, levelIndex: levelIndexFor(options[at], shown(state)?.reasoning), draft: modelId };
}

/** A level of the draft model, chosen by click: the pick, or nothing when that level is not offered. */
export function pickLevel(menu: MenuState, info: SessionModelsInfo | undefined, level: string): Pick | undefined {
  const option = info?.options.find((o) => o.modelId === menu.draft);
  return option && option.levels.includes(level) ? { modelId: option.modelId, reasoning: level } : undefined;
}

/**
 * One menu key: ↑/↓ move in the list, Enter (or →) on a model shows its levels, Enter on a level picks
 * model and level, ← goes back to the models, Esc closes. Returns the menu (null: closed) and the pick.
 */
export function menuKey(menu: MenuState, info: SessionModelsInfo | undefined, key: MenuKey, state: ViewState): { menu: MenuState | null; pick?: Pick } {
  if (key === "escape") return { menu: null };
  const options = info?.options ?? [];
  if (options.length === 0) return { menu };
  const clamp = (n: number, len: number) => Math.max(0, Math.min(len - 1, n));
  if (menu.section === "model") {
    if (key === "up" || key === "down") {
      const modelIndex = clamp(menu.modelIndex + (key === "up" ? -1 : 1), options.length);
      return { menu: { ...menu, modelIndex, draft: options[modelIndex]!.modelId, levelIndex: levelIndexFor(options[modelIndex], shown(state)?.reasoning) } };
    }
    if (key === "enter" || key === "right") return { menu: selectModel(menu, info, options[menu.modelIndex]!.modelId, state) };
    return { menu };
  }
  const option = options[menu.modelIndex];
  if (!option) return { menu };
  if (key === "up" || key === "down") return { menu: { ...menu, levelIndex: clamp(menu.levelIndex + (key === "up" ? -1 : 1), option.levels.length) } };
  if (key === "left") return { menu: { ...menu, section: "model" } };
  if (key === "enter") {
    const level = option.levels[menu.levelIndex];
    return level === undefined ? { menu } : { menu: null, pick: { modelId: option.modelId, reasoning: level } };
  }
  return { menu };
}

/** The chip's text: "gpt-6.2-sol · medium", or the pick still waiting for the daemon, marked pending. */
export function modelChipText(state: ViewState): string {
  if (state.pendingModel) return `${modelText(state.pendingModel)} · pending`;
  return state.model ? modelText(state.model) : "";
}

/**
 * A model and level as the window draws them. The daemon's text is drawn as text (never markup), and on
 * one line: hidden characters are written out and the length is bounded (`displayText`), so a malformed
 * catalog id cannot draw extra rows, turn text around, or push "pending" out of the chip.
 */
function modelText(m: { modelId: string; reasoning: string }): string {
  return `${idText(m.modelId)} · ${displayText(m.reasoning, LEVEL_TEXT_MAX)}`;
}
const ID_TEXT_MAX = 130;
const LEVEL_TEXT_MAX = 24;
const idText = (id: string) => displayText(id, ID_TEXT_MAX);

/** The top bar's note next to the chip: the fallback in words, when the session runs on one. */
export function modelNoteText(info: SessionModelsInfo | undefined): string {
  return info?.fallback ? displayText(info.fallback) : "";
}

/**
 * The chat notice for a pick the daemon refused (`POST /model` answered `status`, or 0 for no answer).
 * The daemon's error is drawn on one line through `displayText`, like every other daemon string here:
 * the notice keeps line breaks (`white-space: pre-wrap`), so raw newlines, direction overrides or control
 * characters from a non-standard daemon would otherwise reach the page as they are.
 */
export function modelRefusedText(status: number, body: unknown): string {
  const error = typeof body === "object" && body !== null ? (body as { error?: unknown }).error : undefined;
  return `Model not changed (${status || "no answer"})${typeof error === "string" ? `: ${displayText(error, NOTE_TEXT_MAX)}` : "."}`;
}

/** The chat notice for an accepted pick that could not be saved as the person's choice, or undefined when there is none. */
export function rememberProblemText(reply: { remembered?: unknown; rememberProblem?: unknown }): string | undefined {
  if (reply.remembered || typeof reply.rememberProblem !== "string" || reply.rememberProblem === "") return undefined;
  return displayText(reply.rememberProblem, NOTE_TEXT_MAX);
}

/** The levels part of a clarity line; never an empty list (a model without a level is not offered). */
function levelsLine(levels: readonly string[]): string {
  if (levels.length === 0) return "no reasoning level within the cap";
  return levels.length === 1 && levels[0] === "off" ? "no reasoning" : `reasoning ${levels.join(", ")}`;
}

/** One plain line of what the catalog says about a model: its context window if given, and its levels. No prices. */
export function clarityLine(option: ModelOptionInfo): string {
  const parts: string[] = [];
  if (option.contextWindow !== undefined) {
    const k = option.contextWindow / 1000;
    parts.push(`${Number.isInteger(k) ? k : k.toFixed(1)}k-token context`);
  }
  parts.push(levelsLine(option.levels));
  return displayText(parts.join(" · "));
}

const sourceWord = (source: ModelSettingSource) => (source === "default" ? "built-in" : source === "pack" ? "pack" : "yours");

/** The open menu: the models offered, the levels of the one under the keys, and what a pick does. */
export function renderMenu(menu: MenuState, info: SessionModelsInfo | undefined, state: ViewState): VNode[] {
  const current = state.model;
  const out: VNode[] = [
    h("div", { class: "mh" }, "model for your next message"),
    h("div", { class: "dim small0", "data-menu-applies": "" }, "Applies from your next message; a turn that is running keeps its model."),
  ];
  if (!info) return [...out, h("div", { class: "dim" }, "Reading the live catalog…")];
  // This window's own view counts too: a turn another client started shows here before the next models answer.
  if (info.busy || state.busy) out.push(h("div", { class: "y small0", "data-menu-busy": "" }, "A turn is running: a pick is refused until it ends."));
  if (info.unavailable) out.push(h("div", { class: "r small0", "data-menu-unavailable": "" }, displayText(info.unavailable)));
  out.push(
    h(
      "div",
      { role: "listbox", "aria-label": "models", class: "ml" },
      ...info.options.map((o, i) =>
        h(
          "button",
          {
            type: "button",
            class: `mrow${menu.section === "model" && menu.modelIndex === i ? " kf" : ""}${menu.draft === o.modelId ? " on" : ""}`,
            role: "option",
            "aria-selected": menu.draft === o.modelId ? "true" : "false",
            "data-action": "pick-model",
            "data-id": o.modelId,
            "data-model-row": o.modelId,
          },
          h("span", { class: "mn" }, `${current?.modelId === o.modelId ? "● " : "  "}${idText(o.modelId)}`),
          o.isDefault ? h("span", { class: "dim" }, " default") : null,
          h("span", { class: "dim mc", "data-clarity": "" }, clarityLine(o)),
        ),
      ),
    ),
  );
  const draft = info.options.find((o) => o.modelId === menu.draft);
  if (draft) {
    out.push(
      h("div", { class: "dim small0 gap0" }, `reasoning for ${idText(draft.modelId)}`),
      h(
        "div",
        { role: "listbox", "aria-label": "reasoning", class: "ml lv" },
        ...draft.levels.map((level, i) =>
          h(
            "button",
            {
              type: "button",
              class: `mrow${menu.section === "level" && menu.levelIndex === i ? " kf" : ""}`,
              role: "option",
              "aria-selected": current?.modelId === draft.modelId && current.reasoning === level ? "true" : "false",
              "data-action": "pick-level",
              "data-id": level,
              "data-level-row": level,
            },
            `${current?.modelId === draft.modelId && current.reasoning === level ? "● " : "  "}${displayText(level, LEVEL_TEXT_MAX)}`,
          ),
        ),
      ),
    );
  }
  out.push(h("div", { class: "dim small0 gap0" }, "↑↓ move · Enter choose · ← back · Esc close. Saved as your choice for this client, never in the pack."));
  return out;
}

/** The side panel's "model settings": read-only; each value with where it comes from, and how to change it. */
export function renderModelSettings(info: SessionModelsInfo | undefined, state: ViewState): VNode[] {
  const row = (n: string, v: string, src?: ModelSettingSource, attrs: Record<string, string> = {}) =>
    h("div", { class: "row", ...attrs }, h("span", { class: "n" }, displayText(n)), h("span", { class: "v" }, displayText(v), src ? h("span", { class: "dim" }, ` · ${sourceWord(src)}`) : null));
  const out: VNode[] = [h("div", { class: "h3 gap", "data-model-settings": "" }, "model settings ", h("span", {}, "read-only"))];
  out.push(row("in use", modelChipText(state) || "none", undefined, { "data-setting": "in-use" }));
  if (!info) return out;
  if (info.fallback) out.push(h("div", { class: "y small0", "data-fallback": "" }, modelNoteText(info)));
  const names: Record<string, string> = { allow: "allowed", default: "default", reasoning_default: "reasoning", reasoning_max: "reasoning cap" };
  for (const s of info.settings) out.push(row(names[s.name] ?? s.name, s.value, s.source, { "data-setting": s.name }));
  out.push(h("div", { class: "h3 gap" }, "roles ", h("span", {}, "configuration only")));
  for (const r of info.roles) {
    const value = `${r.model ? idText(r.model) : "—"} · ${displayText(r.reasoning, LEVEL_TEXT_MAX)}${r.configurationOnly ? ` · ${r.enabled ? "on" : "off"}` : ""}`;
    out.push(
      h(
        "div",
        {
          class: "row",
          "data-role-row": r.role,
          title: `model: ${sourceWord(r.modelSource)} · reasoning: ${sourceWord(r.reasoningSource)}${r.configurationOnly ? ` · enabled: ${sourceWord(r.enabledSource)}` : ""}`,
        },
        h("span", { class: "n" }, displayText(r.role)),
        h("span", { class: "v" }, value),
      ),
      // Where each value comes from, shown (not only on hover): every effective value has its source.
      h(
        "div",
        { class: "dim small0 rsrc", "data-role-sources": r.role },
        `model ${sourceWord(r.modelSource)} · reasoning ${sourceWord(r.reasoningSource)}${r.configurationOnly ? ` · ${r.enabled ? "on" : "off"} ${sourceWord(r.enabledSource)}` : ""}`,
      ),
    );
  }
  out.push(h("div", { class: "dim small0" }, "Only main runs today. Explorer, reviewer and light are settings for later; nothing starts them."));
  for (const note of info.notes) out.push(h("div", { class: "y small0", "data-model-note": "" }, displayText(note, NOTE_TEXT_MAX)));
  out.push(
    h("div", { class: "dim small0 gap0" }, `Team limits: edit ${displayText(info.files.pack)}. Your own: ${displayText(info.files.user)}. This panel edits neither; a pick saves only your choice.`),
    h("div", { class: "actions" }, h("button", { type: "button", class: "btn", "data-action": "model-menu" }, "Change model ", h("kbd", {}, "^M"))),
  );
  return out;
}
