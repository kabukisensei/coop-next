/**
 * Shared helpers for the slice 1c daemon tests (steer, attachments): a repository with a client pack,
 * pi-ai's faux provider, a real daemon on an ephemeral loopback port, and a real SSE client. Waits
 * poll a condition with a bound. Not a test file itself (the runner picks `*.test.ts`).
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createModels, fauxProvider, type FauxProviderHandle, type TranscriptContext } from "@earendil-works/pi-ai";

import { CoopDaemonServer, SessionHub, type SessionHubOptions, type SessionSnapshot, type StreamFrame } from "../packages/daemon/src/index.ts";

export const TOKEN = "slice1c-test-token";

const PACK = [
  "schema_version: 1",
  'client_id: "acme"',
  "repositories:",
  "  - name: docs",
  '    path: "./docs"',
  "    role: docs",
  "",
].join("\n");

export interface Fixture {
  tmp: string;
  repoRoot: string;
  clientBaseDir: string;
  faux: FauxProviderHandle;
  models: ReturnType<typeof createModels>;
  model: { provider: string; modelId: string };
}

export interface Daemon {
  hub: SessionHub;
  server: CoopDaemonServer;
  url: string;
  stop(): Promise<void>;
}

/** `tokensPerSecond`: 50 streams about 200 characters a second (an answer can be caught mid-stream). */
export async function makeFixture(prefix: string, tokensPerSecond = 50): Promise<Fixture> {
  const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
  const repoRoot = path.join(tmp, "acme-repo");
  await fs.mkdir(path.join(repoRoot, ".coop"), { recursive: true });
  await fs.mkdir(path.join(repoRoot, "docs"), { recursive: true });
  await fs.writeFile(path.join(repoRoot, ".coop", "project.yml"), PACK, "utf8");
  const faux = fauxProvider({ tokensPerSecond, tokenSize: { min: 4, max: 4 } });
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  return { tmp, repoRoot, clientBaseDir: path.join(tmp, "clients"), faux, models, model: { provider: m.provider, modelId: m.id } };
}

export async function startDaemon(
  fx: Fixture,
  extra: { maxBodyBytes?: number; hub?: Partial<SessionHubOptions> } = {},
): Promise<Daemon> {
  const hub = new SessionHub({
    stageFileEdits: false, // Exercise existing direct-write grants.
    clientBaseDir: fx.clientBaseDir,
    machineDir: path.join(fx.tmp, "machine"),
    modelFactory: () => ({ models: fx.models, model: fx.model }),
    legacyAskUser: true, // fix round 1: these tests drive the legacy first form of ask_user (opt-in only)
    ...extra.hub,
  });
  const server = new CoopDaemonServer({ hub, bearerToken: TOKEN, ...(extra.maxBodyBytes ? { maxBodyBytes: extra.maxBodyBytes } : {}) });
  const { url } = await server.start();
  return {
    hub,
    server,
    url,
    async stop() {
      await server.stop();
      await hub.close();
    },
  };
}

export async function call(d: Daemon, method: string, route: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`${d.url}${route}`, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : undefined };
}

export async function waitFor<T>(label: string, check: () => T | undefined | false, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

export async function snapshotOf(d: Daemon, sessionId: string): Promise<SessionSnapshot> {
  const res = await call(d, "GET", `/v1/sessions/${sessionId}/snapshot`);
  assert.equal(res.status, 200);
  return res.json;
}

export async function createSession(d: Daemon, fx: Fixture, sessionId: string): Promise<SessionSnapshot> {
  const res = await call(d, "POST", "/v1/sessions", { repoRoot: fx.repoRoot, sessionId });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  return res.json.snapshot;
}

export interface Stream {
  frames: StreamFrame[];
  close(): void;
}

export async function openStream(d: Daemon, sessionId: string): Promise<Stream> {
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
          for (const line of block.split("\n")) if (line.startsWith("data: ")) frames.push(JSON.parse(line.slice(6)) as StreamFrame);
        }
      }
    } catch {
      // aborted by close()
    }
  })();
  await waitFor("snapshot frame", () => frames.some((f) => f.type === "snapshot"));
  return { frames, close: () => controller.abort() };
}

export type DeltaOp = Extract<StreamFrame, { type: "delta" }>["op"];

export function ops(stream: Stream): DeltaOp[] {
  return stream.frames.flatMap((f) => (f.type === "delta" ? [f.op] : []));
}

export function opsOf<K extends DeltaOp["kind"]>(stream: Stream, kind: K): Extract<DeltaOp, { kind: K }>[] {
  return ops(stream).filter((op): op is Extract<DeltaOp, { kind: K }> => op.kind === kind);
}

export async function cleanup(d: Daemon | undefined, fx: Fixture): Promise<void> {
  await d?.stop();
  // Windows may still hold a just-closed SQLite/WAL file for a moment: retry instead of failing.
  await fs.rm(fx.tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

/** The text of a model message's content (string, or its text parts joined). */
export function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((c: { type?: string; text?: string }) => (c.type === "text" ? (c.text ?? "") : "")).join("");
}

/** The messages a model request held, as `role: text` lines (for order checks). */
export function requestLines(context: TranscriptContext): string[] {
  return context.messages.map((m) => `${m.role}: ${textOf(m.content)}`);
}

export const ASK = {
  question: "Grain of the orders fact?",
  context: "The source has both header and line rows.",
  options: [
    { id: "line", label: "Order line" },
    { id: "header", label: "Order header" },
  ],
};

/** An `ask_user` call in the charter form (slice 1d): a decision, the recommended option second as sent. */
export const CHARTER_ASK = {
  kind: "decision",
  question: "Deploy the orders view to Dev first or straight to Prod?",
  options: [
    { id: "dev", label: "Dev first", detail: "Safe; one more day before prod." },
    { id: "prod", label: "Prod now", detail: "Needs a separate go-ahead outside this session.", recommended: true },
  ],
  allowFreeText: true,
};

/** `waitFor` for an async check (a snapshot request, say). */
export async function waitForAsync<T>(label: string, check: () => Promise<T | undefined | false>, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
