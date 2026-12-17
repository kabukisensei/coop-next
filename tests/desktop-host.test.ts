import test from "node:test";
import { registerHooks } from "node:module";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { StreamFrame } from "../packages/daemon/src/index.ts";
import { loadProjectConfig, resolveScope, type ProjectConfig, type ResolvedScope } from "../packages/config/src/index.ts";
import { SIGN_IN_MESSAGE } from "../packages/runtime/src/index.ts";
import { DEMO_COMMAND, DEMO_PROD_COMMAND, DEMO_PROMPT } from "../apps/desktop/src/main/fake-model.ts";
import { openHost, type OpenHost } from "../apps/desktop/src/main/host.ts";
import { IpcRefusal, MAX_IPC_BODY_BYTES, validateDaemonRequest } from "../apps/desktop/src/main/ipc.ts";
import { assertNoProductionScope, assertOpenedScope, inspectPackDocument, judgePack, judgePackDocument, namesProduction, NO_NONPROD_REFUSAL, PackRefusal, PRODUCTION_REFUSAL } from "../apps/desktop/src/main/pack-gate.ts";
import { parseSse } from "../apps/desktop/src/main/events.ts";
import { createMainWindow } from "../apps/desktop/src/main/window.ts";
import { appMenuTemplate, hardenEveryWebContents } from "../apps/desktop/src/main/window.ts";
import { fromOurPage, type PageWindow } from "../apps/desktop/src/main/window.ts";
import { oneAtATime } from "../apps/desktop/src/main/one-at-a-time.ts";
import { loadProjectPack } from "../packages/config/src/index.ts";
import { makeSmokeFixture } from "../apps/desktop/src/main/smoke.ts";
import { spawn } from "node:child_process";
import { MAX_PACK_DEPTH } from "../apps/desktop/src/main/pack-gate.ts";

const SID = "s_0000aaaa-bbbb-cccc-dddd-eeeeffff0000";

/** Polls `check` until it returns a value, or fails after `ms`. */
async function waitFor<T>(label: string, check: () => T | undefined | false, ms = 20_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

// ---------------------------------------------------------------- IPC allowlist

test("desktop IPC: the window's own session routes pass, with exactly the body the daemon needs", () => {
  assert.deepEqual(validateDaemonRequest({ method: "GET", path: `/v1/sessions/${SID}/snapshot` }, SID), {
    method: "GET",
    path: `/v1/sessions/${SID}/snapshot`,
  });
  assert.deepEqual(validateDaemonRequest({ method: "POST", path: `/v1/sessions/${SID}/turns`, body: { requestId: "r-1", text: "hi" } }, SID), {
    method: "POST",
    path: `/v1/sessions/${SID}/turns`,
    body: { requestId: "r-1", text: "hi" },
  });
  assert.deepEqual(validateDaemonRequest({ method: "POST", path: `/v1/sessions/${SID}/abort`, body: {} }, SID).body, {});
  assert.deepEqual(
    validateDaemonRequest({ method: "POST", path: `/v1/sessions/${SID}/approvals/apr_1a2b3c4d`, body: { approved: false } }, SID).body,
    { approved: false },
  );
});

test("desktop IPC: other routes, other sessions, other hosts and odd spellings are refused", () => {
  const refused = (req: unknown, why: RegExp) => assert.throws(() => validateDaemonRequest(req, SID), (e: unknown) => e instanceof IpcRefusal && why.test(e.message), JSON.stringify(req)?.slice(0, 120));
  const notAvailable = /not available to the window/;
  for (const p of [
    "/v1/health",
    "/v1/sessions",
    `/v1/sessions/${SID}/questions/q1`,
    `/v1/sessions/s_other/snapshot`,
    `/v1/sessions/${SID.toUpperCase()}/snapshot`,
    `http://127.0.0.1:9/v1/sessions/${SID}/snapshot`,
    `http://evil.example/v1/sessions/${SID}/snapshot`,
    `//evil.example/v1/sessions/${SID}/snapshot`,
    `\\\\evil\\v1\\sessions\\${SID}\\snapshot`,
    `/v1/sessions/${SID}/snapshot?token=1`,
    `/v1/sessions/${SID}/snapshot#x`,
    `/v1/sessions/${SID}/../${SID}/snapshot`,
    `/v1/sessions/${SID}%2fsnapshot`,
    `/v1/sessions/${SID}/snapshot/`,
    ` /v1/sessions/${SID}/snapshot`,
    `/v1/sessions/${SID}/snapshot\n`,
    `/v1/sessions/${SID}/approvals/../abort`,
  ]) {
    refused({ method: "GET", path: p }, notAvailable);
  }
  refused({ method: "POST", path: `/v1/sessions/${SID}/snapshot` }, notAvailable);
  refused({ method: "GET", path: `/v1/sessions/${SID}/turns` }, notAvailable);
  refused({ method: "DELETE", path: `/v1/sessions/${SID}/turns` }, /Only GET and POST/);
  refused({ method: "GET", path: 42 }, /short string/);
  refused({ method: "GET", path: `/${"a".repeat(300)}` }, /short string/);
  refused(null, /must be an object/);
  assert.throws(() => validateDaemonRequest({ method: "GET", path: "/v1/sessions//snapshot" }, ""), /No session is open/);
});

test("desktop IPC: bodies are checked: no typed permit, no extra fields, no oversize text", () => {
  const turn = `/v1/sessions/${SID}/turns`;
  const approval = `/v1/sessions/${SID}/approvals/apr_1`;
  assert.throws(() => validateDaemonRequest({ method: "POST", path: approval, body: { approved: true, typedPermit: "PERMIT PROD x" } }, SID), /may not carry "typedPermit"/);
  assert.throws(() => validateDaemonRequest({ method: "POST", path: approval, body: { approved: "yes" } }, SID), /approved must be true or false/);
  assert.throws(() => validateDaemonRequest({ method: "POST", path: turn, body: { requestId: "r", text: "x", sessionId: "s_other" } }, SID), /may not carry "sessionId"/);
  assert.throws(() => validateDaemonRequest({ method: "POST", path: turn, body: { requestId: "../x", text: "x" } }, SID), /requestId/);
  assert.throws(() => validateDaemonRequest({ method: "POST", path: turn, body: { requestId: "r", text: "  " } }, SID), /non-empty/);
  assert.throws(() => validateDaemonRequest({ method: "POST", path: turn, body: ["requestId", "text"] }, SID), /plain object/);
  assert.throws(() => validateDaemonRequest({ method: "GET", path: `/v1/sessions/${SID}/snapshot`, body: { x: 1 } }, SID), /may not carry "x"/);
  const big = "x".repeat(MAX_IPC_BODY_BYTES);
  assert.throws(() => validateDaemonRequest({ method: "POST", path: turn, body: { requestId: "r", text: big } }, SID), /larger than/);
  // Just under the cap is fine.
  const fits = "x".repeat(MAX_IPC_BODY_BYTES - 64);
  assert.equal(validateDaemonRequest({ method: "POST", path: turn, body: { requestId: "r", text: fits } }, SID).body?.text, fits);
});

// ---------------------------------------------------------------- window

/** A BrowserWindow stand-in that records its options and the handlers installed on its contents. */
function fakeElectron() {
  const handlers = new Map<string, (event: { preventDefault(): void }, ...rest: unknown[]) => void>();
  const record: {
    options?: Record<string, any>;
    openHandler?: (details: { url: string }) => { action: string };
    permissionRequest?: (contents: unknown, permission: string, cb: (granted: boolean) => void) => void;
    permissionCheck?: (...args: unknown[]) => boolean;
    devicePermission?: (...args: unknown[]) => boolean;
  } = {};
  class FakeBrowserWindow {
    webContents = {
      on: (name: string, fn: (event: { preventDefault(): void }) => void) => handlers.set(name, fn),
      setWindowOpenHandler: (fn: typeof record.openHandler) => (record.openHandler = fn),
      session: {
        setPermissionRequestHandler: (fn: typeof record.permissionRequest) => (record.permissionRequest = fn),
        setPermissionCheckHandler: (fn: typeof record.permissionCheck) => (record.permissionCheck = fn),
        setDevicePermissionHandler: (fn: typeof record.permissionCheck) => (record.devicePermission = fn),
      },
    };
    constructor(options: Record<string, any>) {
      record.options = options;
    }
  }
  return { BrowserWindow: FakeBrowserWindow, handlers, record };
}

test("desktop window: the options handed to BrowserWindow isolate and sandbox the page", () => {
  const fake = fakeElectron();
  createMainWindow({ BrowserWindow: fake.BrowserWindow as never }, "/app/dist/preload/preload.cjs", true);
  const prefs = fake.record.options!.webPreferences;
  assert.equal(prefs.contextIsolation, true);
  assert.equal(prefs.nodeIntegration, false);
  assert.equal(prefs.nodeIntegrationInWorker, false);
  assert.equal(prefs.nodeIntegrationInSubFrames, false);
  assert.equal(prefs.sandbox, true);
  assert.equal(prefs.webviewTag, false);
  assert.equal(prefs.preload, "/app/dist/preload/preload.cjs");
  // Left at their safe defaults, not merely set to something.
  for (const name of ["webSecurity", "allowRunningInsecureContent", "experimentalFeatures", "enableBlinkFeatures", "enableRemoteModule", "javascript"]) {
    assert.ok(!(name in prefs), `${name} must stay at Electron's default`);
  }
});

test("desktop window: createMainWindow forwards the supplied native background", () => {
  const fake = fakeElectron();
  createMainWindow({ BrowserWindow: fake.BrowserWindow as never }, "/p.cjs", false, false, "#1a1b26");
  assert.equal(fake.record.options?.backgroundColor, "#1a1b26");
});

test("desktop window: only smoke can size the window larger than the display", () => {
  const normal = fakeElectron();
  createMainWindow({ BrowserWindow: normal.BrowserWindow as never }, "/p.cjs", false);
  assert.ok(!Object.hasOwn(normal.record.options!, "enableLargerThanScreen"));

  const smoke = fakeElectron();
  createMainWindow({ BrowserWindow: smoke.BrowserWindow as never }, "/p.cjs", false, false, undefined, true);
  assert.equal(smoke.record.options?.enableLargerThanScreen, true);
});

for (const { name, theme, systemDark, background } of [
  { name: "saved Tokyo Night", theme: "tokyo-night", systemDark: false, background: "#1a1b26" },
  { name: "System with a dark OS", theme: "system", systemDark: true, background: "#1b1b1d" },
]) {
  test(`desktop startup passes the ${name} background to BrowserWindow`, { timeout: 5_000 }, async (t) => {
    const profile = await fs.mkdtemp(path.join(os.tmpdir(), "coop-desktop-boot-test-"));
    t.after(() => fs.rm(profile, { recursive: true, force: true }));
    await fs.writeFile(path.join(profile, "window-settings.json"), JSON.stringify({ theme }));

    const { BrowserWindow, record } = fakeElectron();
    const loaded = Promise.withResolvers<void>();
    const noop = () => {};
    const electron = {
      app: {
        getAppPath: () => profile,
        getPath: () => profile,
        isPackaged: false,
        on: noop,
        requestSingleInstanceLock: () => true,
        whenReady: async () => {},
        exit: (code: number) => loaded.reject(new Error(`Desktop exited with code ${code}`)),
      },
      BrowserWindow: class extends BrowserWindow {
        on = noop;
        removeMenu = noop;
        async loadFile() { loaded.resolve(); }
      },
      clipboard: {},
      ClipboardItem: undefined,
      dialog: {},
      ipcMain: { on: noop, handle: noop },
      Menu: { setApplicationMenu: noop, buildFromTemplate: noop },
      nativeImage: {},
      nativeTheme: { shouldUseDarkColors: systemDark, on: noop },
      safeStorage: {},
      shell: {},
    };
    const key = Symbol.for(`coop-desktop-boot-test-electron-${theme}`);
    const globals = globalThis as typeof globalThis & Record<symbol, unknown>;
    globals[key] = electron;
    t.after(() => { delete globals[key]; });
    const exports = Object.keys(electron).join(", ");
    const fakeModule = `data:text/javascript,${encodeURIComponent(
      `export const { ${exports} } = globalThis[Symbol.for(${JSON.stringify(Symbol.keyFor(key))})];`,
    )}`;
    const hooks = registerHooks({
      resolve(specifier, context, next) {
        if (specifier === "electron") return { url: fakeModule, shortCircuit: true };
        return next(specifier, context);
      },
    });
    t.after(() => hooks.deregister());

    await import(`../apps/desktop/src/main/main.ts?theme=${theme}`);
    await loaded.promise;
    assert.equal(record.options?.backgroundColor, background);
  });
}

test("desktop window: navigation, redirects, new windows, webviews and every permission are denied", () => {
  const fake = fakeElectron();
  createMainWindow({ BrowserWindow: fake.BrowserWindow as never }, "/p.cjs", false);
  for (const name of ["will-navigate", "will-redirect", "will-attach-webview"]) {
    let prevented = false;
    const handler = fake.handlers.get(name);
    assert.ok(handler, `${name} handler`);
    handler({ preventDefault: () => (prevented = true) }, "file:///elsewhere.html");
    assert.equal(prevented, true, name);
  }
  for (const url of ["https://example.invalid/", "file:///etc/passwd", "javascript:alert(1)"]) {
    assert.deepEqual(fake.record.openHandler!({ url }), { action: "deny" });
  }
  for (const permission of ["media", "notifications", "clipboard-read", "openExternal", "fullscreen"]) {
    let granted: boolean | undefined;
    fake.record.permissionRequest!({}, permission, (g) => (granted = g));
    assert.equal(granted, false, permission);
  }
  assert.equal(fake.record.permissionCheck!({}, "clipboard-sanitized-write", "file://", {}), false);
});

// ---------------------------------------------------------------- production gate

function pack(environments: Record<string, { workspace: string; tier: "nonprod" | "production" }>, productionTargets?: string[]): ProjectConfig {
  return {
    schema_version: 1,
    client_id: "acme",
    repositories: [],
    fabric: { environments },
    ...(productionTargets ? { guardrails: { production_targets: productionTargets } } : {}),
  };
}

test("desktop production gate: a pack that declares any production environment or target is refused", () => {
  assert.equal(judgePack(pack({ dev: { workspace: "Acme-Dev", tier: "nonprod" }, test: { workspace: "Acme-Test", tier: "nonprod" } })).refusal, undefined);
  assert.equal(judgePack(pack({})).refusal, NO_NONPROD_REFUSAL, "no environments declared: refused (fix round 1, finding 1)");
  const mixed = judgePack(pack({ dev: { workspace: "Acme-Dev", tier: "nonprod" }, prod: { workspace: "Acme-Prod", tier: "production" } }));
  assert.equal(mixed.refusal, PRODUCTION_REFUSAL);
  assert.deepEqual(mixed.environments, [
    { name: "dev", tier: "nonprod" },
    { name: "prod", tier: "production" },
  ]);
  assert.equal(judgePack(pack({ dev: { workspace: "Acme-Dev", tier: "nonprod" } }, ["Acme-Live"])).refusal, PRODUCTION_REFUSAL);
  // Only the client id and environment names are kept: never a workspace or target.
  const shown = JSON.stringify(mixed);
  assert.ok(!shown.includes("Acme-Prod") && !shown.includes("Acme-Dev"), shown);
});

test("desktop production gate: names the window shows lose control and direction characters and are cut", () => {
  const verdict = judgePack({ ...pack({ ["d‮ev\u0007" + "x".repeat(60)]: { workspace: "w", tier: "nonprod" } }), client_id: "ac\u0000me⁦" });
  assert.equal(verdict.clientId, "acme");
  assert.equal(verdict.environments[0]!.name.length, 24);
  assert.ok(verdict.environments[0]!.name.startsWith("devxxx"));
});

test("desktop production gate: the session's own scope is checked again when the daemon opens it", () => {
  const scope = (productionTargets: string[], nonproductionTargets = ["dev", "Acme-Dev"]) => ({ guardrails: { productionTargets, nonproductionTargets } }) as unknown as ResolvedScope;
  assert.doesNotThrow(() => assertNoProductionScope(scope([])));
  assert.throws(() => assertNoProductionScope(scope(["Acme-Prod"])), (e: unknown) => e instanceof Error && e.message === PRODUCTION_REFUSAL);
});

// ---------------------------------------------------------------- host, end to end

interface Fixture {
  tmp: string;
  repoRoot: string;
  clientBaseDir: string;
  machineDir: string;
}

async function fixture(prefix: string, environments: string): Promise<Fixture> {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const repoRoot = path.join(tmp, "acme-repo");
  await fs.mkdir(path.join(repoRoot, ".coop"), { recursive: true });
  await fs.writeFile(
    path.join(repoRoot, ".coop", "project.yml"),
    ["schema_version: 1", "client_id: acme", "repositories: []", "fabric:", "  environments:", environments, ""].join("\n"),
    "utf8",
  );
  return { tmp, repoRoot, clientBaseDir: path.join(tmp, "clients"), machineDir: path.join(tmp, "machine") };
}

async function cleanup(fx: Fixture, host?: OpenHost): Promise<void> {
  await host?.close();
  await fs.rm(fx.tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

test("desktop host: a pack declaring production is refused before any session or daemon exists", async () => {
  const fx = await fixture("coop-desk-prod-", "    dev: { workspace: Acme-Dev, tier: nonprod }\n    prod: { workspace: Acme-Prod, tier: production }");
  try {
    const result = await openHost({ repoRoot: fx.repoRoot, fakeModel: true, clientBaseDir: fx.clientBaseDir, machineDir: fx.machineDir });
    assert.equal(result.kind, "closed");
    assert.deepEqual(result.kind === "closed" && result.status, {
      state: "refused",
      clientId: "acme",
      environments: [
        { name: "dev", tier: "nonprod" },
        { name: "prod", tier: "production" },
      ],
      message: PRODUCTION_REFUSAL,
    });
    await assert.rejects(fs.access(fx.clientBaseDir), "no client directory, so no session storage was created");
  } finally {
    await cleanup(fx);
  }
});

test("desktop host: a folder without a pack is reported in one line, without its path", async () => {
  const fx = await fixture("coop-desk-none-", "    dev: { workspace: Acme-Dev, tier: nonprod }");
  try {
    const result = await openHost({ repoRoot: path.join(fx.tmp, "nowhere"), fakeModel: true, clientBaseDir: fx.clientBaseDir });
    assert.ok(result.kind === "closed" && result.status.state === "none");
    assert.match(result.status.message ?? "", /No client pack/);
    assert.ok(!(result.status.message ?? "").includes(fx.tmp));
  } finally {
    await cleanup(fx);
  }
});

/** Follows the host's stream into an array. */
function follow(host: OpenHost): { frames: StreamFrame[]; stop(): void } {
  const frames: StreamFrame[] = [];
  const stop = host.subscribe(
    (f) => frames.push(f),
    () => undefined,
  );
  return { frames, stop };
}

const deltas = (frames: StreamFrame[]) => frames.flatMap((f) => (f.type === "delta" ? [f.op] : []));

test("desktop host: a nonprod pack opens on the in-process daemon; the fake model answers through the window's routes", async () => {
  const fx = await fixture("coop-desk-open-", "    dev: { workspace: Acme-Dev, tier: nonprod }");
  let host: OpenHost | undefined;
  try {
    const result = await openHost({ repoRoot: fx.repoRoot, fakeModel: true, clientBaseDir: fx.clientBaseDir, machineDir: fx.machineDir });
    assert.equal(result.kind, "open");
    host = result.kind === "open" ? result.host : undefined;
    const status = host!.status;
    assert.equal(status.clientId, "acme");
    assert.deepEqual(status.environments, [{ name: "dev", tier: "nonprod" }]);
    assert.match(status.sessionId, /^s_/);
    const shown = JSON.stringify(status);
    assert.ok(!shown.includes(fx.tmp) && !/127\.0\.0\.1|Bearer|token/i.test(shown), `status carries no path, address or token: ${shown}`);

    const stream = follow(host!);
    await waitFor("snapshot", () => stream.frames.some((f) => f.type === "snapshot"));
    const turns = `/v1/sessions/${status.sessionId}/turns`;
    const sent = await host!.request(validateDaemonRequest({ method: "POST", path: turns, body: { requestId: "r1", text: "<b>hi</b>" } }, status.sessionId));
    assert.equal(sent.status, 200);
    await waitFor("turn_ended", () => deltas(stream.frames).some((op) => op.kind === "turn_ended"));
    const answer = deltas(stream.frames).find((op) => op.kind === "message_added" && op.message.role === "assistant");
    assert.ok(answer?.kind === "message_added" && answer.message.text.includes("You said: <b>hi</b>"));
    stream.stop();
  } finally {
    await cleanup(fx, host);
  }
  // Closed: the daemon no longer answers.
  await assert.rejects(host!.request({ method: "GET", path: "/v1/health" }));
});

test("desktop host: the demo raises an ordinary approval and a production card; approving production is still 403", async () => {
  const fx = await fixture("coop-desk-demo-", "    dev: { workspace: Acme-Dev, tier: nonprod }");
  let host: OpenHost | undefined;
  try {
    const result = await openHost({ repoRoot: fx.repoRoot, fakeModel: true, clientBaseDir: fx.clientBaseDir, machineDir: fx.machineDir });
    host = result.kind === "open" ? result.host : undefined;
    const sid = host!.status.sessionId;
    const stream = follow(host!);
    await waitFor("snapshot", () => stream.frames.some((f) => f.type === "snapshot"));
    const send = (method: "GET" | "POST", p: string, body?: Record<string, unknown>) =>
      host!.request(validateDaemonRequest({ method, path: p, ...(body ? { body } : {}) }, sid));
    assert.equal((await send("POST", `/v1/sessions/${sid}/turns`, { requestId: "demo", text: DEMO_PROMPT })).status, 200);
    const approvals = await waitFor("two approvals", () => {
      const asks = deltas(stream.frames).flatMap((op) => (op.kind === "approval_requested" ? [op.approval] : []));
      return asks.length === 2 ? asks : undefined;
    });
    const [prod, ordinary] = approvals;
    assert.equal(prod!.decision.action, "require_prod_permit");
    assert.equal(prod!.args.command, DEMO_PROD_COMMAND);
    assert.equal(ordinary!.decision.action, "require_approval");
    assert.equal(ordinary!.args.command, DEMO_COMMAND);

    // While the turn waits, a second message is answered 409 (the window queues it).
    assert.equal((await send("POST", `/v1/sessions/${sid}/turns`, { requestId: "later", text: "later" })).status, 409);
    // The window's route can say yes to production; the daemon still refuses (and no permit can cross IPC).
    assert.equal((await send("POST", `/v1/sessions/${sid}/approvals/${prod!.approvalId}`, { approved: true })).status, 403);
    assert.equal((await send("POST", `/v1/sessions/${sid}/approvals/${ordinary!.approvalId}`, { approved: true })).status, 200);
    await waitFor("the approved run", () =>
      deltas(stream.frames).some((op) => op.kind === "message_added" && op.message.text.includes("once, as approved")),
    );
    assert.equal((await send("POST", `/v1/sessions/${sid}/approvals/${prod!.approvalId}`, { approved: false })).status, 200);
    const ended = await waitFor("turn_ended", () => deltas(stream.frames).find((op) => op.kind === "turn_ended"));
    assert.deepEqual(ended, { kind: "turn_ended", reason: "answered" });
    assert.equal((await send("POST", `/v1/sessions/${sid}/turns`, { requestId: "later", text: "later" })).status, 200);
    stream.stop();
  } finally {
    await cleanup(fx, host);
  }
});

test("desktop host: without --fake-model and with no stored sign-in, the turn ends model_error with the sign-in line", async () => {
  const fx = await fixture("coop-desk-real-", "    dev: { workspace: Acme-Dev, tier: nonprod }");
  let host: OpenHost | undefined;
  try {
    const result = await openHost({ repoRoot: fx.repoRoot, fakeModel: false, clientBaseDir: fx.clientBaseDir, machineDir: fx.machineDir });
    host = result.kind === "open" ? result.host : undefined;
    assert.equal(host!.status.model, "openai-codex");
    const sid = host!.status.sessionId;
    const stream = follow(host!);
    await waitFor("snapshot", () => stream.frames.some((f) => f.type === "snapshot"));
    await host!.request(validateDaemonRequest({ method: "POST", path: `/v1/sessions/${sid}/turns`, body: { requestId: "r", text: "hello" } }, sid));
    const ended = await waitFor("turn_ended", () => deltas(stream.frames).find((op) => op.kind === "turn_ended"));
    assert.deepEqual(ended, { kind: "turn_ended", reason: "model_error", message: SIGN_IN_MESSAGE, signIn: true });
    stream.stop();
  } finally {
    await cleanup(fx, host);
  }
});

test("desktop events: SSE text splits into frames; partial and malformed frames are held or skipped", () => {
  const hello = { type: "hello", protocolVersion: 1, sessionId: "s", serverTime: "t" };
  const { frames, rest } = parseSse(`data: ${JSON.stringify(hello)}\n\ndata: {broken\n\ndata: 42\n\ndata: {"type":"snap`);
  assert.deepEqual(frames, [hello]);
  assert.equal(rest, 'data: {"type":"snap');
});

// ---------------------------------------------------------------- fix round 1: the pack gate fails closed

test("desktop production gate: a pack must declare at least one nonprod environment", () => {
  assert.equal(judgePack({ schema_version: 1, client_id: "acme", repositories: [] }).refusal, NO_NONPROD_REFUSAL, "no fabric at all");
  assert.equal(judgePack({ schema_version: 1, client_id: "acme", repositories: [], fabric: {} }).refusal, NO_NONPROD_REFUSAL, "fabric without environments");
  assert.equal(judgePack(pack({})).refusal, NO_NONPROD_REFUSAL, "fabric.environments: {}");
  assert.equal(judgePack(pack({ dev: { workspace: "Acme-Dev", tier: "nonprod" } })).refusal, undefined);
});

test("desktop production gate: an environment marked nonprod but named or placed like production is refused", () => {
  for (const [name, workspace] of [
    ["prod", "Acme-Dev"],
    ["Production", "Acme-Dev"],
    ["copy-of-prod", "Acme-Dev"],
    ["dev", "Acme-Prod"],
    ["dev", "Acme Production"],
    ["dev", "acme_prod"],
    ["dev", "AcmeProd"],
    ["dev", "PROD-01"],
  ] as const) {
    const verdict = judgePack(pack({ dev0: { workspace: "Acme-Dev", tier: "nonprod" }, [name]: { workspace, tier: "nonprod" } }));
    assert.match(verdict.refusal ?? "", /marked nonprod but its name or workspace says production/, `${name} / ${workspace}`);
    assert.ok(verdict.environments.some((e) => e.tier === "production"), "the pill shows it as production");
    assert.ok(!JSON.stringify(verdict).includes(workspace === "Acme-Dev" ? "\u0000" : workspace), "no workspace is shown");
  }
  for (const fine of ["dev", "test", "nonprod", "uat", "products", "Acme-Dev", "reproduce", "prodigy"]) {
    assert.equal(namesProduction(fine), false, fine);
    assert.equal(judgePack(pack({ [fine]: { workspace: `Acme-${fine}`, tier: "nonprod" } })).refusal, undefined, fine);
  }
});

test("desktop production gate: a destination key the loader would drop is refused, naming the key", () => {
  const base = { schema_version: 1, client_id: "acme", repositories: [], fabric: { environments: { dev: { workspace: "Acme-Dev", tier: "nonprod" } } } };
  assert.equal(inspectPackDocument(base), undefined);
  assert.equal(
    inspectPackDocument({ ...base, guardrails: { production_targets: [], committable_doc_paths: ["*.md"] }, mcp: { tools: ["x"] }, tools: { data_doc: { output_dir: "d" } } }),
    undefined,
    "schema keys in their own places, and harmless unknown keys, pass",
  );
  const refused: [unknown, string][] = [
    [{ ...base, Fabric: { environments: { prod: { workspace: "Acme-Prod", tier: "production" } } } }, "Fabric"],
    [{ ...base, fabric: { Environments: { prod: { workspace: "Acme-Prod", tier: "production" } } } }, "Environments"],
    [{ ...base, fabric: { environments: { dev: { workspace: "Acme-Dev", tier: "nonprod", Tier: "production" } } } }, "Tier"],
    [{ ...base, Guardrails: { production_targets: ["Acme-Live"] } }, "Guardrails"],
    [{ ...base, guardrails: { Production_Targets: ["Acme-Live"] } }, "Production_Targets"],
    [{ ...base, guardrails: { productionTargets: ["Acme-Live"] } }, "productionTargets"],
    [{ ...base, guardrails: { "production-targets": ["Acme-Live"] } }, "production-targets"],
    [{ ...base, production_targets: ["Acme-Live"] }, "production_targets"],
    [{ ...base, environments: { prod: { workspace: "Acme-Prod", tier: "production" } } }, "environments"],
    [{ ...base, servers: ["sql-live.example.invalid"] }, "servers"],
    [{ ...base, targets: ["Acme-Live"] }, "targets"],
    [{ ...base, databases: ["AcmeDW"] }, "databases"],
    [{ ...base, workspaces: ["Acme-Live"] }, "workspaces"],
    [{ ...base, production: { workspace: "Acme-Live" } }, "production"],
    [{ ...base, prod: "Acme-Live" }, "prod"],
    [{ ...base, PROD: "Acme-Live" }, "PROD"],
    [{ ...base, tier: "production" }, "tier"],
    [{ ...base, mcp: { servers: { warehouse: { url: "https://example.invalid" } } } }, "servers"],
    [{ ...base, repositories: [{ name: "w", path: "./w", role: "tsql", targets: ["Acme-Live"] }] }, "targets"],
    [{ ...base, tools: { data_doc: { prod_database: "AcmeDW" } } }, "prod_database"],
  ];
  for (const [document, key] of refused) {
    const why = inspectPackDocument(document);
    assert.ok(why !== undefined, `refuses ${key}`);
    assert.ok(why.includes(`"${key}"`), `names ${key}: ${why}`);
    assert.ok(!why.includes("\n"), "one line");
    assert.equal(judgePackDocument(base as ProjectConfig, document).refusal, why, "judgePackDocument refuses it too, before the environments are judged");
  }
});

test("desktop production gate: the scope the daemon opens must still hold a nonprod environment and no production-named one", () => {
  const scope = (nonproductionTargets: string[] | undefined) =>
    ({ guardrails: { productionTargets: [], ...(nonproductionTargets ? { nonproductionTargets } : {}) } }) as unknown as ResolvedScope;
  assert.doesNotThrow(() => assertNoProductionScope(scope(["dev", "Acme-Dev"])));
  assert.throws(() => assertNoProductionScope(scope(undefined)), (e: unknown) => e instanceof PackRefusal && e.message === NO_NONPROD_REFUSAL);
  assert.throws(() => assertNoProductionScope(scope([])), (e: unknown) => e instanceof PackRefusal && e.message === NO_NONPROD_REFUSAL);
  assert.throws(() => assertNoProductionScope(scope(["dev", "Acme-Prod"])), (e: unknown) => e instanceof PackRefusal && /says production/.test(e.message));
});

async function rawFixture(prefix: string, lines: string[]): Promise<Fixture> {
  const fx = await fixture(prefix, "    dev: { workspace: Acme-Dev, tier: nonprod }");
  await fs.writeFile(path.join(fx.repoRoot, ".coop", "project.yml"), [...lines, ""].join("\n"), "utf8");
  return fx;
}

test("desktop host: packs that fail open in A1 are refused before any session or daemon exists", async () => {
  const head = ["schema_version: 1", "client_id: acme", "repositories: []"];
  const dev = ["fabric:", "  environments:", "    dev: { workspace: Acme-Dev, tier: nonprod }"];
  const cases: [string, string[], RegExp][] = [
    ["no environments", [...head], /declares no nonprod environment/],
    ["empty environments", [...head, "fabric:", "  environments: {}"], /declares no nonprod environment/],
    // A mis-cased key inside guardrails is refused by the loader itself now (tests/pack-closed-keys.test.ts);
    // a mis-cased section name is dropped by the loader, so only this gate sees it.
    ["mis-cased guardrails section", [...head, ...dev, "Guardrails:", "  production_targets: [Acme-Live]"], /"Guardrails"|"production_targets"/],
    ["mis-cased fabric", [...head, ...dev, "Fabric:", "  environments:", "    live: { workspace: Acme-Live, tier: production }"], /"Fabric"/],
    ["servers key", [...head, ...dev, "servers: [sql-live.example.invalid]"], /"servers"/],
    ["prod-named nonprod", [...head, "fabric:", "  environments:", "    dev: { workspace: Acme-Prod, tier: nonprod }"], /says production/],
  ];
  for (const [what, lines, why] of cases) {
    const fx = await rawFixture("coop-desk-gate-", lines);
    try {
      const result = await openHost({ repoRoot: fx.repoRoot, fakeModel: true, clientBaseDir: fx.clientBaseDir, machineDir: fx.machineDir });
      if (result.kind === "open") await result.host.close(); // a wrong open still ends its daemon, so the failure is reported
      assert.ok(result.kind === "closed" && result.status.state === "refused", what);
      assert.match(result.status.message ?? "", why, what);
      await assert.rejects(fs.access(fx.clientBaseDir), `${what}: no session storage was created`);
    } finally {
      await cleanup(fx);
    }
  }
  // The strict loader is the daemon's own: a duplicate key or an alias is not a pack at all.
  for (const [what, lines] of [
    ["duplicate key", [...head, ...dev, "fabric:", "  environments: {}"]],
    ["alias", [...head, "fabric:", "  environments: &e", "    dev: { workspace: Acme-Dev, tier: nonprod }", "guardrails:", "  production_targets: *e"]],
  ] as const) {
    const fx = await rawFixture("coop-desk-yaml-", [...lines]);
    try {
      const result = await openHost({ repoRoot: fx.repoRoot, fakeModel: true, clientBaseDir: fx.clientBaseDir, machineDir: fx.machineDir });
      if (result.kind === "open") await result.host.close();
      assert.ok(result.kind === "closed" && result.status.state === "none", what);
      assert.match(result.status.message ?? "", /not valid YAML/, what);
    } finally {
      await cleanup(fx);
    }
  }
});

// ---------------------------------------------------------------- fix round 1: nested repository packs

const ROOT_WITH_REPO = (repoPath: string) => [
  "schema_version: 1",
  "client_id: acme",
  "repositories:",
  "  - name: warehouse",
  `    path: ${repoPath}`,
  "    role: tsql",
  "fabric:",
  "  environments:",
  "    dev: { workspace: Acme-Dev, tier: nonprod }",
];

async function nestedPack(dir: string, lines: string[] | undefined): Promise<void> {
  await fs.mkdir(path.join(dir, ".coop"), { recursive: true });
  if (lines) await fs.writeFile(path.join(dir, ".coop", "project.yml"), [...lines, ""].join("\n"), "utf8");
}

const NESTED_HEAD = ["schema_version: 1", "client_id: acme-warehouse", "repositories: []"];

test("desktop host: a declared repository's own pack is judged like the root's; one refusal refuses the session", async () => {
  const cases: [string, string[], RegExp][] = [
    ["production environment", [...NESTED_HEAD, "fabric:", "  environments:", "    live: { workspace: Acme-Live, tier: production }"], /declares production/],
    ["production target", [...NESTED_HEAD, "fabric:", "  environments:", "    dev: { workspace: Acme-Dev, tier: nonprod }", "guardrails:", "  production_targets: [Acme-Live]"], /declares production/],
    ["mis-cased key", [...NESTED_HEAD, "fabric:", "  environments:", "    dev: { workspace: Acme-Dev, tier: nonprod }", "Guardrails:", "  production_targets: [Acme-Live]"], /"Guardrails"/],
    ["no nonprod environment", [...NESTED_HEAD], /declares no nonprod environment/],
    ["invalid pack", ["schema_version: 2", "client_id: acme-warehouse"], /cannot be read: .*schema_version/],
    ["duplicate key", [...NESTED_HEAD, "fabric: {}", "fabric: {}"], /cannot be read: .*not valid YAML/],
  ];
  for (const [what, lines, why] of cases) {
    const fx = await rawFixture("coop-desk-nested-", ROOT_WITH_REPO("./sql-warehouse"));
    try {
      await nestedPack(path.join(fx.repoRoot, "sql-warehouse"), lines);
      const result = await openHost({ repoRoot: fx.repoRoot, fakeModel: true, clientBaseDir: fx.clientBaseDir, machineDir: fx.machineDir });
      if (result.kind === "open") await result.host.close();
      assert.ok(result.kind === "closed" && result.status.state === "refused", what);
      assert.match(result.status.message, /^Repository "warehouse" has its own pack/, what);
      assert.match(result.status.message, why, what);
      assert.ok(!result.status.message.includes(fx.tmp), "no path in the message");
      await assert.rejects(fs.access(fx.clientBaseDir), `${what}: no session storage was created`);
    } finally {
      await cleanup(fx);
    }
  }
});

test("desktop host: a repository without its own pack, or not there yet, adds nothing; a nonprod one passes", async () => {
  for (const [what, setup] of [
    ["folder without a pack", (dir: string) => nestedPack(dir, undefined)],
    ["no folder", async () => undefined],
    ["nonprod pack", (dir: string) => nestedPack(dir, [...NESTED_HEAD, "fabric:", "  environments:", "    test: { workspace: Acme-Test, tier: nonprod }"])],
  ] as const) {
    const fx = await rawFixture("coop-desk-nested-ok-", ROOT_WITH_REPO("./sql-warehouse"));
    let host: OpenHost | undefined;
    try {
      await setup(path.join(fx.repoRoot, "sql-warehouse"));
      const result = await openHost({ repoRoot: fx.repoRoot, fakeModel: true, clientBaseDir: fx.clientBaseDir, machineDir: fx.machineDir });
      host = result.kind === "open" ? result.host : undefined;
      assert.equal(result.kind, "open", `${what}: ${result.kind === "closed" ? JSON.stringify(result.status) : ""}`);
    } finally {
      await cleanup(fx, host);
    }
  }
});

test("desktop host: a repository path that is a link is judged at the directory it reaches", async () => {
  const fx = await rawFixture("coop-desk-nested-link-", ROOT_WITH_REPO("./linked"));
  try {
    const real = path.join(fx.repoRoot, "real-warehouse");
    await nestedPack(real, [...NESTED_HEAD, "fabric:", "  environments:", "    live: { workspace: Acme-Live, tier: production }"]);
    // A junction needs no privilege on Windows; elsewhere a directory link.
    await fs.symlink(real, path.join(fx.repoRoot, "linked"), process.platform === "win32" ? "junction" : "dir");
    const result = await openHost({ repoRoot: fx.repoRoot, fakeModel: true, clientBaseDir: fx.clientBaseDir, machineDir: fx.machineDir });
    if (result.kind === "open") await result.host.close();
    assert.ok(result.kind === "closed" && result.status.state === "refused");
    assert.match(result.status.message, /^Repository "warehouse" has its own pack, and it was refused\. This pack declares production/);
  } finally {
    await cleanup(fx);
  }
});

test("desktop production gate: the opened scope's repositories are judged again (a pack added after the host's check)", async () => {
  const fx = await rawFixture("coop-desk-nested-toctou-", ROOT_WITH_REPO("./sql-warehouse"));
  try {
    const realRoot = await fs.realpath(fx.repoRoot);
    const scope = resolveScope({ repoRoot: realRoot, project: await loadProjectConfig(realRoot), clientBaseDir: fx.clientBaseDir, machineDir: fx.machineDir });
    await assertOpenedScope(realRoot, scope);
    await nestedPack(path.join(fx.repoRoot, "sql-warehouse"), [...NESTED_HEAD, "fabric:", "  environments:", "    live: { workspace: Acme-Live, tier: production }"]);
    await assert.rejects(assertOpenedScope(realRoot, scope), (e: unknown) => e instanceof PackRefusal && /^Repository "warehouse" has its own pack/.test(e.message));
    const noNonprod = { ...scope, guardrails: { ...scope.guardrails, nonproductionTargets: [] } };
    await assert.rejects(assertOpenedScope(realRoot, noNonprod), (e: unknown) => e instanceof PackRefusal && e.message === NO_NONPROD_REFUSAL, "the scope itself is checked first");
  } finally {
    await cleanup(fx);
  }
});

// ---------------------------------------------------------------- fix round 1: minor #7

test("desktop host: a second Open while one is still running does not start another (no orphaned daemon)", async () => {
  let starts = 0;
  let finish!: (value: string) => void;
  const open = oneAtATime(
    () => {
      starts++;
      return new Promise<string>((resolve) => (finish = resolve));
    },
    () => "busy",
  );
  const first = open();
  assert.equal(await open(), "busy", "the second call returns at once");
  assert.equal(await open(), "busy");
  assert.equal(starts, 1, "only one open ran");
  finish("opened");
  assert.equal(await first, "opened");
  const again = open();
  assert.equal(starts, 2, "once it is done, the next call runs");
  finish("opened again");
  assert.equal(await again, "opened again");
  const failing = oneAtATime(async () => {
    starts++;
    throw new Error("dialog failed");
  }, () => "busy");
  await assert.rejects(failing(), /dialog failed/);
  await assert.rejects(failing(), /dialog failed/, "a failure does not leave it stuck as busy");
});

// ---------------------------------------------------------------- fix round 1: minor #6

test("desktop window: devtools only when asked (a development run), and the main frame and subframes may not navigate", () => {
  const plain = fakeElectron();
  createMainWindow({ BrowserWindow: plain.BrowserWindow as never }, "/p.cjs", false);
  assert.equal(plain.record.options!.webPreferences.devTools, false, "off unless the caller says this is a development run");
  const dev = fakeElectron();
  createMainWindow({ BrowserWindow: dev.BrowserWindow as never }, "/p.cjs", false, true);
  assert.equal(dev.record.options!.webPreferences.devTools, true);
  let prevented = false;
  plain.handlers.get("will-frame-navigate")!({ preventDefault: () => (prevented = true) }, "file:///elsewhere.html");
  assert.equal(prevented, true, "will-frame-navigate");
  assert.equal(plain.record.devicePermission!({ deviceType: "usb" }), false, "device permissions");
});

test("desktop window: every web contents the app creates gets the same denials", () => {
  const listeners = new Map<string, (event: unknown, contents: unknown) => void>();
  hardenEveryWebContents({ on: (event: string, fn: (event: unknown, contents: unknown) => void) => listeners.set(event, fn) } as never);
  const created = listeners.get("web-contents-created");
  assert.ok(created, "a web-contents-created hook");
  // A later web contents (a second window, a webview that slipped through, devtools): the fake records its handlers.
  const fake = fakeElectron();
  const contents = new fake.BrowserWindow({}).webContents;
  created({}, contents);
  for (const name of ["will-navigate", "will-frame-navigate", "will-redirect", "will-attach-webview"]) {
    let prevented = false;
    fake.handlers.get(name)!({ preventDefault: () => (prevented = true) }, "https://example.invalid/");
    assert.equal(prevented, true, name);
  }
  assert.deepEqual(fake.record.openHandler!({ url: "https://example.invalid/" }), { action: "deny" });
  let granted: boolean | undefined;
  fake.record.permissionRequest!({}, "media", (g) => (granted = g));
  assert.equal(granted, false);
  assert.equal(fake.record.permissionCheck!({}, "media", "file://", {}), false);
  assert.equal(fake.record.devicePermission!({}), false);
});

test("desktop window: no default menu: none on Windows and Linux; on macOS only the app and Edit menus", () => {
  assert.equal(appMenuTemplate("win32"), null);
  assert.equal(appMenuTemplate("linux"), null);
  const mac = appMenuTemplate("darwin")!;
  const items = mac.flatMap((m) => (Array.isArray(m.submenu) ? m.submenu : []));
  const roles = items.map((i) => i.role).filter(Boolean);
  for (const role of ["reload", "forceReload", "toggleDevTools", "viewMenu", "help", "windowMenu", "about"]) {
    assert.ok(!roles.includes(role as never), role);
  }
  assert.ok(items.every((i) => i.click === undefined && i.accelerator === undefined), "no item of our own that could open anything");
  for (const role of ["copy", "paste", "cut", "selectAll", "undo", "redo", "quit"]) assert.ok(roles.includes(role as never), role);
});

// ---------------------------------------------------------------- fix round 2: finding 1 (the repo's own packs)

const REPO_DIR = path.resolve(import.meta.dirname, "..");

/** Every file under the repository, not under node_modules, dist or .git. */
async function repoFiles(dir = REPO_DIR, out: string[] = []): Promise<string[]> {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".git") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await repoFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

/**
 * Every client pack the repository ships: each `.coop/project.yml` (the starter template), each full
 * pack written out in a Markdown YAML block (one with both `schema_version:` and `client_id:`, such as
 * the starter schema in docs/DESIGN.md), and the desktop smoke test's own fixture.
 */
async function shippedPacks(): Promise<{ name: string; text: string }[]> {
  const packs: { name: string; text: string }[] = [];
  for (const file of await repoFiles()) {
    const rel = path.relative(REPO_DIR, file).split(path.sep).join("/");
    if (rel.endsWith(".coop/project.yml")) packs.push({ name: rel, text: await fs.readFile(file, "utf8") });
    if (rel.endsWith(".md")) {
      const blocks = [...(await fs.readFile(file, "utf8")).matchAll(/```ya?ml\r?\n([\s\S]*?)```/g)].map((m) => m[1]!);
      blocks.forEach((text, i) => {
        if (/^schema_version:/m.test(text) && /^client_id:/m.test(text)) packs.push({ name: `${rel} (YAML block ${i + 1})`, text });
      });
    }
  }
  const smoke = await makeSmokeFixture();
  try {
    packs.push({ name: "the desktop smoke fixture", text: await fs.readFile(path.join(smoke.repoRoot, ".coop", "project.yml"), "utf8") });
  } finally {
    await smoke.cleanup();
  }
  return packs;
}

/** A pack document with every production environment and every production target removed. */
function nonprodOnly(document: unknown): Record<string, any> {
  const doc = structuredClone(document) as Record<string, any>;
  const envs = doc.fabric?.environments as Record<string, { tier: string }> | undefined;
  if (envs) for (const [name, env] of Object.entries(envs)) if (env.tier !== "nonprod") delete envs[name];
  if (doc.guardrails) delete doc.guardrails.production_targets;
  // The template's placeholder client id is for a person to fill in; the daemon checks its characters.
  if (typeof doc.client_id === "string" && !/^[a-z0-9][a-z0-9._-]*$/.test(doc.client_id)) doc.client_id = "acme-analytics";
  return doc;
}

/** Writes a pack document (as JSON, which is YAML) into a new client folder, and opens it. */
async function openDocument(prefix: string, document: unknown): Promise<{ fx: Fixture; result: Awaited<ReturnType<typeof openHost>> }> {
  const fx = await fixture(prefix, "    dev: { workspace: Acme-Dev, tier: nonprod }");
  await fs.writeFile(path.join(fx.repoRoot, ".coop", "project.yml"), JSON.stringify(document, null, 2), "utf8");
  return { fx, result: await openHost({ repoRoot: fx.repoRoot, fakeModel: true, clientBaseDir: fx.clientBaseDir, machineDir: fx.machineDir }) };
}

/** The document the daemon's own loader reads from a pack's text. */
async function documentOf(text: string): Promise<unknown> {
  const fx = await rawFixture("coop-desk-shipped-read-", [text]);
  try {
    return (await loadProjectPack(fx.repoRoot)).document;
  } finally {
    await cleanup(fx);
  }
}

test("desktop host: the starter template, with its production environment and production targets removed, opens", async () => {
  const template = await fs.readFile(path.join(REPO_DIR, "templates", "client-repo", ".coop", "project.yml"), "utf8");
  const doc = nonprodOnly(await documentOf(template));
  assert.deepEqual(Object.keys(doc.mcp).sort(), ["azure_devops", "fabric", "fabric_sqlendpoint", "microsoft_learn", "powerbi_authoring"], "the template's own mcp section is kept whole");
  const { fx, result } = await openDocument("coop-desk-template-", doc);
  let host: OpenHost | undefined;
  try {
    host = result.kind === "open" ? result.host : undefined;
    assert.equal(result.kind, "open", result.kind === "closed" ? JSON.stringify(result.status) : "");
    assert.deepEqual(host!.status.environments, [
      { name: "dev", tier: "nonprod" },
      { name: "test", tier: "nonprod" },
    ]);
  } finally {
    await cleanup(fx, host);
  }
});

test("desktop host: every pack the repository ships opens when nonprod only, and is refused when it declares production", async () => {
  const packs = await shippedPacks();
  const names = packs.map((p) => p.name);
  for (const expected of ["templates/client-repo/.coop/project.yml", "docs/DESIGN.md (YAML block 1)", "the desktop smoke fixture"]) {
    assert.ok(names.includes(expected), `${expected} is among the packs found: ${names.join(", ")}`);
  }
  for (const { name, text } of packs) {
    const original = await documentOf(text);
    const nonprod = nonprodOnly(original);
    const variants: [string, unknown, "open" | "refused"][] = [
      ["nonprod only", nonprod, "open"],
      ["plus a production environment", { ...nonprod, fabric: { ...nonprod.fabric, environments: { ...nonprod.fabric.environments, live: { workspace: "Acme-Live", tier: "production" } } } }, "refused"],
      ["plus a production target", { ...nonprod, guardrails: { ...nonprod.guardrails, production_targets: ["Acme-Live"] } }, "refused"],
    ];
    const declares = (original as any).fabric?.environments && Object.values((original as any).fabric.environments).some((e: any) => e.tier !== "nonprod");
    if (declares || ((original as any).guardrails?.production_targets ?? []).length > 0) variants.push(["as shipped", original, "refused"]);
    for (const [variant, document, expected] of variants) {
      const { fx, result } = await openDocument("coop-desk-shipped-", document);
      const host = result.kind === "open" ? result.host : undefined;
      try {
        const what = `${name}, ${variant}: ${result.kind === "closed" ? JSON.stringify(result.status) : "open"}`;
        if (expected === "open") assert.equal(result.kind, "open", what);
        else assert.ok(result.kind === "closed" && result.status.state === "refused" && result.status.message === PRODUCTION_REFUSAL, what);
      } finally {
        await cleanup(fx, host);
      }
    }
  }
});

test("desktop production gate: mcp.fabric and mcp.fabric_sqlendpoint pass only as MCP servers, and what they hold is still inspected", () => {
  const base = { schema_version: 1, client_id: "acme", repositories: [], fabric: { environments: { dev: { workspace: "Acme-Dev", tier: "nonprod" } } } };
  assert.equal(inspectPackDocument({ ...base, mcp: { fabric: { enabled: true }, fabric_sqlendpoint: { enabled: false } } }), undefined);
  const refused: [unknown, string][] = [
    [{ ...base, mcp: { fabric: { enabled: true, workspace: "Acme-Live" } } }, "workspace"],
    [{ ...base, mcp: { fabric_sqlendpoint: { environments: { live: { tier: "production" } } } } }, "environments"],
    [{ ...base, mcp: { fabric: { servers: ["sql-live.example.invalid"] } } }, "servers"],
    [{ ...base, mcp: { Fabric: { enabled: true } } }, "Fabric"],
    [{ ...base, mcp: { fabric_prod: { enabled: true } } }, "fabric_prod"],
    [{ ...base, mcp: { fabric_sql_endpoint: { enabled: true } } }, "fabric_sql_endpoint"],
    [{ ...base, mcp: { servers: { fabric: { enabled: true } } } }, "servers"],
    [{ ...base, tools: { fabric: { enabled: true } } }, "fabric"],
    [{ ...base, mcp: { azure_devops: { fabric: { enabled: true } } } }, "fabric"],
  ];
  for (const [document, key] of refused) {
    const why = inspectPackDocument(document);
    assert.ok(why?.includes(`"${key}"`), `refuses ${key}: ${why}`);
  }
});

// ---------------------------------------------------------------- fix round 2: finding 2 (invisible characters, digit boundaries)

const cp = (n: number) => String.fromCodePoint(n);
const INVISIBLE_RE = /[\p{Cf}\p{Cc}]/u;

test("desktop production gate: digits before a lowercase word, invisible characters, accents and wide forms cannot hide production", () => {
  const productionNames = [
    "1prod", "01prod", "v2prod", "env2production", "2Prod",
    `p${cp(0x200b)}rod`, `p${cp(0xad)}rod`, `pr${cp(0x2060)}od`, `P${cp(0x200d)}ROD`, `pro${cp(0xfeff)}d`, `p${cp(0x202e)}rod`, `pro${cp(0xfe0f)}d`, `p${cp(0x115f)}rod`,
    `${cp(0xff50)}${cp(0xff52)}${cp(0xff4f)}${cp(0xff44)}`, `pro${cp(0x301)}d`, `pr${cp(0xf6)}d`, `Acme-Pr${cp(0x200b)}od`,
    `acme-prod${cp(0x200b)}copy`, // dropped, the joiner hides the boundary ("prodcopy"); read as a separator, it does not
  ];
  for (const name of productionNames) assert.equal(namesProduction(name), true, JSON.stringify(name));
  for (const fine of ["dev", "uat2", "test1", "2nd", "v2", "products", "prodigy", "reproduce", "Acme-Dev2", `d${cp(0x200b)}ev`]) {
    assert.equal(namesProduction(fine), false, JSON.stringify(fine));
  }
});

test("desktop production gate: a zero-width environment name is refused, and its pill is red, never a green PROD", () => {
  for (const name of [`p${cp(0x200b)}rod`, "01prod", `P${cp(0x200c)}ROD`, `pr${cp(0x2060)}od`]) {
    const verdict = judgePack(pack({ dev: { workspace: "Acme-Dev", tier: "nonprod" }, [name]: { workspace: "Acme-Test", tier: "nonprod" } }));
    assert.ok(verdict.refusal, JSON.stringify(name));
    const pill = verdict.environments.find((e) => e.name.toLowerCase() === "prod" || e.name === "01prod");
    assert.ok(pill, `the pill shows it: ${JSON.stringify(verdict.environments)}`);
    assert.equal(pill.tier, "production", `${JSON.stringify(name)}: red, not green`);
    assert.ok(!INVISIBLE_RE.test(pill.name), "the pill name holds no invisible character");
  }
  const workspace = judgePack(pack({ dev: { workspace: `Acme-Pr${cp(0x200b)}od`, tier: "nonprod" } }));
  assert.match(workspace.refusal ?? "", /says production/);
  assert.equal(workspace.environments[0]!.tier, "production");
});

test("desktop production gate: an invisible or direction-changing character anywhere in a pack's keys or values refuses it, naming the key", () => {
  const base = { schema_version: 1, client_id: "acme", repositories: [], fabric: { environments: { dev: { workspace: "Acme-Dev", tier: "nonprod" } } } };
  const z = cp(0x200b);
  const refused: [unknown, RegExp][] = [
    [{ ...base, fabric: { environments: { [`d${z}ev`]: { workspace: "Acme-Dev", tier: "nonprod" } } } }, /its key "d<U\+200B>ev" \(under fabric\.environments\) holds an invisible/],
    [{ ...base, fabric: { environments: { dev: { workspace: `Acme-D${z}ev`, tier: "nonprod" } } } }, /the value of its key "workspace" \(under fabric\.environments\.dev\) holds an invisible/],
    [{ ...base, [`ser${cp(0x2060)}vers`]: ["x"] }, /its key "ser<U\+2060>vers" \(at the top level\) holds an invisible/],
    [{ ...base, mcp: { [`fab${cp(0x202e)}ric`]: { enabled: true } } }, /its key "fab<U\+202E>ric" \(under mcp\)/],
    [{ ...base, guardrails: { committable_doc_paths: ["docs/", `x${cp(0xfeff)}.md`] } }, /item 2 of its list "committable_doc_paths" holds an invisible/],
    [{ ...base, client_id: `ac${cp(0xad)}me` }, /the value of its key "client_id" \(at the top level\)/],
    [{ ...base, tools: { data_doc: { output_dir: `docs${cp(0x1b)}[2K` } } }, /the value of its key "output_dir" \(under tools\.data_doc\)/],
  ];
  for (const [document, why] of refused) {
    const refusal = inspectPackDocument(document);
    assert.match(refusal ?? "", why);
    assert.ok(!refusal!.includes("\n") && !INVISIBLE_RE.test(refusal!), `one line, every invisible character written out: ${refusal}`);
  }
  assert.equal(inspectPackDocument({ ...base, tools: { data_doc: { output_dir: "docs\tdata\r\nmore" } } }), undefined, "tab, CR and LF are allowed in values");
  assert.equal(inspectPackDocument({ ...base, client_id: "café-données" }), undefined, "accented letters are fine");
});

test("desktop host: a pack naming an environment p<ZWSP>rod or 01prod is refused, and the refused pill is red", async () => {
  for (const name of [`p${cp(0x200b)}rod`, "01prod"]) {
    const { fx, result } = await openDocument("coop-desk-zw-", { schema_version: 1, client_id: "acme", repositories: [], fabric: { environments: { [name]: { workspace: "Acme-Test", tier: "nonprod" } } } });
    try {
      if (result.kind === "open") await result.host.close();
      assert.ok(result.kind === "closed" && result.status.state === "refused", JSON.stringify(name));
      assert.deepEqual(result.status.environments, [{ name: name === "01prod" ? "01prod" : "prod", tier: "production" }]);
      assert.match(result.status.message, name === "01prod" ? /says production/ : /<U\+200B>/);
      await assert.rejects(fs.access(fx.clientBaseDir), "no session storage was created");
    } finally {
      await cleanup(fx);
    }
  }
});

// ---------------------------------------------------------------- fix round 2: finding 3 (a deep pack in bounded memory)

test("desktop production gate: a deeply nested 256 KiB pack is judged within a fixed memory budget and in bounded time", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "coop-desk-deep-"));
  try {
    const child = spawn(
      process.execPath,
      ["--max-old-space-size=256", "--experimental-strip-types", "--no-warnings", path.join(import.meta.dirname, "fixtures", "deep-pack-child.ts"), tmp],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    const code = await new Promise<number | null>((resolve) => child.on("exit", (c) => resolve(c)));
    assert.equal(code, 0, `the gate stayed within a 256 MB heap: ${err.split("\n").filter(Boolean).slice(-3).join(" | ")}`);
    const result = JSON.parse(out) as { bytes: number; yaml: string; js: string; shallow?: string; ms: number };
    assert.ok(result.bytes > 200_000, "the pack is near the loader's 256 KiB cap");
    assert.match(result.yaml, new RegExp(`nests deeper than ${MAX_PACK_DEPTH} levels|not valid YAML`), "the file is refused, by the gate or by the parser");
    assert.match(result.js, new RegExp(`^This pack was not opened: it nests deeper than ${MAX_PACK_DEPTH} levels \\(under x\\.\\[0\\]`));
    assert.ok(!result.js.includes("\n") && result.js.length < 400, "one short line, however deep");
    assert.equal(result.shallow, undefined, "inside the cap, 120,000 numbers pass");
    assert.ok(result.ms < 60_000, `bounded time: ${result.ms} ms`);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("desktop production gate: depth up to the cap passes; one more level is refused, naming where", () => {
  const at = (depth: number) => {
    let value: unknown = { enabled: true };
    for (let i = 1; i < depth; i++) value = { level: value }; // the innermost mapping sits `depth` levels down
    return { schema_version: 1, client_id: "acme", deep: value };
  };
  assert.equal(inspectPackDocument(at(MAX_PACK_DEPTH)), undefined);
  assert.match(inspectPackDocument(at(MAX_PACK_DEPTH + 1)) ?? "", /^This pack was not opened: it nests deeper than 32 levels \(under deep\.level\.level\.level\.…\.level\.level\.level\), which no pack needs\.$/);
  assert.equal(inspectPackDocument({ ...at(2), fabric: { environments: { dev: { workspace: "Acme-Dev", tier: "nonprod" } } } }), undefined);
  assert.match(inspectPackDocument({ fabric: { environments: { dev: { workspace: "Acme-Dev", tier: "nonprod", Tier: "production" } } } }) ?? "", /"Tier" \(under fabric\.environments\.dev\)/, "places are still named after the rewrite");
});

// ---------------------------------------------------------------- fix round 2: finding 5 (edge cases)

test("desktop host: a declared repository in a folder named like ..warehouse is inside the client folder", async () => {
  for (const [what, lines, expected] of [
    ["nonprod pack", [...NESTED_HEAD, "fabric:", "  environments:", "    test: { workspace: Acme-Test, tier: nonprod }"], "open"],
    ["production pack", [...NESTED_HEAD, "fabric:", "  environments:", "    live: { workspace: Acme-Live, tier: production }"], "refused"],
  ] as const) {
    const fx = await rawFixture("coop-desk-dotdot-", ROOT_WITH_REPO("./..warehouse"));
    let host: OpenHost | undefined;
    try {
      await nestedPack(path.join(fx.repoRoot, "..warehouse"), [...lines]);
      const result = await openHost({ repoRoot: fx.repoRoot, fakeModel: true, clientBaseDir: fx.clientBaseDir, machineDir: fx.machineDir });
      host = result.kind === "open" ? result.host : undefined;
      if (expected === "open") assert.equal(result.kind, "open", `${what}: ${result.kind === "closed" ? JSON.stringify(result.status) : ""}`);
      else assert.ok(result.kind === "closed" && /^Repository "warehouse" has its own pack, and it was refused\./.test(result.status.message ?? ""), `${what}: judged as inside, not refused as outside`);
    } finally {
      await cleanup(fx, host);
    }
  }
});

test("desktop production gate: the root pack's raw document is read again when the daemon opens the session", async () => {
  const fx = await rawFixture("coop-desk-root-toctou-", ["schema_version: 1", "client_id: acme", "repositories: []", "fabric:", "  environments:", "    dev: { workspace: Acme-Dev, tier: nonprod }"]);
  try {
    const realRoot = await fs.realpath(fx.repoRoot);
    const scope = resolveScope({ repoRoot: realRoot, project: await loadProjectConfig(realRoot), clientBaseDir: fx.clientBaseDir, machineDir: fx.machineDir });
    await assertOpenedScope(realRoot, scope);
    const pack = path.join(fx.repoRoot, ".coop", "project.yml");
    const original = await fs.readFile(pack, "utf8");
    // A key the daemon's loader drops: the scope it opened looks the same, so only the raw read sees it.
    await fs.writeFile(pack, `${original}Guardrails:\n  production_targets: [Acme-Live]\n`, "utf8");
    assert.deepEqual(resolveScope({ repoRoot: realRoot, project: await loadProjectConfig(realRoot), clientBaseDir: fx.clientBaseDir, machineDir: fx.machineDir }).guardrails, scope.guardrails, "the daemon's view is unchanged");
    await assert.rejects(assertOpenedScope(realRoot, scope), (e: unknown) => e instanceof PackRefusal && /"Guardrails"|"production_targets"/.test(e.message));
    // Renamed to look like production: refused, and the refusal carries the pills of that read (red).
    await fs.writeFile(pack, original.replace("dev: { workspace: Acme-Dev", "prod1: { workspace: Acme-Dev"), "utf8");
    await assert.rejects(assertOpenedScope(realRoot, scope), (e: unknown) => e instanceof PackRefusal && /says production/.test(e.message) && JSON.stringify(e.environments) === JSON.stringify([{ name: "prod1", tier: "production" }]));
    await fs.writeFile(pack, "schema_version: 2\n", "utf8");
    await assert.rejects(assertOpenedScope(realRoot, scope), (e: unknown) => e instanceof PackRefusal && /changed while the session opened, and it cannot be read now: .*schema_version/.test(e.message));
  } finally {
    await cleanup(fx);
  }
});

test("desktop IPC sender check: a window that is gone or closing refuses the call, never throws", () => {
  const page = "file:///app/static/index.html";
  const ours = (url: string | undefined) => url === page;
  // A fake window that, like Electron's, throws on webContents once destroyed.
  const fakeWindow = (state: { destroyed?: boolean; contents?: "live" | "destroyed" | null } = {}) => {
    const mainFrame = { url: page };
    const contents = { isDestroyed: () => state.contents === "destroyed", mainFrame };
    const win: PageWindow = {
      isDestroyed: () => state.destroyed === true,
      get webContents() {
        if (state.destroyed) throw new TypeError("Object has been destroyed");
        return state.contents === null ? null : (contents as PageWindow["webContents"]);
      },
    };
    return { win, contents, mainFrame };
  };

  const live = fakeWindow();
  assert.equal(fromOurPage(live.win, { sender: live.contents, senderFrame: live.mainFrame }, ours), true, "our page, main frame");
  assert.equal(fromOurPage(live.win, { sender: live.contents, senderFrame: { url: page } }, ours), false, "a subframe");
  assert.equal(fromOurPage(live.win, { sender: {}, senderFrame: live.mainFrame }, ours), false, "another web contents");
  assert.equal(fromOurPage(live.win, { sender: live.contents, senderFrame: null }, ours), false, "no frame");
  assert.equal(fromOurPage(undefined, { sender: live.contents, senderFrame: live.mainFrame }, ours), false, "no window yet");

  const gone = fakeWindow({ destroyed: true });
  assert.equal(fromOurPage(gone.win, { sender: gone.contents, senderFrame: gone.mainFrame }, ours), false, "destroyed window");
  const noContents = fakeWindow({ contents: null });
  assert.equal(fromOurPage(noContents.win, { sender: null, senderFrame: null }, ours), false, "null webContents");
  const closing = fakeWindow({ contents: "destroyed" });
  assert.equal(fromOurPage(closing.win, { sender: closing.contents, senderFrame: closing.mainFrame }, ours), false, "destroyed webContents");
});

test("desktop IPC sender check: a null sender frame and a null main frame refuse on their own, even with a predicate that accepts anything", () => {
  const anything = () => true;
  // A fake event and window in teardown: Electron gives null for both frames, so they compare equal.
  const contents = { isDestroyed: () => false, mainFrame: null as unknown };
  const win: PageWindow = { isDestroyed: () => false, webContents: contents };
  assert.equal(fromOurPage(win, { sender: contents, senderFrame: null }, anything), false, "both frames null");
  assert.equal(fromOurPage(win, { sender: contents, senderFrame: undefined }, anything), false, "sender frame undefined, main frame null");
  const asked: (string | undefined)[] = [];
  fromOurPage(win, { sender: contents, senderFrame: null }, (url) => (asked.push(url), true));
  assert.deepEqual(asked, [], "the predicate is not consulted for a missing frame");
  // The same window with a live main frame still passes its own page.
  const frame = { url: "file:///app/static/index.html" };
  const live = { isDestroyed: () => false, mainFrame: frame as unknown };
  assert.equal(fromOurPage({ isDestroyed: () => false, webContents: live }, { sender: live, senderFrame: frame }, anything), true);
});
