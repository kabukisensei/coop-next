#!/usr/bin/env node
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import type { StreamFrame } from "@coop/daemon";
import { promptApproval, promptUserQuestion } from "./approval-prompt.ts";
import { formatCoopFooter } from "./branding.ts";
import { runModelCommand, type TuiDaemon } from "./model-commands.ts";
import { applyStreamFrame, createInitialViewState } from "./reducer.ts";

export * from "./reducer.ts";
export * from "./branding.ts";
export * from "./approval-prompt.ts";
export * from "./model-commands.ts";

export async function runTuiClient(opts: {
  daemonUrl: string;
  bearerToken: string;
  sessionId: string;
}): Promise<void> {
  const rl = readline.createInterface({ input, output });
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
    throw new Error(`Failed to connect to daemon (${snapRes.status})`);
  }
  const initialSnap = await snapRes.json();
  state = applyStreamFrame(state, { type: "snapshot", snapshot: initialSnap } as StreamFrame);

  console.log(
    formatCoopFooter({
      version: "0.1.0",
      sessionName: opts.sessionId,
      model: "openai-codex",
      phase: state.snapshot?.workflow.phase ?? "discover",
      contextPct: 0,
    }),
  );

  for (const approval of state.snapshot?.pendingApprovals ?? []) {
    const body = await promptApproval(approval, rl);
    await fetch(
      `${opts.daemonUrl}/v1/sessions/${encodeURIComponent(opts.sessionId)}/approvals/${approval.approvalId}`,
      { method: "POST", headers, body: JSON.stringify(body) },
    );
  }

  for (const q of state.snapshot?.pendingQuestions ?? []) {
    const body = await promptUserQuestion(q, rl);
    await fetch(
      `${opts.daemonUrl}/v1/sessions/${encodeURIComponent(opts.sessionId)}/questions/${q.questionId}`,
      { method: "POST", headers, body: JSON.stringify(body) },
    );
  }

  // Commands until /exit or end of input: /model and /reasoning (the window's picker, in text).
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
  for (;;) {
    let line: string;
    try {
      line = (await rl.question("coop> ")).trim();
    } catch {
      break; // input closed
    }
    if (line === "" || line === "/exit") break;
    const out = await runModelCommand(line, daemon, opts.sessionId).catch((error: unknown) => [`The daemon could not be reached: ${String(error)}`]);
    console.log((out ?? ["This terminal client runs /model, /reasoning and /exit for now."]).join("\n"));
  }
  rl.close();
}
