import test from "node:test";
import assert from "node:assert/strict";

import {
  BusinessAuthRequiredError,
  chooseReasoningLevel,
  CODEX_DEFAULT_ORDER,
  createConfiguredModels,
  DEFAULT_CODEX_MODEL_ID,
  DEFAULT_REASONING_LEVEL,
  formatRouterDiagnostics,
  selectModelForRole,
  type ModelCandidate,
  type RouterConfig,
} from "../packages/runtime/src/index.ts";

const codex = (...ids: string[]): ModelCandidate[] => ids.map((modelId) => ({ provider: "openai-codex", modelId, available: true }));

/** The openai-codex catalog of pi-ai 1.8.0, as `createConfiguredModels` lists it. */
const CATALOG_1_8 = codex(
  "gpt-5.6-luna",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-6-astra",
  "gpt-6-luna",
  "gpt-6-sol",
  "gpt-6.1-sol",
  "gpt-6.1-terra",
  "gpt-6.2-astra",
  "gpt-6.2-sol",
);
const without = (list: ModelCandidate[], ...ids: string[]) => list.filter((c) => !ids.includes(c.modelId));

test("model default: gpt-6.2-sol is the default, and the live openai-codex catalog of the pinned pi-ai has it", () => {
  assert.equal(DEFAULT_CODEX_MODEL_ID, "gpt-6.2-sol");
  assert.deepEqual([...CODEX_DEFAULT_ORDER], ["gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-sol", "gpt-5.6-sol"]);

  const chosen = selectModelForRole("coder", CATALOG_1_8);
  assert.equal(chosen.provider, "openai-codex");
  assert.equal(chosen.modelId, "gpt-6.2-sol");
  assert.match(chosen.reason, /^Default model gpt-6\.2-sol /);
  assert.doesNotMatch(chosen.reason, /fell back/);

  // The real catalog, not a copy of it: the configured provider picks it with no override.
  const live = createConfiguredModels();
  assert.deepEqual(live.model, { provider: "openai-codex", modelId: "gpt-6.2-sol" });
  assert.ok(live.models.getModels("openai-codex").some((m) => m.id === "gpt-6.2-sol"), "pi-ai's catalog lists gpt-6.2-sol");
});

test("model default: without gpt-6.2-sol the router walks 6.1-sol > 6-sol > 5.6-sol and says which fallback happened", () => {
  const no62 = without(CATALOG_1_8, "gpt-6.2-sol");
  const a = selectModelForRole("coder", no62);
  assert.equal(a.modelId, "gpt-6.1-sol");
  assert.match(a.reason, /Default gpt-6\.2-sol is not in the openai-codex catalog: fell back to gpt-6\.1-sol, the next available in the default order/);

  const b = selectModelForRole("coder", without(no62, "gpt-6.1-sol"));
  assert.equal(b.modelId, "gpt-6-sol");
  assert.match(b.reason, /fell back to gpt-6-sol/);

  const c = selectModelForRole("planner", without(no62, "gpt-6.1-sol", "gpt-6-sol"));
  assert.equal(c.modelId, "gpt-5.6-sol");
  assert.match(c.reason, /fell back to gpt-5\.6-sol.* for planner\.$/);

  // An unavailable candidate is no candidate.
  const unavailable = CATALOG_1_8.map((m) => (m.modelId === "gpt-6.2-sol" ? { ...m, available: false } : m));
  assert.equal(selectModelForRole("coder", unavailable).modelId, "gpt-6.1-sol");

  // The order is the policy's, not the catalog's: reversed input, same answer.
  assert.equal(selectModelForRole("coder", [...no62].reverse()).modelId, "gpt-6.1-sol");
});

test("model default: with no Sol model the newest version wins; another Sol model comes before every non-Sol one", () => {
  const noSol = codex("gpt-6-luna", "gpt-5.6-terra", "gpt-6.1-terra", "gpt-6.2-astra", "gpt-6-astra");
  const a = selectModelForRole("coder", noSol);
  assert.equal(a.modelId, "gpt-6.2-astra");
  assert.match(a.reason, /no Sol model is available: fell back to gpt-6\.2-astra, the newest available openai-codex model/);

  // Same version: ties go by ID, so the answer does not depend on the catalog's order.
  assert.equal(selectModelForRole("coder", codex("gpt-6-luna", "gpt-6-astra")).modelId, "gpt-6-astra");
  assert.equal(selectModelForRole("coder", codex("gpt-6-astra", "gpt-6-luna")).modelId, "gpt-6-astra");
  // Versions compare as numbers, not text.
  assert.equal(selectModelForRole("coder", codex("gpt-6.9-terra", "gpt-6.10-terra")).modelId, "gpt-6.10-terra");

  // A Sol model outside the list still outranks every non-Sol model, newest first.
  const otherSol = codex("gpt-6.2-astra", "gpt-5.5-sol", "gpt-5.4-sol");
  const b = selectModelForRole("coder", otherSol);
  assert.equal(b.modelId, "gpt-5.5-sol");
  assert.match(b.reason, /fell back to gpt-5\.5-sol, the newest other Sol model/);
});

test("model default: an explicit openai-codex override wins; one naming another provider is refused", () => {
  const override = (provider: string, modelId: string): RouterConfig => ({ explicitOverride: { provider, modelId } as RouterConfig["explicitOverride"] & {} });

  const chosen = selectModelForRole("coder", CATALOG_1_8, override("openai-codex", "gpt-6-luna"));
  assert.deepEqual([chosen.provider, chosen.modelId], ["openai-codex", "gpt-6-luna"]);
  assert.match(chosen.reason, /Explicit user selection/);

  // Another provider, even naming a model the codex catalog has: refused, and the default policy applies.
  for (const provider of ["openai", "anthropic", "OpenAI-Codex"]) {
    const refused = selectModelForRole("coder", [...CATALOG_1_8, { provider: "openai", modelId: "gpt-6-luna", available: true }], override(provider, "gpt-6-luna"));
    assert.deepEqual([refused.provider, refused.modelId], ["openai-codex", "gpt-6.2-sol"], provider);
    assert.match(refused.reason, new RegExp(`^Override ${provider}/gpt-6-luna refused: only openai-codex`));
  }
  // Fail closed as before: with no openai-codex candidate, an override cannot bring one.
  assert.throws(
    () => selectModelForRole("coder", [{ provider: "openai", modelId: "gpt-6-luna", available: true }], override("openai", "gpt-6-luna")),
    BusinessAuthRequiredError,
  );

  // An openai-codex override the catalog lacks: the default policy, and the reason says so.
  const missing = selectModelForRole("coder", CATALOG_1_8, override("openai-codex", "gpt-9-sol"));
  assert.equal(missing.modelId, "gpt-6.2-sol");
  assert.match(missing.reason, /^Override openai-codex\/gpt-9-sol is not in the openai-codex catalog\. Default model gpt-6\.2-sol/);

  // The configured provider honours the override too.
  assert.equal(createConfiguredModels(override("openai-codex", "gpt-6.1-sol")).model.modelId, "gpt-6.1-sol");
  assert.equal(createConfiguredModels(override("openai", "gpt-6.1-sol")).model.modelId, "gpt-6.2-sol");

  // /router shows the policy's answer per role.
  assert.match(formatRouterDiagnostics(CATALOG_1_8), /- coder: openai-codex\/gpt-6\.2-sol \(Default model gpt-6\.2-sol/);
});

test("reasoning default: medium, validated against the chosen model; an unsupported level falls to the nearest supported one", () => {
  assert.equal(DEFAULT_REASONING_LEVEL, "medium");

  // The real gpt-6.2-sol of the pinned catalog supports medium.
  const live = createConfiguredModels();
  const sol = live.models.getModels("openai-codex").find((m) => m.id === "gpt-6.2-sol")!;
  assert.equal(sol.thinkingLevelMap?.medium, "medium");
  assert.deepEqual(chooseReasoningLevel(sol), { level: "medium", reason: "Reasoning medium: supported by gpt-6.2-sol." });
  assert.equal(live.reasoning, "medium");
  assert.match(live.reason, /^Default model gpt-6\.2-sol .* Reasoning medium: supported by gpt-6\.2-sol\.$/);

  // A missing key uses the provider default: still supported.
  assert.equal(chooseReasoningLevel({ id: "m", reasoning: true, thinkingLevelMap: { minimal: "low" } }).level, "medium");

  // null marks medium unsupported: the nearest supported level, the lower on a tie (low and high are both one away).
  const tie = chooseReasoningLevel({ id: "m-tie", reasoning: true, thinkingLevelMap: { medium: null } });
  assert.equal(tie.level, "low");
  assert.match(tie.reason, /^Reasoning low: m-tie does not support medium \(it supports off, minimal, low, high\); low is the nearest supported level\.$/);
  const above = chooseReasoningLevel({ id: "m-up", reasoning: true, thinkingLevelMap: { minimal: null, low: null, medium: null } });
  assert.equal(above.level, "high", "high is one away, off three");
  // xhigh and max exist only when mapped: asking for max gives the highest mapped level.
  assert.equal(chooseReasoningLevel({ id: "m", reasoning: true, thinkingLevelMap: { xhigh: "xhigh" } }, "max").level, "xhigh");
  assert.equal(chooseReasoningLevel({ id: "m", reasoning: true }, "max").level, "high");

  // A model that does not reason: off, and the reason says why.
  const none = chooseReasoningLevel({ id: "plain", reasoning: false });
  assert.deepEqual(none, { level: "off", reason: "Reasoning off: plain does not support medium (it does not reason); off is the nearest supported level." });

  // The override's model is validated the same way.
  const overridden = createConfiguredModels({ explicitOverride: { provider: "openai-codex", modelId: "gpt-5.6-sol" } });
  assert.deepEqual([overridden.model.modelId, overridden.reasoning], ["gpt-5.6-sol", "medium"]);
});
