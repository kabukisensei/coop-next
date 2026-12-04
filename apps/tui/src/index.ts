#!/usr/bin/env node
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import type { StreamFrame } from "@coop/daemon";
import { promptApproval, promptUserQuestion } from "./approval-prompt.ts";
import { formatCoopFooter } from "./branding.ts";
import { applyStreamFrame, createInitialViewState } from "./reducer.ts";

export * from "./reducer.ts";
export * from "./branding.ts";
export * from "./approval-prompt.ts";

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

  rl.close();
}
