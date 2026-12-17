import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { StreamFrame } from "../packages/daemon/src/index.ts";
import { SIGN_IN_MESSAGE } from "../packages/runtime/src/index.ts";
import type { AuthState, HostStatus } from "../apps/desktop/src/shared/bridge.ts";
import { h, mount, type VNode } from "../apps/desktop/src/renderer/dom.ts";
import { commandForKey, type KeyContext, type KeyInput } from "../apps/desktop/src/renderer/keys.ts";
import { keyAuth } from "../apps/desktop/src/renderer/keys.ts";
import { initialViewState, isSignInEnd, reduce, type ViewState } from "../apps/desktop/src/renderer/state.ts";
import { authWord, renderAuth, renderGate, renderStream } from "../apps/desktop/src/renderer/view.ts";
import { MAX_RECENT, normalizeClientPath, RecentClients } from "../apps/desktop/src/main/recent.ts";
import { clientPathProblem } from "../apps/desktop/src/main/recent.ts";
import { openHost, type OpenHost } from "../apps/desktop/src/main/host.ts";
import { validateDaemonRequest } from "../apps/desktop/src/main/ipc.ts";
import { memoryCredentialStore } from "../apps/desktop/src/main/credential-store.ts";
import { AUTH_PROVIDER_ID } from "../apps/desktop/src/main/auth.ts";
import { SafeStorageCredentialStore, UNREADABLE_SIGN_IN, type SafeStorageLike } from "../apps/desktop/src/main/credential-store.ts";
import { AuthController, fakeLogin } from "../apps/desktop/src/main/auth.ts";
import { AuthMirror } from "../apps/desktop/src/renderer/auth-sync.ts";
import type { AuthUpdate } from "../apps/desktop/src/shared/bridge.ts";
import { connectAuth } from "../apps/desktop/src/renderer/auth-sync.ts";
import { HostStatusCopy } from "../apps/desktop/src/renderer/host-status.ts";
import { renderMain } from "../apps/desktop/src/renderer/view.ts";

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

/** The text a VNode tree shows, as the DOM would (text nodes joined). */
function textOf(nodes: (VNode | string | null | undefined | false)[]): string {
  return nodes.map((n) => (!n ? "" : typeof n === "string" ? n : textOf(n.children as never))).join("");
}
const actions = (nodes: VNode[]): string[] => {
  const out: string[] = [];
  const walk = (n: VNode | string | null | undefined | false) => {
    if (!n || typeof n === "string") return;
    if (n.attrs["data-action"]) out.push(n.attrs["data-action"]);
    n.children.forEach((c) => walk(c as never));
  };
  nodes.forEach(walk);
  return out;
};

// ---------------------------------------------------------------- recent clients

test("desktop recent clients: Windows spellings of one folder are one entry", () => {
  const win = (p: string) => normalizeClientPath(p, "win32");
  for (const p of ["C:\\Work\\Acme", "c:\\work\\acme", "c:/Work/Acme/", "C:\\Work\\Acme\\", "C:\\Work\\.\\Acme", "C:\\Work\\X\\..\\Acme"]) {
    assert.equal(win(p)?.toLowerCase(), "c:\\work\\acme", p);
    assert.ok(win(p)!.startsWith("C:"), "the drive letter is upper case");
  }
  assert.equal(win("C:\\"), "C:\\", "a drive root keeps its separator");
  assert.equal(win("work\\acme"), undefined, "relative paths are not remembered");
  assert.equal(win("C:work"), undefined, "a drive-relative path is not absolute");
  assert.equal(normalizeClientPath("/home/a/acme/", "linux"), "/home/a/acme");
  assert.equal(normalizeClientPath("/home/a/../a/acme", "linux"), "/home/a/acme");
  assert.equal(normalizeClientPath("C:\\Work\\Acme", "linux"), undefined, "a Windows path means nothing on Linux");
  assert.equal(normalizeClientPath("/x\u0000y", "linux"), undefined);
});

test("desktop recent clients: newest first, at most five, paths only, and they survive a restart", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "coop-recent-"));
  try {
    const file = path.join(tmp, "userData", "recent-clients.json");
    const recent = new RecentClients(file, "win32");
    await recent.load();
    assert.deepEqual(recent.list(), []);
    for (const p of ["C:\\c\\one", "C:\\c\\two", "C:\\c\\three", "C:\\c\\four", "C:\\c\\five", "C:\\c\\six", "c:/C/two/"]) await recent.add(p);
    assert.equal(recent.list().length, MAX_RECENT);
    assert.deepEqual(recent.list(), ["C:\\C\\two", "C:\\c\\six", "C:\\c\\five", "C:\\c\\four", "C:\\c\\three"], "re-opening moves a folder to the top, once");
    assert.deepEqual(
      recent.labels().map((l) => l.label),
      ["two", "six", "five", "four", "three"],
      "buttons show folder names only",
    );
    assert.equal(recent.get(0), "C:\\C\\two");
    assert.equal(recent.get(5), undefined);
    assert.equal(recent.get(-1), undefined);
    assert.equal(recent.get(1.5), undefined);

    // On disk: version and paths, nothing else.
    const onDisk = JSON.parse(await fs.readFile(file, "utf8"));
    assert.deepEqual(Object.keys(onDisk).sort(), ["paths", "v"]);
    const again = new RecentClients(file, "win32");
    await again.load();
    assert.deepEqual(again.list(), recent.list());

    // A hand-edited file: duplicates, relative paths, junk and more than five are cleaned on load.
    await fs.writeFile(file, JSON.stringify({ v: 1, paths: ["C:\\a", "c:/A/", "rel\\x", 42, "C:\\b", "C:\\c", "C:\\d", "C:\\e", "C:\\f"] }));
    await again.load();
    assert.deepEqual(again.list(), ["C:\\a", "C:\\b", "C:\\c", "C:\\d", "C:\\e"]);
    await fs.writeFile(file, "{not json");
    await again.load();
    assert.deepEqual(again.list(), [], "an unreadable file is an empty list");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("desktop recent clients: two folders with one name are told apart by their parent", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "coop-recent-twin-"));
  try {
    const recent = new RecentClients(path.join(tmp, "r.json"), "linux");
    await recent.add("/work/acme/repo");
    await recent.add("/work/globex/repo");
    await recent.add("/work/solo");
    assert.deepEqual(
      recent.labels().map((l) => l.label),
      ["solo", "globex/repo", "acme/repo"],
    );
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("desktop recent clients: only a folder that opened is remembered, never a refused one, and nothing from its pack", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "coop-recent-host-"));
  let host: OpenHost | undefined;
  try {
    const repoRoot = path.join(tmp, "acme-repo");
    await fs.mkdir(path.join(repoRoot, ".coop"), { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, ".coop", "project.yml"),
      "schema_version: 1\nclient_id: acme-secret-client\nrepositories: []\nfabric:\n  environments:\n    dev: { workspace: Acme-Dev-Workspace, tier: nonprod }\n",
    );
    const result = await openHost({ repoRoot, fakeModel: true, clientBaseDir: path.join(tmp, "clients"), machineDir: path.join(tmp, "machine") });
    assert.equal(result.kind, "open");
    host = result.kind === "open" ? result.host : undefined;
    const file = path.join(tmp, "recent.json");
    const recent = new RecentClients(file);
    await recent.add(repoRoot);
    const text = await fs.readFile(file, "utf8");
    assert.ok(!text.includes("acme-secret-client") && !text.includes("Acme-Dev-Workspace") && !text.includes("tier"), text);
  } finally {
    await host?.close();
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// ---------------------------------------------------------------- the first-run card

test("desktop first run: the card offers Open a client folder (Ctrl+O) and the recent folders as numbered buttons", () => {
  const none: HostStatus = { state: "none", recent: [{ label: "acme-repo" }, { label: "globex-repo" }] };
  const card = renderGate(none);
  assert.deepEqual(actions(card), ["open-client", "open-recent", "open-recent"]);
  const shown = textOf(card);
  assert.match(shown, /Open a client folder/);
  assert.match(shown, /\^O/);
  assert.match(shown, /acme-repo 1/);
  assert.match(shown, /globex-repo 2/);
  // Mountable through the allowlisted DOM writer.
  const doc = { createElement: (tag: string) => ({ tag, setAttribute() {}, appendChild() {} }) as never, createTextNode: (t: string) => ({ t }) as never };
  for (const n of card) mount(doc, n);
  // A refusal keeps its reason and still offers the recent folders.
  const refused = renderGate({ state: "refused", clientId: "acme", environments: [], message: "This pack declares no nonprod environment, so no session was opened.", reason: "no-nonprod", recent: [{ label: "acme-repo" }] });
  assert.match(textOf(refused), /NOT OPENED · no nonprod environment/);
  assert.match(textOf(refused), /declares no nonprod environment/);
  assert.deepEqual(actions(refused), ["open-client", "open-recent"]);
  // No recent folders: just the button.
  assert.deepEqual(actions(renderGate({ state: "none" })), ["open-client"]);
});

const key = (k: string, mods: Partial<KeyInput> = {}): KeyInput => ({ key: k, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, isComposing: false, ...mods });
const ctx = (extra: Partial<KeyContext> = {}): KeyContext => ({ focus: { zone: "page" }, card: null, busy: false, canOpenClient: false, ...extra });

test("desktop keys: Ctrl+O opens a client and 1-5 a recent one, only while none is open", () => {
  assert.deepEqual(commandForKey(key("o", { ctrlKey: true }), ctx({ canOpenClient: true })), { type: "open-client" });
  assert.deepEqual(commandForKey(key("O", { metaKey: true }), ctx({ canOpenClient: true })), { type: "open-client" }, "Cmd+O on macOS");
  assert.deepEqual(commandForKey(key("o", { ctrlKey: true }), ctx({ canOpenClient: true, focus: { zone: "composer" } })), { type: "open-client" });
  assert.equal(commandForKey(key("o", { ctrlKey: true }), ctx()), null, "a session is open");
  assert.equal(commandForKey(key("o", { ctrlKey: true, altKey: true }), ctx({ canOpenClient: true })), null);
  assert.equal(commandForKey(key("o", { ctrlKey: true, shiftKey: true }), ctx({ canOpenClient: true })), null);
  assert.deepEqual(commandForKey(key("1"), ctx({ canOpenClient: true, recent: 2 })), { type: "open-recent", index: 0 });
  assert.deepEqual(commandForKey(key("2"), ctx({ canOpenClient: true, recent: 2 })), { type: "open-recent", index: 1 });
  assert.equal(commandForKey(key("3"), ctx({ canOpenClient: true, recent: 2 })), null, "no third folder");
  assert.equal(commandForKey(key("1"), ctx({ recent: 2 })), null, "a session is open");
  assert.equal(commandForKey(key("1"), ctx({ canOpenClient: true, recent: 2, focus: { zone: "composer" } })), null, "typing is never taken");
});

test("desktop keys: Ctrl+S signs in only while signed out; Esc cancels a sign-in after cards and a busy turn", () => {
  assert.deepEqual(commandForKey(key("s", { ctrlKey: true }), ctx({ auth: "signedOut" })), { type: "sign-in" });
  assert.deepEqual(commandForKey(key("s", { ctrlKey: true }), ctx({ auth: "signedOut", focus: { zone: "composer" } })), { type: "sign-in" });
  for (const auth of ["signingIn", "signedIn", "unavailable"] as const) assert.equal(commandForKey(key("s", { ctrlKey: true }), ctx({ auth })), null, auth);
  assert.equal(commandForKey(key("s"), ctx({ auth: "signedOut" })), null, "plain s is just a letter");
  assert.deepEqual(commandForKey(key("Escape"), ctx({ auth: "signingIn" })), { type: "cancel-sign-in" });
  assert.deepEqual(commandForKey(key("Escape"), ctx({ auth: "signingIn", busy: true })), { type: "stop" }, "a busy turn stops first");
  assert.deepEqual(commandForKey(key("Escape"), ctx({ auth: "signingIn", focus: { zone: "composer" } })), { type: "leave-composer" });
  assert.equal(commandForKey(key("Escape"), ctx({ auth: "signedIn" })), null);
});

// ---------------------------------------------------------------- sign-in in the window

function ended(reason: string, message?: string, signIn = false): ViewState {
  let state = reduce(initialViewState(), {
    type: "frame",
    frame: { type: "snapshot", snapshot: { sessionId: "s_1", clientId: "acme", seq: 0, workflow: {} as never, messages: [], busy: true, pendingApprovals: [], pendingQuestions: [] } } as StreamFrame,
  });
  state = reduce(state, { type: "frame", frame: { type: "delta", seq: 1, op: { kind: "turn_ended", reason, ...(message ? { message } : {}), ...(signIn ? { signIn: true } : {}) } } as StreamFrame });
  return state;
}

test("desktop sign-in in the window: the daemon's sign-in line becomes a Sign in action in the chat", () => {
  assert.equal(isSignInEnd({ reason: "model_error", message: SIGN_IN_MESSAGE, signIn: true }), true);
  assert.equal(isSignInEnd({ reason: "model_error", message: SIGN_IN_MESSAGE }), false, "the words alone are not the signal");
  assert.equal(isSignInEnd({ reason: "model_error", message: "Please sign in again at https://example.test" }), false);
  assert.equal(isSignInEnd({ reason: "run_failed", message: SIGN_IN_MESSAGE, signIn: true }), false);
  assert.equal(isSignInEnd({ reason: "model_error", signIn: true }), false);

  const state = ended("model_error", SIGN_IN_MESSAGE, true);
  const signedOut = renderStream(state, { state: "signedOut" });
  assert.deepEqual(actions(signedOut), ["sign-in"]);
  assert.match(textOf(signedOut), /\^S/);
  assert.deepEqual(actions(renderStream(state, { state: "signingIn" })), [], "no second Sign in while one runs");
  assert.match(textOf(renderStream(state, { state: "signedIn" })), /send your message again/);
  // Another model error carries no Sign in, even when its line says "sign in".
  assert.deepEqual(actions(renderStream(ended("model_error", "The provider is overloaded."), { state: "signedOut" })), []);
  assert.deepEqual(actions(renderStream(ended("model_error", "Sign in to continue."), { state: "signedOut" })), []);
});

test("desktop sign-in in the window: each state's top-bar view, and nothing in it but the state's own fields", () => {
  const cases: Array<[AuthState, string[], RegExp]> = [
    [{ state: "signedOut" }, ["sign-in"], /Sign in \^S/],
    [{ state: "signedOut", message: "Sign-in was cancelled." }, ["sign-in"], /cancelled/],
    [{ state: "signedOut", message: "The stored sign-in cannot be read", unreadable: true }, ["sign-out"], /cannot be read/],
    [{ state: "signingIn" }, ["cancel-sign-in"], /finish in your browser/],
    [{ state: "signingIn", userCode: "ABCD-1234" }, ["cancel-sign-in"], /code ABCD-1234/],
    [{ state: "signedIn", accountLabel: "person@acme.invalid" }, ["sign-out"], /signed in/],
    [{ state: "unavailable", reason: "No secure storage on this machine" }, [], /no secure storage on this machine/],
  ];
  for (const [auth, acts, shown] of cases) {
    const view = renderAuth(auth);
    assert.deepEqual(actions(view), acts, JSON.stringify(auth));
    assert.match(textOf(view), shown);
  }
  assert.equal(authWord({ state: "signedIn" }), "signed in");
  assert.equal(authWord({ state: "signedOut" }), "signed out");
  // The DOM writer accepts every state's view (no tag or attribute outside its allowlist).
  const doc = { createElement: (tag: string) => ({ tag, setAttribute() {}, appendChild() {} }) as never, createTextNode: (t: string) => ({ t }) as never };
  for (const [auth] of cases) for (const n of renderAuth(auth)) mount(doc, n);
  assert.ok(h("b", {}, "x"));
});

// ---------------------------------------------------------------- sign in -> chat, through the host

test("desktop host: with --fake-auth, the fake model refuses until signed in, then answers (sign in -> chat)", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "coop-signin-chat-"));
  let host: OpenHost | undefined;
  try {
    const repoRoot = path.join(tmp, "acme-repo");
    await fs.mkdir(path.join(repoRoot, ".coop"), { recursive: true });
    await fs.writeFile(path.join(repoRoot, ".coop", "project.yml"), "schema_version: 1\nclient_id: acme\nrepositories: []\nfabric:\n  environments:\n    dev: { workspace: Acme-Dev, tier: nonprod }\n");
    const credentials = memoryCredentialStore();
    const result = await openHost({ repoRoot, fakeModel: true, credentials, clientBaseDir: path.join(tmp, "clients"), machineDir: path.join(tmp, "machine") });
    host = result.kind === "open" ? result.host : undefined;
    assert.ok(host);
    const sid = host.status.sessionId;
    const frames: StreamFrame[] = [];
    const stop = host.subscribe((f) => frames.push(f), () => undefined);
    await waitFor("snapshot", () => frames.some((f) => f.type === "snapshot"));
    const ops = () => frames.flatMap((f) => (f.type === "delta" ? [f.op] : []));
    const turn = (requestId: string, text: string) =>
      host!.request(validateDaemonRequest({ method: "POST", path: `/v1/sessions/${sid}/turns`, body: { requestId, text } }, sid));

    assert.equal((await turn("r1", "hello")).status, 200);
    const first = await waitFor("the first turn's end", () => ops().find((op) => op.kind === "turn_ended"));
    assert.deepEqual(first, { kind: "turn_ended", reason: "model_error", message: SIGN_IN_MESSAGE, signIn: true });

    await credentials.modify(AUTH_PROVIDER_ID, async () => ({ type: "oauth", access: "fake-a", refresh: "fake-r", expires: Date.now() + 60_000 }));
    assert.equal((await turn("r2", "hello again")).status, 200);
    await waitFor("the echo", () => ops().some((op) => op.kind === "message_added" && op.message.text.includes("You said: hello again")));
    assert.equal(ops().filter((op) => op.kind === "turn_ended").at(-1)?.kind, "turn_ended");
    stop();
  } finally {
    await host?.close();
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// ---------------------------------------------------------------- a sign-in file that goes bad while the app runs

test("desktop sign-in: a stored sign-in that becomes unreadable after startup leaves only Sign out, in the top bar, the chat and the keys, by revision", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "coop-unreadable-later-"));
  try {
    const file = path.join(tmp, "sign-in.bin");
    // Reversible stand-in for safeStorage: anything not written by it does not decrypt.
    const safeStorage: SafeStorageLike = {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => "gnome_libsecret",
      encryptString: (plain: string) => Buffer.from(`FAKE:${Buffer.from(plain).toString("base64")}`),
      decryptString: (data: Buffer) => {
        const text = data.toString();
        if (!text.startsWith("FAKE:")) throw new Error("cannot decrypt");
        return Buffer.from(text.slice(5), "base64").toString();
      },
    };
    const store = new SafeStorageCredentialStore({ file, safeStorage });
    let release!: () => void;
    // The window's copy, fed by the host's pushes only (as Electron delivers them).
    const seen: AuthUpdate[] = [];
    const mirror = new AuthMirror((u) => seen.push(u));
    const controller = new AuthController({
      store,
      login: fakeLogin({ release: () => new Promise<void>((r) => (release = r)) }),
      openExternal: async () => undefined,
      onChange: (state, revision) => mirror.accept({ revision, auth: structuredClone(state) }),
    });
    assert.deepEqual(await controller.init(), { state: "signedOut" }, "nothing stored at startup");
    controller.signIn();
    await waitFor("the fake flow to wait", () => typeof release === "function");
    // While the person is in the browser, the file is replaced by one this machine cannot read.
    await fs.writeFile(file, "another machine's sign-in");
    release();
    await controller.running;

    const expected = { state: "signedOut", message: UNREADABLE_SIGN_IN, unreadable: true };
    assert.deepEqual(controller.state, expected, "the host says unreadable, as at startup");
    assert.equal(mirror.current?.revision, controller.revision, "the window holds the host's latest revision");
    assert.deepEqual(mirror.current?.auth, expected);
    const auth = mirror.current!.auth;
    assert.deepEqual(actions(renderAuth(auth)), ["sign-out"], "top bar: Sign out only");
    assert.deepEqual(actions(renderStream(ended("model_error", SIGN_IN_MESSAGE, true), auth)), ["sign-out"], "chat sign-in line: Sign out, no Sign in");
    assert.ok(!/\^S/.test(textOf(renderStream(ended("model_error", SIGN_IN_MESSAGE, true), auth))), "no ^S hint");
    assert.equal(keyAuth(auth), "unreadable");
    assert.equal(commandForKey(key("s", { ctrlKey: true, repeat: false }), ctx({ auth: keyAuth(auth) })), null, "Ctrl+S does nothing");
    assert.equal(await fs.readFile(file, "utf8"), "another machine's sign-in", "the unreadable file was not overwritten");

    // Sign out removes it, and Sign in (button and Ctrl+S) comes back.
    await controller.signOut();
    await assert.rejects(fs.access(file));
    assert.deepEqual(mirror.current?.auth, { state: "signedOut" });
    assert.deepEqual(actions(renderStream(ended("model_error", SIGN_IN_MESSAGE, true), mirror.current!.auth)), ["sign-in"]);
    assert.deepEqual(commandForKey(key("s", { ctrlKey: true, repeat: false }), ctx({ auth: keyAuth(mirror.current!.auth) })), { type: "sign-in" });
    assert.deepEqual(seen.map((u) => u.revision), seen.map((_u, i) => i + 1), "every change reached the window, in revision order");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- Windows UNC and drive-relative client paths

test("desktop client paths: UNC, device and drive-relative paths are refused from their text; on Windows only drive paths", () => {
  const refusedOnWindows = [
    "\\\\fileserver\\share\\client-repo",
    "//fileserver/share/client-repo",
    "\\\\?\\C:\\work\\acme",
    "\\\\.\\C:\\work\\acme",
    "\\work\\acme",
    "/work/acme",
    "C:work\\acme",
    "C:\\work\\CON",
    "C:\\work\\acme:stream",
    "",
  ];
  for (const p of refusedOnWindows) assert.ok(clientPathProblem(p, "win32"), `win32 refuses ${JSON.stringify(p)}`);
  for (const p of ["C:\\work\\acme", "c:/work/acme", "D:\\"]) assert.equal(clientPathProblem(p, "win32"), undefined, p);
  // The same lexical rule on every OS; elsewhere a POSIX path is local.
  for (const p of ["//fileserver/share/client-repo", "\\\\fileserver\\share", "/work/nul", "/work/a:b"]) assert.ok(clientPathProblem(p, "linux"), p);
  assert.equal(clientPathProblem("/work/acme", "linux"), undefined);
  assert.equal(clientPathProblem("/work/acme", "darwin"), undefined);

  // Nothing of the kind is remembered as a recent folder.
  for (const p of ["\\\\fileserver\\share\\client-repo", "//fileserver/share/x", "\\work\\acme", "\\\\?\\C:\\work\\acme", "C:\\work\\aux"]) {
    assert.equal(normalizeClientPath(p, "win32"), undefined, p);
  }
  assert.equal(normalizeClientPath("//fileserver/share/x", "linux"), undefined);
  assert.equal(normalizeClientPath("C:\\work\\acme", "win32"), "C:\\work\\acme");
});

test("desktop client paths: a recents file listing a UNC share or a rooted path keeps only the drive paths", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "coop-recent-unc-"));
  try {
    const file = path.join(tmp, "recent-clients.json");
    await fs.writeFile(file, JSON.stringify({ v: 1, paths: ["\\\\fileserver\\share\\acme", "C:\\work\\acme", "\\work\\globex", "//fileserver/x"] }));
    const recent = new RecentClients(file, "win32");
    await recent.load();
    assert.deepEqual(recent.list(), ["C:\\work\\acme"]);
    await recent.add("\\\\fileserver\\share\\initech");
    assert.deepEqual(recent.list(), ["C:\\work\\acme"], "a picked UNC folder is not added");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("desktop client paths: openHost refuses a UNC or non-drive path before resolving or reading anything (Windows rules played on this OS)", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "coop-unc-host-"));
  const opened: OpenHost[] = [];
  try {
    // A real client folder that this OS would open: only the path rule can refuse it.
    const repoRoot = path.join(tmp, "acme-repo");
    await fs.mkdir(path.join(repoRoot, ".coop"), { recursive: true });
    await fs.writeFile(path.join(repoRoot, ".coop", "project.yml"), "schema_version: 1\nclient_id: acme\nrepositories: []\nfabric:\n  environments:\n    dev: { workspace: Acme-Dev, tier: nonprod }\n");
    const dirs = { fakeModel: true, clientBaseDir: path.join(tmp, "clients"), machineDir: path.join(tmp, "machine") };
    const control = await openHost({ ...dirs, repoRoot });
    if (control.kind === "open") opened.push(control.host);
    assert.equal(control.kind, "open", "the folder itself opens");

    // Spellings of that same folder this OS resolves and opens, which the rule refuses.
    const onWindows = process.platform === "win32";
    const noDrive = onWindows ? repoRoot.slice(2) : repoRoot; // \Users\...: rooted on the current drive
    const twoSlashes = onWindows ? `\\\\?\\${repoRoot}` : `/${repoRoot}`; // POSIX resolves "//tmp/x" to "/tmp/x"
    const cases: Array<[string, NodeJS.Platform | undefined, RegExp]> = [
      // Windows: a path without a drive letter.
      [noDrive, "win32", /not on a local drive/],
      // Any OS: two leading slashes name a network share or a device path.
      [twoSlashes, undefined, /network \(UNC\) or device path/],
      ["\\\\fileserver\\share\\client-repo", "win32", /network \(UNC\) or device path/],
      ["\\client-repo", "win32", /not on a local drive/],
      ["C:client-repo", "win32", /':' only after a leading drive letter/],
    ];
    for (const [p, platform, why] of cases) {
      const result = await openHost({ ...dirs, repoRoot: p, ...(platform ? { platform } : {}) });
      if (result.kind === "open") opened.push(result.host);
      assert.equal(result.kind, "closed", `${p} (${platform ?? "this OS"})`);
      if (result.kind === "closed") {
        assert.equal(result.status.state, "none");
        const message = (result.status as { message?: string }).message ?? "";
        assert.match(message, why, p);
        assert.ok(!message.includes("fileserver") && !message.includes(tmp), "the path is not repeated");
      }
    }
  } finally {
    for (const h of opened) await h.close();
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// ---------------------------------------------------------------- first draw

test("desktop first run: whichever reply lands first, the first-run card is never drawn without the remembered folders", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "coop-firstdraw-"));
  try {
    // The host: two remembered folders, as the smoke seeds them, answering as main.ts does.
    const recent = new RecentClients(path.join(tmp, "recent-clients.json"), "linux");
    await recent.add("/work/bare-repo");
    await recent.add("/work/acme-repo");
    const hostStatus: HostStatus = { state: "none", recent: recent.labels() };

    // The order the macOS runner hit: the sign-in state's reply (asked for first) draws a frame before
    // the host's status arrives. And the other order.
    for (const order of [["auth:state", "app:start"], ["app:start", "auth:state"]] as const) {
      const held: Array<{ channel: string; deliver: () => void }> = [];
      const hold = <T>(channel: string, value: T) => new Promise<T>((resolve) => held.push({ channel, deliver: () => resolve(structuredClone(value)) }));
      const deliver = async (channel: string) => {
        const i = held.findIndex((r) => r.channel === channel);
        assert.ok(i >= 0, `a held reply on ${channel}`);
        held.splice(i, 1)[0]!.deliver();
        await new Promise((r) => setImmediate(r));
      };

      // The window boots as app.ts does: it subscribes to and pulls the sign-in state, then asks for the
      // host's status. Each change draws a frame, as the next animation frame would.
      const host = new HostStatusCopy();
      let auth: AuthState = { state: "signedOut" };
      const frames: VNode[][] = [];
      const drawFrame = () => frames.push(renderMain(host.current, initialViewState(), auth));
      connectAuth({ auth: () => hold("auth:state", { revision: 1, auth: { state: "signedOut" } } as AuthUpdate), onAuth: () => undefined }, (u) => {
        auth = u.auth;
        drawFrame();
      });
      const started = host.take(hold("app:start", hostStatus)).then(drawFrame);
      for (const channel of order) await deliver(channel);
      await started;

      assert.equal(frames.length, 2, `${order.join(", then ")}: each reply drew a frame`);
      const recentLabels = (nodes: VNode[]): string[] => {
        const out: string[] = [];
        const walk = (n: VNode | string | null | undefined | false) => {
          if (!n || typeof n === "string") return;
          if (n.attrs["data-action"] === "open-recent") out.push(textOf([n]));
          n.children.forEach((c) => walk(c as never));
        };
        nodes.forEach(walk);
        return out;
      };
      const firstRun = (nodes: VNode[]) => nodes.some((n) => n.attrs["data-item"] === "no-client");
      for (const [i, frame] of frames.entries()) {
        if (firstRun(frame)) {
          assert.deepEqual(recentLabels(frame), ["acme-repo 1", "bare-repo 2"], `${order.join(", then ")}: frame ${i} shows the first-run card without the remembered folders`);
        } else {
          assert.deepEqual(frame, [], `${order.join(", then ")}: frame ${i}, before the host's status, draws nothing`);
        }
      }
      assert.ok(firstRun(frames.at(-1)!), `${order.join(", then ")}: the last frame is the first-run card`);
      assert.deepEqual(host.current, hostStatus);
    }
  } finally {
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("a window theme save error is visible on the first-run and refused gates", () => {
  const auth: AuthState = { state: "signedOut" };
  const state = reduce(initialViewState(), { type: "notice", tone: "error", text: "Could not save the window theme." });
  const firstRun: HostStatus = { state: "none" };
  const refused: HostStatus = { state: "refused", clientId: "acme", environments: [], reason: "no-nonprod", message: "No nonprod environment." };
  for (const status of [firstRun, refused]) {
    const nodes = renderMain(status, state, auth);
    assert.match(textOf(nodes), /Could not save the window theme\./, status.state);
    assert.ok(nodes.some((node) => node.attrs["data-item"] === (status.state === "none" ? "no-client" : "refusal")));
  }
});
