/**
 * A second provider for the evals (gap 8): two recorded runs compare side by side so a model change is
 * measured, and a provider other than the one sessions use is sent only the synthetic scenarios in
 * this repository.
 */
import test from "node:test";
import assert from "node:assert/strict";
import syncFs from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { loadScenarios } from "../evals/charter-eval.ts";
import { loadCodegenScenarios } from "../evals/codegen-eval.ts";
import { compareRecords, mainCompare, parseEvalRecord } from "../evals/compare.ts";
import { assertScenariosAllowedFor, SESSION_PROVIDER_ID } from "../evals/providers.ts";
import { mainCodegen } from "../evals/run-codegen.ts";
import { main as mainCharter } from "../evals/run-charter.ts";
import { isInside } from "../packages/config/src/inside.ts";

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

test("both model runners refuse a scenario directory linked outside evals", async (t) => {
  const outside = await tmp();
  const inside = await fs.mkdtemp(path.join(path.resolve("evals"), "test-dir-"));
  t.after(async () => {
    await fs.rm(inside, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  });
  const link = path.join(inside, "scenarios");
  await fs.symlink(outside, link, process.platform === "win32" ? "junction" : "dir");

  // An empty target guarantees that a missing guard cannot lead to a model call.
  const args = ["--adapter", "pi-ai", "--provider", "anthropic", "--model", "m", "--scenarios", link];
  for (const [name, run] of [["codegen", mainCodegen], ["charter", mainCharter]] as const) {
    await t.test(name, async () => {
      const out: string[] = [];
      assert.equal(await run(args, (line) => out.push(line)), 2);
      assert.match(out.join("\n"), /runs only the synthetic scenarios under evals\//);
    });
  }
});

test("codegen scenario reads enforce the supplied root", async (t) => {
  const dir = await tmp();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const outside = path.join(dir, "outside");
  const root = path.join(dir, "evals");
  await fs.mkdir(outside);
  await fs.mkdir(root);
  const link = path.join(root, "scenarios");
  await fs.symlink(outside, link, process.platform === "win32" ? "junction" : "dir");
  await fs.writeFile(path.join(outside, "test.json"), "{");

  await assert.rejects(loadCodegenScenarios(link, root), /outside the allowed roots/);
});

test("charter refuses a scenario file symlink", async (t) => {
  const outside = await tmp();
  const inside = await fs.mkdtemp(path.join(path.resolve("evals", "charter"), "test-file-"));
  t.after(async () => {
    await fs.rm(inside, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  });
  const target = path.join(outside, "test.json");
  await fs.writeFile(target, "{");
  try {
    await fs.symlink(target, path.join(inside, "test.json"), "file");
  } catch (error) {
    if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    t.skip("creating a file symlink requires Windows Developer Mode or elevated permissions");
    return;
  }
  await assert.rejects(loadScenarios(inside), /not a regular file/);
});

test("provider policy allows dot-prefixed child names", async (t) => {
  const root = await tmp();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const child = path.join(root, "..foo");
  await fs.mkdir(child);
  assert.doesNotThrow(() => assertScenariosAllowedFor("anthropic", child, root));
});

test("provider policy fails closed when canonical paths cannot be resolved", async (t) => {
  const root = await tmp();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const missing = path.join(root, "missing");
  assert.throws(() => assertScenariosAllowedFor("anthropic", missing, root), /runs only the synthetic scenarios/);
  assert.throws(() => assertScenariosAllowedFor("anthropic", missing, missing), /runs only the synthetic scenarios/);
});

test("provider policy rejects Windows network and device paths before touching the filesystem", (t) => {
  const realpath = t.mock.method(syncFs, "realpathSync", () => { throw new Error("unexpected realpath"); });
  for (const unsafe of [String.raw`\\server\share\evals`, String.raw`\\?\C:\repo\evals`]) {
    assert.throws(() => assertScenariosAllowedFor("anthropic", unsafe, unsafe), /runs only the synthetic scenarios/);
  }
  assert.equal(realpath.mock.callCount(), 0);
});

test("Windows containment accepts case differences but refuses drive and directory escapes", () => {
  const root = "C:\\Repo\\evals";
  assert.equal(isInside(root, "c:\\repo\\evals\\..foo", path.win32), true);
  assert.equal(isInside(root, "D:\\Repo\\evals\\charter", path.win32), false);
  assert.equal(isInside(root, "C:\\Repo\\evals-copy", path.win32), false);
});

test("compare counts and displays 150,000 changed codegen scenarios", () => {
  const count = 150_000;
  const makeRecord = (passed: boolean) => parseEvalRecord({
    eval: "codegen",
    scenarios: Array.from({ length: count }, (_, i) => ({ id: `scenario-${i}`, passed })),
  });
  const result = compareRecords(makeRecord(true), makeRecord(false));
  assert.equal(result.broke.length, count);
  assert.equal(result.fixed.length, 0);
  assert.equal(result.sharedBaseline, 1);
  assert.equal(result.sharedCandidate, 0);
  assert.match(result.table, /Broke \(150000\):/);
  assert.match(result.table, /scenario-149999: pass -> fail/);
});

test("compare CLI rejects invalid max-regressions values before comparing records", async (t) => {
  const dir = await tmp();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "record.json");
  await fs.writeFile(file, JSON.stringify({ eval: "codegen", scenarios: [{ id: "a", passed: true }] }));
  for (const value of ["", " ", "\t", "-0", "1e2", "0x10", "1.5", "9007199254740992", undefined]) {
    await t.test(JSON.stringify(value) ?? "missing value", async () => {
      const out: string[] = [];
      const args = [file, file, "--max-regressions"];
      if (value !== undefined) args.push(value);
      assert.equal(await mainCompare(args, (line) => out.push(line)), 2);
      assert.match(out.join("\n"), /--max-regressions needs a whole number/);
    });
  }
});

test("charter records reject a defined non-boolean kindOk", () => {
  for (const kindOk of ["false", 0, null]) {
    assert.throws(
      () => parseEvalRecord({ eval: "charter", scenarios: [{ id: "ask", outcome: "tp", kindOk }] }),
      /scenario ask.*non-boolean kindOk/,
    );
  }
});

test("charter comparison marks a broken ask with no kind", () => {
  const baseline = parseEvalRecord({ eval: "charter", scenarios: [{ id: "ask", outcome: "tp", kind: "conflict", kindOk: true }] });
  const candidate = parseEvalRecord({ eval: "charter", scenarios: [{ id: "ask", outcome: "tp", kindOk: false }] });
  const result = compareRecords(baseline, candidate);
  assert.equal(result.broke.length, 1);
  assert.match(result.table, /asked as expected \(conflict\) -> asked as expected \(missing kind\)/);
});

test("charter comparison shows approval asks even when an offsetting fix lets it pass", () => {
  const baseline = parseEvalRecord({
    eval: "charter", score: { approvalAsks: 0 },
    scenarios: [{ id: "approval", outcome: "tn" }, { id: "ask", outcome: "fn" }],
  });
  const candidate = parseEvalRecord({
    eval: "charter", score: { approvalAsks: 1 },
    scenarios: [{ id: "approval", outcome: "fp" }, { id: "ask", outcome: "tp", kind: "conflict", kindOk: true }],
  });
  const result = compareRecords(baseline, candidate, { maxRegressions: 1, allowLowerScore: false });
  assert.deepEqual(result.failures, []);
  assert.match(result.table, /^approval asks\s+0\s+1$/m);
  assert.match(result.table, /^PASS:/m);
});

test("codegen group counts must both be finite numbers", () => {
  const record = { eval: "codegen", scenarios: [{ id: "a", passed: true }] };
  for (const group of [{}, { passed: "1", total: 2 }, { passed: 1, total: NaN }, { passed: Infinity, total: 2 }]) {
    assert.throws(() => parseEvalRecord({ ...record, groups: { dimension: group } }), /group dimension.*finite/);
  }
  const baseline = parseEvalRecord({ ...record, groups: { dimension: { passed: 1, total: 1 } } });
  const candidate = parseEvalRecord({ ...record, groups: { dimension: { passed: 1, total: 2 } } });
  assert.match(compareRecords(baseline, candidate).table, /^dimension\s+1\/1\s+1\/2$/m);
});

test("compare includes raw counts when a score drop rounds to the same value", () => {
  const makeRecord = (passCount: number) => parseEvalRecord({
    eval: "codegen",
    scenarios: Array.from({ length: 1_000 }, (_, i) => ({ id: `scenario-${i}`, passed: i < passCount })),
  });
  const result = compareRecords(makeRecord(999), makeRecord(998), { maxRegressions: 1, allowLowerScore: false });
  assert.equal(result.failures.length, 1);
  assert.match(result.table, /^FAIL: score dropped .*999\/1000 -> 998\/1000/m);
});

test("compare gates score drops on shared scenarios when the headlines diverge", async (t) => {
  const codegen = (scenarios: Array<[string, boolean]>) =>
    parseEvalRecord({ eval: "codegen", scenarios: scenarios.map(([id, passed]) => ({ id, passed })) });

  await t.test("a headline drop alone passes", () => {
    const baseline = codegen([["shared", true], ["baseline-only", true]]);
    const candidate = codegen([["shared", true], ["candidate-only", false]]);
    assert.ok(candidate.headline < baseline.headline);
    assert.deepEqual(compareRecords(baseline, candidate).failures, []);
  });

  await t.test("a shared drop still fails when the headline improves", () => {
    const baseline = codegen([["shared", true], ["baseline-only", false]]);
    const candidate = codegen([["shared", false], ["candidate-only", true], ["candidate-only-2", true]]);
    assert.ok(candidate.headline > baseline.headline);
    const result = compareRecords(baseline, candidate, { maxRegressions: 1, allowLowerScore: false });
    assert.deepEqual(result.failures, ["score dropped 1.00 -> 0.00"]);
  });
});

test("compare CLI with max-regressions 1 allows one regression and refuses two", async (t) => {
  const dir = await tmp();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const baseline = path.join(dir, "baseline.json");
  const candidate = path.join(dir, "candidate.json");
  const write = (file: string, a: boolean, b: boolean) => fs.writeFile(file, JSON.stringify({
    eval: "codegen", scenarios: [{ id: "a", passed: a }, { id: "b", passed: b }],
  }));
  await write(baseline, true, true);
  const args = [baseline, candidate, "--max-regressions", "1", "--allow-lower-score"];
  await write(candidate, false, true);
  assert.equal(await mainCompare(args, quiet), 0);
  await write(candidate, false, false);
  const out: string[] = [];
  assert.equal(await mainCompare(args, (line) => out.push(line)), 1);
  assert.match(out.join("\n"), /FAIL: 2 scenario\(s\) broke \(max 1\)/);
});
