/**
 * Fix round 2, finding 2: the terminal question client. When the daemon refuses an answer and keeps
 * the question open (400 `answer_invalid`, 422 `answer_secret_content`), the client says why and asks
 * again, instead of dropping a question that still blocks the turn. When the stream ends abruptly (no
 * `question_withdrawn` frame), the prompt that waits is aborted: no waiter hangs.
 */
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";

import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";

import type { SessionQuestion, StreamFrame } from "../packages/daemon/src/index.ts";
import { attachQuestionClient } from "../apps/tui/src/index.ts";
import {
  CHARTER_ASK,
  TOKEN,
  call,
  cleanup,
  createSession,
  makeFixture,
  openStream,
  opsOf,
  snapshotOf,
  startDaemon,
  waitFor,
  type Daemon,
} from "./daemon-helpers.ts";

// Built from parts, so no scanner of this public repository mistakes it for a real one.
const join = (...parts: string[]) => parts.join("");
const CONNECTION = join("Server=tcp:acme-dev.database.windows.net,1433;Database=dw;User ID=etl;", "Password=", "NotA", "RealPassw0rd", "!x", ";");

test("tui question client: an answer refused for a secret (422) or as invalid (400) is asked again; the question is not dropped", async () => {
  const fx = await makeFixture("coop-tui-refused-");
  let d: Daemon | undefined;
  let client: Awaited<ReturnType<typeof attachQuestionClient>> | undefined;
  try {
    d = await startDaemon(fx);
    const sid = "s_tui_refused";
    await createSession(d, fx, sid);
    const stream = await openStream(d, sid);
    // What the person types, in order: a pasted secret, text with a zero-width space, then a clean answer.
    const typed = [`Use ${CONNECTION}`, "Dev​first", "Dev first; the key is in the vault."];
    const prompts: string[] = [];
    const printed: string[] = [];
    client = await attachQuestionClient({
      daemonUrl: d.url,
      bearerToken: TOKEN,
      sessionId: sid,
      print: (line) => void printed.push(line),
      ask: async (prompt) => {
        prompts.push(prompt);
        const line = typed.shift();
        // Nothing left to type: wait as a person would, until the prompt is aborted.
        return line ?? new Promise<string>(() => undefined);
      },
    });
    fx.faux.setResponses([fauxAssistantMessage(fauxToolCall("ask_user", CHARTER_ASK), { stopReason: "toolUse" }), fauxAssistantMessage(fauxText("Dev first, then."))]);
    assert.equal((await call(d, "POST", `/v1/sessions/${sid}/turns`, { requestId: "t1", text: "Ship it" })).status, 200);

    const answered = await waitFor("question answered", () => opsOf(stream, "question_answered")[0]);
    assert.equal(answered.answer.text, "Dev first; the key is in the vault.");
    assert.equal(prompts.length, 3, "asked again after each refusal");
    assert.ok(printed.some((l) => l.startsWith("The answer was not taken (422)")), printed.join("\n"));
    assert.ok(printed.some((l) => l.startsWith("The answer was not taken (400)")), printed.join("\n"));
    assert.ok(!printed.join("\n").includes("RealPassw0rd"), "the refusal never echoes the secret");
    await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);
    assert.deepEqual((await snapshotOf(d, sid)).questions ?? [], []);
  } finally {
    client?.close();
    await client?.done.catch(() => undefined);
    await d?.hub.abortTurn("s_tui_refused").catch(() => undefined);
    await cleanup(d, fx);
  }
});

test("tui question client: the stream ending abruptly (no withdrawn frame) aborts the waiting prompt; the client ends", async () => {
  const question: SessionQuestion = {
    questionId: "q_0123456789ab",
    kind: "decision",
    text: "Deploy to Dev first?",
    options: [{ id: "dev", label: "Dev first", recommended: true }, { id: "prod", label: "Prod now" }],
    allowFreeText: false,
    multi: false,
    state: "open",
    createdAt: "2026-12-06T00:00:00.000Z",
    expiresAt: "2026-12-06T00:30:00.000Z",
  };
  const frames: StreamFrame[] = [
    { type: "hello", protocolVersion: 1, sessionId: "s_1", serverTime: "2026-12-06T00:00:00.000Z" },
    { type: "snapshot", snapshot: { sessionId: "s_1", clientId: "acme", seq: 3, workflow: {} as never, messages: [], busy: true, pendingApprovals: [], pendingQuestions: [], questions: [question] } },
  ];
  // A stand-in daemon whose stream is cut once the prompt is shown (a daemon crash, a dropped socket).
  let cut: (() => void) | undefined;
  const server = http.createServer((req, res) => {
    if (req.url?.endsWith("/stream")) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const f of frames) res.write(`data: ${JSON.stringify(f)}\n\n`);
      cut = () => res.destroy();
      return;
    }
    res.writeHead(500).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let signal: AbortSignal | undefined;
  const client = await attachQuestionClient({
    daemonUrl: url,
    bearerToken: "t",
    sessionId: "s_1",
    print: () => undefined,
    ask: (_prompt, s) => {
      signal = s;
      // A person who has not typed yet: only an abort ends this prompt.
      return new Promise<string>((_, reject) => s?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true }));
    },
  });
  let ended = false;
  void client.done.then(() => (ended = true), () => (ended = true));
  try {
    await waitFor("the prompt shown", () => signal);
    cut!();
    await waitFor("the waiting prompt aborted", () => signal!.aborted || undefined, 5_000);
    await waitFor("the client ended", () => ended || undefined, 5_000);
  } finally {
    client.close();
    await client.done.catch(() => undefined);
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});
