import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { analyzeRequest, checkContextBudget, loadContextBudget, measureContext, runMeasureCli } from "../evals/measure-context.ts";
import { openCoopHarness } from "../packages/runtime/src/index.ts";

const charter = "<coop_charter>\nRules here.\n</coop_charter>";
const developer = "\n\n<coop_client_material>Client material</coop_client_material>";
const small = { type: "function", name: "read", description: "read" };
const large = { type: "function", name: "lookup", description: "a longer tool description" };
const declaration = { type: "additional_tools", role: "developer", tools: [small, large] };
const body = {
  model: "acme-model",
  tool_choice: "auto",
  parallel_tool_calls: false,
  input: [
    declaration,
    { role: "developer", content: charter + developer },
    { role: "user", content: [{ type: "input_text", text: "hi" }] },
  ],
};

test("analyzeRequest counts the tool declaration, tagged charter, developer text and user text", () => {
  const measured = analyzeRequest(body);
  const { tools, charter: charterSize, otherDeveloper, user, other } = measured.sections;
  assert.equal(measured.model, body.model);
  assert.equal(measured.tool_choice, "auto");
  assert.equal(measured.parallel_tool_calls, false);
  assert.equal(tools.chars, JSON.stringify(declaration).length);
  assert.equal(tools.count, 2);
  assert.deepEqual(tools.byTool.map(({ name, chars }) => [name, chars]), [
    [large.name, JSON.stringify(large).length],
    [small.name, JSON.stringify(small).length],
  ]);
  assert.equal(charterSize.chars, charter.length);
  assert.equal(otherDeveloper.chars, developer.length);
  assert.deepEqual(user, { chars: 2, estimatedTokens: 1 });
  assert.deepEqual(other, { chars: 0, estimatedTokens: 0, count: 0 });
  assert.equal(measured.total.chars, measured.fixed.chars + 2);
  assert.equal(measured.total.estimatedTokens, Math.ceil(measured.total.chars / 4));
  assert.deepEqual(analyzeRequest({ ...body, input: [...body.input].reverse() }), measured);
});

test("analyzeRequest accounts for unknown input items in other", () => {
  const unknown = { type: "future_item", role: "developer", content: "new data" };
  const measured = analyzeRequest({ ...body, input: [...body.input, unknown] });
  assert.equal(measured.sections.other.count, 1);
  assert.equal(measured.sections.other.chars, JSON.stringify(unknown).length);
  assert.equal(measured.total.chars, analyzeRequest(body).total.chars + JSON.stringify(unknown).length);
});

test("analyzeRequest recognizes an empty tool declaration", () => {
  const empty = { ...declaration, tools: [] };
  const { sections } = analyzeRequest({ ...body, input: [empty] });
  assert.deepEqual(sections.tools.byTool, []);
  assert.equal(sections.tools.count, 0);
  assert.equal(sections.tools.chars, JSON.stringify(empty).length);
  assert.equal(sections.other.count, 0);
});

test("analyzeRequest counts Unicode code points in tool JSON", () => {
  const tool = { ...small, description: "é漢🚀" };
  const json = JSON.stringify(tool);
  const { sections } = analyzeRequest({ input: [{ ...declaration, tools: [tool] }] });
  assert.equal(sections.tools.byTool[0]?.chars, [...json].length);
  assert.ok(Buffer.byteLength(json) > json.length);
  assert.ok(json.length > [...json].length);
});

test("real provider measures registered tools, the charter and hi within the committed budget", async () => {
  let names: string[] = [];
  const measured = await measureContext({
    openHarness: async (options) => {
      const coop = await openCoopHarness(options);
      names = coop.registry.list().map(({ name }) => name).sort();
      return coop;
    },
  });
  assert.equal(measured.contentEncoding, "zstd");
  assert.ok(measured.wireBytes > 0 && measured.wireBytes < measured.requestJson.chars);
  assert.ok(names.length > 0, "the harness must register tools for this turn");
  assert.deepEqual(measured.sections.tools.byTool.map(({ name }) => name).sort(), names);
  assert.equal(measured.sections.tools.count, names.length);
  assert.ok(measured.sections.charter.chars > 0, "the tagged charter must reach the provider");
  assert.deepEqual(measured.sections.user, { chars: "hi".length, estimatedTokens: 1 });
  assert.equal(measured.sections.other.count, 0);
  assert.deepEqual(checkContextBudget(measured, await loadContextBudget()), []);
});

test("committed toolCount equals the measured bare-scope tool count", async () => {
  const measured = await measureContext();
  const budget = await loadContextBudget();
  assert.equal(budget.toolCount, measured.sections.tools.count,
    "Update toolCount in evals/context-budget.json on purpose when adding or removing a tool.");
});

test("--check reports one tool above the current toolCount ceiling", async () => {
  const budget = await loadContextBudget();
  const request = await bareRequest(budget.toolCount + 1);
  const measured = {
    ...analyzeRequest(request),
    wireBytes: Buffer.byteLength(JSON.stringify(request)),
    contentEncoding: null,
  };
  const errors: string[] = [];
  const io = { out() {}, err: (line: string) => errors.push(line) };
  assert.equal(await runMeasureCli(["--check"], io, async () => measured), 1);
  assert.deepEqual(errors, [`Budget breach: toolCount measured ${budget.toolCount + 1}, ceiling ${budget.toolCount}.`]);
});

test("--check names the inflated tool and its breached ceiling and passes under budget", async () => {
  const measured = await measureContext();
  const budget = await loadContextBudget();
  const under = structuredClone(measured);
  const over = structuredClone(measured);
  const tool = over.sections.tools.byTool[0]!;
  const increase = budget.perTool + 1 - tool.chars;
  tool.chars += increase;
  over.sections.tools.chars += increase;
  over.fixed.chars += increase;
  const errors: string[] = [];
  const io = { out() {}, err: (line: string) => errors.push(line) };
  assert.equal(await runMeasureCli(["--check"], io, async () => under), 0);
  assert.deepEqual(errors, []);
  assert.equal(await runMeasureCli(["--check"], io, async () => over), 1);
  assert.deepEqual(errors, [`Budget breach: perTool (${tool.name}) measured ${tool.chars}, ceiling ${budget.perTool}.`]);
});

test("budget checker returns every breached ceiling", () => {
  const measured = analyzeRequest(body);
  const breaches = checkContextBudget(measured, { tools: 0, charter: 0, fixed: 0, toolCount: 0, perTool: 0 });
  assert.deepEqual(breaches.map(({ name }) => name), ["tools", "charter", "fixed", "toolCount", "perTool (lookup)", "perTool (read)"]);
});

test("measureContext restores fetch after success", async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  await measureContext();
  assert.strictEqual(globalThis.fetch, original);
});

test("measureContext rejects overlapping calls without replacing fetch and permits a later call", { timeout: 15_000 }, async () => {
  const original = globalThis.fetch;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const first = measureContext({
    openHarness: async (options) => {
      entered.resolve();
      await release.promise;
      return openCoopHarness(options);
    },
  });

  try {
    await Promise.race([entered.promise, first]);
    const interceptor = globalThis.fetch;
    assert.notStrictEqual(interceptor, original);
    const fetchDescriptor = Object.getOwnPropertyDescriptor(globalThis, "fetch")!;
    let fetchWrites = 0;
    let currentFetch = interceptor;
    Object.defineProperty(globalThis, "fetch", {
      get: () => currentFetch,
      set: (replacement: typeof fetch) => { fetchWrites++; currentFetch = replacement; },
    });
    try {
      await assert.rejects(measureContext({
        openHarness: async () => { throw new Error("Overlapping call reached openHarness."); },
      }), { message: "A context measurement is already running in this process." });
      assert.equal(fetchWrites, 0);
      assert.strictEqual(globalThis.fetch, interceptor);
    } finally {
      Object.defineProperty(globalThis, "fetch", fetchDescriptor);
    }
  } finally {
    release.resolve();
    await first;
  }

  assert.strictEqual(globalThis.fetch, original);
  const third = await measureContext();
  assert.equal(third.sections.user.chars, "hi".length);
  assert.strictEqual(globalThis.fetch, original);
});

test("measureContext restores fetch after a thrown error", async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  await assert.rejects(measureContext({
    openHarness: async () => {
      assert.notStrictEqual(globalThis.fetch, original);
      throw new Error("test harness open failed");
    },
  }), /test harness open failed/);
  assert.strictEqual(globalThis.fetch, original);
});

test("measureContext never calls the original fetch while intercepting", async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response("unexpected");
  };
  await measureContext();
  assert.equal(calls, 0);
});

test("measureContext rejects when the harness sends no request", { timeout: 3000 }, async () => {
  await assert.rejects(measureContext({
    openHarness: async () => ({
      prompt: async () => ({ status: "done" }),
      close: async () => {},
    }),
  }), /No provider request captured/);
});

test("measureContext removes its scratch directory after success", async () => {
  let scratch: string | undefined;
  await measureContext({
    openHarness: async (options) => {
      scratch = options.cwd;
      await access(scratch);
      return openCoopHarness(options);
    },
  });
  assert.ok(scratch);
  await assert.rejects(access(scratch), { code: "ENOENT" });
});

test("measureContext removes its scratch directory after failure", async () => {
  let scratch: string | undefined;
  await assert.rejects(measureContext({
    openHarness: async (options) => {
      scratch = options.cwd;
      await access(scratch);
      throw new Error("test harness open failed");
    },
  }), /test harness open failed/);
  assert.ok(scratch);
  await assert.rejects(access(scratch), { code: "ENOENT" });
});

test("measureContext decodes a plain JSON request and rejects invalid request bytes", async () => {
  const fetchBody = (body: string) => measureContext({
    openHarness: async () => ({
      prompt: async () => {
        await fetch("https://chatgpt.com/backend-api/codex/responses", { method: "POST", body });
        return { status: "done" };
      },
      close: async () => {},
    }),
  });
  const json = JSON.stringify(body);
  const measured = await fetchBody(json);
  assert.equal(measured.sections.tools.count, 2);
  assert.equal(measured.wireBytes, Buffer.byteLength(json));
  assert.equal(measured.contentEncoding, null);
  await assert.rejects(fetchBody("invalid"), /Captured request is not valid JSON/);
});

test("--project requires a readable project file and loads architecture and explicit client memory", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "coop-measure-project-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const clientBase = path.join(dir, "clients");
  const client = path.join(clientBase, "acme-measure");
  const pack = path.join(dir, ".coop");
  const errors: string[] = [];
  const output: string[] = [];
  const io = { out: (line: string) => output.push(line), err: (line: string) => errors.push(line) };
  const run = (...args: string[]) => runMeasureCli(["--json", "--project", dir, ...args], io);
  assert.equal(await run(), 2);
  assert.match(errors[0]!, /\.coop\/project\.yml/);
  await mkdir(pack);
  await writeFile(path.join(pack, "project.yml"), [
    "schema_version: 1",
    "client_id: acme-measure",
    "repositories: [{ name: warehouse, path: ./sql, role: tsql }]",
  ].join("\n"));
  const bare = await measureContext();
  assert.equal(await run("--top", "0"), 0);
  const project = JSON.parse(output[0]!);
  assert.deepEqual(project.sections.tools.byTool, []);
  assert.equal(project.sections.otherDeveloper.chars, bare.sections.otherDeveloper.chars);
  await mkdir(client, { recursive: true });
  const architecture = "Example architecture";
  const memory = "Example approved memory";
  await writeFile(path.join(pack, "architecture.md"), architecture);
  await writeFile(path.join(client, "memory.md"), memory);
  assert.equal(await run("--client-dir", clientBase), 0);
  const withMaterial = JSON.parse(output[1]!);
  assert.equal(withMaterial.sections.otherDeveloper.chars, project.sections.otherDeveloper.chars
    + `\n\n## Client Architecture (.coop/architecture.md)\n${architecture}`.length
    + `\n\n## Approved Client Memory\n${memory}`.length);
});

async function bareRequest(toolCount?: number) {
  const budget = await loadContextBudget();
  const tools = Array.from({ length: toolCount ?? budget.toolCount }, (_, index) => ({
    ...small, name: `tool_${index}`,
  }));
  return { ...body, input: [{ ...declaration, tools }, ...body.input.slice(1)] };
}

function requestMeasurement(request: unknown) {
  return {
    ...analyzeRequest(request),
    wireBytes: Buffer.byteLength(JSON.stringify(request)),
    contentEncoding: null,
  };
}

async function checkRequest(request: unknown, diagnostic: RegExp) {
  const errors: string[] = [];
  const exit = await runMeasureCli(["--check"], { out() {}, err: (line) => errors.push(line) },
    async () => requestMeasurement(request));
  assert.equal(exit, 1, errors.join("\n"));
  assert.match(errors.join("\n"), diagnostic);
}

const oversizedText = "x".repeat(50_000);

test("--check rejects unrecognised top-level tools", async () => {
  await checkRequest({ ...await bareRequest(), tools: [oversizedText] },
    /unrecognised request layout: 1 item\(s\), \d+ chars; update analyzeRequest on purpose/);
});

test("--check rejects unrecognised instructions", async () => {
  await checkRequest({ ...await bareRequest(), instructions: oversizedText }, /unrecognised request layout/);
});

test("--check rejects unrecognised system messages", async () => {
  const request = await bareRequest();
  await checkRequest({ ...request, input: [...request.input, { role: "system", content: oversizedText }] },
    /unrecognised request layout/);
});

test("--check rejects unrecognised tool_search_output items", async () => {
  const request = await bareRequest();
  await checkRequest({ ...request, input: [...request.input, { type: "tool_search_output", output: oversizedText }] },
    /unrecognised request layout/);
});

test("--check rejects empty input as an incomplete measurement", async () => {
  await checkRequest({ input: [] }, /measurement incomplete/);
});

test("--check rejects fewer tools than the exact budget count", async () => {
  const { toolCount } = await loadContextBudget();
  await checkRequest(await bareRequest(toolCount - 1), new RegExp(`tools: measured ${toolCount - 1}, budget ${toolCount}`));
});

test("--check measures a charter after leading whitespace", async () => {
  const request = await bareRequest();
  const content = `\n<coop_charter>${"x".repeat(5000)}</coop_charter>`;
  await checkRequest({ ...request, input: [request.input[0], { role: "developer", content }] },
    /Budget breach: charter measured/);
});

test("--check limits full request JSON including text.format", async () => {
  await checkRequest({ ...await bareRequest(), text: { format: { description: oversizedText } } },
    /Budget breach: request measured/);
});

test("measureContext blocks WebSocket construction, preserves the original, and normally never calls it", async (t) => {
  const original = globalThis.WebSocket;
  let connections = 0;
  class RecordingWebSocket {
    constructor() {
      connections++;
      throw new Error("The original WebSocket must never be constructed.");
    }
  }
  globalThis.WebSocket = RecordingWebSocket as unknown as typeof WebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  await measureContext();
  assert.equal(connections, 0);
  assert.strictEqual(globalThis.WebSocket, RecordingWebSocket);
  await measureContext({
    openHarness: async (options) => {
      assert.throws(() => new WebSocket("wss://example.invalid"), /WebSocket is blocked during context measurement/);
      return openCoopHarness(options);
    },
  });
  assert.equal(connections, 0);
  assert.strictEqual(globalThis.WebSocket, RecordingWebSocket);
});

for (const method of ["stream", "streamSimple"] as const) {
  test(`measureContext pins models.${method} to SSE at the provider`, async (t) => {
    const transports: unknown[] = [];
    await measureContext({
      openHarness: async ({ models, model }) => {
        assert.ok(models && model);
        const provider = models.getProvider(model.provider);
        const selected = models.getModel(model.provider, model.modelId);
        assert.ok(provider && selected);
        const original = provider[method].bind(provider);
        t.mock.method(provider, method, (...args: Parameters<typeof original>) => {
          transports.push(args[2]?.transport);
          return Reflect.apply(original, undefined, args);
        });
        return {
          prompt: async () => {
            const result = await models[method](selected, { messages: [] }, { transport: "websocket" }).result();
            assert.equal(result.stopReason, "stop", result.errorMessage);
            return { status: "done" };
          },
          close: async () => {},
        };
      },
    });
    assert.deepEqual(transports, ["sse"]);
  });
}

test("measureContext times out a stalled prompt, closes it, restores globals and permits another run", { timeout: 3000 }, async () => {
  const originalFetch = globalThis.fetch;
  const originalWebSocket = globalThis.WebSocket;
  let closes = 0;
  let scratch: string | undefined;
  await assert.rejects(measureContext({
    timeoutMs: 10,
    openHarness: async ({ cwd }) => {
      scratch = cwd;
      await access(cwd);
      assert.notStrictEqual(globalThis.fetch, originalFetch);
      assert.notStrictEqual(globalThis.WebSocket, originalWebSocket);
      return {
        prompt: () => new Promise(() => {}),
        close: async () => { closes++; },
      };
    },
  }), /timed out.*10 ms/);
  assert.equal(closes, 1);
  assert.strictEqual(globalThis.fetch, originalFetch);
  assert.strictEqual(globalThis.WebSocket, originalWebSocket);
  assert.ok(scratch);
  await assert.rejects(access(scratch), { code: "ENOENT" });
  assert.equal((await measureContext()).sections.user.chars, 2);
});

test("intercepted fetch rejects AbortError before and during request capture", { timeout: 3000 }, async () => {
  await measureContext({
    openHarness: async () => ({
      prompt: async () => {
        const url = "https://example.invalid/responses";
        const json = JSON.stringify(body);
        const aborted = AbortSignal.abort(new Error("caller-specific reason"));
        await assert.rejects(fetch(url, { method: "POST", body: json, signal: aborted }), { name: "AbortError" });
        await assert.rejects(fetch(new Request(url, { method: "POST", body: json, signal: aborted })), { name: "AbortError" });
        const controller = new AbortController();
        const started = Promise.withResolvers<void>();
        const cancelled = Promise.withResolvers<void>();
        const request = new Request(url, {
          method: "POST", duplex: "half", signal: controller.signal,
          body: new ReadableStream<Uint8Array>({
            pull() { started.resolve(); },
            cancel() { cancelled.resolve(); },
          }),
        });
        const pending = assert.rejects(fetch(request), { name: "AbortError" });
        await started.promise;
        controller.abort();
        await pending;
        await cancelled.promise;
        assert.equal((await fetch(url, { method: "POST", body: json })).status, 200);
        return { status: "done" };
      },
      close: async () => {},
    }),
  });
});

async function checkBudgetFile(t: import("node:test").TestContext, raw: string, diagnostic: RegExp) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "coop-measure-budget-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const budgetFile = path.join(dir, "context-budget.json");
  await writeFile(budgetFile, raw);
  const request = await bareRequest();
  const errors: string[] = [];
  const exit = await runMeasureCli(["--check"], { out() {}, err: (line) => errors.push(line) },
    async () => requestMeasurement(request), budgetFile);
  assert.equal(exit, 2, errors.join("\n"));
  assert.match(errors.join("\n"), diagnostic);
}

test("--check rejects an unknown budget key and names it", async (t) => {
  await checkBudgetFile(t, JSON.stringify({ ...await loadContextBudget(), other: 0 }), /unknown budget key "other"/);
});

test("--check requires a string budget _comment", async (t) => {
  await checkBudgetFile(t, JSON.stringify({ ...await loadContextBudget(), _comment: 0 }), /_comment must be a string/);
});

async function makeProject(dir: string) {
  const pack = path.join(dir, ".coop");
  await mkdir(pack, { recursive: true });
  await writeFile(path.join(pack, "project.yml"), "schema_version: 1\nclient_id: acme-measure\nrepositories: []\n");
}

async function expectUsageError(args: string[], diagnostic: RegExp) {
  const errors: string[] = [];
  const exit = await runMeasureCli(args, { out() {}, err: (line) => errors.push(line) });
  assert.equal(exit, 2, errors.join("\n"));
  assert.match(errors.join("\n"), diagnostic);
}

for (const kind of ["missing directory", "regular file"]) {
  test(`--client-dir rejects a ${kind}`, async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "coop-measure-dir-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await makeProject(dir);
    const clientDir = path.join(dir, "clients");
    if (kind === "regular file") await writeFile(clientDir, "");
    await expectUsageError(["--project", dir, "--client-dir", clientDir], /--client-dir must be an existing directory/);
  });
}

for (const flag of ["--project", "--client-dir"]) {
  for (const [description, suffix] of [["dot", "."], ["space", " "]] as const) {
    test(`${flag} rejects a path component ending in a ${description}`, async (t) => {
      const dir = await mkdtemp(path.join(os.tmpdir(), "coop-measure-dir-"));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const spelled = path.join(dir, `parent${suffix}`, "child");
      const onDisk = process.platform === "win32" ? path.join(dir, "parent", "child") : spelled;
      await makeProject(onDisk);
      await makeProject(dir);
      const args = flag === "--project" ? [flag, spelled] : ["--project", dir, flag, spelled];
      await expectUsageError(args, new RegExp(`${flag}.*ending in a dot or space`));
    });
  }
}

test("analyzeRequest counts unexpected top-level fields and their compact JSON", () => {
  const unexpected = { future_option: { value: "🚀" }, instructions: "brief" };
  const baseline = analyzeRequest(body);
  const measured = analyzeRequest({ ...body, ...unexpected });
  const chars = [...JSON.stringify({ future_option: unexpected.future_option })].length
    + JSON.stringify({ instructions: unexpected.instructions }).length;
  assert.deepEqual(measured.sections.other, { count: 2, chars, estimatedTokens: Math.ceil(chars / 4) });
  assert.equal(measured.total.chars - baseline.total.chars, chars);
});

test("measureContext rejects a captured request when the turn does not finish", async () => {
  await assert.rejects(measureContext({
    openHarness: async () => ({
      prompt: async () => {
        await fetch("https://example.invalid/responses", { method: "POST", body: JSON.stringify(body) });
        return { status: "failed" };
      },
      close: async () => {},
    }),
  }), /harness did not complete the measurement turn/);
});

for (const [kind, raw, diagnostic] of [
  ["non-JSON", () => "plain text", /not valid JSON/],
  ["an array", () => "[]", /nonnegative integer/],
  ["null", () => "null", /nonnegative integer/],
  ["a fractional ceiling", (budget) => JSON.stringify({ ...budget, tools: 0.5 }), /nonnegative integer/],
  ["a negative ceiling", (budget) => JSON.stringify({ ...budget, tools: -1 }), /nonnegative integer/],
  ["a missing request ceiling", (budget) => JSON.stringify({ ...budget, request: undefined }), /nonnegative integer/],
  ["an infinite ceiling", (budget) => JSON.stringify({ ...budget, tools: null }).replace('"tools":null', '"tools":1e999'), /nonnegative integer/],
  ["a NaN ceiling", (budget) => JSON.stringify({ ...budget, tools: null }).replace('"tools":null', '"tools":NaN'), /not valid JSON/],
] satisfies Array<[string, (budget: Awaited<ReturnType<typeof loadContextBudget>>) => string, RegExp]>) {
  test(`--check rejects a budget containing ${kind}`, async (t) => {
    await checkBudgetFile(t, raw(await loadContextBudget()), diagnostic);
  });
}

test("--check refuses a valid --project directory", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "coop-measure-dir-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await makeProject(dir);
  await expectUsageError(["--check", "--project", dir], /--check requires the bare scope/);
});

test("--client-dir requires --project even for an existing directory", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "coop-measure-dir-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await expectUsageError(["--client-dir", dir], /--client-dir requires --project/);
});

test("measurementScope rejects a local path with an embedded colon", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "coop-measure-dir-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const project = path.join(dir, "bad:name", "project");
  if (process.platform !== "win32") await makeProject(project);
  await expectUsageError(["--project", project], /--project may hold ':' only after a leading drive letter/);
});

test("--top rejects non-decimal counts and accepts zero", async () => {
  const errors: string[] = [];
  const output: string[] = [];
  const io = { out: (line: string) => output.push(line), err: (line: string) => errors.push(line) };
  for (const value of ["-1", "1.5", "", "Infinity", "0x10", "1e5"]) {
    assert.equal(await runMeasureCli([`--top=${value}`], io, async () => {
      assert.fail("--top validation must run before measurement.");
    }), 2, JSON.stringify(value));
    assert.match(errors.pop()!, /--top requires a nonnegative integer/);
  }
  const request = await bareRequest();
  assert.equal(await runMeasureCli(["--json", "--top=0"], io, async () => requestMeasurement(request)), 0);
  assert.deepEqual(JSON.parse(output[0]!).sections.tools.byTool, []);
});

test("analyzeRequest counts astral characters, lone surrogates and empty text by code point", () => {
  for (const [text, expected] of [["A🚀🚀Z", 4], ["\uD83D!\uDE80\uD83D", 4], ["", 0]] as const) {
    const measured = analyzeRequest({ input: [{ role: "user", content: text }] });
    assert.equal(measured.sections.user.chars, expected);
  }
});

test("analyzeRequest labels empty and whitespace-only tool names as unnamed", () => {
  const tools = [{ ...small, name: "" }, { ...small, name: " \t\n" }];
  const measured = analyzeRequest({ input: [{ ...declaration, tools }] });
  assert.deepEqual(measured.sections.tools.byTool.map(({ name }) => name), ["(unnamed tool)", "(unnamed tool)"]);
});

test("measureContext refuses zstd bodies expanding beyond 64 MiB", async () => {
  const { zstdCompressSync } = await import("node:zlib");
  const bytes = zstdCompressSync(Buffer.alloc(64 * 1024 * 1024 + 1, 0x20));
  await assert.rejects(measureContext({
    openHarness: async () => ({
      prompt: async () => {
        await fetch("https://example.invalid/responses", { method: "POST", body: new Uint8Array(bytes) });
        return { status: "done" };
      },
      close: async () => {},
    }),
  }), /zstd body exceeds the 64 MiB decompression limit/);
});

test("measureContext restores only the globals it replaced when setup fails", async (t) => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "WebSocket")!;
  const originalFetch = globalThis.fetch;
  const originalWebSocket = globalThis.WebSocket;
  let writes = 0;
  Object.defineProperty(globalThis, "WebSocket", {
    configurable: true,
    get: () => originalWebSocket,
    set: () => {
      writes++;
      throw new Error(`WebSocket setup refused on write ${writes}.`);
    },
  });
  t.after(() => Object.defineProperty(globalThis, "WebSocket", descriptor));
  await assert.rejects(measureContext(), /WebSocket setup refused on write 1/);
  assert.equal(writes, 1);
  assert.strictEqual(globalThis.fetch, originalFetch);
  assert.strictEqual(globalThis.WebSocket, originalWebSocket);
  Object.defineProperty(globalThis, "WebSocket", descriptor);
  assert.equal((await measureContext()).sections.user.chars, 2);
});

test("measureContext uses the configured daemon reasoning level", async () => {
  const { createConfiguredModels } = await import("../packages/runtime/src/index.ts");
  const { reasoning } = createConfiguredModels();
  const measured = await measureContext({
    openHarness: async (options) => {
      assert.equal(options.reasoning, reasoning);
      return openCoopHarness(options);
    },
  });
  assert.equal(measured.sections.other.count, 0);
});
