#!/usr/bin/env node
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import type { StreamFrame } from "@coop/daemon";
import { promptApproval, promptUserQuestion } from "./approval-prompt.ts";
import { formatCoopFooter } from "./branding.ts";
import { attachQuestionClient, createPromptQueue, type LineReader } from "./question-prompt.ts";
import { runModelCommand, type TuiDaemon } from "./model-commands.ts";
import { applyStreamFrame, createInitialViewState } from "./reducer.ts";

export * from "./reducer.ts";
export * from "./branding.ts";
export * from "./approval-prompt.ts";
export * from "./question-prompt.ts";
export * from "./model-commands.ts";

/** The terminal `runTuiClient` reads from: `readline/promises`' Interface, or a fake in tests. */
export interface TuiTerminal extends LineReader {
  once(event: "close", listener: () => void): unknown;
  close(): void;
  /** A line typed while no prompt waits (readline's "line" event): a command. Optional: a fake may lack it. */
  on?(event: "line", listener: (line: string) => void): unknown;
  off?(event: "line", listener: (line: string) => void): unknown;
}

/**
 * Connects to a session in the terminal. Every prompt (an approval, a first-form question, a charter
 * question) takes one exclusive turn on the terminal: its card, every retry and its post, so at most
 * one card is on screen and waiting, and two prompts never read the same typed line. A withdrawn
 * question's prompt is aborted. Ctrl+D (the terminal closing) ends the client cleanly. A line typed
 * while no card waits is a command (/model, /reasoning, /exit). Blank idle lines are ignored.
 */
export async function runTuiClient(opts: {
  daemonUrl: string;
  bearerToken: string;
  sessionId: string;
  /** Default: a readline interface on stdin/stdout. */
  terminal?: TuiTerminal;
}): Promise<void> {
  const rl: TuiTerminal = opts.terminal ?? readline.createInterface({ input, output, crlfDelay: Infinity });
  const prompts = createPromptQueue(rl);
  let terminalClosed = false;
  let questions: Awaited<ReturnType<typeof attachQuestionClient>> | undefined;
  const closed = new Promise<void>((resolve) =>
    rl.once("close", () => {
      terminalClosed = true;
      prompts.close();
      questions?.close();
      resolve();
    }),
  );
  let state = createInitialViewState();

  const headers = {
    Authorization: `Bearer ${opts.bearerToken}`,
    "Content-Type": "application/json",
  };

  const snapRes = await fetch(
    `${opts.daemonUrl}/v1/sessions/${encodeURIComponent(opts.sessionId)}/snapshot`,
    { headers },
  );
  if (!snapRes.ok) {
    rl.close();
    throw new Error(`Failed to connect to daemon (${snapRes.status})`);
  }
  const initialSnap = await snapRes.json();
  if (terminalClosed) return;
  state = applyStreamFrame(state, { type: "snapshot", snapshot: initialSnap } as StreamFrame);

  // Attached from here on: the agent may ask this client charter questions (numbered options, answered
  // by number or text) until the person closes the input (Ctrl+D). Without it, ask_user is unavailable.
  questions = await attachQuestionClient({
    daemonUrl: opts.daemonUrl,
    bearerToken: opts.bearerToken,
    sessionId: opts.sessionId,
    ask: prompts.ask,
    turn: prompts.exclusive,
  });
  // Handled from the start, and awaited on exit below.
  questions.done.catch(() => undefined);
  if (terminalClosed) {
    questions.close();
    await Promise.allSettled([questions.done]);
    return;
  }

  console.log(
    formatCoopFooter({
      version: "0.1.0",
      sessionName: opts.sessionId,
      model: "openai-codex",
      phase: state.snapshot?.workflow.phase ?? "discover",
      contextPct: 0,
    }),
  );

  // Each prompt and its post in one exclusive turn (fix round 2): no other card prints or reads until
  // this one is answered, so a line typed for one card never answers another.
  const pending = (async () => {
    for (const approval of state.snapshot?.pendingApprovals ?? []) {
      await prompts.exclusive(async (ask) => {
        const body = await promptApproval(approval, { question: (prompt) => ask(prompt) });
        await fetch(
          `${opts.daemonUrl}/v1/sessions/${encodeURIComponent(opts.sessionId)}/approvals/${approval.approvalId}`,
          { method: "POST", headers, body: JSON.stringify(body) },
        );
      });
    }

    for (const q of state.snapshot?.pendingQuestions ?? []) {
      await prompts.exclusive(async (ask) => {
        const body = await promptUserQuestion(q, { question: (prompt) => ask(prompt) });
        await fetch(
          `${opts.daemonUrl}/v1/sessions/${encodeURIComponent(opts.sessionId)}/questions/${q.questionId}`,
          { method: "POST", headers, body: JSON.stringify(body) },
        );
      });
    }
  })().catch((error: unknown) => {
    // Ctrl+D while an approval prompt waits aborts it; anything else is said once.
    if (!terminalClosed && (error as Error)?.name !== "AbortError") console.log(`Prompting stopped: ${(error as Error)?.message ?? String(error)}`);
  });

  // Commands typed while no card waits: /model and /reasoning (the window's picker, in text) and /exit.
  // A line typed while a card waits is that card's: readline hands it to the pending prompt and emits
  // no "line", so a command never takes a card's line and a card never takes a command's. A command
  // runs (and prints) in a turn of its own, so no card prints over its output. A terminal with no
  // "line" events (a test fake) takes no commands.
  const daemon: TuiDaemon = {
    get: async (p) => {
      const res = await fetch(`${opts.daemonUrl}${p}`, { headers });
      return { status: res.status, body: await res.json().catch(() => null) };
    },
    post: async (p, body) => {
      const res = await fetch(`${opts.daemonUrl}${p}`, { method: "POST", headers, body: JSON.stringify(body) });
      return { status: res.status, body: await res.json().catch(() => null) };
    },
  };
  const commands = new Set<Promise<unknown>>();
  const onLine = (raw: string) => {
    const line = raw.trim();
    if (line === "") return;
    const run = prompts
      .exclusive(async () => {
        if (line === "/exit") {
          rl.close();
          return;
        }
        const out = await runModelCommand(line, daemon, opts.sessionId).catch((error: unknown) => [`The daemon could not be reached: ${String(error)}`]);
        console.log((out ?? ["This terminal client runs /model, /reasoning and /exit for now."]).join("\n"));
      })
      .catch(() => undefined) // Ctrl+D while it waits for its turn: dropped
      .finally(() => commands.delete(run));
    commands.add(run);
  };
  rl.on?.("line", onLine);

  await closed;
  rl.off?.("line", onLine);
  // Ctrl+D while a prompt waits rejects it: settled here, never an unhandled rejection.
  await Promise.allSettled([questions.done, pending, ...commands]);
}
