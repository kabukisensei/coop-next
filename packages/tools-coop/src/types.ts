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
}

export interface ToolExecContext {
  scope: ResolvedScope;
  env: ExecutionEnv;
  cwd: string;
  /** Records a verified lineage_impact check in Chord workflow state. */
  onLineageVerified?: (target: string) => void;
  /** Durable pause hook (backed by Chord state + daemon endpoint) for ask_user. */
  requestUserDecision?: (req: UserDecisionRequest) => Promise<UserDecisionResponse>;
  /** Injectable fetch implementation for deterministic tests. */
  fetchFn?: typeof fetch;
}

export interface RegisteredCoopTool<
  TArgs = Record<string, unknown>,
  TResult = unknown,
> {
  contract: CoopToolContract<TArgs>;
  /** JSON Schema of the model-facing arguments, for tools the runtime has no schema for. */
  parameters?: object;
  execute: (args: TArgs, ctx: ToolExecContext) => Promise<TResult>;
}
