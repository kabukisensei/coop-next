import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { duplexPair } from "node:stream";

import { resolveScope } from "../packages/config/src/index.ts";
import type { ExecutionEnv } from "../packages/policy/src/types.ts";
import { CoopSessionRuntime } from "../packages/runtime/src/index.ts";
import { CoopDaemonServer, DEFAULT_MAX_STREAM_BUFFER_BYTES, SessionHub, type StreamFrame } from "../packages/daemon/src/index.ts";

const TOKEN = "server-test-token";

const scope = resolveScope({
  repoRoot: "/tmp/acme-repo",
  clientBaseDir: "/tmp/coop-clients",
  project: { schema_version: 1, client_id: "acme", repositories: [] },
});

const fakeEnv: ExecutionEnv = {
  readFile: async () => "",
  writeFile: async () => {},
  exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
};

/** An in-process session (no model): submitTurn emits a message_added frame carrying the text. */
function attach(hub: SessionHub, sessionId: string): void {
  hub.attachRuntime(
    new CoopSessionRuntime({ sessionId, scope, rawEnv: fakeEnv, cwd: "/tmp/acme-repo", modelCandidates: [] }),
  );
}

async function waitFor<T>(label: string, check: () => T | undefined | false, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** A raw HTTP request with full control over the Host header. */
function rawRequest(
  port: number,
  options: { method?: string; path: string; host?: string; token?: string },
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method: options.method ?? "GET",
        path: options.path,
        headers: {
          ...(options.host !== undefined ? { host: options.host } : {}),
          ...(options.token !== undefined ? { authorization: `Bearer ${options.token}` } : {}),
        },
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

/** Opens a fresh SSE stream and returns its first snapshot frame's message count (reads only that far). */
async function snapshotMessagesOnFreshStream(url: string, sessionId: string): Promise<number> {
  const controller = new AbortController();
  const res = await fetch(`${url}/v1/sessions/${sessionId}/stream`, { headers: { authorization: `Bearer ${TOKEN}` }, signal: controller.signal });
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  const chunks: Buffer[] = [];
  let ends = 0; // frame ends ("\n\n") seen: hello, then the snapshot
  let previous = 0;
  while (ends < 2) {
    const { done, value } = await reader.read();
    if (done) throw new Error("the stream ended before its snapshot");
    const chunk = Buffer.from(value);
    for (const byte of chunk) {
      if (byte === 10 && previous === 10) ends += 1;
      previous = byte;
    }
    chunks.push(chunk);
  }
  controller.abort();
  const frames = Buffer.concat(chunks).toString("utf8").split("\n\n");
  const snapshot = JSON.parse(frames[1]!.replace(/^data: /, "")) as StreamFrame;
  assert.equal(snapshot.type, "snapshot");
  return snapshot.type === "snapshot" ? snapshot.snapshot.messages.length : -1;
}

/** An HTTP/1.0 request with no Host header at all; resolves with the status code. */
function statusWithoutHost(port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => {
      socket.write(`GET /v1/health HTTP/1.0\r\nAuthorization: Bearer ${TOKEN}\r\n\r\n`);
    });
    let head = "";
    socket.on("data", (c) => {
      head += c.toString("latin1");
      const m = head.match(/^HTTP\/1\.[01] (\d{3})/);
      if (m) {
        resolve(Number(m[1]));
        socket.destroy();
      }
    });
    socket.on("error", reject);
  });
}

test("daemon stream: a client that stops reading is dropped at the buffer cap and reconnects from a snapshot (S8)", async () => {
  const hub = new SessionHub();
  attach(hub, "sess_slow");
  const cap = 256 * 1024;
  const server = new CoopDaemonServer({ hub, bearerToken: TOKEN, maxStreamBufferBytes: cap });
  const { port, url } = await server.start();
  const socket = net.connect(port, "127.0.0.1");
  try {
    assert.equal(DEFAULT_MAX_STREAM_BUFFER_BYTES, 4 * 1024 * 1024);
    // A raw SSE client that reads the response head, then never reads again.
    let received = "";
    let closed = false;
    socket.on("close", () => (closed = true));
    socket.on("error", () => (closed = true));
    let paused = false;
    socket.on("data", (chunk) => {
      received += chunk.toString("latin1");
      if (!paused && received.includes('"type":"snapshot"')) {
        paused = true;
        socket.pause();
      }
    });
    await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
    socket.write(`GET /v1/sessions/sess_slow/stream HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${TOKEN}\r\n\r\n`);
    await waitFor("the stream's snapshot", () => received.includes('"type":"snapshot"'));

    // 48 MB of frames: far more than the kernel's socket buffers and the cap together.
    const text = "x".repeat(800 * 1024);
    const total = 60 * text.length;
    for (let i = 0; i < 60; i++) {
      await hub.submitTurn("sess_slow", { requestId: `flood-${i}`, text });
      await new Promise((r) => setImmediate(r));
    }
    // A paused socket does not see the close: read again, and the stream must end short of the flood.
    socket.resume();
    await waitFor("the daemon to drop the stalled stream", () => closed, 10_000);
    assert.ok(received.length < total / 2, `the dropped stream carried ${received.length} of ${total} bytes`);

    // The session is fine, and a reconnecting client starts from a snapshot holding every message.
    const res = await fetch(`${url}/v1/sessions/sess_slow/snapshot`, { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(res.status, 200);
    const snap = (await res.json()) as { messages: unknown[] };
    assert.ok(snap.messages.length >= 1);
    // A fresh stream after the drop starts from a snapshot holding every one of the 60 messages.
    assert.equal(await snapshotMessagesOnFreshStream(url, "sess_slow"), 60);
  } finally {
    socket.destroy();
    await server.stop();
  }
});

test("daemon stream: a subscriber that throws is dropped; other subscribers and the request go on (S8)", async () => {
  const hub = new SessionHub();
  attach(hub, "sess_sub");
  const healthy: StreamFrame[] = [];
  hub.watch("sess_sub", (f) => healthy.push(f));
  // Throws on its very first frame: watch() fails and must not leave it subscribed.
  assert.throws(() =>
    hub.watch("sess_sub", () => {
      throw new Error("broken at once");
    }),
  );
  let thrown = 0;
  hub.watch("sess_sub", (f) => {
    if (f.type === "delta") {
      thrown += 1;
      throw new Error("broken later");
    }
  });
  const server = new CoopDaemonServer({ hub, bearerToken: TOKEN });
  const { url } = await server.start();
  try {
    for (const requestId of ["one", "two"]) {
      const res = await fetch(`${url}/v1/sessions/sess_sub/turns`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ requestId, text: requestId }),
      });
      assert.equal(res.status, 200, await res.text());
    }
    const added = healthy.flatMap((f) => (f.type === "delta" && f.op.kind === "message_added" ? [f.op.message.text] : []));
    assert.deepEqual(added, ["one", "two"]);
    assert.equal(thrown, 1, "a subscriber that threw gets no further frames");
  } finally {
    await server.stop();
  }
});

test("daemon stream: an error after the stream's headers ends the stream instead of crashing the daemon (S8)", async () => {
  class BrokenWatchHub extends SessionHub {
    override watch(): () => void {
      throw new Error("watch failed after the headers were sent");
    }
  }
  const hub = new BrokenWatchHub();
  attach(hub, "sess_broken");
  const server = new CoopDaemonServer({ hub, bearerToken: TOKEN });
  const { url } = await server.start();
  const crashes: unknown[] = [];
  const onRejection = (reason: unknown) => crashes.push(reason);
  process.on("unhandledRejection", onRejection);
  try {
    const res = await fetch(`${url}/v1/sessions/sess_broken/stream`, { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "", "the stream ends; no JSON error body is written into it");
    const health = await fetch(`${url}/v1/health`, { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(health.status, 200);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(crashes, [], "no unhandled rejection");
  } finally {
    process.off("unhandledRejection", onRejection);
    await server.stop();
  }
});

test("daemon server: loopback Host only (421), bearer token compared whole and never empty, bad URL encoding is 400 (S7)", async () => {
  assert.throws(() => new CoopDaemonServer({ hub: new SessionHub(), bearerToken: "" }), /non-empty bearerToken/);

  const hub = new SessionHub();
  attach(hub, "sess_host");
  const server = new CoopDaemonServer({ hub, bearerToken: TOKEN });
  const { port } = await server.start();
  try {
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`, "localhost", "LOCALHOST:1"]) {
      assert.equal((await rawRequest(port, { path: "/v1/health", host, token: TOKEN })).status, 200, host);
    }
    // A page on a rebound DNS name reaches the port with its own name as Host.
    for (const host of [`evil.example:${port}`, "evil.example", `127.0.0.1.evil.example:${port}`, `localhost.evil:${port}`]) {
      const res = await rawRequest(port, { path: "/v1/health", host, token: TOKEN });
      assert.equal(res.status, 421, `Host ${JSON.stringify(host)}`);
    }
    assert.equal(await statusWithoutHost(port), 421, "no Host header at all");

    for (const token of [TOKEN.slice(0, -1), `${TOKEN}x`, TOKEN.toUpperCase(), `${TOKEN.slice(0, -1)}é`, ""]) {
      assert.equal((await rawRequest(port, { path: "/v1/health", token })).status, 401, JSON.stringify(token));
    }
    assert.equal((await rawRequest(port, { path: "/v1/health" })).status, 401, "no Authorization header");

    const bad = await rawRequest(port, { path: "/v1/sessions/%E0%A4%A/snapshot", token: TOKEN });
    assert.equal(bad.status, 400);
    assert.match(bad.body, /percent-encoding/);
  } finally {
    await server.stop();
  }
});

/** Whether this host can listen on the IPv6 loopback address (some CI hosts have no ::1). */
async function hasIpv6Loopback(): Promise<boolean> {
  const probe = net.createServer();
  return new Promise((resolve) => {
    probe.once("error", () => resolve(false));
    probe.listen(0, "::1", () => probe.close(() => resolve(true)));
  });
}

test("daemon server: bound to ::1, start() returns a usable bracketed URL (M5)", async (t) => {
  if (!(await hasIpv6Loopback())) {
    t.skip("this host has no IPv6 loopback address");
    return;
  }
  const hub = new SessionHub();
  const server = new CoopDaemonServer({ hub, bearerToken: TOKEN, host: "::1" });
  const { url, port } = await server.start();
  try {
    assert.equal(url, `http://[::1]:${port}`);
    const res = await fetch(`${url}/v1/health`, { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(res.status, 200);
  } finally {
    await server.stop();
  }
});

// ---------------------------------------------------------------------------------------------
// Review 4 minors: loopback bind, URL parsed after auth, body policy on abort, idle SSE buffer
// ---------------------------------------------------------------------------------------------

test("daemon server: binds to loopback only unless the host explicitly allows another address (review 4 minor)", async () => {
  const hub = new SessionHub();
  for (const host of ["0.0.0.0", "::", "192.168.1.10", "10.0.0.1", "example.org", ""]) {
    assert.throws(() => new CoopDaemonServer({ hub, bearerToken: TOKEN, host }), /loopback address only/, JSON.stringify(host));
  }
  for (const host of ["127.0.0.1", "127.0.0.2", "localhost", "::1"]) {
    assert.doesNotThrow(() => new CoopDaemonServer({ hub, bearerToken: TOKEN, host }), host);
  }
  // An explicit opt-in still constructs (it is not started here).
  assert.doesNotThrow(() => new CoopDaemonServer({ hub, bearerToken: TOKEN, host: "0.0.0.0", allowNonLoopbackBind: true }));
});

test("daemon server: the request target is parsed only after the Host and bearer checks; a malformed one is 400, not 500 (review 4 minor)", async () => {
  const hub = new SessionHub();
  const server = new CoopDaemonServer({ hub, bearerToken: TOKEN });
  const { port } = await server.start();
  try {
    assert.equal((await rawRequest(port, { path: "//[" })).status, 401, "no token: refused before the target is parsed");
    assert.equal((await rawRequest(port, { path: "//[", host: "evil.example", token: TOKEN })).status, 421);
    const bad = await rawRequest(port, { path: "//[", token: TOKEN });
    assert.equal(bad.status, 400, bad.body);
    assert.match(bad.body, /Malformed request target/);
  } finally {
    await server.stop();
  }
});

test("daemon server: an oversized abort body is 413 before anything is aborted (review 4 minor)", async () => {
  const hub = new SessionHub();
  attach(hub, "sess_abort_body");
  const server = new CoopDaemonServer({ hub, bearerToken: TOKEN, maxBodyBytes: 1024 });
  const { url } = await server.start();
  try {
    const big = await fetch(`${url}/v1/sessions/sess_abort_body/abort`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ pad: "x".repeat(4096) }),
    });
    assert.equal(big.status, 413, await big.text());
    // Within the cap the route acts (this in-process session has no harness turn to abort: 409).
    const small = await fetch(`${url}/v1/sessions/sess_abort_body/abort`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(small.status, 409);
  } finally {
    await server.stop();
  }
});

test("daemon stream: an idle session's large first snapshot to a client that never reads is dropped after the drain deadline (review 4 minor)", async () => {
  let subscribed = false;
  let unsubscribed = false;
  class WatchedHub extends SessionHub {
    override watch(sessionId: string, listener: (frame: StreamFrame) => void): () => void {
      subscribed = true;
      const unsub = super.watch(sessionId, listener);
      return () => {
        unsubscribed = true;
        unsub();
      };
    }
  }
  const hub = new WatchedHub();
  attach(hub, "sess_big_snapshot");
  // About 9.6 MB of transcript, so the first snapshot alone is far above the cap.
  const text = "y".repeat(800 * 1024);
  for (let i = 0; i < 12; i++) await hub.submitTurn("sess_big_snapshot", { requestId: `big-${i}`, text });
  const cap = 256 * 1024;
  const deadlineMs = 200;
  const server = new CoopDaemonServer({ hub, bearerToken: TOKEN, maxStreamBufferBytes: cap, streamDrainTimeoutMs: deadlineMs });
  const { port } = await server.start();
  // The client is one end of an in-memory duplex pair. The other end is handed to the daemon's own
  // HTTP server as a connection, so routing, auth, the SSE writes and the drain deadline are the
  // real code. This is not a loopback socket, because a TCP peer that never reads stalls the daemon
  // only once the OS stops buffering for it. Windows auto-tunes loopback socket buffers to several
  // MiB and took this whole 9.6 MB snapshot. The daemon then held nothing, so nothing needed dropping
  // (windows-latest CI on a7dce14). Linux takes about 2 MiB. A pair end that is never read buffers
  // nothing for the daemon on any OS.
  const httpServer = (server as unknown as { server: unknown }).server;
  assert.ok(httpServer instanceof http.Server, "the daemon's HTTP server, to hand it a connection");
  const [client, daemonSide] = duplexPair();
  let closedAt = 0;
  daemonSide.on("close", () => (closedAt = Date.now()));
  daemonSide.on("error", () => undefined);
  client.on("error", () => undefined);
  try {
    httpServer.emit("connection", daemonSide);
    const sentAt = Date.now();
    client.write(`GET /v1/sessions/sess_big_snapshot/stream HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${TOKEN}\r\n\r\n`);
    // The client never reads. The snapshot cannot drain: the daemon holds more than the cap for it.
    await waitFor("the stream to open and stall on its snapshot", () => subscribed && daemonSide.writableLength > cap);
    // No further frame ever comes for this idle session: only the drain deadline can drop the stream.
    await waitFor("the daemon to drop the stalled stream", () => unsubscribed && closedAt > 0, 10_000);
    assert.ok(daemonSide.destroyed, "the stalled connection is destroyed and its buffer freed");
    // Not dropped at once, but on the deadline. Half of it, because timers run on the event loop's
    // cached clock, which can be a little behind Date.now() when the timer is armed.
    assert.ok(closedAt - sentAt >= deadlineMs / 2, `dropped ${closedAt - sentAt} ms after the request, deadline ${deadlineMs} ms`);
  } finally {
    client.destroy();
    daemonSide.destroy();
    await server.stop();
  }
});

test("daemon server: an unexpected error is a generic 500; its own message, which can name private paths, is not sent (review 4 minor)", async () => {
  class FailingHub extends SessionHub {
    override getSnapshot(): never {
      throw new Error("EACCES: permission denied, open '/home/someone/.coop/clients/acme/sessions/x.sqlite'");
    }
  }
  const server = new CoopDaemonServer({ hub: new FailingHub(), bearerToken: TOKEN });
  const { port } = await server.start();
  try {
    const res = await rawRequest(port, { path: "/v1/sessions/x/snapshot", token: TOKEN });
    assert.equal(res.status, 500);
    assert.deepEqual(JSON.parse(res.body), { error: "Internal error in the daemon; the request may not have completed." });
  } finally {
    await server.stop();
  }
});
