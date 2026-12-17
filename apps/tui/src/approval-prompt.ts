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

/** Longest argument listing an approval card prints; the rest is cut with a count of what was left out. */
export const APPROVAL_ARGS_MAX = 2_000;

/** `text` escaped, with every line after the first indented under the card's value column. */
function indented(text: string): string {
  return escapeShown(text, true).replace(/\n/g, "\n            ");
}

/**
 * The tool's arguments as the card shows them: pretty JSON, escaped and indented, cut at
 * APPROVAL_ARGS_MAX characters. Empty when there are none, so a write or MCP approval shows what it
 * will do and not only the tool's name.
 */
export function formatApprovalArgs(args: Record<string, unknown> | undefined): string {
  if (!args || Object.keys(args).length === 0) return "";
  let json: string;
  try {
    json = JSON.stringify(args, null, 2) ?? "";
  } catch {
    return "(arguments could not be shown)";
  }
  const cut = json.length > APPROVAL_ARGS_MAX
    ? `${json.slice(0, APPROVAL_ARGS_MAX)}\n… ${json.length - APPROVAL_ARGS_MAX} more characters not shown`
    : json;
  return indented(cut);
}

/** Renders a clear at-desk approval or production-permit prompt in the terminal. */
export function promptApproval(approval: PendingApproval, rl: PromptReader): Promise<ApprovalDecisionBody> {
  return inTurn(rl, (reader) => approvalPrompt(approval, reader));
}

async function approvalPrompt(
  approval: PendingApproval,
  rl: { question(prompt: string): Promise<string> },
): Promise<ApprovalDecisionBody> {
  // Every field can carry model-written text (the reason quotes the command as written), so each one
  // goes through escapeShown: a carriage return or an escape sequence cannot redraw the card to show a
  // different command from the one `y` approves, and no line of it can start a line of its own.
  console.log("\n--- POLICY KERNEL APPROVAL REQUIRED ---");
  console.log(`Tool:       ${escapeShown(approval.toolName)}`);
  console.log(`Capability: ${escapeShown(String(approval.decision.effectiveCapability))} (replay: ${escapeShown(String(approval.decision.replay))})`);
  console.log(`Reason:     ${indented(approval.decision.reason)}`);
  if (approval.decision.targets?.length) {
    console.log(`Targets:    ${approval.decision.targets.map((t) => escapeShown(t)).join(", ")}`);
  }
  const args = formatApprovalArgs(approval.args);
  if (args) console.log(`Arguments:  ${args}`);

  if (approval.decision.action === "require_prod_permit") {
    const phrase = approval.decision.requiredPermitPhrase ?? "PERMIT PROD";
    const typed = await rl.question(`Type exact phrase "${escapeShown(phrase)}" to approve (or Enter to deny): `);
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
