/**
 * Tests for the fixes from the Neon whole-slice review of 10921f7 (findings 1 and 4). Same approach as
 * daemon-review7.test.ts: real HTTP server on an ephemeral port, pi-ai's faux provider, the real kernel,
 * harness and SQLite, and a filesystem spy that refuses (never forwards) a lookup it is guarding.
 * Waits poll a condition with a bound.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type FauxProviderHandle } from "@earendil-works/pi-ai";

import { resolveScope } from "../packages/config/src/index.ts";
import { CoopToolRegistry } from "../packages/policy/src/index.ts";
import type { ExecutionEnv } from "../packages/policy/src/types.ts";
import { realPathTargets } from "../packages/runtime/src/index.ts";
import { dirWithinRoots, registerAllCoopCliTools } from "../packages/tools-coop/src/index.ts";
import { CoopDaemonServer, SessionHub, type SessionSnapshot, type StreamFrame } from "../packages/daemon/src/index.ts";

// Fixtures live under the temp directory's physical path (see daemon-review5.test.ts).
process.env.TMPDIR = process.env.TEMP = process.env.TMP = realpathSync.native(os.tmpdir());

const TOKEN = "review8-test-token";

const PACK = ["schema_version: 1", 'client_id: "acme"', "repositories: []", ""].join("\n");

interface Fixture {
  tmp: string;
  repoRoot: string;
  clientBaseDir: string;
  faux: FauxProviderHandle;
  models: ReturnType<typeof createModels>;
  model: { provider: string; modelId: string };
}

interface Daemon {
  hub: SessionHub;
  url: string;
  stop(): Promise<void>;
}

async function makeFixture(prefix: string): Promise<Fixture> {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const repoRoot = path.join(tmp, "acme-repo");
  await fs.mkdir(path.join(repoRoot, ".coop"), { recursive: true });
  await fs.writeFile(path.join(repoRoot, ".coop", "project.yml"), PACK, "utf8");
  const faux = fauxProvider({ tokensPerSecond: 4000, tokenSize: { min: 8, max: 8 } });
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  return { tmp, repoRoot, clientBaseDir: path.join(tmp, "clients"), faux, models, model: { provider: m.provider, modelId: m.id } };
}

async function startDaemon(fx: Fixture): Promise<Daemon> {
  const hub = new SessionHub({
    clientBaseDir: fx.clientBaseDir,
    machineDir: path.join(fx.tmp, "machine"),
    modelFactory: () => ({ models: fx.models, model: fx.model }),
  });
  const server = new CoopDaemonServer({ hub, bearerToken: TOKEN });
  const { url } = await server.start();
  return {
    hub,
    url,
    async stop() {
      await server.stop();
      await hub.close();
    },
  };
}

async function call(d: Daemon, method: string, route: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`${d.url}${route}`, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : undefined };
}

async function createSession(d: Daemon, repoRoot: string, sessionId: string): Promise<{ sessionId: string; resumed: boolean; snapshot: SessionSnapshot }> {
  const res = await call(d, "POST", "/v1/sessions", { repoRoot, sessionId });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  return res.json;
}

async function cleanup(d: Daemon | undefined, fx: Fixture): Promise<void> {
  await d?.stop();
  await fs.rm(fx.tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

interface Stream {
  frames: StreamFrame[];
  close(): void;
}

async function openStream(d: Daemon, sessionId: string): Promise<Stream> {
  const controller = new AbortController();
  const res = await fetch(`${d.url}/v1/sessions/${sessionId}/stream`, {
    headers: { authorization: `Bearer ${TOKEN}` },
    signal: controller.signal,
  });
  assert.equal(res.status, 200);
  const frames: StreamFrame[] = [];
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        buffer += decoder.decode(value, { stream: true });
        let cut: number;
        while ((cut = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, cut);
          buffer = buffer.slice(cut + 2);
          for (const line of block.split("\n")) {
            if (line.startsWith("data: ")) frames.push(JSON.parse(line.slice(6)) as StreamFrame);
          }
        }
      }
    } catch {
      // aborted by close()
    }
  })();
  await waitFor("snapshot frame", () => frames.some((f) => f.type === "snapshot"));
  return { frames, close: () => controller.abort() };
}

type DeltaOp = Extract<StreamFrame, { type: "delta" }>["op"];

function opsOf<K extends DeltaOp["kind"]>(stream: Stream, kind: K): Extract<DeltaOp, { kind: K }>[] {
  return stream.frames.flatMap((f) => (f.type === "delta" && f.op.kind === kind ? [f.op as Extract<DeltaOp, { kind: K }>] : []));
}

/** Polls `check` until it returns a value (not undefined/false), or fails after `ms`. */
async function waitFor<T>(label: string, check: () => T | undefined | false, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** The fs/promises calls that look a path up; every one the runtime makes goes through this object. */
const FS_LOOKUPS = ["realpath", "lstat", "stat", "readlink", "open", "readFile", "access", "opendir", "readdir"] as const;

/**
 * Spies on the path lookups. `forbidden(p)` true: the call is recorded and refused WITHOUT being
 * forwarded, so a regression cannot perform the lookup it is being tested for. Otherwise it is
 * recorded and forwarded.
 */
function spyOnLookups(t: { mock: { method: Function } }, forbidden: (p: string) => boolean): { touched: string[]; refused: string[] } {
  const touched: string[] = [];
  const refused: string[] = [];
  for (const name of FS_LOOKUPS) {
    const real = (fs as any)[name].bind(fs);
    t.mock.method(fs, name, (p: unknown, ...rest: unknown[]) => {
      const spelled = String(p);
      if (forbidden(spelled)) {
        refused.push(`${name}(${spelled})`);
        return Promise.reject(new Error(`test spy: forbidden lookup ${name}(${spelled})`));
      }
      touched.push(spelled);
      return real(p, ...rest);
    });
  }
  return { touched, refused };
}

// ---------------------------------------------------------------------------------------------
// Finding 1: coding-tool `path` / `file_path` and a read tool's `outputDir` are local paths by their
// text, judged before the kernel and before any filesystem call
// ---------------------------------------------------------------------------------------------

/**
 * Windows network and device spellings, tested as strings on every OS. The first three are the
 * review's; on Windows `file://evilhost/share/x` decodes to `\\evilhost\share\x`.
 */
const NETWORK_SPELLINGS = [
  "\\\\evilhost\\share\\x",
  "file://evilhost/share/x",
  "//host/share/x",
  "@\\\\evilhost\\share\\x", // the coding tools strip a leading `@`
  "/\\evilhost\\share\\x",
  "\\\\?\\UNC\\evilhost\\share\\x",
  "\\\\?\\C:\\evil\\x",
  "\\\\.\\pipe\\evil",
  "C:evil\\x", // drive-relative
  "notes.txt:stream", // alternate data stream
  "evil/CON.txt", // a DOS device in any directory
];

/** Matches a lookup of any of the network spellings above, however a regression would spell it. */
const NETWORK_LOOKUP = /evil|[\\/]host[\\/]share|notes\.txt:stream|CON\.txt/;

test("coding-tool path / file_path: a UNC, file://host, device or stream spelling is refused from its text before any filesystem call, on every OS (finding 1)", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "coop-r8-local-"));
  try {
    const repo = path.join(tmp, "repo");
    await fs.mkdir(path.join(repo, "notes"), { recursive: true });
    await fs.writeFile(path.join(repo, "notes", "a.txt"), "A\n", "utf8");

    // While refused spellings are judged, every lookup fails the test and is never forwarded.
    let refuseAll = false;
    const spy = spyOnLookups(t, () => refuseAll);

    // Control: the spy sees the resolution of an ordinary relative path.
    await realPathTargets({ path: path.join("notes", "a.txt") }, repo);
    assert.ok(spy.touched.some((p) => p.endsWith("a.txt")), `the spy observes the lookups: ${JSON.stringify(spy.touched)}`);

    for (const key of ["path", "file_path"]) {
      for (const spelled of NETWORK_SPELLINGS) {
        refuseAll = true;
        spy.refused.length = 0;
        await assert.rejects(realPathTargets({ [key]: spelled }, repo), (error: unknown) => {
          assert.match(String(error), new RegExp(`${key} .*must be a local path`), `${key} ${spelled}`);
          return true;
        });
        refuseAll = false;
        assert.deepEqual(spy.refused, [], `${key} ${JSON.stringify(spelled)}: no filesystem call was attempted`);
      }
    }

    // Ordinary spellings still resolve: relative, absolute, a local file:/// URL, names that only start like a device.
    const local = path.join(repo, "notes", "a.txt");
    for (const spelled of ["notes/a.txt", local, pathToFileURL(local).href, `@${local}`, "console/CONFIG.txt", "com10.log"]) {
      for (const key of ["path", "file_path"]) await realPathTargets({ [key]: spelled }, repo);
    }
  } finally {
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("data_doc / lineage_impact outputDir: a UNC, device or stream spelling is refused from its text before any filesystem call, on every OS (finding 1)", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "coop-r8-outdir-"));
  try {
    const repo = path.join(tmp, "acme-repo");
    await fs.mkdir(path.join(repo, "docs", "out"), { recursive: true });
    const scope = resolveScope({
      repoRoot: repo,
      clientBaseDir: path.join(tmp, "clients"),
      project: { schema_version: 1, client_id: "acme", repositories: [] },
    });
    const executed: string[] = [];
    const env: ExecutionEnv = {
      readFile: async () => {
        throw new Error("ENOENT");
      },
      writeFile: async () => {},
      exec: async (command) => {
        executed.push(command);
        return { exitCode: 0, stdout: "{}", stderr: "" };
      },
    };
    const handlers = registerAllCoopCliTools(new CoopToolRegistry());
    const ctx = { scope, env, cwd: repo };

    let refuseAll = false;
    const spy = spyOnLookups(t, () => refuseAll);
    // Control: the spy sees an ordinary output directory resolved.
    assert.equal(await dirWithinRoots("docs/out", repo, scope.allowedWriteRoots, "outputDir", scope.writeAuthority), path.join(repo, "docs", "out"));
    assert.ok(spy.touched.some((p) => p.includes("out")), `the spy observes the lookups: ${JSON.stringify(spy.touched)}`);

    const spellings = NETWORK_SPELLINGS.filter((s) => !s.startsWith("@"));
    for (const outputDir of spellings) {
      refuseAll = true;
      spy.refused.length = 0;
      await assert.rejects(dirWithinRoots(outputDir, repo, scope.allowedWriteRoots, "outputDir", scope.writeAuthority), /outputDir .*must be a local path/, outputDir);
      await assert.rejects(handlers.get("data_doc")!.execute({ subcommand: "scan", outputDir }, ctx), /outputDir .*must be a local path/, `data_doc ${outputDir}`);
      await assert.rejects(
        handlers.get("lineage_impact")!.execute({ object: "silver.orders", outputDir }, ctx),
        /outputDir .*must be a local path/,
        `lineage_impact ${outputDir}`,
      );
      refuseAll = false;
      assert.deepEqual(spy.refused, [], `outputDir ${JSON.stringify(outputDir)}: no filesystem call was attempted`);
    }
    assert.deepEqual(executed, [], "nothing ran");

    // Ordinary output directories still resolve: relative and absolute.
    assert.equal(await dirWithinRoots(path.join(repo, "docs", "out"), repo, scope.allowedWriteRoots, "outputDir", scope.writeAuthority), path.join(repo, "docs", "out"));
    // coop-data-doc has no output-folder flag: a local outputDir is refused too, and scan runs without one.
    await assert.rejects(handlers.get("data_doc")!.execute({ subcommand: "scan", outputDir: "docs/out" }, ctx), /no output-folder flag/);
    await handlers.get("data_doc")!.execute({ subcommand: "scan" }, ctx);
    assert.equal(executed.length, 1);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("daemon: a model's read, write or lineage_impact naming a network path is refused before the kernel with no lookup of it and nothing asked; local paths and file:/// URLs still read (finding 1)", async (t) => {
  const fx = await makeFixture("coop-r8-unc-");
  const d = await startDaemon(fx);
  try {
    await fs.mkdir(path.join(fx.repoRoot, "notes"), { recursive: true });
    await fs.writeFile(path.join(fx.repoRoot, "notes", "one.txt"), "LOCAL-ONE\n", "utf8");
    await fs.writeFile(path.join(fx.repoRoot, "notes", "two.txt"), "LOCAL-TWO\n", "utf8");
    const { sessionId } = await createSession(d, fx.repoRoot, "s_unc");
    const stream = await openStream(d, sessionId);
    const spy = spyOnLookups(t, (p) => NETWORK_LOOKUP.test(p));

    // Without the fix, the write is a kernel deny (Plan-before-edit) and the `.env` read asks a person:
    // both only after the lookup has reached the network.
    const pathCalls = [
      fauxToolCall("read", { path: "\\\\evilhost\\share\\.env" }),
      fauxToolCall("write", { path: "file://evilhost/share/x", content: "" }),
      fauxToolCall("read", { path: "//host/share/x" }),
    ];
    const dirCalls = [
      fauxToolCall("lineage_impact", { object: "t", outputDir: "\\\\evilhost\\share\\docs" }),
      fauxToolCall("data_doc", { subcommand: "scan", outputDir: "//host/share/docs" }),
    ];
    fx.faux.setResponses([
      ...[...pathCalls, ...dirCalls].map((c) => fauxAssistantMessage(c, { stopReason: "toolUse" })),
      fauxAssistantMessage(fauxText("Refused.")),
    ]);
    assert.equal((await call(d, "POST", `/v1/sessions/${sessionId}/turns`, { requestId: "u1", text: "Read the shared notes" })).status, 200);
    assert.equal((await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0])).reason, "answered");

    const statuses = opsOf(stream, "tool_status");
    const errors = statuses.filter((op) => op.status === "error");
    assert.equal(errors.length, pathCalls.length + dirCalls.length, JSON.stringify(statuses));
    for (const op of errors.filter((e) => e.tool === "read" || e.tool === "write")) {
      assert.match(op.summary, /coop-policy:deny\] Refused a file argument before any lookup: path .*must be a local path/, op.summary);
    }
    for (const op of errors.filter((e) => e.tool === "lineage_impact" || e.tool === "data_doc")) {
      assert.match(op.summary, /outputDir .*must be a local path/, op.summary);
    }
    assert.equal(opsOf(stream, "approval_requested").length, 0, "nothing was put to a person");
    assert.deepEqual(spy.refused, [], "no filesystem call was attempted on a refused path");

    // Positive: an ordinary relative path and a local file:/// URL still read.
    fx.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("read", { path: "notes/one.txt" }), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxToolCall("read", { path: pathToFileURL(path.join(fx.repoRoot, "notes", "two.txt")).href }), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("Read both.")),
    ]);
    assert.equal((await call(d, "POST", `/v1/sessions/${sessionId}/turns`, { requestId: "u2", text: "Read the local notes" })).status, 200);
    assert.equal((await waitFor("second turn_ended", () => opsOf(stream, "turn_ended")[1])).reason, "answered");
    const reads = opsOf(stream, "tool_status").slice(statuses.length).filter((op) => op.status !== "running");
    assert.deepEqual(
      reads.map((op) => [op.tool, op.status]),
      [
        ["read", "done"],
        ["read", "done"],
      ],
      JSON.stringify(reads),
    );
    assert.match(reads[0]!.summary, /LOCAL-ONE/);
    assert.match(reads[1]!.summary, /LOCAL-TWO/);
    stream.close();
  } finally {
    await cleanup(d, fx);
  }
});
