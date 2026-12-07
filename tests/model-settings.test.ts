/**
 * Effective model settings (built-in default, then the pack, then a person's own settings), the live
 * catalog for the signed-in account, and the harness's durable model change.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createModels, fauxAssistantMessage, fauxProvider, InMemoryCredentialStore, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";

import { resolveScope } from "../packages/config/src/index.ts";
import {
  accountCatalog,
  checkModelChoice,
  fitReasoning,
  lastKnownCatalog,
  offeredModels,
  openCoopHarness,
  orderByDefaultPolicy,
  resolveModelSettings,
  sessionStartChoice,
  type CatalogModel,
} from "../packages/runtime/src/index.ts";

const ALL = ["off", "minimal", "low", "medium", "high"] as const;
const m = (modelId: string, levels: readonly string[] = ALL, contextWindow?: number): CatalogModel =>
  ({ modelId, levels: [...levels], ...(contextWindow ? { contextWindow } : {}) }) as CatalogModel;
/** gpt-6.2-sol has no "off", as in pi-ai 1.8's catalog. */
const SOL_LEVELS = ["minimal", "low", "medium", "high"] as const;
const CATALOG = [m("gpt-6.2-sol", SOL_LEVELS, 400_000), m("gpt-6.1-sol"), m("gpt-6-luna", ["off"]), m("gpt-6.2-astra", [...ALL, "xhigh"])];
const BUILT_IN = { model: "gpt-6.2-sol", reasoning: "medium" as const };

test("model settings: with nothing configured, the built-in default applies, everything allowed, no cap", () => {
  const s = resolveModelSettings({ catalog: CATALOG, builtIn: BUILT_IN });
  assert.deepEqual(s.allow, { value: null, source: "default" });
  assert.deepEqual(s.defaultModel, { value: "gpt-6.2-sol", source: "default", wanted: "gpt-6.2-sol" });
  assert.deepEqual(s.reasoningDefault, { value: "medium", source: "default" });
  assert.deepEqual(s.reasoningMax, { value: "max", source: "default" });
  assert.deepEqual(s.notes, []);
  assert.deepEqual(sessionStartChoice(s, CATALOG, "medium"), { modelId: "gpt-6.2-sol", reasoning: "medium" });
  // A host that names no level, and no layer that names one: no level is set (no reasoning option, as before).
  const none = resolveModelSettings({ catalog: CATALOG, builtIn: { model: "gpt-6.2-sol" } });
  assert.deepEqual(sessionStartChoice(none, CATALOG, undefined), { modelId: "gpt-6.2-sol" });
});

test("model settings: the default missing from the live catalog falls back in the documented order, and says so in words", () => {
  const catalog = CATALOG.filter((c) => c.modelId !== "gpt-6.2-sol");
  const s = resolveModelSettings({ catalog, builtIn: BUILT_IN });
  assert.equal(s.defaultModel?.value, "gpt-6.1-sol");
  assert.equal(s.defaultModel?.source, "default");
  assert.equal(s.defaultModel?.why, "gpt-6.2-sol unavailable; using gpt-6.1-sol");
  // The order: the default order's Sol models, then other Sol models, then the newest other model.
  assert.deepEqual(orderByDefaultPolicy(["gpt-6-luna", "gpt-5.5-sol", "gpt-6.2-astra", "gpt-6-sol"]), ["gpt-6-sol", "gpt-5.5-sol", "gpt-6.2-astra", "gpt-6-luna"]);

  // A pack default that is not in the catalog: the built-in default next, and the words name the pack's.
  const packMissing = resolveModelSettings({ catalog: CATALOG, builtIn: BUILT_IN, pack: { default: "gpt-9-sol" } });
  assert.deepEqual([packMissing.defaultModel?.value, packMissing.defaultModel?.source], ["gpt-6.2-sol", "default"]);
  assert.equal(packMissing.defaultModel?.why, "gpt-9-sol unavailable; using gpt-6.2-sol");
  assert.deepEqual(packMissing.notes, ["The pack's default gpt-9-sol is not in the live catalog: it is not used."]);

  // Nothing allowed is in the catalog: no default, and a note.
  const nothing = resolveModelSettings({ catalog: CATALOG, builtIn: BUILT_IN, pack: { allow: ["gpt-9-sol"] } });
  assert.equal(nothing.defaultModel, undefined);
  assert.match(nothing.notes.at(-1)!, /No model of the live catalog is allowed/);
  assert.equal(sessionStartChoice(nothing, CATALOG, "medium"), undefined);
});

test("model settings: a pack restricts; a person's settings only narrow it further, and what they cannot change is said", () => {
  const pack = { allow: ["gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-luna"], reasoning_max: "high" as const, default: "gpt-6.1-sol", reasoning_default: "low" as const };
  const packOnly = resolveModelSettings({ catalog: CATALOG, builtIn: BUILT_IN, pack });
  assert.deepEqual(packOnly.allow, { value: pack.allow, source: "pack" });
  assert.deepEqual([packOnly.defaultModel?.value, packOnly.defaultModel?.source], ["gpt-6.1-sol", "pack"]);
  assert.deepEqual(packOnly.reasoningDefault, { value: "low", source: "pack" });
  assert.deepEqual(packOnly.reasoningMax, { value: "high", source: "pack" });

  // The person narrows allow and the cap, and picks a default inside them.
  const narrowed = resolveModelSettings({
    catalog: CATALOG,
    builtIn: BUILT_IN,
    pack,
    user: { allow: ["gpt-6.2-sol", "gpt-6.2-astra"], reasoning_max: "medium", default: "gpt-6.2-sol", reasoning_default: "medium" },
  });
  assert.deepEqual(narrowed.allow, { value: ["gpt-6.2-sol"], source: "user" });
  assert.deepEqual(narrowed.reasoningMax, { value: "medium", source: "user" });
  assert.deepEqual([narrowed.defaultModel?.value, narrowed.defaultModel?.source], ["gpt-6.2-sol", "user"]);
  assert.deepEqual(narrowed.notes, ["Your allow list names gpt-6.2-astra, which the pack does not allow: ignored."]);

  // Trying to widen: a model the pack does not allow, a higher cap, a level above the cap. None applies.
  const widen = resolveModelSettings({
    catalog: CATALOG,
    builtIn: BUILT_IN,
    pack,
    user: { allow: ["gpt-6.2-astra"], reasoning_max: "xhigh", default: "gpt-6.2-astra", reasoning_default: "xhigh" },
  });
  assert.deepEqual(widen.allow, { value: pack.allow, source: "pack" });
  assert.deepEqual(widen.reasoningMax, { value: "high", source: "pack" });
  assert.deepEqual([widen.defaultModel?.value, widen.defaultModel?.source], ["gpt-6.1-sol", "pack"]);
  assert.equal(widen.defaultModel?.why, "gpt-6.2-astra not allowed by the pack; using gpt-6.1-sol");
  assert.deepEqual(widen.reasoningDefault, { value: "high", source: "pack" }, "capped at the pack's high: the cap decides");
  assert.deepEqual(widen.notes, [
    "Your allow list (gpt-6.2-astra) names no model the pack allows: it is ignored.",
    "Your reasoning_max xhigh is above the pack's high: the pack's applies.",
    "Your default gpt-6.2-astra is not allowed by the pack: it is not used.",
    "The default reasoning xhigh is above reasoning_max high: high is used.",
  ]);
  assert.deepEqual(sessionStartChoice(widen, CATALOG, "medium"), { modelId: "gpt-6.1-sol", reasoning: "high" });
});

test("model settings: roles are configuration only, resolved with their sources; a person cannot turn on a role the pack turned off", () => {
  const s = resolveModelSettings({
    catalog: CATALOG,
    builtIn: BUILT_IN,
    pack: { reasoning_max: "high", roles: { explorer: { model: "gpt-6-luna", enabled: true }, reviewer: { enabled: false }, light: { model: "gpt-9-mini" } } },
    user: { roles: { reviewer: { enabled: true, reasoning: "medium" }, explorer: { enabled: false } } },
  });
  assert.deepEqual(s.roles.main, {
    model: { value: "gpt-6.2-sol", source: "default" },
    reasoning: { value: "medium", source: "default" },
    enabled: { value: true, source: "default" },
  });
  assert.deepEqual(s.roles.explorer, {
    model: { value: "gpt-6-luna", source: "pack" },
    reasoning: { value: "low", source: "default" },
    enabled: { value: false, source: "user" },
  });
  assert.deepEqual(s.roles.reviewer, {
    model: { value: "gpt-6.2-sol", source: "default" },
    reasoning: { value: "medium", source: "user" },
    enabled: { value: false, source: "pack" },
  });
  assert.deepEqual(s.roles.light.model, { value: "gpt-6.2-sol", source: "default" });
  assert.deepEqual(s.notes, [
    "roles.reviewer.enabled true (yours) is ignored: the pack turns reviewer off.",
    "roles.light.model gpt-9-mini (pack) is not in the live catalog: the main model is shown instead.",
  ]);
  // The built-in reviewer level (high) is capped by a pack that caps lower.
  const capped = resolveModelSettings({ catalog: CATALOG, builtIn: BUILT_IN, pack: { reasoning_max: "low" } });
  assert.deepEqual(capped.roles.reviewer.reasoning, { value: "low", source: "pack" });
  assert.deepEqual(capped.notes, [], "a built-in level under a lower cap is no setting that failed");
});

test("model settings: what may be picked, and why a pick is refused", () => {
  const s = resolveModelSettings({ catalog: CATALOG, builtIn: BUILT_IN, pack: { allow: ["gpt-6.2-sol", "gpt-6-luna", "gpt-6.2-astra"], reasoning_max: "high" } });
  assert.deepEqual(offeredModels(CATALOG, s), [
    { modelId: "gpt-6.2-sol", levels: [...SOL_LEVELS], contextWindow: 400_000, isDefault: true },
    { modelId: "gpt-6-luna", levels: ["off"], isDefault: false },
    { modelId: "gpt-6.2-astra", levels: [...ALL], isDefault: false },
  ]);
  assert.equal(checkModelChoice(CATALOG, s, "gpt-6.2-astra", "high"), undefined);
  assert.deepEqual(checkModelChoice(CATALOG, s, "gpt-9-sol", "low"), { status: 422, code: "model_unavailable", message: "gpt-9-sol is not in the live catalog for this account; nothing was changed." });
  assert.equal(checkModelChoice(CATALOG, s, "gpt-6.1-sol", "low")?.code, "model_not_allowed");
  assert.match(checkModelChoice(CATALOG, s, "gpt-6.1-sol", "low")!.message, /not allowed by the pack \(allowed: gpt-6\.2-sol, gpt-6-luna, gpt-6\.2-astra\)/);
  assert.deepEqual(checkModelChoice(CATALOG, s, "gpt-6-luna", "low"), { status: 422, code: "reasoning_unsupported", message: "gpt-6-luna does not support reasoning low (it supports off); nothing was changed." });
  assert.deepEqual(checkModelChoice(CATALOG, s, "gpt-6.2-astra", "xhigh"), { status: 403, code: "reasoning_above_max", message: "Reasoning xhigh is above the cap high set by the pack; nothing was changed." });

  // fitReasoning: the wanted level, else the nearest within the cap, the lower on a tie.
  assert.equal(fitReasoning(["off", "low", "high"], "medium", "max"), "low");
  assert.equal(fitReasoning(["off", "low", "medium", "high"], "high", "medium"), "medium");
  assert.equal(fitReasoning(["off"], "high", "max"), "off");
});

test("model catalog: the live catalog for the account is empty until a sign-in is stored, then lists the provider's models with their levels", async () => {
  const credentials = new InMemoryCredentialStore();
  const models = createModels({ credentials });
  models.setProvider(openaiCodexProvider());
  assert.deepEqual(await accountCatalog(models, "openai-codex"), []);
  const known = lastKnownCatalog(models, "openai-codex");
  assert.ok(known.some((c) => c.modelId === "gpt-6.2-sol"));

  await credentials.modify("openai-codex", async () => ({ type: "oauth", access: "fake-access", refresh: "fake-refresh", expires: Date.now() + 3_600_000 }));
  const live = await accountCatalog(models, "openai-codex");
  assert.deepEqual(live.map((c) => c.modelId), known.map((c) => c.modelId));
  const sol = live.find((c) => c.modelId === "gpt-6.2-sol")!;
  assert.ok(sol.levels.includes("medium"), sol.levels.join());
  assert.ok((sol.contextWindow ?? 0) > 0, "the catalog's context window is carried");
  // Another provider's models never appear in this one's catalog.
  assert.deepEqual(await accountCatalog(models, "openai"), []);
});

test("model change: configureRoot sets the next model call's model and level, and a reopened harness keeps them", async () => {
  const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "coop-configure-")));
  const scope = resolveScope({ repoRoot: tmp, clientBaseDir: path.join(tmp, "clients"), project: { schema_version: 1, client_id: "acme", repositories: [] } });
  const faux = fauxProvider({ models: [{ id: "faux-a", reasoning: true }, { id: "faux-b", reasoning: true }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const seen: { model: string; reasoning: string | undefined }[] = [];
  const answer = () => (_c: unknown, options: SimpleStreamOptions | undefined, _s: unknown, model: { id: string }) => {
    seen.push({ model: model.id, reasoning: options?.reasoning });
    return fauxAssistantMessage("ok");
  };
  const open = () =>
    openCoopHarness({
      sessionId: "s_cfg",
      scope,
      cwd: tmp,
      models,
      model: { provider: faux.provider.id, modelId: "faux-a" },
      reasoning: "low",
      sqlitePath: path.join(tmp, "s.sqlite"),
      codingTools: false,
    });
  try {
    let coop = await open();
    faux.setResponses([answer(), answer()]);
    await coop.prompt("one");
    await coop.configureRoot({ provider: faux.provider.id, modelId: "faux-b" }, "high");
    assert.deepEqual(await coop.rootModel(), { provider: faux.provider.id, modelId: "faux-b", reasoning: "high" });
    await coop.prompt("two");
    assert.deepEqual(seen, [
      { model: "faux-a", reasoning: "low" },
      { model: "faux-b", reasoning: "high" },
    ]);
    await coop.close();

    // Reopened with the host's original model: the stored change wins.
    coop = await open();
    assert.deepEqual(await coop.rootModel(), { provider: faux.provider.id, modelId: "faux-b", reasoning: "high" });
    faux.setResponses([answer()]);
    await coop.prompt("three");
    assert.deepEqual(seen[2], { model: "faux-b", reasoning: "high" });
    await coop.close();
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
