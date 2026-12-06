#!/usr/bin/env node
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import type { StreamFrame } from "@coop/daemon";
import { promptApproval, promptUserQuestion } from "./approval-prompt.ts";
import { formatCoopFooter } from "./branding.ts";
import { attachQuestionClient, createPromptQueue, type LineReader } from "./question-prompt.ts";
import { applyStreamFrame, createInitialViewState } from "./reducer.ts";

export * from "./reducer.ts";
export * from "./branding.ts";
export * from "./approval-prompt.ts";
export * from "./question-prompt.ts";

/** The terminal `runTuiClient` reads from: `readline/promises`' Interface, or a fake in tests. */
export interface TuiTerminal extends LineReader {
  once(event: "close", listener: () => void): unknown;
  close(): void;
}

/**
 * Connects to a session in the terminal. Every prompt (an approval, a first-form question, a charter
 * question) goes through one queue, so two prompts never read the same typed line. A withdrawn
 * question's prompt is aborted. Ctrl+D (the terminal closing) ends the client cleanly.
 */
export async function runTuiClient(opts: {
  daemonUrl: string;
  bearerToken: string;
  sessionId: string;
  /** Default: a readline interface on stdin/stdout. */
  terminal?: TuiTerminal;
}): Promise<void> {
  const rl: TuiTerminal = opts.terminal ?? readline.createInterface({ input, output });
  let terminalClosed = false;
  const closed = new Promise<void>((resolve) =>
    rl.once("close", () => {
      terminalClosed = true;
      resolve();
    }),
  );
  const prompts = createPromptQueue(rl);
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
  state = applyStreamFrame(state, { type: "snapshot", snapshot: initialSnap } as StreamFrame);

  // Attached from here on: the agent may ask this client charter questions (numbered options, answered
  // by number or text) until the person closes the input (Ctrl+D). Without it, ask_user is unavailable.
  const questions = await attachQuestionClient({
    daemonUrl: opts.daemonUrl,
    bearerToken: opts.bearerToken,
    sessionId: opts.sessionId,
    ask: prompts.ask,
  });
  // Handled from the start, and awaited on exit below.
  questions.done.catch(() => undefined);

  console.log(
    formatCoopFooter({
      version: "0.1.0",
      sessionName: opts.sessionId,
      model: "openai-codex",
      phase: state.snapshot?.workflow.phase ?? "discover",
      contextPct: 0,
    }),
  );

  const pending = (async () => {
    for (const approval of state.snapshot?.pendingApprovals ?? []) {
      const body = await promptApproval(approval, prompts);
      await fetch(
        `${opts.daemonUrl}/v1/sessions/${encodeURIComponent(opts.sessionId)}/approvals/${approval.approvalId}`,
        { method: "POST", headers, body: JSON.stringify(body) },
      );
    }

    for (const q of state.snapshot?.pendingQuestions ?? []) {
      const body = await promptUserQuestion(q, prompts);
      await fetch(
        `${opts.daemonUrl}/v1/sessions/${encodeURIComponent(opts.sessionId)}/questions/${q.questionId}`,
        { method: "POST", headers, body: JSON.stringify(body) },
      );
    }
  })().catch((error: unknown) => {
    // Ctrl+D while an approval prompt waits aborts it; anything else is said once.
    if (!terminalClosed && (error as Error)?.name !== "AbortError") console.log(`Prompting stopped: ${(error as Error)?.message ?? String(error)}`);
  });

  await closed;
  prompts.close();
  questions.close();
  // Ctrl+D while a prompt waits rejects it: settled here, never an unhandled rejection.
  await Promise.allSettled([questions.done, pending]);
}
