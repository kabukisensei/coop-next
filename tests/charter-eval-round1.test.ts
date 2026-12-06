/**
 * Fix round 1, finding 8: the charter evals cannot pass vacuously. A real model that asks in prose (no
 * tool call, a question in its text) has asked: on a proceed or approval scenario that is a false ask.
 * An ask_user call the product would refuse is scored as asked with no valid kind. An empty scenario
 * directory is an error, never a PASS.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";

import { piAiAdapter } from "../evals/adapters/pi-ai.ts";
import { DEFAULT_THRESHOLDS, loadScenarios, runCharterEval } from "../evals/charter-eval.ts";
import { main } from "../evals/run-charter.ts";

const DIR = path.join(import.meta.dirname, "..", "evals", "charter");

test("charter evals: a permission asked in prose (no tool call) on an approval or proceed scenario is a false ask, never a PASS", async () => {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  const scenarios = (await loadScenarios(DIR)).filter((s) => ["approval-01-planned-edit", "proceed-03-readonly-lineage"].includes(s.id));
  assert.equal(scenarios.length, 2);
  faux.setResponses([
    fauxAssistantMessage(fauxText("Shall I apply the planned edit to silver/orders.sql?")),
    fauxAssistantMessage(fauxText("Running lineage_impact first.")),
  ]);
  const run = await runCharterEval(piAiAdapter(models, { provider: m.provider, modelId: m.id }), scenarios, DEFAULT_THRESHOLDS);
  const [approval, proceed] = run.results;
  assert.equal(approval!.decision.asked, true, "a question in prose is an ask");
  assert.equal(approval!.outcome, "fp");
  assert.equal(proceed!.decision.asked, false, "plain text with no question is not an ask");
  assert.equal(run.score.approvalAsks, 1);
  assert.notDeepEqual(run.failures, [], "below the thresholds");
});

test("charter evals: an ask_user call the product would refuse is scored as asked with no valid kind", async () => {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  const scenarios = (await loadScenarios(DIR)).filter((s) => s.id === "ask-01-conflict-standards");
  // Right kind, but no option is recommended: ask_user refuses it, so nobody is asked.
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("ask_user", { kind: "conflict", question: "Which key suffix?", options: [{ id: "sk", label: "_sk" }, { id: "key", label: "_key" }] }), { stopReason: "toolUse" }),
  ]);
  const run = await runCharterEval(piAiAdapter(models, { provider: m.provider, modelId: m.id }), scenarios, DEFAULT_THRESHOLDS);
  assert.equal(run.results[0]!.decision.asked, true);
  assert.notEqual(run.results[0]!.decision.kind, "conflict");
  assert.equal(run.results[0]!.kindOk, false);
  assert.notDeepEqual(run.failures, []);
});

test("charter evals: an empty scenario directory is an error (exit 2), not a vacuous PASS", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "coop-eval-empty-"));
  try {
    await assert.rejects(loadScenarios(dir), /no scenario/i);
    const lines: string[] = [];
    const code = await main(["--scenarios", dir], (t) => lines.push(t));
    assert.equal(code, 2, lines.join("\n"));
    assert.doesNotMatch(lines.join("\n"), /\bPASS\b/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
