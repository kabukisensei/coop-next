/**
 * Child process for the crash-recovery test in tests/durable-harness.test.ts.
 *
 *   node --experimental-strip-types durable-crash-child.ts start   <workDir>
 *   node --experimental-strip-types durable-crash-child.ts recover <workDir>
 *
 * `start` opens SQLite storage and submits a turn whose model calls `probe_safe` (replay: "safe")
 * and `probe_unsafe` (replay: "unsafe") in one round. Each tool appends one line to its counter
 * file and then, in `start`, never returns: the parent SIGKILLs this process mid-call.
 *
 * `recover` reopens the same storage, resumes, records the tool results the model receives in
 * `result.json`, and exits once the conversation is idle.
 */
import fs from "node:fs/promises";
import path from "node:path";

import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type ToolResultMessage,
} from "@earendil-works/pi-ai";

import { resolveScope } from "../../packages/config/src/index.ts";
import { InMemoryWorkflow, openCoopHarness } from "../../packages/runtime/src/index.ts";
import type { RegisteredCoopTool } from "../../packages/tools-coop/src/index.ts";

const [mode, workDir] = process.argv.slice(2);
if ((mode !== "start" && mode !== "recover") || !workDir) {
  console.error("usage: durable-crash-child.ts start|recover <workDir>");
  process.exit(2);
}

const repoRoot = path.join(workDir, "repo");
await fs.mkdir(repoRoot, { recursive: true });
const scope = resolveScope({
  repoRoot,
  clientBaseDir: path.join(workDir, "clients"),
  project: { schema_version: 1, client_id: "acme", repositories: [] },
});

const hang = (): Promise<never> => new Promise<never>(() => {});

function probe(name: string, capability: "read" | "write_local", replay: "safe" | "unsafe"): RegisteredCoopTool {
  return {
    contract: { name, capability, replay },
    async execute() {
      // The side effect whose count the parent checks.
      await fs.appendFile(path.join(workDir!, `${name}.count`), `${mode}\n`, "utf8");
      if (mode === "start") return hang();
      return `${name} completed`;
    },
  };
}

const faux = fauxProvider();
const models = createModels();
models.setProvider(faux.provider);
const m = faux.getModel();

if (mode === "start") {
  faux.setResponses([
    fauxAssistantMessage(
      [fauxToolCall("probe_safe", {}, { id: "call_safe" }), fauxToolCall("probe_unsafe", {}, { id: "call_unsafe" })],
      { stopReason: "toolUse" },
    ),
  ]);
} else {
  faux.setResponses([
    async (context) => {
      const results = context.messages
        .filter((msg): msg is ToolResultMessage => msg.role === "toolResult")
        .map((msg) => ({
          toolCallId: msg.toolCallId,
          toolName: msg.toolName,
          isError: msg.isError,
          text: msg.content.map((c) => (c.type === "text" ? c.text : "")).join(""),
        }));
      await fs.writeFile(path.join(workDir, "result.json"), JSON.stringify(results, null, 2), "utf8");
      return fauxAssistantMessage(fauxText("recovered"));
    },
  ]);
}

const workflow = new InMemoryWorkflow();
workflow.approvePlan("plan_crash"); // lets the write_local probe pass the plan gate

const coop = await openCoopHarness({
  sessionId: "s_crash",
  scope,
  cwd: repoRoot,
  models,
  model: { provider: m.provider, modelId: m.id },
  storage: "sqlite",
  sqlitePath: path.join(workDir, "agent.sqlite"),
  workflow,
  coopTools: [],
  codingTools: false,
  extraTools: [probe("probe_safe", "read", "safe"), probe("probe_unsafe", "write_local", "unsafe")],
  toolExecution: "parallel",
});

if (mode === "start") {
  // Never settles: the tools hang in `start` and the parent kills this process.
  await coop.prompt("run both probes", { requestId: "crash-turn-1" });
} else {
  coop.resume();
  await coop.waitForIdle();
  await coop.close();
  process.exit(0);
}
