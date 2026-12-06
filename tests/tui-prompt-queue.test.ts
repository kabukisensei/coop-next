/**
 * Fix round 1, finding 4: the terminal client. Approvals and questions share one prompt queue, so two
 * prompts never read the same typed line; a withdrawn question's prompt is aborted and the client
 * goes on to the next one; Ctrl+D while a prompt waits ends the client with no unhandled rejection;
 * context lines are all indented and `kind` is escaped. Driven with a fake readline against a real
 * daemon.
 */
import test from "node:test";
import assert from "node:assert/strict";
import readline from "node:readline/promises";
import { PassThrough } from "node:stream";

import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";

import { formatQuestion, runTuiClient, type TuiTerminal } from "../apps/tui/src/index.ts";
import type { SessionQuestion } from "../packages/daemon/src/index.ts";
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
  waitForAsync,
  type Daemon,
} from "./daemon-helpers.ts";

/** A readline stand-in: prompts wait until `type()`; `close()` is Ctrl+D (pending prompts reject). */
class FakeTerminal implements TuiTerminal {
  pending: { prompt: string; resolve: (line: string) => void; reject: (error: Error) => void }[] = [];
  asked: string[] = [];
  aborted = 0;
  maxConcurrent = 0;
  private onClose: (() => void)[] = [];

  question(prompt: string, options?: { signal?: AbortSignal }): Promise<string> {
    return new Promise((resolve, reject) => {
      const entry = { prompt, resolve, reject };
      this.pending.push(entry);
      this.asked.push(prompt);
      this.maxConcurrent = Math.max(this.maxConcurrent, this.pending.length);
      options?.signal?.addEventListener(
        "abort",
        () => {
          this.aborted++;
          this.pending = this.pending.filter((e) => e !== entry);
          const error = new Error("The operation was aborted");
          error.name = "AbortError";
          reject(error);
        },
        { once: true },
      );
    });
  }
  /** Types a line into the oldest waiting prompt. */
  type(line: string): string {
    const entry = this.pending.shift();
    assert.ok(entry, "a prompt is waiting");
    entry.resolve(line);
    return entry.prompt;
  }
  once(_event: "close", listener: () => void): this {
    this.onClose.push(listener);
    return this;
  }
  close(): void {
    for (const listener of this.onClose.splice(0)) listener();
    for (const entry of this.pending.splice(0)) entry.reject(new Error("readline was closed"));
  }
}

/** Captures console.log while `run` runs (the client prints there). */
function captureLog(): { lines: string[]; restore(): void } {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
  return { lines, restore: () => (console.log = log) };
}

/** Records unhandled rejections while the test runs. */
function watchUnhandled(): { seen: unknown[]; stop(): void } {
  const seen: unknown[] = [];
  const on = (reason: unknown) => void seen.push(reason);
  process.on("unhandledRejection", on);
  return { seen, stop: () => void process.off("unhandledRejection", on) };
}

test("tui: an approval and a question in the same round are prompted one at a time, never together", async () => {
  const fx = await makeFixture("coop-tui-queue-");
  let d: Daemon | undefined;
  const log = captureLog();
  const unhandled = watchUnhandled();
  try {
    d = await startDaemon(fx);
    const sid = "s_tui_queue";
    await createSession(d, fx, sid);
    const stream = await openStream(d, sid);
    fx.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("write", { path: ".env", content: "A=1" }), fauxToolCall("ask_user", CHARTER_ASK)], { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("Done; the write was declined.")),
    ]);
    assert.equal((await call(d, "POST", `/v1/sessions/${sid}/turns`, { requestId: "t1", text: "Ship it" })).status, 200);
    await waitForAsync("approval and question both open", async () => {
      const snap = await snapshotOf(d!, sid);
      return (snap.pendingApprovals.length === 1 && snap.questions?.length === 1) || undefined;
    });

    const terminal = new FakeTerminal();
    const client = runTuiClient({ daemonUrl: d.url, bearerToken: TOKEN, sessionId: sid, terminal });
    // Both prompts are due: the question is printed, and the approval prompt is asked.
    await waitFor("both prompts due", () => (log.lines.some((l) => l.includes("--- QUESTION (decision)")) && terminal.asked.length >= 1) || undefined);
    assert.equal(terminal.pending.length, 1, "only one prompt reads the terminal");
    const first = terminal.type(terminal.pending[0]!.prompt.startsWith("Approve") ? "n" : "2");
    await waitFor("the second prompt", () => terminal.pending[0]);
    const second = terminal.type(terminal.pending[0]!.prompt.startsWith("Approve") ? "n" : "2");
    assert.deepEqual([first, second].sort(), ["> ", "Approve this action? [y/N]: "]);
    await waitFor("question answered", () => opsOf(stream, "question_answered")[0]);
    await waitFor("approval resolved", () => opsOf(stream, "approval_resolved")[0]);
    assert.equal(terminal.maxConcurrent, 1, "never two prompts at once");
    terminal.close();
    await client;
    assert.deepEqual(unhandled.seen, []);
  } finally {
    log.restore();
    unhandled.stop();
    await d?.hub.abortTurn("s_tui_queue").catch(() => undefined);
    await cleanup(d, fx);
  }
});

test("tui: Stop withdraws the question mid-prompt; the prompt is aborted and the next question is prompted", async () => {
  const fx = await makeFixture("coop-tui-withdraw-");
  let d: Daemon | undefined;
  const log = captureLog();
  const unhandled = watchUnhandled();
  try {
    d = await startDaemon(fx);
    const sid = "s_tui_withdraw";
    await createSession(d, fx, sid);
    const stream = await openStream(d, sid);
    const terminal = new FakeTerminal();
    const client = runTuiClient({ daemonUrl: d.url, bearerToken: TOKEN, sessionId: sid, terminal });
    // The footer prints once the question client holds the stream.
    await waitFor("the client attached", () => log.lines.some((l) => l.includes("Cooptimize")) || undefined);

    fx.faux.setResponses([fauxAssistantMessage(fauxToolCall("ask_user", CHARTER_ASK), { stopReason: "toolUse" })]);
    assert.equal((await call(d, "POST", `/v1/sessions/${sid}/turns`, { requestId: "t1", text: "Ship it" })).status, 200);
    await waitFor("the question prompt", () => terminal.pending.find((p) => p.prompt === "> "));
    assert.equal((await call(d, "POST", `/v1/sessions/${sid}/abort`)).status, 200);
    await waitFor("question_withdrawn", () => opsOf(stream, "question_withdrawn")[0]);
    await waitFor("the prompt aborted", () => terminal.aborted === 1 || undefined);
    assert.equal(terminal.pending.length, 0);
    await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);

    // Not wedged: the next question is prompted and answered.
    const other = { ...CHARTER_ASK, question: "Which grain for the orders fact?", options: [{ id: "line", label: "Line", recommended: true }, { id: "header", label: "Header" }] };
    fx.faux.setResponses([fauxAssistantMessage(fauxToolCall("ask_user", other), { stopReason: "toolUse" }), fauxAssistantMessage(fauxText("Line grain."))]);
    assert.equal((await call(d, "POST", `/v1/sessions/${sid}/turns`, { requestId: "t2", text: "Model it" })).status, 200);
    await waitFor("the next question prompt", () => terminal.pending.find((p) => p.prompt === "> "));
    terminal.type("1");
    const answered = await waitFor("question answered", () => opsOf(stream, "question_answered")[0]);
    assert.deepEqual(answered.answer.optionIds, ["line"]);
    terminal.close();
    await client;
    assert.deepEqual(unhandled.seen, []);
  } finally {
    log.restore();
    unhandled.stop();
    await cleanup(d, fx);
  }
});

test("tui: Ctrl+D while a question prompt waits ends the client cleanly (no unhandled rejection)", async () => {
  const fx = await makeFixture("coop-tui-eof-");
  let d: Daemon | undefined;
  const log = captureLog();
  const unhandled = watchUnhandled();
  try {
    d = await startDaemon(fx);
    const sid = "s_tui_eof";
    await createSession(d, fx, sid);
    const stream = await openStream(d, sid);
    fx.faux.setResponses([fauxAssistantMessage(fauxToolCall("ask_user", CHARTER_ASK), { stopReason: "toolUse" })]);
    assert.equal((await call(d, "POST", `/v1/sessions/${sid}/turns`, { requestId: "t1", text: "Ship it" })).status, 200);
    await waitFor("question", () => opsOf(stream, "question")[0]);
    const terminal = new FakeTerminal();
    const client = runTuiClient({ daemonUrl: d.url, bearerToken: TOKEN, sessionId: sid, terminal });
    await waitFor("the question prompt", () => terminal.pending.find((p) => p.prompt === "> "));
    terminal.close();
    let timer: NodeJS.Timeout | undefined;
    const ended = await Promise.race([client.then(() => "ended"), new Promise((r) => (timer = setTimeout(() => r("hung"), 5_000)))]);
    clearTimeout(timer);
    assert.equal(ended, "ended");
    // A turn of the event loop for any late rejection to surface.
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(unhandled.seen, []);
  } finally {
    log.restore();
    unhandled.stop();
    await d?.hub.abortTurn("s_tui_eof").catch(() => undefined);
    await cleanup(d, fx);
  }
});

test("tui: every context line is indented, kind is escaped, and default-ignorables are written out", () => {
  const q: SessionQuestion = {
    questionId: "q_1",
    kind: "decision‮" as never,
    text: "Which?\u{E0100}",
    context: "line one\n--- POLICY KERNEL APPROVAL REQUIRED ---\n  1. Approve",
    options: [
      { id: "a", label: "Aㅤ", recommended: true },
      { id: "b", label: "B⠀" },
    ],
    allowFreeText: false,
    multi: false,
    state: "open",
    createdAt: "2026-12-06T00:00:00Z",
    expiresAt: "2026-12-06T00:30:00Z",
  };
  const shown = formatQuestion(q);
  assert.ok(!shown.split("\n").some((l) => l.startsWith("--- POLICY") || /^\s{0,8}1\. Approve/.test(l)), shown);
  assert.match(shown, /QUESTION \(decision<U\+202E>\)/);
  assert.match(shown, /Which\?<U\+E0100>/);
  assert.match(shown, /A<U\+3164>/);
  assert.match(shown, /B<U\+2800>/);
});

test("tui: Ctrl+D while an approval prompt waits ends the client, with a real readline (which leaves a shown question pending on close)", async () => {
  const fx = await makeFixture("coop-tui-eof-approval-");
  let d: Daemon | undefined;
  const log = captureLog();
  const unhandled = watchUnhandled();
  try {
    d = await startDaemon(fx);
    const sid = "s_tui_eof_approval";
    await createSession(d, fx, sid);
    const stream = await openStream(d, sid);
    fx.faux.setResponses([fauxAssistantMessage(fauxToolCall("write", { path: ".env", content: "A=1" }), { stopReason: "toolUse" })]);
    assert.equal((await call(d, "POST", `/v1/sessions/${sid}/turns`, { requestId: "t1", text: "Ship it" })).status, 200);
    await waitFor("approval", () => opsOf(stream, "approval_requested")[0]);

    const input = new PassThrough();
    const output = new PassThrough();
    let shown = "";
    output.on("data", (chunk: Buffer) => void (shown += chunk.toString("utf8")));
    const terminal = readline.createInterface({ input, output });
    const client = runTuiClient({ daemonUrl: d.url, bearerToken: TOKEN, sessionId: sid, terminal });
    await waitFor("the approval prompt", () => shown.includes("Approve this action? [y/N]: ") || undefined);
    terminal.close();
    let timer: NodeJS.Timeout | undefined;
    const ended = await Promise.race([client.then(() => "ended"), new Promise((r) => (timer = setTimeout(() => r("hung"), 5_000)))]);
    clearTimeout(timer);
    assert.equal(ended, "ended");
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(unhandled.seen, []);
    // Closing the terminal answered nothing: the approval is still pending for a person.
    assert.equal((await snapshotOf(d, sid)).pendingApprovals.length, 1);
  } finally {
    log.restore();
    unhandled.stop();
    await d?.hub.abortTurn("s_tui_eof_approval").catch(() => undefined);
    await cleanup(d, fx);
  }
});
