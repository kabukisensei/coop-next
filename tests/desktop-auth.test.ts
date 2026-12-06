import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { createModels, type Credential, type OAuthAuth, type OAuthCredential, type ProviderAuthInteraction } from "@earendil-works/pi-ai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import {
  CredentialStoreError,
  NO_SECURE_STORAGE,
  SafeStorageCredentialStore,
  storageAvailability,
  UNREADABLE_SIGN_IN,
  type SafeStorageLike,
} from "../apps/desktop/src/main/credential-store.ts";
import { claimSingleInstance } from "../apps/desktop/src/main/single-instance.ts";
import { ALLOW_FAKES_ENV, fakeFlagsRefusal, parseArgs } from "../apps/desktop/src/main/flags.ts";
import {
  accountLabel,
  AUTH_HOSTS,
  AUTH_MESSAGES,
  AUTH_PROVIDER_ID,
  AuthController,
  CALLBACK_HOST,
  codexLogin,
  fakeLogin,
  loopbackPortFree,
  probeListen,
  MAX_AUTH_URL,
  validateAuthUrl,
  type LoginRunner,
} from "../apps/desktop/src/main/auth.ts";
import { authIpcHandlers } from "../apps/desktop/src/main/auth-ipc.ts";
import { IpcRefusal } from "../apps/desktop/src/main/ipc.ts";
import type { AuthState, AuthUpdate } from "../apps/desktop/src/shared/bridge.ts";

/** Polls `check` until it returns a value, or fails after `ms`. */
async function waitFor<T>(label: string, check: () => T | undefined | false, ms = 10_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/**
 * A stand-in for Electron's safeStorage that really encrypts (AES-256-GCM under a per-fake key), so a
 * file written by one key cannot be read by another and no plaintext reaches the disk.
 */
function fakeSafeStorage(opts: { available?: boolean; backend?: string; key?: Buffer } = {}): SafeStorageLike & { calls: number } {
  const key = opts.key ?? crypto.randomBytes(32);
  const fake = {
    calls: 0,
    isEncryptionAvailable: () => opts.available ?? true,
    getSelectedStorageBackend: () => opts.backend ?? "gnome_libsecret",
    encryptString(plain: string): Buffer {
      fake.calls++;
      const iv = crypto.randomBytes(12);
      const c = crypto.createCipheriv("aes-256-gcm", key, iv);
      const body = Buffer.concat([c.update(plain, "utf8"), c.final()]);
      return Buffer.concat([Buffer.from("FK1"), iv, c.getAuthTag(), body]);
    },
    decryptString(data: Buffer): string {
      if (data.subarray(0, 3).toString() !== "FK1") throw new Error("Error while decrypting the ciphertext provided to safeStorage.decryptString.");
      const d = crypto.createDecipheriv("aes-256-gcm", key, data.subarray(3, 15));
      d.setAuthTag(data.subarray(15, 31));
      return Buffer.concat([d.update(data.subarray(31)), d.final()]).toString("utf8");
    },
  };
  return fake;
}

async function tempDir(prefix: string): Promise<{ dir: string; file: string; cleanup(): Promise<void> }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  return { dir, file: path.join(dir, "userData", "sign-in.bin"), cleanup: () => fs.rm(dir, { recursive: true, force: true }) };
}

const secret = (tag: string) => `${tag}-${crypto.randomBytes(18).toString("hex")}`;

function oauth(access = secret("acc"), refresh = secret("ref")): OAuthCredential {
  return { type: "oauth", access, refresh, expires: Date.now() + 3_600_000, accountId: "acct-0000" };
}

// ---------------------------------------------------------------- credential store

test("desktop credential store: a credential round-trips encrypted through one file; a new process reads it", async () => {
  const t = await tempDir("coop-cred-rt-");
  try {
    const safe = fakeSafeStorage();
    const store = new SafeStorageCredentialStore({ file: t.file, safeStorage: safe, platform: "win32" });
    assert.equal(await store.read(AUTH_PROVIDER_ID), undefined);
    assert.deepEqual(await store.inspect(AUTH_PROVIDER_ID), { kind: "none" });
    const cred = oauth();
    assert.deepEqual(await store.modify(AUTH_PROVIDER_ID, async (current) => (assert.equal(current, undefined), cred)), cred);
    assert.deepEqual(await store.read(AUTH_PROVIDER_ID), cred);
    assert.deepEqual(await store.list(), [{ providerId: AUTH_PROVIDER_ID, type: "oauth" }]);

    const bytes = await fs.readFile(t.file);
    for (const plain of [cred.access, cred.refresh, "oauth", AUTH_PROVIDER_ID]) {
      assert.ok(!bytes.includes(Buffer.from(plain)), `the file holds no plaintext (${plain.slice(0, 8)}…)`);
    }
    if (process.platform !== "win32") assert.equal((await fs.stat(t.file)).mode & 0o777, 0o600, "owner-only file mode");
    assert.deepEqual(await fs.readdir(path.dirname(t.file)), ["sign-in.bin"], "one file, no temp files left");

    // Another store on the same file (the next launch) reads the same credential.
    assert.deepEqual(await new SafeStorageCredentialStore({ file: t.file, safeStorage: safe, platform: "win32" }).read(AUTH_PROVIDER_ID), cred);
    // `fn` returning undefined leaves the entry as it was.
    assert.deepEqual(await store.modify(AUTH_PROVIDER_ID, async () => undefined), cred);

    await store.delete(AUTH_PROVIDER_ID);
    await assert.rejects(fs.access(t.file), "sign out removes the file when nothing else is in it");
    assert.equal(await store.read(AUTH_PROVIDER_ID), undefined);
  } finally {
    await t.cleanup();
  }
});

test("desktop credential store: a write that fails part-way leaves the old file whole and no temp file", async () => {
  const t = await tempDir("coop-cred-atomic-");
  try {
    const safe = fakeSafeStorage();
    const first = oauth();
    await new SafeStorageCredentialStore({ file: t.file, safeStorage: safe }).modify(AUTH_PROVIDER_ID, async () => first);
    const before = await fs.readFile(t.file);

    let renames = 0;
    const failing = new SafeStorageCredentialStore({
      file: t.file,
      safeStorage: safe,
      rename: async () => {
        renames++;
        throw Object.assign(new Error("disk gone"), { code: "EIO" });
      },
    });
    await assert.rejects(
      failing.modify(AUTH_PROVIDER_ID, async () => oauth()),
      (e: unknown) => e instanceof CredentialStoreError && !e.message.includes(t.dir),
    );
    assert.equal(renames, 1);
    assert.deepEqual(await fs.readFile(t.file), before, "the old file is untouched");
    assert.deepEqual(await fs.readdir(path.dirname(t.file)), ["sign-in.bin"], "the temp file was removed");
    assert.deepEqual(await failing.read(AUTH_PROVIDER_ID), first);

    // Windows: a target held for a moment (EPERM) is retried, then the write lands.
    let busy = 2;
    const retried = new SafeStorageCredentialStore({
      file: t.file,
      safeStorage: safe,
      rename: async (from, to) => {
        if (busy-- > 0) throw Object.assign(new Error("held"), { code: "EPERM" });
        await fs.rename(from, to);
      },
    });
    const second = oauth();
    await retried.modify(AUTH_PROVIDER_ID, async () => second);
    assert.deepEqual(await retried.read(AUTH_PROVIDER_ID), second);
  } finally {
    await t.cleanup();
  }
});

test("desktop credential store: an unreadable file means signed out, is never overwritten, and goes only on Sign out", async () => {
  const t = await tempDir("coop-cred-corrupt-");
  try {
    const cases: Array<[string, Buffer]> = [
      ["garbage", Buffer.from("not encrypted at all")],
      ["another key", fakeSafeStorage().encryptString(JSON.stringify({ v: 1, credentials: { [AUTH_PROVIDER_ID]: oauth() } }))],
      ["bad shape", fakeSafeStorage({ key: Buffer.alloc(32, 7) }).encryptString(JSON.stringify({ v: 2 }))],
      ["empty", Buffer.alloc(0)],
    ];
    for (const [label, bytes] of cases) {
      await fs.mkdir(path.dirname(t.file), { recursive: true });
      await fs.writeFile(t.file, bytes);
      const store = new SafeStorageCredentialStore({ file: t.file, safeStorage: fakeSafeStorage({ key: Buffer.alloc(32, 7) }) });
      assert.deepEqual(await store.inspect(AUTH_PROVIDER_ID), { kind: "unreadable" }, label);
      assert.equal(await store.read(AUTH_PROVIDER_ID), undefined, label);
      assert.deepEqual(await store.list(), [], label);
      await assert.rejects(store.modify(AUTH_PROVIDER_ID, async () => oauth()), (e: unknown) => e instanceof CredentialStoreError && e.message === UNREADABLE_SIGN_IN, label);
      assert.deepEqual(await fs.readFile(t.file), bytes, `${label}: the file is unchanged`);

      // The controller reports it in one line, and Sign in does not overwrite it.
      const controller = new AuthController({ store, login: fakeLogin({ delayMs: 0 }), openExternal: async () => undefined });
      assert.deepEqual(await controller.init(), { state: "signedOut", message: UNREADABLE_SIGN_IN, unreadable: true }, label);
      controller.signIn();
      await controller.running;
      assert.deepEqual(await fs.readFile(t.file), bytes, `${label}: Sign in left it alone`);

      // Sign out is the one thing that removes it.
      assert.deepEqual(await controller.signOut(), { state: "signedOut" });
      await assert.rejects(fs.access(t.file), `${label}: removed by Sign out`);
    }
  } finally {
    await t.cleanup();
  }
});

test("desktop credential store: nothing is stored without OS encryption, or on Linux's basic_text fallback", async () => {
  assert.deepEqual(storageAvailability(fakeSafeStorage(), "linux"), { ok: true });
  assert.deepEqual(storageAvailability(fakeSafeStorage({ available: false }), "win32"), { ok: false, reason: NO_SECURE_STORAGE });
  const basic = storageAvailability(fakeSafeStorage({ backend: "basic_text" }), "linux");
  assert.ok(!basic.ok && basic.reason.startsWith(NO_SECURE_STORAGE) && /keyring/.test(basic.reason));
  // The Linux backend name means nothing elsewhere.
  assert.deepEqual(storageAvailability(fakeSafeStorage({ backend: "basic_text" }), "darwin"), { ok: true });

  const t = await tempDir("coop-cred-unavail-");
  try {
    for (const [safe, platform] of [
      [fakeSafeStorage({ available: false }), "win32"],
      [fakeSafeStorage({ backend: "basic_text" }), "linux"],
    ] as const) {
      const store = new SafeStorageCredentialStore({ file: t.file, safeStorage: safe, platform });
      await assert.rejects(store.modify(AUTH_PROVIDER_ID, async () => oauth()), (e: unknown) => e instanceof CredentialStoreError && e.message.startsWith(NO_SECURE_STORAGE));
      await assert.rejects(fs.access(t.file), "no file was written");
      assert.equal(safe.calls, 0, "nothing was even encrypted");
      const controller = new AuthController({ store, login: fakeLogin({ delayMs: 0 }), openExternal: async () => undefined });
      const state = await controller.init();
      assert.equal(state.state, "unavailable");
      assert.ok(state.state === "unavailable" && state.reason.startsWith(NO_SECURE_STORAGE));
      assert.equal(controller.signIn().state, "unavailable", "Sign in does nothing");
    }
  } finally {
    await t.cleanup();
  }
});

test("desktop credential store: concurrent writes are serialized; none is lost", async () => {
  const t = await tempDir("coop-cred-conc-");
  try {
    const store = new SafeStorageCredentialStore({ file: t.file, safeStorage: fakeSafeStorage() });
    await store.modify(AUTH_PROVIDER_ID, async () => ({ ...oauth(), expires: 0 }));
    const bump = (id: string) =>
      store.modify(id, async (current) => {
        const c = current as OAuthCredential | undefined;
        await new Promise((r) => setTimeout(r, Math.random() * 4));
        return { ...(c ?? oauth()), expires: (c?.expires ?? 0) + 1 };
      });
    await Promise.all([...Array.from({ length: 20 }, () => bump(AUTH_PROVIDER_ID)), ...Array.from({ length: 5 }, () => bump("other"))]);
    assert.equal(((await store.read(AUTH_PROVIDER_ID)) as OAuthCredential).expires, 20);
    assert.equal(((await store.read("other")) as OAuthCredential).expires, 5);
    // A failing fn does not break the chain for the next writer.
    await assert.rejects(store.modify(AUTH_PROVIDER_ID, async () => Promise.reject(new Error("refresh failed"))), /refresh failed/);
    await bump(AUTH_PROVIDER_ID);
    assert.equal(((await store.read(AUTH_PROVIDER_ID)) as OAuthCredential).expires, 21);
    // Sign out of one provider keeps the other.
    await store.delete(AUTH_PROVIDER_ID);
    assert.equal(await store.read(AUTH_PROVIDER_ID), undefined);
    assert.equal(((await store.read("other")) as OAuthCredential).expires, 5);
  } finally {
    await t.cleanup();
  }
});

test("desktop credential store: pi-ai's token refresh writes the rotated token back through the same file", async () => {
  const t = await tempDir("coop-cred-refresh-");
  try {
    const safe = fakeSafeStorage();
    const store = new SafeStorageCredentialStore({ file: t.file, safeStorage: safe });
    const expired = { ...oauth(), expires: Date.now() - 1000 };
    await store.modify(AUTH_PROVIDER_ID, async () => expired);
    const rotated = oauth();
    let refreshes = 0;
    const fakeOAuth: OAuthAuth = {
      name: "fake",
      login: async () => rotated,
      refresh: async (c) => {
        refreshes++;
        assert.equal(c.refresh, expired.refresh, "refresh sees the stored credential");
        return { ...rotated, type: "oauth" };
      },
      toAuth: async (c) => ({ apiKey: c.access }),
    };
    // The real openai-codex provider (no network in getAuth), with its OAuth exchange replaced.
    const real = openaiCodexProvider();
    const provider = Object.assign(Object.create(Object.getPrototypeOf(real)), real, { auth: { oauth: fakeOAuth } });
    const models = createModels({ credentials: store });
    models.setProvider(provider);
    const auth = await models.getAuth(AUTH_PROVIDER_ID);
    assert.equal(auth?.auth.apiKey, rotated.access);
    assert.equal(refreshes, 1);
    // On disk, through a fresh store: the rotated token, not the old one.
    const again = new SafeStorageCredentialStore({ file: t.file, safeStorage: safe });
    assert.equal(((await again.read(AUTH_PROVIDER_ID)) as OAuthCredential).access, rotated.access);
    assert.equal(((await again.read(AUTH_PROVIDER_ID)) as OAuthCredential).refresh, rotated.refresh);
  } finally {
    await t.cleanup();
  }
});

// ---------------------------------------------------------------- single instance

test("desktop single instance: a second launch quits and focuses the first; its command line is ignored", () => {
  const fakeApp = (locked: boolean) => {
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const record = { quit: 0, focus: 0 };
    return {
      record,
      listeners,
      app: {
        requestSingleInstanceLock: () => locked,
        on: (event: string, fn: (...args: unknown[]) => void) => listeners.set(event, fn),
        quit: () => record.quit++,
      },
    };
  };
  const second = fakeApp(false);
  assert.equal(claimSingleInstance(second.app as never, () => second.record.focus++), false);
  assert.equal(second.record.quit, 1, "the second process quits");
  assert.equal(second.listeners.size, 0);

  const first = fakeApp(true);
  assert.equal(claimSingleInstance(first.app as never, () => first.record.focus++), true);
  assert.equal(first.record.quit, 0);
  const onSecond = first.listeners.get("second-instance");
  assert.ok(onSecond);
  onSecond({}, ["coop-next.exe", "--fake-auth", "--fake-model", "--client", "C:\\evil"], "C:\\elsewhere", {});
  assert.equal(first.record.focus, 1, "the first window is focused, and that is all");
});

// ---------------------------------------------------------------- flags

test("desktop flags: --fake-auth needs --fake-model; a packaged build refuses fakes unless COOP_APP_ALLOW_FAKES=1", () => {
  const dev = { isPackaged: false, env: {} };
  const packaged = { isPackaged: true, env: {} };
  const allowed = { isPackaged: true, env: { [ALLOW_FAKES_ENV]: "1" } };
  assert.equal(fakeFlagsRefusal(parseArgs(["--fake-model"]), dev), undefined);
  assert.equal(fakeFlagsRefusal(parseArgs(["--fake-model", "--fake-auth"]), dev), undefined);
  assert.match(fakeFlagsRefusal(parseArgs(["--fake-auth"]), dev) ?? "", /only together with --fake-model/);
  assert.match(fakeFlagsRefusal(parseArgs(["--fake-auth"]), allowed) ?? "", /only together with --fake-model/);
  for (const argv of [["--fake-model"], ["--fake-model", "--fake-auth"], ["--smoke"]]) {
    assert.match(fakeFlagsRefusal(parseArgs(argv), packaged) ?? "", /refuses them/, argv.join(" "));
    assert.match(fakeFlagsRefusal(parseArgs(argv), { isPackaged: true, env: { [ALLOW_FAKES_ENV]: "true" } }) ?? "", /refuses them/, "only exactly 1");
    assert.equal(fakeFlagsRefusal(parseArgs(argv), allowed), undefined, argv.join(" "));
  }
  assert.equal(fakeFlagsRefusal(parseArgs(["--client", "C:\\work\\acme"]), packaged), undefined, "a packaged build runs for real");
  // Only exact flags count; a value that looks like a flag is a value.
  assert.deepEqual(parseArgs(["--client", "--fake-auth"]), { fakeModel: false, fakeAuth: false, smoke: false, client: "--fake-auth" });
  assert.equal(parseArgs(["--fake-auth=1"]).fakeAuth, false);
});

// ---------------------------------------------------------------- openExternal allowlist

test("desktop sign-in URL: only https pages on the provider's own host are opened", () => {
  assert.deepEqual(AUTH_HOSTS, ["auth.openai.com"]);
  const ok = [
    "https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_x&state=abc&code_challenge=x",
    "https://auth.openai.com/codex/device",
  ];
  for (const url of ok) assert.deepEqual(validateAuthUrl(url), { ok: true, url }, url);
  const bad: Array<[unknown, RegExp]> = [
    ["http://auth.openai.com/oauth/authorize", /not https/],
    ["javascript:alert(1)//https://auth.openai.com/", /not https/],
    ["file:///C:/Windows/System32/calc.exe", /not https/],
    ["file://auth.openai.com/etc/passwd", /not https/],
    ["data:text/html,<script>alert(1)</script>", /not https/],
    ["vbscript:msgbox", /not https/],
    ["ms-settings:privacy", /not https/],
    ["https://user:pw@auth.openai.com/oauth/authorize", /user name or password/],
    ["https://auth.openai.com@evil.example/oauth/authorize", /user name or password/],
    ["https://auth.openai.com.evil.example/", /host/],
    ["https://evil.example/?next=https://auth.openai.com/", /host/],
    ["https://evil.example/https://auth.openai.com/", /host/],
    ["https://evil.example#https://auth.openai.com/", /host/],
    ["https://openai.com/", /host/],
    ["https://xauth.openai.com/", /host/],
    ["https://auth.openai.co/", /host/],
    ["https://аuth.openai.com/", /host/], // Cyrillic а
    ["https://auth.оpenai.com/", /host/], // Cyrillic о
    ["https://auth.openai.com．evil.example/", /host/], // fullwidth full stop
    ["https://xn--uth-5cd.openai.com/", /host/],
    ["https://auth.openai.com:8443/", /default port/],
    ["https://AUTH.openai.com/", /unusual spelling/],
    ["https:auth.openai.com/oauth", /unusual spelling/],
    ["https:/auth.openai.com/oauth", /unusual spelling/],
    ["https://auth.openai.com", /unusual spelling/],
    ["https://auth.openai.com./", /host/],
    ["https://auth.openai.com\\@evil.example/", /backslashes/],
    [" https://auth.openai.com/", /spaces/],
    ["https://auth.openai.com/\n", /control/],
    ["https://auth.openai.com/\u0000", /control/],
    [`https://auth.openai.com/${"a".repeat(MAX_AUTH_URL)}`, /too long/],
    ["", /not a URL/],
    [42, /not text/],
    [undefined, /not text/],
    [{ toString: () => "https://auth.openai.com/" }, /not text/],
  ];
  for (const [url, why] of bad) {
    const verdict = validateAuthUrl(url);
    assert.ok(!verdict.ok, `refused: ${String(url).slice(0, 80)}`);
    assert.match(verdict.reason, why, String(url).slice(0, 80));
    assert.ok(!verdict.reason.includes("evil") && !verdict.reason.includes("openai.com"), "the reason never repeats the URL");
  }
});

// ---------------------------------------------------------------- the sign-in state machine

function memoryStore() {
  const t = tempDir("coop-auth-sm-");
  return t.then((dir) => ({
    dir,
    store: new SafeStorageCredentialStore({ file: dir.file, safeStorage: fakeSafeStorage() }),
  }));
}

/** A controllable login: opens `url`, shows a code, then waits for `release()` (or the abort). */
function heldLogin(url = "https://auth.openai.com/oauth/authorize?state=s1") {
  let release!: (c: OAuthCredential) => void;
  let fail!: (e: Error) => void;
  const calls: AbortSignal[] = [];
  const credential = oauth();
  const login: LoginRunner = async (signal, events) => {
    calls.push(signal);
    await events.openUrl(url);
    events.showCode("ABCD-1234");
    return new Promise<OAuthCredential>((resolve, reject) => {
      release = resolve;
      fail = reject;
      if (signal.aborted) reject(new Error("aborted"));
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
  };
  return { login, calls, credential, release: () => release(credential), fail: (e: Error) => fail(e) };
}

test("desktop sign-in: signed out -> signing in (code shown) -> signed in, stored; Sign out deletes it", async () => {
  const { dir, store } = await memoryStore();
  try {
    const opened: string[] = [];
    const states: AuthState[] = [];
    const held = heldLogin();
    const label = { ...oauth(), access: `${Buffer.from("{}").toString("base64url")}.${Buffer.from(JSON.stringify({ "https://api.openai.com/profile": { email: "person@acme.invalid" } })).toString("base64url")}.sig` };
    held.credential.access = label.access;
    const controller = new AuthController({ store, login: held.login, openExternal: async (u) => void opened.push(u), onChange: (s) => states.push(s) });
    assert.deepEqual(await controller.init(), { state: "signedOut" });
    assert.deepEqual(controller.signIn(), { state: "signingIn" });
    await waitFor("the code", () => controller.state.state === "signingIn" && controller.state.userCode);
    assert.deepEqual(controller.state, { state: "signingIn", userCode: "ABCD-1234" });
    assert.deepEqual(opened, ["https://auth.openai.com/oauth/authorize?state=s1"]);
    held.release();
    await controller.running;
    assert.deepEqual(controller.state, { state: "signedIn", accountLabel: "person@acme.invalid" });
    assert.deepEqual(await store.read(AUTH_PROVIDER_ID), held.credential);
    assert.deepEqual(states.map((s) => s.state), ["signedOut", "signingIn", "signingIn", "signedIn"]);

    // The next launch starts signed in.
    assert.deepEqual(await new AuthController({ store, login: held.login, openExternal: async () => undefined }).init(), { state: "signedIn", accountLabel: "person@acme.invalid" });

    assert.deepEqual(await controller.signOut(), { state: "signedOut" });
    assert.equal(await store.read(AUTH_PROVIDER_ID), undefined);
    await assert.rejects(fs.access(dir.file));
  } finally {
    await dir.cleanup();
  }
});

test("desktop sign-in: a second Sign in while one runs starts nothing; Cancel aborts it and stores nothing", async () => {
  const { dir, store } = await memoryStore();
  try {
    const held = heldLogin();
    const controller = new AuthController({ store, login: held.login, openExternal: async () => undefined });
    await controller.init();
    controller.signIn();
    await waitFor("the login", () => held.calls.length === 1);
    assert.equal(controller.signIn().state, "signingIn");
    assert.equal(controller.signIn().state, "signingIn");
    assert.equal(held.calls.length, 1, "one flow only");
    assert.deepEqual(controller.cancel(), { state: "signedOut", message: AUTH_MESSAGES.cancelled });
    assert.equal(held.calls[0]!.aborted, true, "the flow was aborted");
    await controller.running;
    assert.deepEqual(controller.state, { state: "signedOut", message: AUTH_MESSAGES.cancelled });
    assert.equal(await store.read(AUTH_PROVIDER_ID), undefined);
    // Cancel with nothing running is a no-op.
    assert.deepEqual(controller.cancel(), { state: "signedOut", message: AUTH_MESSAGES.cancelled });
    // A new Sign in after Cancel works.
    const again = heldLogin();
    const c2 = new AuthController({ store, login: again.login, openExternal: async () => undefined });
    await c2.init();
    c2.signIn();
    await waitFor("the second login's code", () => c2.state.state === "signingIn" && c2.state.userCode);
    again.release();
    await c2.running;
    assert.equal(c2.state.state, "signedIn");
  } finally {
    await dir.cleanup();
  }
});

test("desktop sign-in: a flow that outlives its limit times out, signed out, nothing stored", async () => {
  const { dir, store } = await memoryStore();
  try {
    const held = heldLogin();
    const controller = new AuthController({ store, login: held.login, openExternal: async () => undefined, timeoutMs: 60 });
    await controller.init();
    controller.signIn();
    await controller.running;
    assert.deepEqual(controller.state, { state: "signedOut", message: AUTH_MESSAGES.timedOut });
    assert.equal(held.calls[0]!.aborted, true);
    assert.equal(await store.read(AUTH_PROVIDER_ID), undefined);
  } finally {
    await dir.cleanup();
  }
});

test("desktop sign-in: a refused URL is never opened; a failed browser or library error shows a fixed line", async () => {
  const { dir, store } = await memoryStore();
  try {
    for (const url of ["javascript:alert(1)", "https://auth.openai.com.evil.example/x?code=abc&state=def", "file:///C:/x.exe"]) {
      const opened: string[] = [];
      const held = heldLogin(url);
      const controller = new AuthController({ store, login: held.login, openExternal: async (u) => void opened.push(u) });
      await controller.init();
      controller.signIn();
      await controller.running;
      assert.deepEqual(opened, [], `${url} not opened`);
      assert.equal(controller.state.state, "signedOut");
      const message = controller.state.state === "signedOut" ? (controller.state.message ?? "") : "";
      assert.match(message, /^The sign-in page address was refused/);
      assert.ok(!/code=|state=|evil|javascript|file:/.test(message), message);
    }

    const browserFails = new AuthController({ store, login: heldLogin().login, openExternal: async () => Promise.reject(new Error("no handler for https://auth.openai.com/?code=1")) });
    await browserFails.init();
    browserFails.signIn();
    await browserFails.running;
    assert.deepEqual(browserFails.state, { state: "signedOut", message: AUTH_MESSAGES.browser });

    // The library's own error can quote a redirect URL or a token response: none of it is shown.
    const leaky: LoginRunner = async () => {
      throw new Error("OpenAI Codex token exchange failed (400): http://localhost:1455/auth/callback?code=SECRETCODE&state=SECRETSTATE access_token=tok");
    };
    const failed = new AuthController({ store, login: leaky, openExternal: async () => undefined });
    await failed.init();
    failed.signIn();
    await failed.running;
    assert.deepEqual(failed.state, { state: "signedOut", message: AUTH_MESSAGES.failed });
    // A login that returns something other than an OAuth credential stores nothing.
    const odd = new AuthController({ store, login: async () => ({ type: "api_key", key: "k" }) as unknown as OAuthCredential, openExternal: async () => undefined });
    await odd.init();
    odd.signIn();
    await odd.running;
    assert.deepEqual(odd.state, { state: "signedOut", message: AUTH_MESSAGES.failed });
    assert.equal(await store.read(AUTH_PROVIDER_ID), undefined);
  } finally {
    await dir.cleanup();
  }
});

test("desktop sign-in: only a plain email from the token's profile claim becomes the account label", () => {
  const token = (payload: unknown) => `h.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.s`;
  assert.equal(accountLabel({ ...oauth(), access: token({ "https://api.openai.com/profile": { email: "a.person@acme.invalid" } }) }), "a.person@acme.invalid");
  assert.equal(accountLabel({ ...oauth(), access: token({ "https://api.openai.com/profile": { email: "<b>x</b>@a b" } }) }), undefined);
  assert.equal(accountLabel({ ...oauth(), access: token({ email: "top@acme.invalid" }) }), undefined);
  assert.equal(accountLabel({ ...oauth(), access: "opaque-token" }), undefined);
});

// ---------------------------------------------------------------- IPC, and no token anywhere

test("desktop sign-in IPC: the four channels take no arguments; replies are the state and its revision only", async () => {
  const { dir, store } = await memoryStore();
  try {
    const controller = new AuthController({ store, login: fakeLogin({ delayMs: 0 }), openExternal: async () => undefined });
    await controller.init();
    const handlers = new Map(authIpcHandlers(controller));
    assert.deepEqual([...handlers.keys()].sort(), ["auth:cancel", "auth:signIn", "auth:signOut", "auth:state"]);
    for (const [channel, fn] of handlers) {
      for (const extra of [["--fake-auth"], [{ url: "https://evil.example/" }], [undefined]]) {
        assert.throws(() => fn(...extra), (e: unknown) => e instanceof IpcRefusal, `${channel} with ${JSON.stringify(extra)}`);
      }
    }
    assert.equal(controller.state.state, "signedOut", "refused calls changed nothing");
    assert.deepEqual(await handlers.get("auth:state")!(), { revision: 1, auth: { state: "signedOut" } });
  } finally {
    await dir.cleanup();
  }
});

test("desktop sign-in: no token, code or state value appears in any IPC reply, state, log line or error of a full fake sign-in", async () => {
  const { dir, store } = await memoryStore();
  const logged: string[] = [];
  const originals = { log: console.log, error: console.error, warn: console.warn, info: console.info, debug: console.debug };
  const capture = (...args: unknown[]) => void logged.push(args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : typeof a === "string" ? a : JSON.stringify(a))).join(" "));
  Object.assign(console, { log: capture, error: capture, warn: capture, info: capture, debug: capture });
  const writes: string[] = [];
  const stdoutWrite = process.stdout.write.bind(process.stdout);
  const stderrWrite = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => (writes.push(String(chunk)), stdoutWrite(chunk, ...(rest as []))));
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => (writes.push(String(chunk)), stderrWrite(chunk, ...(rest as []))));
  try {
    const opened: string[] = [];
    const replies: unknown[] = [];
    const pushed: AuthState[] = [];
    let release!: () => void;
    const login = fakeLogin({ release: () => new Promise<void>((r) => (release = r)) });
    let issued: OAuthCredential | undefined;
    const recording: LoginRunner = async (signal, events) => (issued = await login(signal, events));
    const controller = new AuthController({ store, login: recording, openExternal: async (u) => void opened.push(u), onChange: (s) => pushed.push(structuredClone(s)) });
    await controller.init();
    const handlers = new Map(authIpcHandlers(controller));
    const call = async (channel: string) => {
      const reply = await handlers.get(channel)!();
      replies.push(structuredClone(reply));
      return reply;
    };
    await call("auth:state");
    await call("auth:signIn");
    await waitFor("the fake code", () => controller.state.state === "signingIn" && controller.state.userCode);
    await call("auth:state");
    await call("auth:signIn"); // a double press
    release();
    await controller.running;
    await call("auth:state");
    // A failing flow too: its errors must not carry anything either.
    await call("auth:signOut");
    const failing = new AuthController({
      store,
      login: async () => {
        throw new Error(`token exchange failed: ${issued?.access} ${issued?.refresh} http://localhost:1455/auth/callback?code=c0de&state=5tate`);
      },
      openExternal: async () => undefined,
      onChange: (s) => pushed.push(structuredClone(s)),
    });
    await failing.init();
    failing.signIn();
    await failing.running;
    replies.push(structuredClone(failing.update));

    assert.ok(issued, "the fake flow issued a credential");
    assert.equal(opened.length, 1);
    const stateParam = new URL(opened[0]!).searchParams.get("state")!;
    const secrets = [issued!.access, issued!.refresh, ...issued!.access.split("."), stateParam, "c0de", "5tate"];
    const seen = JSON.stringify({ replies, pushed, logged, writes });
    for (const s of secrets) assert.ok(!seen.includes(s), `a secret leaked: ${s.slice(0, 6)}…`);
    assert.ok(!/code=|state=|https?:\/\//.test(JSON.stringify({ replies, pushed })), "no URL in any state");
    assert.ok(replies.some((r) => (r as AuthUpdate).auth.state === "signedIn"), "the run did sign in");
  } finally {
    Object.assign(console, originals);
    process.stdout.write = stdoutWrite as typeof process.stdout.write;
    process.stderr.write = stderrWrite as typeof process.stderr.write;
    await dir.cleanup();
  }
});

// ---------------------------------------------------------------- pi-ai's flow, driven by the host

test("desktop sign-in: pi-ai's codex login is driven with the browser flow when port 1455 is free, else device code", async () => {
  for (const free of [true, false]) {
    const seen: { select?: string; manualAborted?: boolean; opened: string[]; codes: string[] } = { opened: [], codes: [] };
    const fakeCodex: OAuthAuth = {
      name: "fake codex",
      async login(interaction: ProviderAuthInteraction) {
        const options = [
          { id: "browser", label: "Browser login (default)" },
          { id: "device_code", label: "Device code login (headless)" },
        ];
        seen.select = await interaction.prompt({ type: "select", message: "method", options });
        if (seen.select === "device_code") {
          interaction.notify({ type: "device_code", userCode: "WXYZ-9876", verificationUri: "https://auth.openai.com/codex/device" });
        } else {
          interaction.notify({ type: "auth_url", url: "https://auth.openai.com/oauth/authorize?state=x" });
          // The library races its callback against a "paste the redirect URL" prompt: the host never answers it.
          const manualAbort = new AbortController();
          const manual = interaction.prompt({ type: "manual_code", message: "paste", signal: manualAbort.signal }).then(
            () => "answered",
            () => "rejected",
          );
          const winner = await Promise.race([manual, new Promise((r) => setTimeout(() => r("callback"), 30))]);
          assert.equal(winner, "callback");
          manualAbort.abort();
          seen.manualAborted = (await manual) === "rejected";
        }
        return oauth();
      },
      refresh: async (c) => c,
      toAuth: async (c) => ({ apiKey: c.access }),
    };
    const run = codexLogin({ loadOAuth: () => fakeCodex, portFree: async () => free });
    const credential = await run(new AbortController().signal, { openUrl: async (u) => void seen.opened.push(u), showCode: (c) => void seen.codes.push(c) });
    assert.equal(credential.type, "oauth");
    if (free) {
      assert.equal(seen.select, "browser");
      assert.deepEqual(seen.opened, ["https://auth.openai.com/oauth/authorize?state=x"]);
      assert.equal(seen.manualAborted, true, "the paste prompt ends when the callback wins");
    } else {
      assert.equal(seen.select, "device_code");
      assert.deepEqual(seen.codes, ["WXYZ-9876"]);
      assert.deepEqual(seen.opened, ["https://auth.openai.com/codex/device"]);
    }
  }
  // The real port probe: a port held by someone else is reported busy.
  const holder = net.createServer();
  await new Promise<void>((r) => holder.listen(0, "127.0.0.1", () => r()));
  const port = (holder.address() as net.AddressInfo).port;
  assert.equal(await loopbackPortFree(port), false);
  await new Promise((r) => holder.close(r));
  assert.equal(await loopbackPortFree(port), true);
});

test("desktop sign-in: the real openai-codex provider's OAuth is what the host drives (no network: the flow is never started)", () => {
  const oauthAuth = openaiCodexProvider().auth.oauth;
  assert.ok(oauthAuth && typeof oauthAuth.login === "function" && typeof oauthAuth.refresh === "function");
  // Provider id and the store key agree with the runtime's configured provider.
  assert.equal(openaiCodexProvider().id, AUTH_PROVIDER_ID);
});

// Silence "unused" for a type-only import that documents the store's value type.
export type { Credential };

test("desktop sign-in: port 1455 is busy when either loopback holds it (::1 too); a machine without IPv6 loopback is not", async (t) => {
  // The real probe: a listener on [::1] alone makes the port busy, though 127.0.0.1 still binds.
  const holder = net.createServer();
  const held = await new Promise<number | string>((resolve) => {
    holder.once("error", (e: NodeJS.ErrnoException) => resolve(e.code ?? "ERROR"));
    holder.listen(0, "::1", () => resolve((holder.address() as net.AddressInfo).port));
  });
  if (typeof held === "number") {
    try {
      assert.equal(await probeListen(held, "127.0.0.1"), null, "IPv4 alone would call it free");
      assert.equal(await loopbackPortFree(held), false, "busy on ::1 means device code");
    } finally {
      await new Promise((r) => holder.close(r));
    }
    assert.equal(await loopbackPortFree(held), true);
  } else {
    t.diagnostic(`no IPv6 loopback here (${held}): the real [::1] holder case is not run`);
    assert.ok(held === "EADDRNOTAVAIL" || held === "EAFNOSUPPORT", held);
  }

  // Every answer of the two probes, played through an injected probe.
  const answers = (v4: string | null, v6: string | null) => async (_port: number, host: string) => (host === "::1" ? v6 : v4);
  assert.equal(await loopbackPortFree(1455, answers(null, null)), true);
  assert.equal(await loopbackPortFree(1455, answers("EADDRINUSE", null)), false, "taken on 127.0.0.1");
  assert.equal(await loopbackPortFree(1455, answers(null, "EADDRINUSE")), false, "taken on ::1");
  assert.equal(await loopbackPortFree(1455, answers(null, "EADDRNOTAVAIL")), true, "no ::1 on this machine");
  assert.equal(await loopbackPortFree(1455, answers(null, "EAFNOSUPPORT")), true, "no IPv6 at all");
  assert.equal(await loopbackPortFree(1455, answers(null, "EACCES")), false, "any other refusal on ::1 is busy");
  assert.equal(await loopbackPortFree(1455, answers("EADDRNOTAVAIL", null)), false, "pi-ai needs 127.0.0.1");
  const probed: string[] = [];
  await loopbackPortFree(1455, async (port, host) => (probed.push(`${host}:${port}`), null));
  assert.deepEqual(probed, ["127.0.0.1:1455", "::1:1455"]);
});

test("desktop sign-in: pi-ai's callback host is pinned to 127.0.0.1 for the login, whatever PI_OAUTH_CALLBACK_HOST was", async () => {
  const before = process.env.PI_OAUTH_CALLBACK_HOST;
  try {
    for (const inherited of ["0.0.0.0", "::", "192.0.2.10", undefined]) {
      if (inherited === undefined) delete process.env.PI_OAUTH_CALLBACK_HOST;
      else process.env.PI_OAUTH_CALLBACK_HOST = inherited;
      let seen: string | undefined = "not read";
      const fakeCodex: OAuthAuth = {
        name: "fake codex",
        async login(interaction: ProviderAuthInteraction) {
          // Where pi-ai's getProviderEnvValue reads it, when its callback server starts.
          seen = process.env.PI_OAUTH_CALLBACK_HOST;
          await interaction.prompt({ type: "select", message: "method", options: [{ id: "browser", label: "Browser" }] });
          return oauth();
        },
        refresh: async (c) => c,
        toAuth: async (c) => ({ apiKey: c.access }),
      };
      await codexLogin({ loadOAuth: () => fakeCodex, portFree: async () => true })(new AbortController().signal, { openUrl: async () => undefined, showCode: () => undefined });
      assert.equal(seen, CALLBACK_HOST, String(inherited));
      assert.equal(CALLBACK_HOST, "127.0.0.1");
    }
  } finally {
    if (before === undefined) delete process.env.PI_OAUTH_CALLBACK_HOST;
    else process.env.PI_OAUTH_CALLBACK_HOST = before;
  }
});
