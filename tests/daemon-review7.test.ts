/**
 * Tests for the fixes from the seventh review round (Codex re-review of 95c1c49). Same approach as
 * daemon-review6.test.ts: real HTTP server on an ephemeral port, pi-ai's faux provider, the real kernel,
 * harness and SQLite. Waits poll a condition with a bound.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type FauxProviderHandle } from "@earendil-works/pi-ai";

import { realPathTargets } from "../packages/runtime/src/index.ts";
import { CoopDaemonServer, SessionHub, type SessionSnapshot, type StreamFrame } from "../packages/daemon/src/index.ts";

// Fixtures live under the temp directory's physical path (see daemon-review5.test.ts).
process.env.TMPDIR = process.env.TEMP = process.env.TMP = realpathSync.native(os.tmpdir());

const TOKEN = "review7-test-token";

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

async function makeCheckout(dir: string, pack = PACK): Promise<string> {
  await fs.mkdir(path.join(dir, ".coop"), { recursive: true });
  await fs.writeFile(path.join(dir, ".coop", "project.yml"), pack, "utf8");
  return dir;
}

async function makeFixture(prefix: string, repoName = "acme-repo"): Promise<Fixture> {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const repoRoot = await makeCheckout(path.join(tmp, repoName));
  const faux = fauxProvider({ tokensPerSecond: 4000, tokenSize: { min: 8, max: 8 } });
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  return { tmp, repoRoot, clientBaseDir: path.join(tmp, "clients"), faux, models, model: { provider: m.provider, modelId: m.id } };
}

async function startDaemon(fx: Fixture): Promise<Daemon> {
  const hub = new SessionHub({
    stageFileEdits: false, // Exercise existing direct-write grants.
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

async function readOrNull(file: string): Promise<string | null> {
  return fs.readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}

/** Points `link` at `target`: a directory junction on Windows (no privilege needed), a symlink elsewhere. */
async function relink(link: string, target: string): Promise<void> {
  await fs.rm(link, { force: true }).catch(() => fs.rmdir(link));
  await fs.symlink(target, link, process.platform === "win32" ? "junction" : "dir");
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
// Item 1: a declared CLI file argument is checked as a local path from its text, before any lookup
// ---------------------------------------------------------------------------------------------

/** Windows spellings that are not plain local paths; tested as strings on every OS. */
const NOT_LOCAL = [
  "\\\\evilhost\\share\\r.pbir", // UNC
  "//evilhost/share/r.pbir", // UNC, forward slashes
  "/\\evilhost\\share\\r.pbir", // UNC, mixed
  "\\\\?\\C:\\evil\\r.pbir", // Win32 file namespace
  "\\\\?\\UNC\\evilhost\\share\\r.pbir", // UNC through the file namespace
  "//?/C:/evil/r.pbir",
  "\\\\.\\C:\\evil\\r.pbir", // device namespace
  "\\\\.\\pipe\\evil",
  "C:evil\\r.pbir", // drive-relative
  "evil.pbir:stream", // alternate data stream
  "C:\\evil\\r.pbir::$DATA",
  "file://evilhost/share/r.pbir",
  "evil/CON.pbir", // DOS devices, in any directory and with any extension
  "evil\\nul",
  "evil/COM1.log",
];

test("CLI file arguments: a UNC, device-namespace, drive-relative or stream spelling is refused from its text before any filesystem call, on every OS (item 1)", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "coop-r7-local-"));
  try {
    const repo = path.join(tmp, "repo");
    await fs.mkdir(path.join(repo, "reports"), { recursive: true });
    const keys = ["path", "file_path", "reportPath", "modelPath", "scriptPath"];

    // While refused spellings are judged, every lookup fails the test and is never forwarded.
    let refuseAll = false;
    const spy = spyOnLookups(t, () => refuseAll);

    // Control: the spy sees the resolution of an ordinary relative file argument.
    await realPathTargets({ reportPath: path.join("reports", "r.pbir") }, repo, keys);
    assert.ok(spy.touched.some((p) => p.endsWith("r.pbir")), `the spy observes the lookups: ${JSON.stringify(spy.touched)}`);

    for (const key of ["reportPath", "modelPath", "scriptPath"]) {
      for (const spelled of NOT_LOCAL) {
        refuseAll = true;
        spy.refused.length = 0;
        await assert.rejects(realPathTargets({ [key]: spelled }, repo, keys), (error: unknown) => {
          assert.match(String(error), new RegExp(`${key} .*must be a local path`), `${key} ${spelled}`);
          return true;
        });
        refuseAll = false;
        assert.deepEqual(spy.refused, [], `${key} ${JSON.stringify(spelled)}: no filesystem call was attempted`);
      }
    }

    // Ordinary spellings still resolve: relative, absolute, a drive path, names that only start like a device.
    for (const spelled of ["reports/r.pbir", path.join(repo, "reports", "r.pbir"), "console/CONFIG.txt", "com10.log", "a.b.c"]) {
      await realPathTargets({ reportPath: spelled }, repo, keys);
    }
  } finally {
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("daemon: a model's CLI call with a network or device file argument is denied before the kernel, with no lookup of it and nothing asked (item 1)", async (t) => {
  const fx = await makeFixture("coop-r7-unc-");
  const d = await startDaemon(fx);
  try {
    const { sessionId } = await createSession(d, fx.repoRoot, "s_unc");
    const stream = await openStream(d, sessionId);
    const spy = spyOnLookups(t, (p) => p.includes("evil"));
    const calls = [
      fauxToolCall("pbi_report_mutate", { subcommand: "scaffold", reportPath: "\\\\evilhost\\share\\r.pbir", host: "service" }),
      fauxToolCall("te_mutate", { mode: "script", modelPath: "//evilhost/share/m.bim", scriptPath: "s.csx" }),
      fauxToolCall("te_mutate", { mode: "script", modelPath: "m.bim", scriptPath: "\\\\?\\C:\\evil\\s.csx" }),
      fauxToolCall("pbi_report_mutate", { subcommand: "scaffold", reportPath: "evil/CON.pbir" }),
    ];
    fx.faux.setResponses([...calls.map((c) => fauxAssistantMessage(c, { stopReason: "toolUse" })), fauxAssistantMessage(fauxText("Refused."))]);
    assert.equal((await call(d, "POST", `/v1/sessions/${sessionId}/turns`, { requestId: "u1", text: "Scaffold the shared report" })).status, 200);
    assert.equal((await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0])).reason, "answered");

    const errors = opsOf(stream, "tool_status").filter((op) => op.status === "error");
    assert.equal(errors.length, calls.length, JSON.stringify(opsOf(stream, "tool_status")));
    for (const op of errors) assert.match(op.summary, /coop-policy:deny.*must be a local path/, op.summary);
    assert.equal(opsOf(stream, "approval_requested").length, 0, "nothing was put to a person");
    assert.deepEqual(spy.refused, [], "no filesystem call was attempted on a refused argument");
    stream.close();
  } finally {
    await cleanup(d, fx);
  }
});

// ---------------------------------------------------------------------------------------------
// Item 2: a declared CLI file argument is judged, shown, bound and handed to the CLI as one physical path
// ---------------------------------------------------------------------------------------------

test(
  "daemon: a CLI file argument `dirlink/../report.pbir` is resolved physically once; the person is shown that path and the CLI receives exactly it (item 2)",
  {
    skip:
      process.platform === "win32"
        ? "Windows removes `..` from a path by its text before opening it, so `junction\\..\\x` names the same file for the judge and the CLI; the physical rule this tests is POSIX's"
        : false,
  },
  async () => {
    const fx = await makeFixture("coop-r7-dotdot-");
    const d = await startDaemon(fx);
    const savedPath = process.env.PATH;
    try {
      // A stand-in for the report CLI that records the arguments it is given, one per line, per run.
      const bin = path.join(fx.tmp, "bin");
      const argvLog = path.join(fx.tmp, "argv.log");
      await fs.mkdir(bin);
      await fs.writeFile(
        path.join(bin, "powerbi-report-author"),
        `#!/bin/sh\n{ echo '--- run'; for a in "$@"; do printf '%s\\n' "$a"; done; } >> '${argvLog}'\necho ok\n`,
        { mode: 0o755 },
      );
      process.env.PATH = `${bin}${path.delimiter}${savedPath ?? ""}`;

      // `dirlink/..` is `deep`, not the repository: POSIX follows the link before applying `..`.
      const deep = path.join(fx.repoRoot, "deep");
      await fs.mkdir(path.join(deep, "inner"), { recursive: true });
      await fs.symlink(path.join(deep, "inner"), path.join(fx.repoRoot, "dirlink"), "dir");
      await fs.writeFile(path.join(deep, "report.pbir"), "{}\n", "utf8");
      await fs.writeFile(path.join(fx.repoRoot, "report.pbir"), "{}\n", "utf8");
      const physical = path.join(deep, "report.pbir");

      const { sessionId } = await createSession(d, fx.repoRoot, "s_dotdot");
      const stream = await openStream(d, sessionId);
      const mutate = { subcommand: "scaffold", reportPath: "dirlink/../report.pbir", host: "service" };
      fx.faux.setResponses([
        fauxAssistantMessage(fauxToolCall("pbi_report_mutate", mutate), { stopReason: "toolUse" }),
        fauxAssistantMessage(fauxText("Waiting for approval.")),
        fauxAssistantMessage(fauxToolCall("pbi_report_mutate", mutate), { stopReason: "toolUse" }),
        fauxAssistantMessage(fauxText("Done.")),
      ]);
      assert.equal((await call(d, "POST", `/v1/sessions/${sessionId}/turns`, { requestId: "p1", text: "Scaffold the report" })).status, 200);
      const ask = await waitFor("approval", () => opsOf(stream, "approval_requested")[0]?.approval);
      assert.equal(ask.decision.action, "require_approval");
      assert.ok(ask.decision.targets?.includes(physical), `the person is shown the file the CLI will open: ${JSON.stringify(ask.decision.targets)}`);
      assert.ok(!ask.decision.targets?.includes(path.join(fx.repoRoot, "report.pbir")), "not the lexical spelling's file");
      assert.equal(ask.args.reportPath, physical, "the approved arguments carry the physical path");
      await waitFor("the waiting answer", () => opsOf(stream, "message_added").find((op) => op.message.text === "Waiting for approval."));

      assert.equal((await call(d, "POST", `/v1/sessions/${sessionId}/approvals/${ask.approvalId}`, { approved: true })).status, 200);
      assert.equal((await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0])).reason, "answered");
      const runs = (await readOrNull(argvLog)) ?? "";
      assert.equal(runs, `--- run\nscaffold\n${physical}\n--host\nservice\n`, "the CLI ran once, on exactly the approved path");
      assert.equal(opsOf(stream, "approval_requested").length, 1);
      stream.close();
    } finally {
      process.env.PATH = savedPath;
      await cleanup(d, fx);
    }
  },
);

// ---------------------------------------------------------------------------------------------
// Item 3: each file argument's physical destination is bound, even when it adds nothing to the display
// ---------------------------------------------------------------------------------------------

test("daemon approvals: the checkout alias itself moved between two in-root directories while the person decides asks again (item 3)", async () => {
  const fx = await makeFixture("coop-r7-movealias-");
  const d = await startDaemon(fx);
  try {
    const release = path.join(fx.repoRoot, "release");
    await fs.mkdir(release);
    await fs.writeFile(path.join(fx.repoRoot, ".env"), "ROOT=1\n", "utf8");
    await fs.writeFile(path.join(release, ".env"), "REL=1\n", "utf8");
    const alias = path.join(fx.tmp, "alias");
    await relink(alias, fx.repoRoot);
    const { sessionId } = await createSession(d, alias, "s_movealias");
    const stream = await openStream(d, sessionId);

    // Through the alias, `.env` is the checkout's own file: no link inside the repository, nothing extra to show.
    const write = { path: path.join(alias, ".env"), content: "X=1\n" };
    fx.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("write", write), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("Waiting for approval.")),
      fauxAssistantMessage(fauxToolCall("write", write), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("Blocked again.")),
      fauxAssistantMessage(fauxToolCall("write", write), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("Written.")),
    ]);
    assert.equal((await call(d, "POST", `/v1/sessions/${sessionId}/turns`, { requestId: "m1", text: "Update the env" })).status, 200);
    const ask = await waitFor("approval", () => opsOf(stream, "approval_requested")[0]?.approval);
    assert.equal(ask.decision.action, "require_approval");
    await waitFor("the waiting answer", () => opsOf(stream, "message_added").find((op) => op.message.text === "Waiting for approval."));

    // Ordinary checkout maintenance: the alias now points at another directory inside the same root.
    await relink(alias, release);
    assert.equal((await call(d, "POST", `/v1/sessions/${sessionId}/approvals/${ask.approvalId}`, { approved: true })).status, 200);
    const again = await waitFor("a fresh approval for the file the alias now reaches", () => opsOf(stream, "approval_requested")[1]?.approval);
    assert.equal(again.decision.action, "require_approval");
    assert.equal(await readOrNull(path.join(release, ".env")), "REL=1\n", "the old grant did not write the other directory's file");
    assert.equal(await readOrNull(path.join(fx.repoRoot, ".env")), "ROOT=1\n");

    // Positive control: approving the call as it stands now writes the file it reaches now.
    await waitFor("the second waiting answer", () => opsOf(stream, "message_added").find((op) => op.message.text === "Blocked again."));
    assert.equal((await call(d, "POST", `/v1/sessions/${sessionId}/approvals/${again.approvalId}`, { approved: true })).status, 200);
    assert.equal((await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0])).reason, "answered");
    assert.equal(await readOrNull(path.join(release, ".env")), "X=1\n");
    assert.equal(await readOrNull(path.join(fx.repoRoot, ".env")), "ROOT=1\n");
    assert.equal(opsOf(stream, "approval_requested").length, 2);
    stream.close();
  } finally {
    await cleanup(d, fx);
  }
});
