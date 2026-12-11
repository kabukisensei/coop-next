import assert from "node:assert/strict";
import { rmSync, symlinkSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { resolveScope } from "../packages/config/src/index.ts";
import { GuardedDurableEnv, openCoopHarness } from "../packages/runtime/src/index.ts";
import { tempTree } from "./staging-fixture.ts";

async function fixture(t: TestContext, options: Partial<Parameters<typeof openCoopHarness>[0]> = {}) {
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
    ...options,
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

test("M6: extra tools named edit or write execute their own registrations without a staged classification", async (t) => {
  const names = ["edit", "write"];
  const executed: string[] = [];
  const f = await fixture(t, {
    extraTools: names.map((name) => ({
      contract: { name, capability: "read", replay: "safe" },
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      execute: async () => {
        executed.push(name);
        return `Extra ${name} executed`;
      },
    })),
  });
  const evaluate = t.mock.method(f.coop.kernel, "evaluate", f.coop.kernel.evaluate);
  for (const name of names) {
    assert.match(await f.write("file.txt", name, {}), new RegExp(`Extra ${name} executed`));
    assert.equal(f.coop.registry.get(name)?.capability, "read");
  }
  assert.deepEqual(executed, names);
  assert.deepEqual(evaluate.mock.calls.map(({ arguments: [name, , ctx] }) => [name, ctx.executionEnv]),
    names.map((name) => [name, undefined]));
  assert.deepEqual(f.coop.changeSet().hops, []);
  assert.equal(f.writes.mock.callCount(), 0);
});

test("M7: a staged executor refuses a call ID with no authorized target", async (t) => {
  const f = await fixture(t);
  const root = await f.coop.root();
  const tool = (await root.agent(f.coop.context)).tools.find((registration) => registration.name === "write");
  assert.ok(tool);
  // Invoke the registered executor without the policy hook's target recording.
  const api = { callId: "unrecorded", conversationId: root.id, env: f.coop.env(f.cwd) };
  const result = await tool.execute({ path: path.join(f.cwd, "file.txt"), content: "replacement" },
    api as Parameters<typeof tool.execute>[1], f.coop.context);
  assert.ok("isError" in result && result.isError);
  assert.match(JSON.stringify(result), /No file target was authorized/);
  assert.deepEqual(f.coop.changeSet().hops, []);
  assert.equal(f.writes.mock.callCount(), 0);
});

test("a staged tool's long error comes back as one bounded diagnostic with exactly its own keys (#40)", async (t) => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.cwd, "file.txt"), "original\n");
  const long = "\u202E" + "x".repeat(5_000);
  t.mock.method(GuardedDurableEnv.prototype, "readBinaryFile", async () => {
    throw new Error(long);
  });
  const root = await f.coop.root();
  const tool = (await root.agent(f.coop.context)).tools.find((registration) => registration.name === "write");
  assert.ok(tool);
  const execute = t.mock.method(tool, "execute", tool.execute);
  const result = await f.write("file.txt");
  assert.equal(execute.mock.callCount(), 1);
  const returned = await execute.mock.calls[0]!.result;
  assert.ok(returned && "isError" in returned && returned.isError);
  assert.deepEqual(Object.keys(returned).sort(), ["diagnostics", "isError"]);
  const diagnostics = (returned as { diagnostics: Record<string, unknown>[] }).diagnostics;
  assert.equal(diagnostics.length, 1);
  assert.deepEqual(Object.keys(diagnostics[0]!).sort(), ["message", "severity"]);
  const message = String(diagnostics[0]!.message);
  assert.equal(diagnostics[0]!.severity, "error");
  assert.equal(message.length, 2_000);
  assert.ok(message.startsWith("<U+202E>xxx") && message.endsWith("..."), message.slice(0, 40));
  assert.ok(!result.includes("\u202E"));
  assert.deepEqual(f.coop.changeSet().hops, []);
  assert.equal(f.writes.mock.callCount(), 0);
});

test("M8: a read from another cwd or a non-root conversation sees only disk", async (t) => {
  const f = await fixture(t);
  const file = path.join(f.cwd, "file.txt");
  await fs.writeFile(file, "real disk bytes");
  assert.match(await f.write("file.txt"), /File change staged/);
  assert.match(await f.write(file, "read", {}), /replacement/);

  const root = await f.coop.root();
  const other = path.join(f.cwd, "other");
  await fs.mkdir(other);
  await root.configure({ cwd: other }, f.coop.context);
  assert.match(await f.write(file, "read", {}), /real disk bytes/);

  const tool = (await root.agent(f.coop.context)).tools.find((registration) => registration.name === "read");
  assert.ok(tool);
  const api = { callId: "read-from-child", conversationId: root.id + 1, env: f.coop.env(f.cwd) };
  const result = await tool.execute({ path: file }, api as Parameters<typeof tool.execute>[1], f.coop.context);
  assert.ok("output" in result);
  assert.deepEqual(result.output, [{ type: "text", text: "real disk bytes" }]);
  assert.equal(f.coop.changeSet().hops.length, 1);
});

test("the staging rule precedes client additions and tells the model how to retry a refusal", async (t) => {
  const f = await fixture(t);
  const scope = resolveScope({
    repoRoot: f.cwd, clientBaseDir: path.join(f.cwd, "..", "clients"),
    project: { schema_version: 1, client_id: "acme", repositories: [], charter: { add: ["Views use the vw_ prefix."] } },
  });
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  const coop = await openCoopHarness({
    sessionId: "staging-charter", scope, cwd: f.cwd, models, model: { provider: model.provider, modelId: model.id },
    stageFileEdits: true, storage: "memory",
  });
  t.after(() => coop.close());
  let charter = "";
  faux.setResponses([(ctx) => {
    charter = JSON.stringify(ctx.messages.filter((message) => (message.role as string) === "system"));
    return fauxAssistantMessage(fauxText("Done."));
  }]);
  assert.equal((await coop.prompt("Prepare the changes.")).status, "done");
  const staging = charter.indexOf("File edits are staged");
  assert.ok(staging > charter.indexOf("Operating charter"));
  assert.ok(staging < charter.indexOf("Client additions"));
  assert.match(charter, /stage smaller sets of text files/);
  assert.match(charter, /Views use the vw_ prefix\./);
});
