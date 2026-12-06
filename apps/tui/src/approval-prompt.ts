import type { ApprovalDecisionBody, PendingApproval, QuestionAnswerBody } from "@coop/daemon";
import type { UserDecisionRequest } from "@coop/tools-coop";
import { escapeShown, type PromptTurn } from "./question-prompt.ts";

/**
 * Where a prompt reads its lines: a plain reader, or the terminal's prompt queue. Given the queue, the
 * whole prompt (card and read) runs in one exclusive turn (fix round 2), so no other card prints or
 * reads in between.
 */
export interface PromptReader {
  question(prompt: string): Promise<string>;
  exclusive?: PromptTurn;
}

/** Runs `body` with `rl`, in one exclusive turn when `rl` is the terminal's prompt queue. */
function inTurn<T>(rl: PromptReader, body: (rl: { question(prompt: string): Promise<string> }) => Promise<T>): Promise<T> {
  return rl.exclusive ? rl.exclusive((ask) => body({ question: (prompt) => ask(prompt) })) : body(rl);
}

/** Renders a clear at-desk approval or production-permit prompt in the terminal. */
export function promptApproval(approval: PendingApproval, rl: PromptReader): Promise<ApprovalDecisionBody> {
  return inTurn(rl, (reader) => approvalPrompt(approval, reader));
}

async function approvalPrompt(
  approval: PendingApproval,
  rl: { question(prompt: string): Promise<string> },
): Promise<ApprovalDecisionBody> {
  console.log("\n--- POLICY KERNEL APPROVAL REQUIRED ---");
  console.log(`Tool:       ${approval.toolName}`);
  console.log(`Capability: ${approval.decision.effectiveCapability} (replay: ${approval.decision.replay})`);
  console.log(`Reason:     ${approval.decision.reason}`);
  if (approval.decision.targets?.length) {
    console.log(`Targets:    ${approval.decision.targets.join(", ")}`);
  }

  if (approval.decision.action === "require_prod_permit") {
    const phrase = approval.decision.requiredPermitPhrase ?? "PERMIT PROD";
    const typed = await rl.question(`Type exact phrase "${phrase}" to approve (or Enter to deny): `);
    return typed.trim() === phrase
      ? { approved: true, typedPermit: typed.trim() }
      : { approved: false };
  }

  const answer = await rl.question("Approve this action? [y/N]: ");
  return { approved: /^y(es)?$/i.test(answer.trim()) };
}

/** Renders a structured ask_user decision prompt with numbered options + free-text fallback. */
export function promptUserQuestion(q: UserDecisionRequest, rl: PromptReader): Promise<QuestionAnswerBody> {
  return inTurn(rl, (reader) => userQuestionPrompt(q, reader));
}

async function userQuestionPrompt(
  q: UserDecisionRequest,
  rl: { question(prompt: string): Promise<string> },
): Promise<QuestionAnswerBody> {
  // Model output (fix round 1): every hidden character written out, every context line indented.
  console.log(`\n--- DECISION NEEDED: ${escapeShown(q.question)} ---`);
  console.log(`Context: ${escapeShown(q.context, true).replace(/\n/g, "\n         ")}`);
  q.options.forEach((opt, i) => {
    const rec = opt.id === q.recommendedOptionId ? " [Recommended]" : "";
    const trade = opt.tradeoff ? ` — ${escapeShown(opt.tradeoff)}` : "";
    console.log(`  ${i + 1}. ${escapeShown(opt.label)}${rec}${trade}`);
  });

  const raw = (await rl.question("Select option number (or type custom answer): ")).trim();
  const idx = Number.parseInt(raw, 10) - 1;
  if (!Number.isNaN(idx) && idx >= 0 && idx < q.options.length) {
    return { selectedOptionId: q.options[idx]!.id };
  }
  return { freeText: raw };
}
