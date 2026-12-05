import { createModels, type Models } from "@earendil-works/pi-ai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { selectModelForRole, type RouterConfig } from "./model-router.ts";

export interface ModelChoice {
  models: Models;
  model: { provider: string; modelId: string };
}

/**
 * The configured provider for a daemon session: ChatGPT Business (`openai-codex`) only, the coder
 * model picked by `selectModelForRole`. Credentials are the provider's own; without a login the first
 * request fails and the run ends with a model error the client sees.
 */
export function createConfiguredModels(routerConfig: RouterConfig = {}): ModelChoice {
  const models = createModels();
  models.setProvider(openaiCodexProvider());
  const candidates = models
    .getModels("openai-codex")
    .map((m) => ({ provider: m.provider, modelId: m.id, available: true }));
  const selection = selectModelForRole("coder", candidates, routerConfig);
  return { models, model: { provider: selection.provider, modelId: selection.modelId } };
}
