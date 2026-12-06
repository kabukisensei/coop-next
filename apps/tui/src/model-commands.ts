import { displayText, NOTE_TEXT_MAX, type ModelChangeResponse, type ModelOptionInfo, type SessionModelsInfo } from "@coop/daemon";

/**
 * `/model` and `/reasoning` in the terminal client: the same daemon routes as the window's picker
 * (`GET .../models`, `POST .../model`), so the same rules hold. A pick applies from the next message;
 * while a turn runs the daemon refuses it (409) and nothing is queued. Nothing here answers an approval.
 *
 * - `/model` lists what may be picked, the settings and where each comes from.
 * - `/model <id> [level]` picks a model (and level; without one, the level in use if the model has it).
 * - `/reasoning` shows the level in use and the levels of the model; `/reasoning <level>` changes it.
 *
 * Every string from the daemon (and every id a person typed) is printed through `displayText`: on one
 * line, hidden characters written out, bounded. A terminal never gets a raw escape (ANSI, OSC) from a
 * catalog or a note.
 */
export interface TuiDaemon {
  get(path: string): Promise<{ status: number; body: unknown }>;
  post(path: string, body: Record<string, unknown>): Promise<{ status: number; body: unknown }>;
}

export type ModelCommand =
  | { kind: "list" }
  | { kind: "model"; modelId: string; reasoning?: string }
  | { kind: "reasoning"; level?: string }
  | { kind: "usage"; text: string };

/** Parses a `/model` or `/reasoning` line; undefined for any other line. */
export function parseModelCommand(line: string): ModelCommand | undefined {
  const [command, ...args] = line.trim().split(/\s+/);
  if (command === "/model") {
    if (args.length === 0) return { kind: "list" };
    if (args.length > 2) return { kind: "usage", text: "Usage: /model, or /model <model id> [reasoning level]" };
    return { kind: "model", modelId: args[0]!, ...(args[1] ? { reasoning: args[1] } : {}) };
  }
  if (command === "/reasoning") {
    if (args.length > 1) return { kind: "usage", text: "Usage: /reasoning, or /reasoning <level>" };
    return { kind: "reasoning", ...(args[0] ? { level: args[0] } : {}) };
  }
  return undefined;
}

const SOURCE: Record<string, string> = { default: "built-in", pack: "pack", user: "yours" };
const t = (text: string) => displayText(text);
const src = (source: string) => SOURCE[source] ?? t(source);
const levelsText = (levels: readonly string[]) => t(levels.join(", "));

function optionLine(o: ModelOptionInfo, currentId: string | undefined): string {
  const facts: string[] = [];
  if (o.contextWindow !== undefined) facts.push(`${o.contextWindow / 1000}k-token context`);
  facts.push(o.levels.length === 0 ? "no reasoning level within the cap" : o.levels.length === 1 && o.levels[0] === "off" ? "no reasoning" : `reasoning ${levelsText(o.levels)}`);
  return `${o.modelId === currentId ? "*" : " "} ${t(o.modelId)}${o.isDefault ? " (default)" : ""}: ${facts.join(" · ")}`;
}

/** The `/model` listing: in use, what may be picked, the settings and their sources, notes, and the rule. */
export function formatModelsInfo(info: SessionModelsInfo): string[] {
  const lines = [`Model in use: ${info.current ? `${t(info.current.modelId)} · ${t(info.current.reasoning)}` : "none"}`];
  if (info.fallback) lines.push(`  (${t(info.fallback)})`);
  if (info.unavailable) lines.push(`Nothing to pick: ${t(info.unavailable)}`);
  else lines.push("May be picked (applies from your next message; a turn that is running keeps its model):", ...info.options.map((o) => optionLine(o, info.current?.modelId)));
  if (info.busy) lines.push("A turn is running: a pick is refused until it ends.");
  lines.push("Settings (read-only here):", ...info.settings.map((s) => `  ${t(s.name)}: ${t(s.value)} (${SOURCE[s.source] ?? t(s.source)})`));
  lines.push(
    "Roles (configuration only; only main runs):",
    ...info.roles.flatMap((r) => [
      `  ${t(r.role)}: ${r.model ? t(r.model) : "-"} · ${t(r.reasoning)}${r.configurationOnly ? ` · ${r.enabled ? "on" : "off"}` : ""}`,
      `      from: model ${src(r.modelSource)} · reasoning ${src(r.reasoningSource)}${r.configurationOnly ? ` · enabled ${src(r.enabledSource)}` : ""}`,
    ]),
  );
  for (const note of info.notes) lines.push(`Note: ${displayText(note, NOTE_TEXT_MAX)}`);
  lines.push(`Team limits: ${t(info.files.pack)}. Your own: ${t(info.files.user)}.`);
  return lines;
}

async function readInfo(daemon: TuiDaemon, sessionId: string): Promise<SessionModelsInfo | string> {
  const res = await daemon.get(`/v1/sessions/${encodeURIComponent(sessionId)}/models`);
  if (res.status !== 200) return `Could not read the models (${res.status}): ${errorText(res.body)}`;
  return res.body as SessionModelsInfo;
}

/** The daemon's refusal line, as printed. */
function errorText(body: unknown): string {
  const error = (body as { error?: unknown } | null)?.error;
  return typeof error === "string" ? displayText(error, NOTE_TEXT_MAX) : "no answer";
}

async function pick(daemon: TuiDaemon, sessionId: string, modelId: string, reasoning: string): Promise<string[]> {
  const res = await daemon.post(`/v1/sessions/${encodeURIComponent(sessionId)}/model`, { modelId, reasoning });
  if (res.status !== 200) return [`Not changed (${res.status}): ${errorText(res.body)}`];
  const reply = res.body as ModelChangeResponse;
  return [
    `Model for your next message: ${t(reply.model.modelId)} · ${t(reply.model.reasoning)}.`,
    reply.remembered ? "Saved as your choice for this client (not in the pack)." : reply.rememberProblem ? displayText(reply.rememberProblem, NOTE_TEXT_MAX) : "Not saved as your choice.",
  ];
}

/** Runs a `/model` or `/reasoning` line against the daemon; the lines to print, or undefined for another line. */
export async function runModelCommand(line: string, daemon: TuiDaemon, sessionId: string): Promise<string[] | undefined> {
  const command = parseModelCommand(line);
  if (!command) return undefined;
  if (command.kind === "usage") return [command.text];
  const info = await readInfo(daemon, sessionId);
  if (typeof info === "string") return [info];
  if (command.kind === "list") return formatModelsInfo(info);
  if (command.kind === "model") {
    const option = info.options.find((o) => o.modelId === command.modelId);
    const level = command.reasoning ?? (option && info.current && option.levels.includes(info.current.reasoning) ? info.current.reasoning : undefined);
    if (level === undefined) {
      if (option && option.levels.length === 0) return [`${t(option.modelId)} has no reasoning level within the cap; it cannot be picked.`];
      return option
        ? [`${t(option.modelId)} does not have the level in use; name one: /model ${t(option.modelId)} <${t(option.levels.join("|"))}>`]
        : [`${t(command.modelId)} is not offered${info.unavailable ? `: ${t(info.unavailable)}` : ""}. /model lists what may be picked.`];
    }
    return pick(daemon, sessionId, command.modelId, level);
  }
  const current = info.current;
  const levels = info.options.find((o) => o.modelId === current?.modelId)?.levels ?? [];
  if (command.level === undefined || !current) {
    return [`Reasoning in use: ${current ? t(current.reasoning) : "none"}${levels.length && current ? ` (${t(current.modelId)} offers ${levelsText(levels)})` : ""}.`];
  }
  return pick(daemon, sessionId, current.modelId, command.level);
}
