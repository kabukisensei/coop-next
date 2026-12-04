import crypto from "node:crypto";
import type {
  RegisteredCoopTool,
  UserDecisionOption,
  UserDecisionResponse,
} from "./types.ts";

export interface AskUserArgs {
  question: string;
  context: string;
  options: UserDecisionOption[];
  allowFreeText?: boolean;
  recommendedOptionId?: string;
}

export class AskUserValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AskUserValidationError";
  }
}

/**
 * Durable decision-escalation tool for pi-durable.
 * Pauses the turn cleanly in Chord state when business rules, data-modeling grain,
 * naming conventions, or ambiguous requirements need Aaron's decision.
 */
export function createAskUserTool(): RegisteredCoopTool<
  AskUserArgs,
  UserDecisionResponse
> {
  return {
    contract: {
      name: "ask_user",
      capability: "read",
      // Unsafe replay ensures crash recovery resumes the pending Chord question
      // rather than re-prompting the user twice.
      replay: "unsafe",
    },
    async execute(args, ctx) {
      if (!args.question?.trim()) {
        throw new AskUserValidationError("ask_user requires a non-empty question.");
      }
      if (!args.context?.trim()) {
        throw new AskUserValidationError(
          "ask_user requires brief context explaining why a decision is needed.",
        );
      }
      if (!Array.isArray(args.options) || args.options.length < 2 || args.options.length > 5) {
        throw new AskUserValidationError(
          "ask_user requires between 2 and 5 concrete options.",
        );
      }
      if (
        args.recommendedOptionId &&
        !args.options.some((o) => o.id === args.recommendedOptionId)
      ) {
        throw new AskUserValidationError(
          `recommendedOptionId "${args.recommendedOptionId}" must match one of the provided option IDs.`,
        );
      }
      if (!ctx.requestUserDecision) {
        throw new AskUserValidationError(
          "No interactive decision handler attached (cannot ask_user in non-interactive mode without a pending-question queue).",
        );
      }

      const questionId = `q_${crypto.randomUUID().slice(0, 8)}`;
      return ctx.requestUserDecision({
        questionId,
        question: args.question.trim(),
        context: args.context.trim(),
        options: args.options,
        allowFreeText: args.allowFreeText ?? true,
        ...(args.recommendedOptionId
          ? { recommendedOptionId: args.recommendedOptionId }
          : {}),
      });
    },
  };
}
