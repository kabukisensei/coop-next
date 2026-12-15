import type { ResolvedScope } from "@coop/config";
import type { CoopToolContract, ExecutionEnv } from "@coop/policy";

export interface UserDecisionOption {
  id: string;
  label: string;
  tradeoff?: string;
}

export interface UserDecisionRequest {
  questionId: string;
  question: string;
  context: string;
  options: UserDecisionOption[];
  allowFreeText: boolean;
  recommendedOptionId?: string;
}

export interface UserDecisionResponse {
  questionId: string;
  selectedOptionId?: string;
  freeText?: string;
  answeredAt: string;
  /** Fix round 1 (legacy form): answered from an earlier answer in this session, nobody was asked. */
  repeated?: true;
  /** Nobody is attached to answer: `freeText` says to continue without it. */
  unavailable?: true;
  /** Withdrawn at the idle limit: `freeText` says to stop the dependent work. */
  withdrawn?: true;
}

/** Why the agent asks a person (operating charter): the only three reasons. */
export const ASK_KINDS = ["conflict", "ambiguity", "decision"] as const;
export type AskKind = (typeof ASK_KINDS)[number];

/** One option of a charter question, as validated: `recommended` is set on exactly one (the first). */
export interface AskOption {
  id: string;
  label: string;
  /** What choosing it implies. */
  detail?: string;
  recommended?: true;
}

/** A validated `ask_user` call (charter form): what a person is shown. All text is model output. */
export interface AskQuestion {
  kind: AskKind;
  question: string;
  /** 1-4 options, the recommended one first. */
  options: AskOption[];
  allowFreeText: boolean;
  multi: boolean;
  context?: string;
}

/**
 * What `ask_user` returns to the model, as data. An answer (`decidedBy: "person"` when the person chose,
 * `"default"` when they let the recommended option stand; `repeated` when the same question was already
 * answered in this session and nobody was asked again), `unavailable` (nobody is attached: never wait),
 * or `withdrawn` (Stop, the idle limit, the daemon closing).
 */
export type AskResult =
  | { optionIds?: string[]; text?: string; decidedBy: "person" | "default"; repeated?: true }
  | { unavailable: true; message: string }
  | { withdrawn: true; reason: string; message: string };

export interface ToolExecContext {
  scope: ResolvedScope;
  env: ExecutionEnv;
  cwd: string;
  /** Reads staged SQL for a jailed path, when a staged version exists. */
  readStagedSql?: (file: string, maxBytes: number) => Promise<string | undefined>;
  /** Records a verified lineage_impact check in Chord workflow state. */
  onLineageVerified?: (target: string) => void;
  /** Durable pause hook (backed by Chord state + daemon endpoint) for ask_user. */
  requestUserDecision?: (req: UserDecisionRequest) => Promise<UserDecisionResponse>;
  /**
   * Asks a person a charter question (`ask_user` with a `kind`). Absent: nobody can be asked here, and
   * `ask_user` answers `{ unavailable: true }` at once.
   */
  askPerson?: (question: AskQuestion) => Promise<AskResult>;
  /** Injectable fetch implementation for deterministic tests. */
  fetchFn?: typeof fetch;
}

export interface RegisteredCoopTool<
  TArgs = Record<string, unknown>,
  TResult = unknown,
> {
  contract: CoopToolContract<TArgs>;
  /** What the model is told the tool does; default a generic line naming its capability. */
  description?: string;
  /** JSON Schema of the model-facing arguments, for tools the runtime has no schema for. */
  parameters?: object;
  execute: (args: TArgs, ctx: ToolExecContext) => Promise<TResult>;
}
