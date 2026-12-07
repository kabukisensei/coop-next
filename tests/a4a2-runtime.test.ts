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
  assert.match(observed.join(" "), /final<U\+202E>/);
  assert.equal(coop.registry.get("apply_change_set"), undefined);
  assert.deepEqual(attempted, []);
  assert.deepEqual(await snapshot(cwd), before);
  await assert.rejects(fs.stat(scope.paths.backupsDir), { code: "ENOENT" });
  coop.discardChangeSet();
  assert.deepEqual(coop.changeSet().hops, []);
});
