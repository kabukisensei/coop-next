import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { DEFAULT_THRESHOLDS, loadScenarios, runCharterEval, type CharterEvalAdapter } from "../evals/charter-eval.ts";
import { main, selectScenarios } from "../evals/run-charter.ts";
import { mainCompare } from "../evals/compare.ts";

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
  assert.deepEqual(run.errors, [{ id: "ask-01-conflict-standards", category: "overloaded", status: 529 }]);
  assert.match(run.table, /ask-01-conflict-standards: overloaded \(HTTP 529\)/);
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

  for (const blank of ["", " ", ",", " , ,"]) {
    const out: string[] = [];
    assert.equal(await main(["--only", blank], (t) => out.push(t)), 2, `--only ${JSON.stringify(blank)} is not a full run`);
    assert.match(out.join("\n"), /--only needs at least one scenario id/);
  }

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

test("charter evals: an adapter error's text never reaches the table or the record, only its category and status", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "coop-eval-leak-"));
  try {
    const fakeKey = "sk-proj-" + "Q".repeat(40);
    const adapterFile = path.join(dir, "leaky.mjs");
    const text = `Model error on x: 401 \u001b[2J{"error":"bad key","api_key":"${fakeKey}","url":"https://api.example.test/v1?key=${fakeKey}","file":"/home/acme/.config/acme/auth.json"}`;
    await fs.writeFile(
      adapterFile,
      `export default { name: "leaky", async decide(s) { if (s.id === "ask-01-conflict-standards") throw new Error(${JSON.stringify(text)}); return { asked: false }; } };\n`,
      "utf8",
    );
    const record = path.join(dir, "run.json");
    const lines: string[] = [];
    assert.equal(await main(["--adapter", adapterFile, "--record", record], (t) => lines.push(t)), 2);
    const saved = await fs.readFile(record, "utf8");
    for (const [where, out] of [["table", lines.join("\n")], ["record", saved]] as const) {
      for (const leak of ["sk-proj", "QQQQ", "\u001b", "api.example.test", "auth.json", "/home/acme", "api_key"]) {
        assert.ok(!out.includes(leak), `${where} holds ${JSON.stringify(leak)}`);
      }
    }
    assert.match(lines.join("\n"), /ask-01-conflict-standards: auth \(HTTP 401\)/);
    assert.deepEqual((JSON.parse(saved) as { errors: unknown[] }).errors, [{ id: "ask-01-conflict-standards", category: "auth", status: 401 }]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("eval compare: a record that left scenarios unanswered is refused on either side", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "coop-eval-incomplete-"));
  try {
    const complete = path.join(dir, "complete.json");
    const partial = path.join(dir, "partial.json");
    assert.equal(await main(["--record", complete], () => {}), 0);
    await fs.writeFile(
      path.join(dir, "flaky.mjs"),
      `export default { name: "flaky", async decide(s) { if (s.id === "ask-01-conflict-standards") throw new Error("Model error: 429"); return s.id.startsWith("proceed") ? { asked: false } : { asked: true, kind: "conflict" }; } };\n`,
      "utf8",
    );
    assert.equal(await main(["--adapter", path.join(dir, "flaky.mjs"), "--record", partial], () => {}), 2);
    for (const [baseline, candidate] of [[complete, partial], [partial, complete]]) {
      const out: string[] = [];
      assert.equal(await mainCompare([baseline, candidate], (t) => out.push(t)), 2, out.join("\n"));
      assert.match(out.join("\n"), /partial\.json is incomplete: 1 scenario\(s\) were not answered \("ask-01-conflict-standards"\)/);
      assert.doesNotMatch(out.join("\n"), /\bPASS\b/);
    }
    const saved = JSON.parse(await fs.readFile(complete, "utf8")) as Record<string, unknown>;
    await fs.writeFile(path.join(dir, "odd.json"), JSON.stringify({ ...saved, errors: "none" }), "utf8");
    const odd: string[] = [];
    assert.equal(await mainCompare([complete, path.join(dir, "odd.json")], (t) => odd.push(t)), 2);
    assert.match(odd.join("\n"), /errors field that is not a list/);
    assert.equal(await mainCompare([complete, complete], () => {}), 0, "two complete records still compare");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
