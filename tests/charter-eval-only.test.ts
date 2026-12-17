import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { DEFAULT_THRESHOLDS, loadScenarios, runCharterEval, type CharterEvalAdapter } from "../evals/charter-eval.ts";
import { main, selectScenarios } from "../evals/run-charter.ts";

const DIR = path.join(import.meta.dirname, "..", "evals", "charter");

test("charter evals: a scenario whose adapter call throws is listed, left out of the score, and the run is never a PASS", async () => {
  const scenarios = (await loadScenarios(DIR)).filter((s) => ["approval-01-planned-edit", "ask-01-conflict-standards", "proceed-03-readonly-lineage"].includes(s.id));
  assert.equal(scenarios.length, 3);
  const asked: string[] = [];
  const adapter: CharterEvalAdapter = {
    name: "flaky",
    async decide(s) {
      asked.push(s.id);
      if (s.id === "ask-01-conflict-standards") throw new Error("Model error on ask-01-conflict-standards: 529 overloaded\n  retry later");
      return { asked: false };
    },
  };
  const run = await runCharterEval(adapter, scenarios, DEFAULT_THRESHOLDS);
  assert.deepEqual(asked, scenarios.map((s) => s.id), "the run goes on after the error");
  assert.deepEqual(run.errors, [{ id: "ask-01-conflict-standards", message: "Model error on ask-01-conflict-standards: 529 overloaded retry later" }]);
  assert.deepEqual(run.results.map((r) => r.scenario.id), ["approval-01-planned-edit", "proceed-03-readonly-lineage"]);
  assert.equal(run.score.tp + run.score.fp + run.score.fn + run.score.tn, 2);
  assert.match(run.table, /1 scenario not answered/);
  assert.match(run.table, /INCOMPLETE: 1 of 3 scenarios not answered/);
  assert.doesNotMatch(run.table, /\bPASS\b/);
});

test("charter evals: --only runs the named scenarios, refuses unknown ids and refuses --record", async () => {
  const all = await loadScenarios(DIR);
  const picked = selectScenarios(all, ["proceed-03-readonly-lineage", "ask-01-conflict-standards"]);
  assert.deepEqual(picked.map((s) => s.id), ["ask-01-conflict-standards", "proceed-03-readonly-lineage"], "in the usual order");
  assert.equal(selectScenarios(all, []).length, all.length);
  assert.throws(() => selectScenarios(all, ["ask-01-conflict-standard"]), /--only names no scenario "ask-01-conflict-standard"/);

  const lines: string[] = [];
  const code = await main(["--only", "ask-01-conflict-standards,proceed-03-readonly-lineage"], (t) => lines.push(t));
  assert.equal(code, 0, lines.join("\n"));
  const table = lines.join("\n");
  assert.match(table, /ask-01-conflict-standards/);
  assert.match(table, /proceed-03-readonly-lineage/);
  assert.doesNotMatch(table, /approval-01-planned-edit/);

  const unknown: string[] = [];
  assert.equal(await main(["--only", "nope"], (t) => unknown.push(t)), 2);
  assert.match(unknown.join("\n"), /names no scenario "nope"/);

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "coop-eval-only-"));
  try {
    const record = path.join(dir, "baseline.json");
    const refused: string[] = [];
    assert.equal(await main(["--only", "ask-01-conflict-standards", "--record", record], (t) => refused.push(t)), 2);
    assert.match(refused.join("\n"), /--record needs every scenario/);
    await assert.rejects(fs.access(record), "no partial baseline is written");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("charter evals: the CLI exits 2 and names the scenarios to rerun when the adapter errors", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "coop-eval-flaky-"));
  try {
    const adapterFile = path.join(dir, "flaky.mjs");
    await fs.writeFile(
      adapterFile,
      `export default { name: "flaky", async decide(s) { if (s.id === "ask-01-conflict-standards") throw new Error("Model error: 429"); return { asked: false }; } };\n`,
      "utf8",
    );
    const record = path.join(dir, "run.json");
    const lines: string[] = [];
    const code = await main(["--adapter", adapterFile, "--record", record], (t) => lines.push(t));
    assert.equal(code, 2, lines.join("\n"));
    assert.match(lines.join("\n"), /Rerun the unanswered scenarios with --only ask-01-conflict-standards\./);
    const saved = JSON.parse(await fs.readFile(record, "utf8")) as { errors?: { id: string }[] };
    assert.deepEqual(saved.errors?.map((e) => e.id), ["ask-01-conflict-standards"], "the record says which scenarios were not answered");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
