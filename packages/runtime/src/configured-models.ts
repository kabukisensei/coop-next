import { createModels, InMemoryCredentialStore, type CredentialStore, type Models } from "@earendil-works/pi-ai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { chooseReasoningLevel, DEFAULT_CODEX_MODEL_ID, selectModelForRole, type ReasoningLevel, type RouterConfig } from "./model-router.ts";

/** Where stored sign-ins live: pi-ai's credential store interface (one credential per provider id). */
export type CoopCredentialStore = CredentialStore;

/** The provider a daemon session signs in to. */
export const CONFIGURED_PROVIDER_ID = "openai-codex";

/** What a person reads when a turn fails because nobody is signed in. */
export const SIGN_IN_MESSAGE =
  'No ChatGPT Business ("openai-codex") sign-in is stored for the daemon: sign in with your Cooptimize business account, then submit again.';

export interface ModelChoice {
  models: Models;
  model: { provider: string; modelId: string };
  /**
   * The built-in default this choice wanted (`DEFAULT_CODEX_MODEL_ID`), which `model` may be a fallback
   * for: the window says so ("gpt-6.2-sol unavailable; using gpt-6.1-sol").
   */
  defaultModelId?: string;
  /** Reasoning level of the model calls: `DEFAULT_REASONING_LEVEL`, or the nearest level `model` supports. */
  reasoning: ReasoningLevel;
  /** Why this model and this reasoning level (the router's reason, then the reasoning choice's). */
  reason: string;
  /**
   * Why a failed model request may be a missing sign-in: the message to show, or undefined when a
   * credential is stored. Reads the credential store only; never refreshes a token or calls the network.
   */
  signInProblem?: () => Promise<string | undefined>;
}

export interface ConfiguredModelsOptions {
  /**
   * The host's credential store, read for the provider's stored login (and written by a token refresh).
   * Default: an empty in-memory store, so nobody is signed in and the first request fails.
   */
  credentials?: CoopCredentialStore;
}

/**
 * The configured provider for a daemon session: ChatGPT Business (`openai-codex`) only, the coder
 * model picked by `selectModelForRole`, at the reasoning level `chooseReasoningLevel` validates for it. Requests are authenticated from `options.credentials`; with no
 * stored login the first request fails before any network call, and the run ends with a model error.
 */
export function createConfiguredModels(routerConfig: RouterConfig = {}, options: ConfiguredModelsOptions = {}): ModelChoice {
  const credentials = options.credentials ?? new InMemoryCredentialStore();
  const models = createModels({ credentials });
  models.setProvider(openaiCodexProvider());
  const catalog = models.getModels(CONFIGURED_PROVIDER_ID);
  const candidates = catalog.map((m) => ({ provider: m.provider, modelId: m.id, available: true }));
  const selection = selectModelForRole("coder", candidates, routerConfig);
  const reasoning = chooseReasoningLevel(catalog.find((m) => m.id === selection.modelId)!);
  return {
    models,
    model: { provider: selection.provider, modelId: selection.modelId },
    defaultModelId: DEFAULT_CODEX_MODEL_ID,
    reasoning: reasoning.level,
    reason: `${selection.reason} ${reasoning.reason}`,
    signInProblem: async () => {
      const stored = await credentials.read(CONFIGURED_PROVIDER_ID).catch(() => undefined);
      return stored ? undefined : SIGN_IN_MESSAGE;
    },
  };
}
