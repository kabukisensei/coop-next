import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { resolveScope } from "../packages/config/src/index.ts";
import { GuardedDurableEnv, openCoopHarness } from "../packages/runtime/src/index.ts";
import { snapshot, tempTree } from "./staging-fixture.ts";

test("the harness stages across phases, reads its overlay, and never mutates the file environment", async (t) => {
  const tmp = await tempTree(t);
  const cwd = path.join(tmp, "repo");
  await fs.mkdir(cwd);
  const file = path.join(cwd, "original.txt");
  await fs.writeFile(file, "base\r\n");
  const scope = resolveScope({
    repoRoot: cwd, clientBaseDir: path.join(tmp, "clients"),
    project: { schema_version: 1, client_id: "acme", repositories: [] },
  });
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  let phase: "plan" | "execute" = "plan";
  const coop = await openCoopHarness({
    sessionId: "s", scope, cwd, models, model: { provider: model.provider, modelId: model.id },
    stageFileEdits: true, storage: "memory",
    workflow: {
      get: () => ({ phase, isAtDeskSession: true, activeProdPermits: [], lineageCheckedTargets: [] }),
      recordLineage: () => {},
    },
  });
  t.after(() => coop.close());
  const attempted: string[] = [];
  for (const name of ["writeFile", "appendFile", "truncateFile", "renameFile", "createDir", "remove", "createTempDir", "createTempFile"] as const) {
    t.mock.method(GuardedDurableEnv.prototype, name, () => {
      attempted.push(name);
      throw new Error("File environment mutation during staging");
    });
  }
  const before = await snapshot(cwd);
  const run = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
    fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
  const observed: string[] = [];
  faux.setResponses([
    run("edit", { path: "original.txt", edits: [{ oldText: "base", newText: "middle" }] }),
    () => {
      phase = "execute";
      return run("edit", { path: "original.txt", edits: [{ oldText: "middle", newText: "final\u202E" }] });
    },
    run("write", { path: "new/nested.txt", content: "new\n" }),
    run("read", { path: "original.txt" }),
    (ctx) => {
      const result = ctx.messages.at(-1);
      if (result?.role === "toolResult") {
        for (const part of result.content) if (part.type === "text") observed.push(part.text);
      }
      return run("apply_change_set", { hash: "a".repeat(64) });
    },
    fauxAssistantMessage(fauxText("Done.")),
  ]);
  assert.equal((await coop.prompt("Prepare the file changes.")).status, "done");
  const set = coop.changeSet();
  assert.equal(set.hops.length, 2);
  assert.deepEqual(Buffer.from(set.hops[0]!.afterBytes), Buffer.from("final\u202E\r\n"));
  assert.ok(observed.includes("final\u202E\r\n"));
  assert.equal(coop.registry.get("apply_change_set"), undefined);
  assert.deepEqual(attempted, []);
  assert.deepEqual(await snapshot(cwd), before);
  await assert.rejects(fs.stat(scope.paths.backupsDir), { code: "ENOENT" });
  coop.discardChangeSet();
  assert.deepEqual(coop.changeSet().hops, []);
});

test("staged reads match the real read tool for exact text, windows and truncation", async (t) => {
  const tmp = await tempTree(t);
  const cwd = path.join(tmp, "repo");
  await fs.mkdir(cwd);
  const scope = resolveScope({
    repoRoot: cwd, clientBaseDir: path.join(tmp, "clients"),
    project: { schema_version: 1, client_id: "acme", repositories: [] },
  });
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  const coop = await openCoopHarness({
    sessionId: "read-parity", scope, cwd, models, model: { provider: model.provider, modelId: model.id },
    stageFileEdits: true, storage: "memory",
  });
  t.after(() => coop.close());
  const run = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
    fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
  const cases = [
    { name: "CRLF", content: "table Sales\r\n\tmeasure 'Total' = 2\r\nend\r\n" },
    { name: "tabs", content: "\tcolumn x\n\t\tproperty: y\n" },
    { name: "BOM", content: "\uFEFFfirst\n\uFEFFsecond\n" },
    { name: "zero-width", content: "before\u200Bafter\n" },
    { name: "3,000-character line", content: "x".repeat(3_000) + "\n" },
    { name: "line window", content: "\uFEFFfirst\r\n\tsecond\r\nthird\r\nlast\r\n", window: { offset: 2, limit: 2 } },
    { name: "empty window", content: "first\nsecond", window: { offset: 2, limit: 0 } },
    { name: "line cap", content: "row\r\n".repeat(2_100) },
    { name: "byte cap", content: "中".repeat(30_000) + "\r\n" },
  ];
  const outputs = new Map<string, { disk?: unknown; staged?: unknown }>();
  const responses: Parameters<typeof faux.setResponses>[0] = [];
  for (const [i, { name, content, window }] of cases.entries()) {
    const staged = `staged-${i}.txt`;
    const disk = `disk-${i}.txt`;
    const result: { disk?: unknown; staged?: unknown } = {};
    outputs.set(name, result);
    await fs.writeFile(path.join(cwd, disk), content);
    responses.push(run("write", { path: staged, content }), run("read", { path: disk, ...window }), (ctx) => {
      const previous = ctx.messages.at(-1);
      if (previous?.role === "toolResult" && !previous.isError) result.disk = previous.content;
      return run("read", { path: staged, ...window });
    }, (ctx) => {
      const previous = ctx.messages.at(-1);
      if (previous?.role === "toolResult") result.staged = previous.content;
      if (i === 0 && previous?.role === "toolResult") {
        const read = previous.content.find((block) => block.type === "text")?.text ?? "";
        const line = read.split(/\r?\n/)[1] ?? "";
        return run("edit", { path: staged, edits: [{ oldText: line, newText: "\tmeasure 'Total' = 3" }] });
      }
      return fauxAssistantMessage(fauxText("Read complete."));
    });
    if (i === 0) responses.push(fauxAssistantMessage(fauxText("Edit complete.")));
  }
  // Each prompt ends on its text response. The overlay stays live in the harness between prompts.
  faux.setResponses(responses);
  for (const [i, { name }] of cases.entries()) {
    assert.equal((await coop.prompt(`Read fixture ${i}.`)).status, "done");
    const result = outputs.get(name)!;
    assert.ok(result.disk !== undefined, name);
    if (name === "byte cap") {
      // The real read diagnostic includes the requested path in its continuation command.
      const text = (output: unknown) => JSON.stringify(output).replaceAll(/(?:disk|staged)-8\.txt/g, "fixture.txt");
      assert.equal(text(result.staged), text(result.disk), name);
    } else {
      assert.deepEqual(result.staged, result.disk, name);
    }
  }
  assert.deepEqual(Buffer.from(coop.changeSet().hops[0]!.afterBytes),
    Buffer.from("table Sales\r\n\tmeasure 'Total' = 3\r\nend\r\n"));
});
