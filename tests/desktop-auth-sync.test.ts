import test from "node:test";
import assert from "node:assert/strict";
import { AuthController, fakeLogin } from "../apps/desktop/src/main/auth.ts";
import { authIpcHandlers } from "../apps/desktop/src/main/auth-ipc.ts";
import { memoryCredentialStore } from "../apps/desktop/src/main/credential-store.ts";
import { AuthMirror, connectAuth } from "../apps/desktop/src/renderer/auth-sync.ts";
import type { AuthUpdate, CoopBridge } from "../apps/desktop/src/shared/bridge.ts";

// The window's copy of the sign-in state must end at the host's latest state whatever order the
// host's pushes and its replies arrive in. Here the real controller and IPC handlers run in the host;
// the "wire" between them and the window holds every push and every reply until the test delivers
// it, so each order the OS could produce is played on purpose.

async function until(what: string, ok: () => unknown, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

function wire() {
  let release!: () => void;
  const controller = new AuthController({
    store: memoryCredentialStore(),
    login: fakeLogin({ release: () => new Promise<void>((r) => (release = r)) }),
    openExternal: async () => undefined,
    // Electron drops a message sent before the page listens; so does this wire.
    onChange: (state, revision) => {
      if (listener) pushes.push({ revision, auth: structuredClone(state) });
    },
  });
  const handlers = new Map(authIpcHandlers(controller));
  let listener: ((u: AuthUpdate) => void) | undefined;
  const pushes: AuthUpdate[] = [];
  const replies: Array<{ channel: string; update: AuthUpdate; deliver: () => void }> = [];
  const invoke = (channel: string) =>
    new Promise<AuthUpdate>((resolve) => {
      // The host answers at once; the answer reaches the window when the test delivers it.
      void Promise.resolve(handlers.get(channel)!()).then((update) => {
        const copy = structuredClone(update);
        replies.push({ channel, update: copy, deliver: () => resolve(copy) });
      });
    });
  const bridge: Pick<CoopBridge, "auth" | "onAuth" | "signIn" | "cancelSignIn" | "signOut"> = {
    auth: () => invoke("auth:state"),
    signIn: () => invoke("auth:signIn"),
    cancelSignIn: () => invoke("auth:cancel"),
    signOut: () => invoke("auth:signOut"),
    onAuth: (l) => void (listener = l),
  };
  const deliverPushes = () => {
    for (const p of pushes.splice(0)) listener?.(p);
  };
  /** Delivers the oldest held reply on `channel`, then lets the window's continuation run. */
  const deliverReply = async (channel: string) => {
    await until(`a reply on ${channel}`, () => replies.some((r) => r.channel === channel));
    const i = replies.findIndex((r) => r.channel === channel);
    const [r] = replies.splice(i, 1);
    r!.deliver();
    await new Promise((res) => setImmediate(res));
    return r!.update;
  };
  return { controller, bridge, pushes, replies, deliverPushes, deliverReply, release: () => release() };
}

test("desktop auth sync: a push sent before the window listened is not lost: the pull after subscribing brings the window to the latest state", async () => {
  const w = wire();
  await w.controller.init();
  w.controller.signIn();
  await until("the host's code", () => w.controller.state.state === "signingIn" && w.controller.state.userCode);
  assert.equal(w.pushes.length, 0, "every change so far happened before the window listened");

  const seen: AuthUpdate[] = [];
  const sync = connectAuth(w.bridge, (u) => seen.push(u));
  await w.deliverReply("auth:state");
  assert.deepEqual(sync.mirror.current, w.controller.update, "the window is at the host's latest revision");
  assert.equal(sync.mirror.current!.auth.state === "signingIn" && sync.mirror.current!.auth.userCode, w.controller.state.state === "signingIn" && w.controller.state.userCode);
  assert.equal(seen.length, 1);
  w.release();
  await w.controller.running;

  // A change after the host answered the pull but before the answer arrived: the window already
  // listens (it subscribed before pulling), so the push brings it there.
  const late = wire();
  await late.controller.init();
  const lateSync = connectAuth(late.bridge, () => undefined);
  await until("the pull answered by the host", () => late.replies.length === 1);
  late.controller.signIn();
  await until("the host's code", () => late.controller.state.state === "signingIn" && late.controller.state.userCode);
  await late.deliverReply("auth:state");
  assert.equal(lateSync.mirror.current!.revision, 1, "the pull's answer is from before Sign in");
  late.deliverPushes();
  assert.deepEqual(lateSync.mirror.current, late.controller.update, "the pushes bring the window to the latest state");
  late.release();
  await late.controller.running;
});

test("desktop auth sync: a reply older than a push never overwrites it (Sign in's reply after the code was pushed); either order ends at the latest", async () => {
  for (const order of ["pushes first, then the reply", "the reply first, then the pushes"] as const) {
    const w = wire();
    await w.controller.init();
    const seen: AuthUpdate[] = [];
    const sync = connectAuth(w.bridge, (u) => seen.push(u));
    await w.deliverReply("auth:state");
    assert.equal(sync.mirror.current!.auth.state, "signedOut", order);

    // The person presses Sign in. The host answers "signing in" (no code yet), then the flow shows its code.
    const acting = sync.act(() => w.bridge.signIn());
    await until("the host's code", () => w.controller.state.state === "signingIn" && w.controller.state.userCode);
    const hostLatest = w.controller.update;
    let reply: AuthUpdate;
    if (order === "pushes first, then the reply") {
      w.deliverPushes();
      reply = await w.deliverReply("auth:signIn");
    } else {
      reply = await w.deliverReply("auth:signIn");
      w.deliverPushes();
    }
    await w.deliverReply("auth:state"); // the pull after the action
    await acting;
    assert.ok(reply.revision <= hostLatest.revision, order);
    assert.deepEqual(sync.mirror.current, hostLatest, `${order}: the window shows the host's latest state, with the code`);
    assert.ok(sync.mirror.current!.auth.state === "signingIn" && /^FAKE-/.test(sync.mirror.current!.auth.userCode ?? ""), order);
    const revisions = seen.map((u) => u.revision);
    assert.deepEqual(revisions, [...revisions].sort((a, b) => a - b), `${order}: revisions only ever rise in the window`);
    assert.equal(new Set(revisions).size, revisions.length, `${order}: each revision is taken once`);

    // And on to signed in: the window follows.
    w.release();
    await w.controller.running;
    w.deliverPushes();
    assert.equal(sync.mirror.current!.auth.state, "signedIn", order);
    assert.equal(sync.mirror.current!.revision, w.controller.revision, order);
  }
});

test("desktop auth sync: a repeated or older update changes nothing; the host's revision rises by one on every change and each is pushed", async () => {
  const seen: AuthUpdate[] = [];
  const mirror = new AuthMirror((u) => seen.push(u));
  const a: AuthUpdate = { revision: 3, auth: { state: "signingIn", userCode: "FAKE-0001" } };
  assert.equal(mirror.accept(a), true);
  assert.equal(mirror.accept(structuredClone(a)), false, "duplicate");
  assert.equal(mirror.accept({ revision: 2, auth: { state: "signingIn" } }), false, "older");
  assert.equal(mirror.accept({ revision: 3, auth: { state: "signedOut" } }), false, "same revision, other content");
  for (const junk of [undefined, {}, { revision: "4", auth: { state: "signedIn" } }, { revision: 4 }, { revision: Number.NaN, auth: { state: "signedIn" } }]) {
    assert.equal(mirror.accept(junk as AuthUpdate), false, JSON.stringify(junk));
  }
  assert.deepEqual(seen, [a]);
  assert.equal(mirror.accept({ revision: 4, auth: { state: "signedIn" } }), true);
  assert.equal(seen.length, 2);

  // The host side: every change counts once and is pushed with its revision.
  const pushed: Array<[string, number]> = [];
  let release!: () => void;
  const controller = new AuthController({
    store: memoryCredentialStore(),
    login: fakeLogin({ release: () => new Promise<void>((r) => (release = r)) }),
    openExternal: async () => undefined,
    onChange: (s, r) => pushed.push([s.state, r]),
  });
  await controller.init();
  controller.signIn();
  await until("the code", () => controller.state.state === "signingIn" && controller.state.userCode);
  release();
  await controller.running;
  await controller.signOut();
  assert.deepEqual(pushed, [
    ["signedOut", 1],
    ["signingIn", 2],
    ["signingIn", 3],
    ["signedIn", 4],
    ["signedOut", 5],
  ]);
  assert.deepEqual(controller.update, { revision: 5, auth: { state: "signedOut" } });
});
