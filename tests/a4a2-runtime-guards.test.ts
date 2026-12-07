import assert from "node:assert/strict";
import { rmSync, symlinkSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { resolveScope } from "../packages/config/src/index.ts";
import { GuardedDurableEnv, openCoopHarness } from "../packages/runtime/src/index.ts";
import { tempTree } from "./staging-fixture.ts";

async function fixture(t: TestContext) {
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
    sessionId: "staging-guards", scope, cwd, models, model: { provider: model.provider, modelId: model.id },
    stageFileEdits: true, storage: "memory",
    workflow: {
      get: () => ({ phase: "plan", isAtDeskSession: true, activeProdPermits: [], lineageCheckedTargets: [] }),
      recordLineage: () => {},
    },
  });
  t.after(() => coop.close());
  const writes = t.mock.method(GuardedDurableEnv.prototype, "writeFile", GuardedDurableEnv.prototype.writeFile);
  async function write(file: string, name = "write", args: Parameters<typeof fauxToolCall>[1] = { content: "replacement" }) {
    let result = "";
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall(name, { path: file, ...args }), { stopReason: "toolUse" }),
      (ctx) => {
        const tool = ctx.messages.findLast((message) => message.role === "toolResult");
        result = JSON.stringify(tool);
        return fauxAssistantMessage(fauxText("Done."));
      },
    ]);
    assert.equal((await coop.prompt("Prepare the file changes.")).status, "done");
    return result;
  }
  return { cwd, coop, write, writes };
}

test("a symlink swap after policy allows the target refuses the staged edit", async (t) => {
  const f = await fixture(t);
  const first = path.join(f.cwd, "first");
  const second = path.join(f.cwd, "second");
  const link = path.join(f.cwd, "link");
  await fs.mkdir(first);
  await fs.mkdir(second);
  for (const dir of [first, second]) await fs.writeFile(path.join(dir, "file.txt"), "base");
  await fs.symlink(first, link, "junction");
  const evaluate = f.coop.kernel.evaluate;
  let evaluated: string | undefined;
  t.mock.method(f.coop.kernel, "evaluate", async (...args: Parameters<typeof evaluate>) => {
    const decision = await evaluate.apply(f.coop.kernel, args);
    if (args[0] === "edit") {
      evaluated = decision.action;
      rmSync(link);
      symlinkSync(second, link, "junction");
    }
    return decision;
  });
  const result = await f.write("link/file.txt", "edit", { edits: [{ oldText: "base", newText: "replacement" }] });
  assert.equal(evaluated, "allow");
  assert.equal(await fs.realpath(link), second);
  assert.match(result, /File target changed after policy evaluation/);
  assert.deepEqual(f.coop.changeSet().hops, []);
  assert.equal(f.writes.mock.callCount(), 0);
  for (const dir of [first, second]) assert.equal(await fs.readFile(path.join(dir, "file.txt"), "utf8"), "base");
});

test("the root conversation cannot stage a write from a different working directory", async (t) => {
  const f = await fixture(t);
  const other = path.join(f.cwd, "other");
  await fs.mkdir(other);
  await (await f.coop.root()).configure({ cwd: other }, f.coop.context);
  assert.equal(await f.coop.rootCwd(), other);
  const result = await f.write("file.txt");
  assert.match(result, /Staging is available only in the root conversation's working directory/);
  assert.deepEqual(f.coop.changeSet().hops, []);
  assert.equal(f.writes.mock.callCount(), 0);
  await assert.rejects(fs.stat(path.join(other, "file.txt")), { code: "ENOENT" });
  await assert.rejects(fs.stat(path.join(f.cwd, "file.txt")), { code: "ENOENT" });
});

test("the harness refuses production apply even with the exact reviewed hash", async (t) => {
  const f = await fixture(t);
  const relative = "Acme-Prod/file.txt";
  assert.match(await f.write(relative), /File change staged/);
  const set = f.coop.changeSet();
  assert.equal(set.hops.length, 1);
  assert.equal(f.coop.reviewChangeSet(set).action, "require_prod_permit");
  const result = await f.coop.applyApprovedChangeSet("review", set, set.hash);
  assert.equal(result.ok, false);
  assert.ok(!result.ok && result.stage === "preflight");
  assert.match(result.reason, /targeting production cannot be applied/);
  assert.equal(f.writes.mock.callCount(), 0);
  await assert.rejects(fs.stat(path.join(f.cwd, relative)), { code: "ENOENT" });
});
