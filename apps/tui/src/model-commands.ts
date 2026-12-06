import type { ModelChangeResponse, ModelOptionInfo, SessionModelsInfo } from "@coop/daemon";

/**
 * `/model` and `/reasoning` in the terminal client: the same daemon routes as the window's picker
 * (`GET .../models`, `POST .../model`), so the same rules hold. A pick applies from the next message;
 * while a turn runs the daemon refuses it (409) and nothing is queued. Nothing here answers an approval.
 *
 * - `/model` lists what may be picked, the settings and where each comes from.
 * - `/model <id> [level]` picks a model (and level; without one, the level in use if the model has it).
 * - `/reasoning` shows the level in use and the levels of the model; `/reasoning <level>` changes it.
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

function optionLine(o: ModelOptionInfo, currentId: string | undefined): string {
  const facts: string[] = [];
  if (o.contextWindow !== undefined) facts.push(`${o.contextWindow / 1000}k-token context`);
  facts.push(o.levels.length === 1 && o.levels[0] === "off" ? "no reasoning" : `reasoning ${o.levels.join(", ")}`);
  return `${o.modelId === currentId ? "*" : " "} ${o.modelId}${o.isDefault ? " (default)" : ""}: ${facts.join(" · ")}`;
}

/** The `/model` listing: in use, what may be picked, the settings and their sources, notes, and the rule. */
export function formatModelsInfo(info: SessionModelsInfo): string[] {
  const lines = [`Model in use: ${info.current ? `${info.current.modelId} · ${info.current.reasoning}` : "none"}`];
  if (info.fallback) lines.push(`  (${info.fallback})`);
  if (info.unavailable) lines.push(`Nothing to pick: ${info.unavailable}`);
  else lines.push("May be picked (applies from your next message; a turn that is running keeps its model):", ...info.options.map((o) => optionLine(o, info.current?.modelId)));
  if (info.busy) lines.push("A turn is running: a pick is refused until it ends.");
  lines.push("Settings (read-only here):", ...info.settings.map((s) => `  ${s.name}: ${s.value} (${SOURCE[s.source] ?? s.source})`));
  lines.push(
    "Roles (configuration only; only main runs):",
    ...info.roles.map((r) => `  ${r.role}: ${r.model || "-"} · ${r.reasoning}${r.configurationOnly ? ` · ${r.enabled ? "on" : "off"}` : ""}`),
  );
  for (const note of info.notes) lines.push(`Note: ${note}`);
  lines.push(`Team limits: ${info.files.pack}. Your own: ${info.files.user}.`);
  return lines;
}

async function readInfo(daemon: TuiDaemon, sessionId: string): Promise<SessionModelsInfo | string> {
  const res = await daemon.get(`/v1/sessions/${encodeURIComponent(sessionId)}/models`);
  if (res.status !== 200) return `Could not read the models (${res.status}): ${(res.body as { error?: string } | null)?.error ?? "no answer"}`;
  return res.body as SessionModelsInfo;
}

async function pick(daemon: TuiDaemon, sessionId: string, modelId: string, reasoning: string): Promise<string[]> {
  const res = await daemon.post(`/v1/sessions/${encodeURIComponent(sessionId)}/model`, { modelId, reasoning });
  if (res.status !== 200) return [`Not changed (${res.status}): ${(res.body as { error?: string } | null)?.error ?? "no answer"}`];
  const reply = res.body as ModelChangeResponse;
  return [
    `Model for your next message: ${reply.model.modelId} · ${reply.model.reasoning}.`,
    reply.remembered ? "Saved as your choice for this client (not in the pack)." : (reply.rememberProblem ?? "Not saved as your choice."),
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
      return option
        ? [`${option.modelId} does not have the level in use; name one: /model ${option.modelId} <${option.levels.join("|")}>`]
        : [`${command.modelId} is not offered${info.unavailable ? `: ${info.unavailable}` : ""}. /model lists what may be picked.`];
    }
    return pick(daemon, sessionId, command.modelId, level);
  }
  const current = info.current;
  const levels = info.options.find((o) => o.modelId === current?.modelId)?.levels ?? [];
  if (command.level === undefined || !current) {
    return [`Reasoning in use: ${current?.reasoning ?? "none"}${levels.length ? ` (${current?.modelId} offers ${levels.join(", ")})` : ""}.`];
  }
  return pick(daemon, sessionId, current.modelId, command.level);
}
