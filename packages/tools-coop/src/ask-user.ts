import crypto from "node:crypto";
import {
  ASK_KINDS,
  type AskKind,
  type AskOption,
  type AskQuestion,
  type AskResult,
  type RegisteredCoopTool,
  type UserDecisionOption,
  type UserDecisionResponse,
} from "./types.ts";

/** The first `ask_user` form (no `kind`). Still accepted unchanged; the model is taught the charter form only. */
export interface AskUserArgs {
  question: string;
  context: string;
  options: UserDecisionOption[];
  allowFreeText?: boolean;
  recommendedOptionId?: string;
}

/** The charter form of `ask_user` (slice 1d): `kind` is required. */
export interface AskUserCharterArgs {
  kind: AskKind;
  question: string;
  options: { id: string; label: string; detail?: string; recommended?: boolean }[];
  allowFreeText?: boolean;
  multi?: boolean;
  context?: string;
}

export class AskUserValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AskUserValidationError";
  }
}

/** Length caps of a charter question, in characters. */
export const ASK_LIMITS = {
  question: 300,
  label: 80,
  detail: 300,
  context: 1000,
  options: 4,
} as const;

const OPTION_ID = /^[A-Za-z0-9_-]{1,32}$/;

/**
 * Characters a person must never be shown unmarked: controls, format characters (bidi controls,
 * zero-width characters, the soft hyphen, tags), line and paragraph separators, surrogates, private
 * use, spaces other than the ASCII space, and default-ignorable fillers (variation selectors, the
 * combining grapheme joiner, Hangul fillers, the Braille blank). Line feed is allowed in `context` and
 * `detail` only, and checked separately.
 */
const HIDDEN =
  /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Co}   -   　͏ᅟᅠㅤﾠ⠀︀-️\u{E0100}-\u{E01EF}]/u;

/** Model-facing description of `ask_user`: the charter's ask rules, in short. */
export const ASK_USER_DESCRIPTION = [
  "Ask the person one question, only for: kind 'conflict' (two instructions, standards or sources disagree),",
  "'ambiguity' (outcome-changing, not resolvable by inspection) or 'decision' (spend, access, scope, irreversible or",
  "wide blast radius, production, another client, credentials or client data). Never for permission: the policy",
  "kernel asks for approvals itself, and an answer is never an approval. One question, 1-4 options, exactly one",
  "recommended (it is shown first), each with a detail saying what it implies. Returns data: {optionIds?, text?,",
  "decidedBy}, or {unavailable: true} (nobody attached: never wait, continue what does not depend on it, report it),",
  "or {withdrawn: true} (stop the dependent work and say what was left open).",
].join(" ");

function visibleText(value: unknown, field: string, max: number, multiline: boolean): string {
  if (typeof value !== "string") throw new AskUserValidationError(`ask_user: ${field} must be a string.`);
  const text = value.trim();
  if (text === "") throw new AskUserValidationError(`ask_user: ${field} must not be empty.`);
  if (text.length > max) throw new AskUserValidationError(`ask_user: ${field} is longer than ${max} characters.`);
  const checked = multiline ? text.replace(/\n/g, " ") : text;
  if (HIDDEN.test(checked)) {
    throw new AskUserValidationError(
      `ask_user: ${field} holds a ${multiline ? "" : "line break, "}control, invisible or direction character; write plain text.`,
    );
  }
  return text;
}

/** Whether a call is the first `ask_user` form: no `kind`, a `context`, and none of the charter form's fields. */
export function isLegacyAskUserCall(args: Record<string, unknown>): boolean {
  if (args.kind !== undefined || args.multi !== undefined || typeof args.context !== "string") return false;
  const options = Array.isArray(args.options) ? args.options : [];
  return !options.some((o) => o !== null && typeof o === "object" && ("recommended" in o || "detail" in o));
}

/**
 * Validates a charter-form `ask_user` call strictly and returns what a person is shown: `kind`
 * required; one single-line question; 1-4 options with unique ids and labels, exactly one recommended
 * (moved first), each `detail` saying what it implies; with a single option, free text must be
 * allowed (a lone option is a yes/no permission question, which the charter forbids); nothing a
 * person sees may hold a control, invisible or direction character.
 */
export function validateAskUserCharterArgs(raw: unknown): AskQuestion {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new AskUserValidationError("ask_user: arguments must be an object.");
  }
  const args = raw as Record<string, unknown>;
  if (args.kind === undefined) {
    throw new AskUserValidationError(`ask_user: kind is required (${ASK_KINDS.join(", ")}).`);
  }
  if (typeof args.kind !== "string" || !(ASK_KINDS as readonly string[]).includes(args.kind)) {
    throw new AskUserValidationError(`ask_user: kind must be one of ${ASK_KINDS.join(", ")}.`);
  }
  if (args.recommendedOptionId !== undefined) {
    throw new AskUserValidationError("ask_user: mark the recommended option with recommended: true, not recommendedOptionId.");
  }
  const question = visibleText(args.question, "question", ASK_LIMITS.question, false);
  if (!Array.isArray(args.options) || args.options.length < 1 || args.options.length > ASK_LIMITS.options) {
    throw new AskUserValidationError(`ask_user: options must hold 1-${ASK_LIMITS.options} options.`);
  }
  for (const flag of ["allowFreeText", "multi"] as const) {
    if (args[flag] !== undefined && typeof args[flag] !== "boolean") {
      throw new AskUserValidationError(`ask_user: ${flag} must be true or false.`);
    }
  }
  const allowFreeText = args.allowFreeText === true;
  const multi = args.multi === true;
  const ids = new Set<string>();
  const labels = new Set<string>();
  const options: AskOption[] = args.options.map((o: unknown, i: number) => {
    if (o === null || typeof o !== "object" || Array.isArray(o)) {
      throw new AskUserValidationError(`ask_user: options[${i}] must be an object.`);
    }
    const opt = o as Record<string, unknown>;
    if ("tradeoff" in opt) throw new AskUserValidationError(`ask_user: options[${i}] says what it implies in detail, not tradeoff.`);
    if (typeof opt.id !== "string" || !OPTION_ID.test(opt.id)) {
      throw new AskUserValidationError(`ask_user: options[${i}].id must be 1-32 letters, digits, '_' or '-'.`);
    }
    if (ids.has(opt.id)) throw new AskUserValidationError(`ask_user: option id "${opt.id}" is used twice.`);
    ids.add(opt.id);
    const label = visibleText(opt.label, `options[${i}].label`, ASK_LIMITS.label, false);
    const key = label.toLowerCase().replace(/\s+/g, " ");
    if (labels.has(key)) throw new AskUserValidationError(`ask_user: options[${i}].label repeats another option's label.`);
    labels.add(key);
    if (opt.recommended !== undefined && typeof opt.recommended !== "boolean") {
      throw new AskUserValidationError(`ask_user: options[${i}].recommended must be true or false.`);
    }
    const detail = opt.detail === undefined ? undefined : visibleText(opt.detail, `options[${i}].detail`, ASK_LIMITS.detail, true);
    return { id: opt.id, label, ...(detail !== undefined ? { detail } : {}), ...(opt.recommended === true ? { recommended: true as const } : {}) };
  });
  const recommended = options.filter((o) => o.recommended);
  if (recommended.length !== 1) {
    throw new AskUserValidationError("ask_user: exactly one option must be recommended (recommended: true).");
  }
  if (options.length === 1 && !allowFreeText) {
    throw new AskUserValidationError(
      "ask_user: a single option needs allowFreeText: true. A yes/no question about one action is a permission question; make the call instead and the policy kernel asks for approval.",
    );
  }
  const context = args.context === undefined ? undefined : visibleText(args.context, "context", ASK_LIMITS.context, true);
  return {
    kind: args.kind as AskKind,
    question,
    // The recommended option first; the others keep their order.
    options: [recommended[0]!, ...options.filter((o) => !o.recommended)],
    allowFreeText,
    multi,
    ...(context !== undefined ? { context } : {}),
  };
}

const UNAVAILABLE_MESSAGE =
  "Nobody can be asked in this session. Do not wait or ask again: continue only with work that does not depend on the answer, and list this open question in your final report.";

/**
 * Durable decision-escalation tool for pi-durable. The charter form (with `kind`) asks a person through
 * `ctx.askPerson` and returns the answer as data, or `{ unavailable: true }` at once when nobody can be
 * asked. The first form (no `kind`) keeps its old behaviour through `ctx.requestUserDecision`.
 */
export function createAskUserTool(): RegisteredCoopTool<AskUserArgs | AskUserCharterArgs, UserDecisionResponse | AskResult> {
  return {
    contract: {
      name: "ask_user",
      capability: "read",
      // Unsafe replay ensures crash recovery resumes the pending Chord question
      // rather than re-prompting the user twice.
      replay: "unsafe",
    },
    description: ASK_USER_DESCRIPTION,
    async execute(rawArgs, ctx) {
      if (!isLegacyAskUserCall(rawArgs as unknown as Record<string, unknown>)) {
        const question = validateAskUserCharterArgs(rawArgs);
        if (!ctx.askPerson) return { unavailable: true, message: UNAVAILABLE_MESSAGE };
        return ctx.askPerson(question);
      }
      const args = rawArgs as AskUserArgs;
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
