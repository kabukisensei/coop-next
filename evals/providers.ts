/**
 * Which material a real model may be sent in an eval. Sessions run on ChatGPT Business
 * (`openai-codex`) only, so its no-training terms cover client work (packages/runtime/src/model-router.ts).
 * The evals may also run a second provider, so that a model change is measured before it is made, but
 * only on the synthetic scenarios in this repository: a scenario directory elsewhere could hold
 * material taken from a client's project, which must not reach a provider without those terms.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The provider sessions use; the only one that may be sent scenarios from outside this repository. */
export const SESSION_PROVIDER_ID = "openai-codex";

const EVALS_DIR = path.dirname(fileURLToPath(import.meta.url));

const inside = (dir: string, root: string) => {
  const rel = path.relative(root, dir);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

/**
 * Throws when `provider` is not the session provider and `scenariosDir` is outside this repository's
 * `evals/` folder. `evalsDir` is for tests.
 */
export function assertScenariosAllowedFor(provider: string, scenariosDir: string, evalsDir: string = EVALS_DIR): void {
  if (provider === SESSION_PROVIDER_ID) return;
  if (inside(path.resolve(scenariosDir), path.resolve(evalsDir))) return;
  throw new Error(
    `--provider ${provider} runs only the synthetic scenarios under evals/; ${scenariosDir} is outside it. ` +
      `Scenarios from anywhere else run only on ${SESSION_PROVIDER_ID}, the provider sessions use.`,
  );
}
