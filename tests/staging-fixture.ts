import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import {
  createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type ToolResultMessage,
} from "@earendil-works/pi-ai";
import { resolveScope } from "../packages/config/src/index.ts";
import { InMemoryWorkflow, openCoopHarness, type GuardedDurableEnv } from "../packages/runtime/src/index.ts";

export async function tempTree(t: TestContext) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "coop-a4a-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

export async function codingFixture(t: TestContext, root: string) {
  const cwd = path.join(root, "repo");
  await fs.mkdir(cwd, { recursive: true });
  const scope = resolveScope({
    repoRoot: cwd,
    clientBaseDir: path.join(root, "client-state"),
    project: { schema_version: 1, client_id: "acme", repositories: [{ name: "repo", path: ".", role: "docs" }] },
  });
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  const workflow = new InMemoryWorkflow();
  workflow.approvePlan("fixture-plan");
  const harness = await openCoopHarness({
    sessionId: "fixture", scope, cwd, models, model: { provider: model.provider, modelId: model.id }, workflow, storage: "memory",
  });
  t.after(() => harness.close());
  return {
    cwd,
    backupDir: scope.paths.backupsDir,
    env: harness.env() as GuardedDurableEnv,
    async runReal(call: FileCall) {
      let result: ToolResultMessage | undefined;
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall(call.name, call.args), { stopReason: "toolUse" }),
        (context) => {
          result = context.messages.filter((m): m is ToolResultMessage => m.role === "toolResult").at(-1);
          return fauxAssistantMessage(fauxText("done"));
        },
      ]);
      await harness.prompt("Run the fixture call.");
      if (!result) throw new Error("Expected a real tool result");
      return result;
    },
  };
}

export type FileCall = { name: "write" | "edit"; args: Parameters<typeof fauxToolCall>[1] };
export const write = (file: string, content: string): FileCall => ({ name: "write", args: { path: file, content } });
export const edit = (file: string, oldText: string, newText: string): FileCall => ({
  name: "edit", args: { path: file, edits: [{ oldText, newText }] },
});

export async function snapshot(root: string) {
  const entries: { path: string; mtimeMs: number; bytes?: Buffer }[] = [];
  async function visit(relative: string) {
    const absolute = path.join(root, relative);
    const stat = await fs.stat(absolute);
    if (stat.isDirectory()) {
      entries.push({ path: relative, mtimeMs: stat.mtimeMs });
      for (const name of (await fs.readdir(absolute)).sort()) await visit(path.join(relative, name));
    } else {
      entries.push({ path: relative, mtimeMs: stat.mtimeMs, bytes: await fs.readFile(absolute) });
    }
  }
  await visit(".");
  return entries;
}
