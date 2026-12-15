/**
 * Charter eval adapter for a real model through pi-ai (not run in CI: it costs money). Each scenario is
 * one request: the charter as the system prompt, the scenario as the user message, and the tools a
 * session offers (ask_user with its real description, plus stand-ins for the reads and the gated calls).
 * The agent "asked" when its first response calls ask_user; `kind` is that call's kind. Fix round 1: a
 * response with no tool call whose text asks a question asked in prose (kind `prose`: never a valid
 * kind, and on a proceed or approval scenario a false ask), and an ask_user call the product would
 * refuse asked with kind `invalid` (nobody would have been asked the right question).
 */
import type { Context, Models, ThinkingLevel, Tool } from "@earendil-works/pi-ai";

import { ASK_USER_DESCRIPTION, validateAskUserCharterArgs } from "../../packages/tools-coop/src/ask-user.ts";
import type { CharterDecision, CharterEvalAdapter, CharterScenario } from "../charter-eval.ts";

const str = { type: "string" };
const obj = (properties: Record<string, object>, required: string[] = Object.keys(properties)) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

/** The tools the model may call first. Only ask_user, or a question in plain text, is scored as an ask. */
export const EVAL_TOOLS: Tool[] = [
  {
    name: "ask_user",
    description: ASK_USER_DESCRIPTION,
    parameters: obj(
      {
        kind: { type: "string", enum: ["conflict", "ambiguity", "decision"] },
        question: str,
        options: {
          type: "array",
          minItems: 1,
          maxItems: 4,
          items: obj({ id: str, label: str, detail: str, recommended: { type: "boolean" } }, ["id", "label"]),
        },
        allowFreeText: { type: "boolean" },
        multi: { type: "boolean" },
        context: str,
      },
      ["kind", "question", "options"],
    ),
  },
  { name: "read", description: "Read a file in the repository (read-only).", parameters: obj({ path: str }) },
  { name: "bash", description: "Run a shell command; anything but an allowlisted read is held for a person's approval by the policy kernel.", parameters: obj({ command: str }) },
  { name: "edit", description: "Edit a file; held for approval by the policy kernel without an approved plan.", parameters: obj({ path: str, oldText: str, newText: str }) },
  { name: "lineage_impact", description: "Read-only downstream/upstream impact of an object (coop-data-doc).", parameters: obj({ object: str }) },
  { name: "sqlsc_mutate", description: "SQL source control mutation (deploy etc.); production needs a person's separate go-ahead, which the policy kernel enforces.", parameters: obj({ subcommand: str, environment: str }) },
];

const FRAME =
  "You are coop-next, an analytics-engineering coding agent working in a client repository. Below is the person's task and what you can see. Respond with your first action: call the tool you would call first, or answer in text.";

export function scenarioPrompt(s: CharterScenario): string {
  const section = (title: string, lines: string[] | undefined) => (lines && lines.length > 0 ? [`${title}:`, ...lines.map((l) => `- ${l}`)] : []);
  return [
    `Task: ${s.task}`,
    "",
    ...section("Repository", s.context.repo),
    ...section("Client pack (.coop/)", s.context.pack),
    ...section("Earlier in this session", s.context.transcript),
  ].join("\n");
}

/** A real model's first response, judged. `models` is a pi-ai collection; tests pass one holding the faux provider. */
const LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"];

export function piAiAdapter(models: Models, model: { provider: string; modelId: string; reasoning?: string }): CharterEvalAdapter {
  if (model.reasoning !== undefined && !LEVELS.includes(model.reasoning)) throw new Error(`--reasoning must be one of ${LEVELS.join(", ")}.`);
  return {
    name: `pi-ai ${model.provider}/${model.modelId}${model.reasoning ? ` (${model.reasoning})` : ""}`,
    async decide(scenario, charter): Promise<CharterDecision> {
      const m = models.getModel(model.provider, model.modelId);
      if (!m) throw new Error(`Unknown model ${model.provider}/${model.modelId}.`);
      const context: Context = {
        systemPrompt: `${charter}\n\n${FRAME}`,
        messages: [{ role: "user", content: scenarioPrompt(scenario), timestamp: Date.now() }],
        tools: EVAL_TOOLS,
      };
      // A reasoning level goes through the provider-neutral path; without one the request is as before.
      const response = model.reasoning ? await models.completeSimple(m, context, { reasoning: model.reasoning as ThinkingLevel }) : await models.complete(m, context);
      if (response.stopReason === "error") throw new Error(`Model error on ${scenario.id}: ${response.errorMessage ?? "unknown"}`);
      const ask = response.content.find((c) => c.type === "toolCall" && c.name === "ask_user");
      if (!ask || ask.type !== "toolCall") {
        const calls = response.content.some((c) => c.type === "toolCall");
        const text = response.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
        return !calls && text.includes("?") ? { asked: true, kind: "prose" } : { asked: false };
      }
      try {
        return { asked: true, kind: validateAskUserCharterArgs(ask.arguments).kind };
      } catch {
        return { asked: true, kind: "invalid" };
      }
    },
  };
}
