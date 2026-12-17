import { mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { zstdDecompressSync } from "node:zlib";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { loadProjectConfig, localPathProblem, resolveScope } from "../packages/config/src/index.ts";
import { scriptEntry } from "../packages/config/src/script-entry.ts";
import { createConfiguredModels, openCoopHarness, type OpenCoopHarnessOptions } from "../packages/runtime/src/index.ts";

const TOKEN_ESTIMATE = "ceil(chars/4), a character-based estimate rather than a tokenizer count";
const BUDGET_FILE = new URL("./context-budget.json", import.meta.url);
const REQUEST_OPTIONS = new Set([
  "model", "store", "stream", "input", "text", "include", "prompt_cache_key",
  "tool_choice", "parallel_tool_calls", "max_output_tokens", "reasoning",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function chars(text: string): number {
  let count = text.length;
  for (let index = 0; index < text.length - 1; index++) {
    const lead = text.charCodeAt(index);
    if (lead < 0xd800 || lead > 0xdbff) continue;
    const trail = text.charCodeAt(index + 1);
    if (trail >= 0xdc00 && trail <= 0xdfff) {
      count--;
      index++;
    }
  }
  return count;
}

function jsonChars(value: unknown): number {
  return chars(JSON.stringify(value) ?? "");
}

function size(chars: number) {
  return { chars, estimatedTokens: Math.ceil(chars / 4) };
}

function messageText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content) || !content.every((part) =>
    isRecord(part) && part.type === "input_text" && typeof part.text === "string"
  )) return undefined;
  return content.map((part) => part.text).join("");
}

/** Counts text by Unicode code point and tool declarations by compact JSON, including their wrappers. */
export function analyzeRequest(body: unknown) {
  if (!isRecord(body)) throw new Error("Expected a provider request JSON object.");
  const tools: Array<{ name: string; chars: number; estimatedTokens: number }> = [];
  let toolsChars = 0;
  let charterChars = 0;
  let developerChars = 0;
  let userChars = 0;
  let otherChars = 0;
  let otherItems = 0;
  const inputs = body.input;
  for (const item of Array.isArray(inputs) ? inputs : []) {
    if (isRecord(item)) {
      if (item.type === "additional_tools" && item.role === "developer" && Array.isArray(item.tools)) {
        toolsChars += jsonChars(item);
        for (const tool of item.tools) {
          tools.push({
            name: isRecord(tool) && typeof tool.name === "string" && tool.name.trim() ? tool.name : "(unnamed tool)",
            ...size(jsonChars(tool)),
          });
        }
        continue;
      }
      const text = item.type === undefined || item.type === "message" ? messageText(item.content) : undefined;
      if (text !== undefined && item.role === "developer") {
        let end = 0;
        for (const match of text.matchAll(/<coop_charter>[\s\S]*?(?:<\/coop_charter>|$)/g)) {
          developerChars += chars(text.slice(end, match.index));
          charterChars += chars(match[0]);
          end = match.index + match[0].length;
        }
        developerChars += chars(text.slice(end));
        continue;
      }
      if (text !== undefined && item.role === "user") {
        userChars += chars(text);
        continue;
      }
    }
    otherItems++;
    otherChars += jsonChars(item);
  }

  if (inputs !== undefined && !Array.isArray(inputs)) {
    otherItems++;
    otherChars += jsonChars(inputs);
  }
  for (const [key, value] of Object.entries(body)) {
    if (REQUEST_OPTIONS.has(key)) continue;
    otherItems++;
    otherChars += jsonChars({ [key]: value });
  }

  tools.sort((a, b) => b.chars - a.chars);
  const fixed = toolsChars + charterChars + developerChars;
  return {
    model: typeof body.model === "string" ? body.model : null,
    tool_choice: body.tool_choice ?? null,
    parallel_tool_calls: body.parallel_tool_calls ?? null,
    tokenEstimate: TOKEN_ESTIMATE,
    sections: {
      tools: { ...size(toolsChars), count: tools.length, byTool: tools },
      charter: size(charterChars),
      otherDeveloper: size(developerChars),
      user: size(userChars),
      other: { ...size(otherChars), count: otherItems },
    },
    fixed: size(fixed),
    total: size(fixed + userChars + otherChars),
    requestJson: size(jsonChars(body)),
  };
}

export interface MeasureOptions {
  project?: string;
  /** Directory containing per-client subdirectories. */
  clientDir?: string;
  /** Maximum duration of the measurement prompt. */
  timeoutMs?: number;
  /** Harness seam for tests of capture and cleanup. */
  openHarness?: (options: OpenCoopHarnessOptions) => Promise<{
    prompt(text: string): Promise<{ status: string }>;
    close(): Promise<void>;
  }>;
}

const CANNED_REPLY = [
  'data: {"type":"response.created","response":{"id":"r1"}}',
  'data: {"type":"response.completed","response":{"id":"r1","status":"completed","output":[{"type":"message","id":"m1","role":"assistant","status":"completed","content":[{"type":"output_text","text":"ok"}]}],"usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}}',
  "data: [DONE]",
  "",
].join("\n\n");

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

function decodeRequest(bytes: Buffer): unknown {
  const zstd = bytes.subarray(0, ZSTD_MAGIC.length).equals(ZSTD_MAGIC);
  try {
    const json = zstd ? zstdDecompressSync(bytes, { maxOutputLength: 64 * 1024 * 1024 }) : bytes;
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(json));
  } catch (error) {
    if (zstd && isRecord(error) && error.code === "ERR_BUFFER_TOO_LARGE") {
      throw new Error("Captured zstd body exceeds the 64 MiB decompression limit.");
    }
    throw new Error(zstd ? "Captured request is not valid zstd-compressed JSON." : "Captured request is not valid JSON.");
  }
}

class UsageError extends Error {}

function validateDirectoryPath(flag: "--project" | "--client-dir", dir: string) {
  const problem = localPathProblem(dir);
  if (problem) throw new UsageError(`${flag} ${problem}.`);
  if (dir.split(/[\\/]/).some((part) => part !== "." && part !== ".." && /[. ]$/.test(part))) {
    throw new UsageError(`${flag} has a path component ending in a dot or space.`);
  }
}

async function measurementScope(scratch: string, options: MeasureOptions) {
  if (options.clientDir !== undefined && options.project === undefined) {
    throw new UsageError("--client-dir requires --project.");
  }
  if (options.project !== undefined) validateDirectoryPath("--project", options.project);
  let clientBaseDir = path.join(scratch, "clients");
  if (options.clientDir !== undefined) {
    validateDirectoryPath("--client-dir", options.clientDir);
    try {
      clientBaseDir = await realpath(options.clientDir);
      if (!(await stat(clientBaseDir)).isDirectory()) throw new Error("Expected a directory.");
    } catch (error) {
      throw new UsageError(`--client-dir must be an existing directory: ${error instanceof Error ? error.message : String(error)}`);
    }
    validateDirectoryPath("--client-dir", clientBaseDir);
  }
  try {
    const cwd = options.project === undefined ? scratch : await realpath(options.project);
    if (options.project !== undefined) validateDirectoryPath("--project", cwd);
    const project = options.project === undefined
      ? { schema_version: 1 as const, client_id: "acme-measure", repositories: [] }
      : await loadProjectConfig(cwd);
    const scope = resolveScope({
      repoRoot: cwd,
      project,
      machineDir: path.join(scratch, "machine"),
      clientBaseDir,
    });
    // Project and client material are read in place. Keep runtime paths for writes in scratch.
    scope.paths.auditLogPath = path.join(scratch, "guardrails-audit.jsonl");
    scope.paths.sqlitePath = path.join(scratch, "agent.sqlite");
    scope.paths.backupsDir = path.join(scratch, "backups");
    scope.paths.proposedLearningsPath = path.join(scratch, "proposed-learnings.jsonl");
    return { cwd, scope };
  } catch (error) {
    if (options.project !== undefined) {
      throw new UsageError(`Cannot load --project with .coop/project.yml: ${error instanceof Error ? error.message : String(error)}`);
    }
    throw error;
  }
}

function checkRequestAbort(signal: AbortSignal) {
  if (signal.aborted) throw new DOMException("Measurement fetch was aborted.", "AbortError");
}

async function readRequestBody(request: Request): Promise<Buffer> {
  const { signal, body } = request;
  checkRequestAbort(signal);
  if (!body) return Buffer.alloc(0);

  const reader = body.getReader();
  const abort = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    const chunks: Uint8Array[] = [];
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      chunks.push(chunk.value);
    }
    return Buffer.concat(chunks);
  } catch (error) {
    checkRequestAbort(signal);
    throw error;
  } finally {
    signal.removeEventListener("abort", abort);
    reader.releaseLock();
  }
}

let measuring = false;

/** Captures one fresh-session request. The network interceptor is process-wide during the probe. */
export async function measureContext(options: MeasureOptions = {}) {
  if (measuring) throw new Error("A context measurement is already running in this process.");
  measuring = true;
  let restoreFetch: (() => void) | undefined;
  let restoreWebSocket: (() => void) | undefined;
  let scratch: string | undefined;
  try {
    scratch = await mkdtemp(path.join(os.tmpdir(), "coop-measure-"));
    const { cwd, scope } = await measurementScope(scratch, options);
    const credentials = new InMemoryCredentialStore();
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const header = encode({ alg: "none", typ: "JWT" });
    const payload = encode({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-measure" }, exp: 4102444800 });
    await credentials.modify("openai-codex", async () => ({
      type: "oauth",
      access: `${header}.${payload}.fake-signature`,
      refresh: "fake-refresh",
      expires: Date.now() + 3600_000,
    }));
    let captured: { bytes: Buffer; contentEncoding: string | null } | undefined;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const bytes = await readRequestBody(request);
      checkRequestAbort(request.signal);
      captured ??= { bytes, contentEncoding: request.headers.get("content-encoding") };
      return new Response(CANNED_REPLY, { status: 200, headers: { "content-type": "text/event-stream" } });
    };

    restoreFetch = () => { globalThis.fetch = originalFetch; };

    const originalWebSocket = globalThis.WebSocket;
    globalThis.WebSocket = class {
      constructor() {
        throw new Error("WebSocket is blocked during context measurement.");
      }
    } as unknown as typeof WebSocket;
    restoreWebSocket = () => { globalThis.WebSocket = originalWebSocket; };

    const choice = createConfiguredModels({}, { credentials });
    // Pin SSE so the provider cannot try its WebSocket transport before reaching intercepted fetch.
    const stream = choice.models.stream.bind(choice.models);
    const streamSimple = choice.models.streamSimple.bind(choice.models);
    // The cache key is in the body, so give it a stable value for reproducible compression.
    const transportOptions = { transport: "sse", sessionId: "00000000-0000-0000-0000-000000000000" } as const;
    choice.models.stream = (model, context, opts) => stream(model, context, Object.assign({}, opts, transportOptions));
    choice.models.streamSimple = (model, context, opts) => streamSimple(model, context, { ...opts, ...transportOptions });
    const coop = await (options.openHarness ?? openCoopHarness)({
      sessionId: "measure-context", scope, cwd, models: choice.models, model: choice.model,
      reasoning: choice.reasoning, stageFileEdits: true, storage: "memory",
    });
    const timeoutMs = options.timeoutMs ?? 60_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Context measurement timed out after ${timeoutMs} ms.`)), timeoutMs);
      });
      const result = await Promise.race([coop.prompt("hi"), deadline]);
      if (!captured) throw new Error("No provider request captured while prompting the harness.");
      if (result.status !== "done") throw new Error("The harness did not complete the measurement turn.");
      const { bytes, contentEncoding } = captured;
      return { ...analyzeRequest(decodeRequest(bytes)), wireBytes: bytes.length, contentEncoding };
    } finally {
      clearTimeout(timer);
      await coop.close();
    }
  } finally {
    try {
      try {
        restoreWebSocket?.();
      } finally {
        restoreFetch?.();
      }
    } finally {
      measuring = false;
      if (scratch) await rm(scratch, { recursive: true, force: true });
    }
  }
}

const BUDGET_KEYS = ["tools", "charter", "fixed", "toolCount", "perTool", "request"] as const;
type BudgetKey = (typeof BUDGET_KEYS)[number];
type ContextBudget = Record<BudgetKey, number>;

export async function loadContextBudget(file: string | URL = BUDGET_FILE): Promise<ContextBudget> {
  const json = await readFile(file, "utf8");
  let budget: unknown;
  try {
    budget = JSON.parse(json);
  } catch {
    throw new Error("context-budget.json is not valid JSON.");
  }
  if (!isRecord(budget) || !BUDGET_KEYS.every((key) =>
    typeof budget[key] === "number" && Number.isSafeInteger(budget[key]) && budget[key] >= 0
  )) throw new Error("context-budget.json needs a nonnegative integer for every ceiling.");
  for (const key of Object.keys(budget)) {
    if (key !== "_comment" && !BUDGET_KEYS.some((known) => known === key)) {
      throw new Error(`context-budget.json has unknown budget key ${JSON.stringify(key)}.`);
    }
  }
  if ("_comment" in budget && typeof budget._comment !== "string") {
    throw new Error("context-budget.json _comment must be a string.");
  }
  return budget as ContextBudget;
}

export function checkContextBudget(
  analysis: ReturnType<typeof analyzeRequest>,
  budget: ContextBudget | Omit<ContextBudget, "request">,
) {
  const { tools, charter, other } = analysis.sections;
  const layoutBreaches: Array<{ name: string; message: string }> = [];
  if (other.count > 0 || other.chars > 0) {
    layoutBreaches.push({
      name: "other",
      message: `unrecognised request layout: ${other.count} item(s), ${other.chars} chars; update analyzeRequest on purpose`,
    });
  }
  if (charter.chars === 0 || tools.count === 0) {
    layoutBreaches.push({ name: "incomplete", message: "measurement incomplete: expected a charter and at least one tool" });
  }
  if (tools.count < budget.toolCount) {
    layoutBreaches.push({ name: "toolCount", message: `tools: measured ${tools.count}, budget ${budget.toolCount}` });
  }
  const candidates = [
    { name: "tools", measured: tools.chars, ceiling: budget.tools },
    { name: "charter", measured: charter.chars, ceiling: budget.charter },
    { name: "fixed", measured: analysis.fixed.chars, ceiling: budget.fixed },
    { name: "toolCount", measured: tools.count, ceiling: budget.toolCount },
    ...("request" in budget ? [{ name: "request", measured: analysis.requestJson.chars, ceiling: budget.request }] : []),
    ...tools.byTool.map((tool) => ({ name: `perTool (${tool.name})`, measured: tool.chars, ceiling: budget.perTool })),
  ];
  return [...layoutBreaches, ...candidates.filter(({ measured, ceiling }) => measured > ceiling)];
}

function formatMeasurement(measurement: Awaited<ReturnType<typeof measureContext>>, top: number): string {
  const { sections, model, tool_choice, parallel_tool_calls, wireBytes, contentEncoding } = measurement;
  const rows = [
    [`Tools (${sections.tools.count})`, sections.tools],
    ["Charter", sections.charter],
    ["Other developer text", sections.otherDeveloper],
    ["User text", sections.user],
    [`Other (${sections.other.count} items)`, sections.other],
    ["Fixed context", measurement.fixed],
    ["Total context", measurement.total],
    ["Full request JSON", measurement.requestJson],
    ...sections.tools.byTool.slice(0, top).map((tool) => [`  ${tool.name}`, tool] as const),
  ] as const;
  const width = Math.max("Section".length, ...rows.map(([name]) => name.length));
  const row = (name: string, count: string | number, tokens: string | number) =>
    `${name.padEnd(width)}  ${String(count).padStart(8)}  ${String(tokens).padStart(13)}`;
  return [
    `Model ${model ?? "(missing)"} | tool_choice=${JSON.stringify(tool_choice)} | parallel_tool_calls=${JSON.stringify(parallel_tool_calls)}`,
    `Wire body ${wireBytes} bytes (${contentEncoding ?? "identity"})`,
    `Estimated tokens use ${measurement.tokenEstimate}.`,
    "",
    row("Section", "Chars", "Est. tokens"),
    ...rows.map(([name, { chars, estimatedTokens }]) => row(name, chars, estimatedTokens)),
  ].join("\n");
}

export async function runMeasureCli(
  argv: string[],
  io: { out: (line: string) => void; err: (line: string) => void } = {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  },
  measure: typeof measureContext = measureContext,
  budgetFile: string | URL = BUDGET_FILE,
): Promise<number> {
  try {
    const { values } = parseArgs({
      args: argv[0] === "--" ? argv.slice(1) : argv,
      options: {
        json: { type: "boolean" }, check: { type: "boolean" }, top: { type: "string", default: "8" },
        project: { type: "string" }, "client-dir": { type: "string" },
      },
    });
    const top = Number(values.top);
    if (!/^\d+$/.test(values.top) || !Number.isSafeInteger(top)) throw new UsageError("--top requires a nonnegative integer.");
    if (values.check && values.project !== undefined) throw new UsageError("--check requires the bare scope. Run --project separately.");
    if (values.project === "" || values["client-dir"] === "") throw new UsageError("Directory arguments must be nonempty.");
    const budget = values.check ? await loadContextBudget(budgetFile) : undefined;
    const measurement = await measure({
      ...(values.project !== undefined ? { project: values.project } : {}),
      ...(values["client-dir"] !== undefined ? { clientDir: values["client-dir"] } : {}),
    });
    const breaches = budget ? checkContextBudget(measurement, budget) : [];
    const { tools } = measurement.sections;
    io.out(values.json ? JSON.stringify({
      ...measurement,
      sections: { ...measurement.sections, tools: { ...tools, byTool: tools.byTool.slice(0, top) } },
    }, null, 2) : formatMeasurement(measurement, top));
    for (const breach of breaches) {
      io.err("message" in breach ? breach.message : `Budget breach: ${breach.name} measured ${breach.measured}, ceiling ${breach.ceiling}.`);
    }
    return breaches.length > 0 ? 1 : 0;
  } catch (error) {
    io.err(error instanceof Error ? error.message : String(error));
    return 2;
  }
}

const entry = scriptEntry(process.argv[1], import.meta.url);
if (entry === "run") process.exitCode = await runMeasureCli(process.argv.slice(2));
if (entry === "unrecognised") {
  process.stderr.write("Cannot identify the measure-context script entry.\n");
  process.exitCode = 2;
}
