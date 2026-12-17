/**
 * Which material a real model may be sent in an eval. Sessions run on ChatGPT Business
 * (`openai-codex`) only, so its no-training terms cover client work (packages/runtime/src/model-router.ts).
 * The evals may also run a second provider, so that a model change is measured before it is made, but
 * only on the synthetic scenarios in this repository: a scenario directory elsewhere could hold
 * material taken from a client's project, which must not reach a provider without those terms.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isInside } from "../packages/config/src/inside.ts";
import { localPathProblem } from "../packages/config/src/project-file.ts";

/** The provider sessions use; the only one that may be sent scenarios from outside this repository. */
export const SESSION_PROVIDER_ID = "openai-codex";

export const EVALS_DIR = path.dirname(fileURLToPath(import.meta.url));

/**
 * Throws when `provider` is not the session provider and `scenariosDir` is outside this repository's
 * `evals/` folder. `evalsDir` is for tests.
 */
export function assertScenariosAllowedFor(provider: string, scenariosDir: string, evalsDir: string = EVALS_DIR): void {
  if (provider === SESSION_PROVIDER_ID) return;
  if (!localPathProblem(scenariosDir) && isInside(evalsDir, scenariosDir)) {
    try {
      if (isInside(fs.realpathSync(evalsDir), fs.realpathSync(scenariosDir))) return;
    } catch {
      // A directory whose location cannot be verified is refused below.
    }
  }
  throw new Error(
    `--provider ${provider} runs only the synthetic scenarios under evals/; ${scenariosDir} is outside it. ` +
      `Scenarios from anywhere else run only on ${SESSION_PROVIDER_ID}, the provider sessions use.`,
  );
}
