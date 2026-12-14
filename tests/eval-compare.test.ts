/**
 * A second provider for the evals (gap 8): two recorded runs compare side by side so a model change is
 * measured, and a provider other than the one sessions use is sent only the synthetic scenarios in
 * this repository.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { compareRecords, mainCompare, parseEvalRecord } from "../evals/compare.ts";
import { assertScenariosAllowedFor, SESSION_PROVIDER_ID } from "../evals/providers.ts";
import { mainCodegen } from "../evals/run-codegen.ts";
import { main as mainCharter } from "../evals/run-charter.ts";

const quiet = () => undefined;

async function tmp(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "coop-eval-compare-"));
}

test("codegen: a candidate that drops the company joins is caught as broken, by scenario", async () => {
  const dir = await tmp();
  try {
    const base = path.join(dir, "base.json");
    const cand = path.join(dir, "cand.json");
    const only = ["--only", "dim-04-site,fact-01-sales-line,fix-02-wrong-column"];
    assert.equal(await mainCodegen([...only, "--record", base], quiet), 0);
    assert.equal(await mainCodegen(["--adapter", "drop-company", "--min-pass-rate", "0", ...only, "--record", cand], quiet), 0);

    const out: string[] = [];
    assert.equal(await mainCompare([base, cand], (t) => out.push(t)), 1);
    const text = out.join("\n");
    assert.match(text, /Eval comparison \(codegen\)/);
    assert.match(text, /Broke \(\d+\):/);
    assert.match(text, /fact-01-sales-line: pass -> failed:/);
    assert.match(text, /FAIL: \d+ scenario\(s\) broke \(max 0\)/);

    // The other way round, the same scenarios are fixed, and nothing broke.
    const back: string[] = [];
    assert.equal(await mainCompare([cand, base], (t) => back.push(t)), 0);
    assert.match(back.join("\n"), /Fixed \(\d+\):/);
    assert.match(back.join("\n"), /PASS: the candidate is no worse\./);

    // Same against same: nothing changed.
    const same: string[] = [];
    assert.equal(await mainCompare([base, base], (t) => same.push(t)), 0);
    assert.match(same.join("\n"), /No scenario changed result\./);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("charter: a wrong-kind candidate breaks the ask scenarios; records now keep kindOk", async () => {
  const dir = await tmp();
  try {
    const base = path.join(dir, "base.json");
    const cand = path.join(dir, "cand.json");
    assert.equal(await mainCharter(["--record", base], quiet), 0);
    assert.equal(await mainCharter(["--adapter", "wrong-kind", "--expect-fail", "--record", cand], quiet), 0);
    const recorded = JSON.parse(await fs.readFile(cand, "utf8")) as { scenarios: Array<{ outcome: string; kindOk?: boolean }> };
    assert.ok(recorded.scenarios.some((s) => s.outcome === "tp" && s.kindOk === false), "wrong kinds are recorded");

    const out: string[] = [];
    assert.equal(await mainCompare([base, cand], (t) => out.push(t)), 1);
    assert.match(out.join("\n"), /asked as expected \([a-z]+\) -> asked as expected \([a-z]+, wrong kind\)/);
    // A tolerance lets a known number of regressions through, but not a lower score.
    assert.equal(await mainCompare([base, cand, "--max-regressions", "100"], quiet), 1);
    assert.equal(await mainCompare([base, cand, "--max-regressions", "100", "--allow-lower-score"], quiet), 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("compare: scenario sets that differ, old records, and bad input", () => {
  const codegen = (scenarios: Array<[string, boolean]>, adapter = "a") =>
    parseEvalRecord({ eval: "codegen", adapter, passRate: 0, scenarios: scenarios.map(([id, passed]) => ({ id, passed, failed: passed ? [] : ["x"] })) });
  const c = compareRecords(codegen([["a", true], ["b", false], ["c", true]]), codegen([["a", true], ["b", true], ["d", false]]));
  assert.deepEqual(c.onlyBaseline, ["c"]);
  assert.deepEqual(c.onlyCandidate, ["d"]);
  assert.equal(c.sharedBaseline, 0.5);
  assert.equal(c.sharedCandidate, 1);
  assert.deepEqual(c.fixed.map((f) => f.id), ["b"]);
  assert.deepEqual(c.failures, []);
  assert.match(c.table, /On the 2 shared scenario\(s\): 0\.50 -> 1\.00/);

  // A charter record written before kindOk was kept: an expected ask counts as right.
  const old = parseEvalRecord({ eval: "charter", adapter: "old", score: { precision: 1, recall: 1, kindAccuracy: 1 }, scenarios: [{ id: "x", outcome: "tp", kind: "conflict" }, { id: "y", outcome: "fp" }] });
  assert.deepEqual(old.scenarios.map((s) => s.right), [true, false]);

  assert.throws(() => compareRecords(codegen([["a", true]]), old), /Can't compare a codegen record with a charter record/);
  assert.throws(() => compareRecords(codegen([["a", true]]), codegen([["b", true]])), /no scenario in common/);
  assert.throws(() => parseEvalRecord({ eval: "lint", scenarios: [] }), /not a charter or codegen eval record/);
  assert.throws(() => parseEvalRecord({ eval: "codegen", scenarios: [{ id: "a", passed: true }, { id: "a", passed: false }] }), /appears twice/);
  assert.throws(() => parseEvalRecord({ eval: "charter", scenarios: [{ id: "a", outcome: "maybe" }] }), /has no outcome/);
});

test("compare CLI: usage and file errors exit 2", async () => {
  const dir = await tmp();
  try {
    const bad = path.join(dir, "bad.json");
    await fs.writeFile(bad, "{ not json", "utf8");
    const out: string[] = [];
    assert.equal(await mainCompare([bad], (t) => out.push(t)), 2);
    assert.equal(await mainCompare([bad, bad], (t) => out.push(t)), 2);
    assert.equal(await mainCompare([path.join(dir, "missing.json"), bad], (t) => out.push(t)), 2);
    assert.equal(await mainCompare([bad, bad, "--max-regressions", "-1"], (t) => out.push(t)), 2);
    assert.equal(await mainCompare([bad, bad, "--bogus"], (t) => out.push(t)), 2);
    assert.match(out.join("\n"), /Give two record files/);
    assert.match(out.join("\n"), /is not valid JSON/);
    assert.match(out.join("\n"), /Can't read .*missing\.json: ENOENT/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("a second provider is sent only the synthetic scenarios in this repository", async () => {
  const evals = path.resolve("evals");
  assert.doesNotThrow(() => assertScenariosAllowedFor("anthropic", path.join(evals, "codegen", "scenarios"), evals));
  assert.doesNotThrow(() => assertScenariosAllowedFor("anthropic", path.join(evals, "charter"), evals));
  assert.throws(() => assertScenariosAllowedFor("anthropic", path.join(os.tmpdir(), "client-scenarios"), evals), /runs only the synthetic scenarios under evals\//);
  assert.throws(() => assertScenariosAllowedFor("anthropic", path.join(evals, "..", "evals-copy"), evals), /outside it/);
  assert.doesNotThrow(() => assertScenariosAllowedFor(SESSION_PROVIDER_ID, path.join(os.tmpdir(), "client-scenarios"), evals));

  // The runners refuse before any model is loaded or called.
  const dir = await tmp();
  try {
    const out: string[] = [];
    const args = ["--adapter", "pi-ai", "--provider", "anthropic", "--model", "m", "--scenarios", dir];
    assert.equal(await mainCodegen(args, (t) => out.push(t)), 2);
    assert.equal(await mainCharter(args, (t) => out.push(t)), 2);
    assert.equal(out.filter((l) => /runs only the synthetic scenarios under evals\//.test(l)).length, 2);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
