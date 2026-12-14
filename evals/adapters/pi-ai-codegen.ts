/**
 * Codegen eval adapter for a real model through pi-ai (not run in CI: it costs money). Each scenario is
 * one request: the frame and the team's standards as the system prompt, and the task, tables, joins
 * and current files as the user message. The files are read out of the answer's fenced blocks
 * (`file=<path>`). This measures what a model writes when it is handed the right material; it does not
 * run the agent's own loop (looking names up with tools, the verify step's fix round).
 */
import type { Models, ThinkingLevel } from "@earendil-works/pi-ai";

import { parseGeneratedFiles, type CodegenEvalAdapter } from "../codegen-eval.ts";

const LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"];

export function piAiCodegenAdapter(models: Models, model: { provider: string; modelId: string; reasoning?: string }): CodegenEvalAdapter {
  if (model.reasoning !== undefined && !LEVELS.includes(model.reasoning)) throw new Error(`--reasoning must be one of ${LEVELS.join(", ")}.`);
  return {
    name: `pi-ai ${model.provider}/${model.modelId}${model.reasoning ? ` (${model.reasoning})` : ""}`,
    async generate(scenario, prompt) {
      const m = models.getModel(model.provider, model.modelId);
      if (!m) throw new Error(`Unknown model ${model.provider}/${model.modelId}.`);
      const response = await models.completeSimple(
        m,
        { systemPrompt: prompt.system, messages: [{ role: "user", content: prompt.user, timestamp: Date.now() }] },
        model.reasoning ? { reasoning: model.reasoning as ThinkingLevel } : {},
      );
      if (response.stopReason === "error") throw new Error(`Model error on ${scenario.id}: ${response.errorMessage ?? "unknown"}`);
      return parseGeneratedFiles(response.content.map((c) => (c.type === "text" ? c.text : "")).join("\n"));
    },
  };
}
