import type { ModelErrorSummary } from "./model-error.ts";
import type { ArtifactRecord, Hunk, HunkLine } from "@coop/runtime";
import type { PolicyDecision, WorkflowState } from "@coop/policy";
import type { AskKind, AskOption, UserDecisionRequest, UserDecisionResponse } from "@coop/tools-coop";

export interface TranscriptMessage {
  id: string;
  ts: string;
  role: "user" | "assistant" | "system";
  text: string;
  /** A user message sent as a steer (`mode: "steer"`): show it marked as steered. Stored, so it survives a restart. */
  steer?: true;
  /** The attachments the message carried, as chips (display only; the bytes stay in the session store). */
  attachments?: AttachmentChip[];
}

/** An attachment as a client shows it. `name` is display text only, never a path. */
export interface AttachmentChip {
  name: string;
  mediaType: string;
  /** Decoded size in bytes. */
  size: number;
  kind: "image" | "text";
}

/** One attachment of a turn or steer request. */
export interface AttachmentInput {
  /** Display name, 1-128 characters, no path separator, control or bidi character. */
  name: string;
  /** Declared type, e.g. `image/png` or `text/markdown`. Images must match their bytes. */
  mediaType: string;
  /** The bytes, standard padded base64. */
  data: string;
}

/**
 * A steer the daemon accepted that has not reached the model yet. `waiting`: `boundary` (queued for
 * the running run's next boundary, also while an approval is pending if a run is still working) or
 * `approval` (no run was working: the daemon holds it until the person decides and sends it right after
 * the decision; it never answers the approval). It leaves the list when placed (`steer_placed`) or
 * withdrawn (`steer_withdrawn`).
 */
export interface PendingSteer {
  requestId: string;
  messageId: string;
  text: string;
  attachments?: AttachmentChip[];
  acceptedAt: string;
  waiting: "boundary" | "approval";
}

/**
 * A question the agent asked a person (`ask_user`, charter form; slice 1d). Not an approval: it has its
 * own queue, frames and route, and answering it never grants, permits or changes an approval. All text
 * (`text`, `context`, option labels and details) is model output: show it escaped.
 */
export interface SessionQuestion {
  questionId: string;
  kind: AskKind;
  /** The question, one line. */
  text: string;
  context?: string;
  /** 1-4 options, the recommended one first (`recommended: true`). */
  options: AskOption[];
  allowFreeText: boolean;
  multi: boolean;
  state: "open" | "answered" | "withdrawn";
  createdAt: string;
  /** When it is withdrawn if nobody answered (the session idle limit). */
  expiresAt: string;
}

/** A question's answer, as the model receives it. `default`: the person let the recommended option stand. */
export interface QuestionAnswer {
  optionIds?: string[];
  text?: string;
  decidedBy: "person" | "default";
}

/**
 * `POST /v1/sessions/:id/answers`. Exactly one of `optionIds` (ids of the stored question; one unless
 * it is `multi`) and `text` (only if it allows free text), or `decidedBy: "default"` alone (the
 * recommended option, as "Decide for me"). Idempotent by `requestId`.
 */
export interface AnswerQuestionRequest {
  questionId: string;
  requestId: string;
  optionIds?: string[];
  text?: string;
  decidedBy?: "person" | "default";
}

export interface AnswerQuestionResponse {
  accepted: true;
  /** A retry of a `requestId` this session already took: the first answer, nothing sent again. */
  duplicate: boolean;
  questionId: string;
  answer: QuestionAnswer;
}

/** What the verify step found on a change set (`CoopHarness.verifyChangeSet`), as wire text. */
export interface ChangeSetCheckPreview {
  id: string;
  label: string;
  status: "pass" | "warn" | "fail" | "skipped" | "error";
  summary: { text: string; truncated?: true };
  findings: {
    path: { text: string; truncated?: true };
    line?: number;
    severity: "error" | "warning" | "info";
    message: { text: string; truncated?: true };
  }[];
  omittedFindings?: number;
}

export interface ChangeSetPreview {
  hash: string;
  /** The verify step's checks, run before the card is shown. Absent: no check applied to these files. */
  checks?: ChangeSetCheckPreview[];
  /** Every hunk line is present and every wire text value is intact. */
  complete: boolean;
  /** Total hunk lines left out, including gaps the diff library already omitted. */
  omittedLines: number;
  hops: {
    id: string;
    path: string;
    truncated?: true;
    kind: "create" | "modify";
    added: number;
    removed: number;
    approximate: boolean;
    omitted: number;
    formatChange: { text: string; truncated?: true }[];
  }[];
  parts: {
    hopIds: string[];
    continued?: true;
    hunks: (Omit<Hunk, "lines"> & { hopId: string; lines: (HunkLine & { truncated?: true })[] })[];
  }[];
}

export interface ChangeSetDecisionResult {
  hash: string;
  outcome: "applied" | "rejected" | "revised" | "preflight_failed" | "write_failed";
  rejectedHopIds?: string[];
  comment?: { text: string; truncated?: true };
  failedHopId?: string;
  reason?: { text: string; truncated?: true };
  restoredHopIds?: string[];
  rollbackFailures?: {
    path: { text: string; truncated?: true };
    reason: { text: string; truncated?: true };
  }[];
  omittedRollbackFailures?: number;
}

export interface PendingApproval {
  approvalId: string;
  sessionId: string;
  turnId: string;
  toolName: string;
  args: Record<string, unknown>;
  decision: PolicyDecision;
  createdAt: string;
  changeSet?: ChangeSetPreview;
}

export interface SessionSnapshot {
  sessionId: string;
  clientId: string;
  seq: number;
  workflow: WorkflowState;
  /** Completed messages. On a harness session they are rebuilt from the stored conversation. */
  messages: TranscriptMessage[];
  /** A turn is running or waiting for an approval; a new turn would be refused (409). */
  busy: boolean;
  pendingApprovals: PendingApproval[];
  pendingQuestions: UserDecisionRequest[];
  /** Steers accepted and not yet placed or withdrawn (added in slice 1c; older daemons omit it). */
  pendingSteers?: PendingSteer[];
  /** The open charter question, if any: at most one (added in slice 1d; older daemons omit it). */
  questions?: SessionQuestion[];
  /**
   * The model and reasoning level the session's model calls use (added with pi-ai 1.8; older daemons
   * omit it, and so does a session with no model known). Display only: nothing is chosen from it.
   */
  model?: SessionModel;
}

/** A session's model, as the window shows it ("gpt-6.2-sol · medium"). */
export interface SessionModel {
  provider: string;
  modelId: string;
  /** pi-ai's thinking level: `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`. */
  reasoning: string;
}

/**
 * Frames of `GET /v1/sessions/:id/stream` (SSE, one JSON frame per `data:` line): `hello`, then
 * `snapshot`, then deltas in `seq` order. Reconnecting starts again from a fresh snapshot.
 *
 * Compatibility: protocol version 1 only ever gains delta ops and fields. Clients MUST ignore a delta
 * op `kind` (and fields) they do not know, and keep going.
 *
 * Streaming ops (added in version 1, additive):
 * - `assistant_text`: the answer being written. `text` is the whole text so far (replace, do not
 *   append); `messageId` is stable and equals the `message_added` message that completes it. The last
 *   frame of an answer has `final: true` and is followed by its `message_added`. An answer cut off
 *   by an abort is stored as far as it got, so it also ends with a `final` frame holding that partial
 *   text (then `turn_ended` with reason `aborted`); a run that fails before storing anything sends no
 *   `final` frame.
 * - `tool_status`: a tool call's progress: `running`, then `done` or `error` with a one-line `summary`
 *   (a call blocked by the policy is an `error` whose summary carries the policy decision).
 * - `turn_ended`: the turn started by `POST .../turns` is over (`reason`: `answered`, `aborted`, or why
 *   the run failed, e.g. `model_error`); the session accepts a new turn. `message`, when present, is one
 *   line for the person about what to do (e.g. sign in after a `model_error` with no stored login).
 *   `signIn: true` marks that line as the host's sign-in line, the one a client offers Sign in beside;
 *   a client reads that flag, never the words. `error`, after a `model_error` with no sign-in line, is
 *   the error's category from a fixed list and, when the provider's text stated one, its HTTP status;
 *   the provider's own text is never sent.
 *
 * Steer ops (added in slice 1c, additive): `steer_accepted` (a `mode: "steer"` request was accepted;
 * the steer is in `pendingSteers`), `steer_waiting` (it waits behind a pending approval: `message` is a
 * line to show), `steer_placed` (it reached the conversation; its `message_added` carries `steer: true`),
 * `steer_withdrawn` (it never reached the model: Stop, a failed run, or the daemon closing; `reason`
 * says which and `message` says what to do) and `steer_refused` (a steer request was refused with 409:
 * no turn was running to take it; `code` as in the HTTP reply). None of them touches an approval.
 *
 * Question ops (added in slice 1d, additive): `question` (the agent asked a person; `state: "open"`; also
 * in the snapshot's `questions`), `question_answered` (with the answer the model received) and
 * `question_withdrawn` (`reason`: `aborted`, `timeout` or `daemon_closed`; `message`: one line). A
 * question is not an approval: separate frames, answered only on `POST .../answers`. The first form's
 * `question_requested` / `question_resolved` ops are unchanged.
 *
 * Model op (added with the model picker, additive): `model_changed` (`POST .../model` changed the model
 * or reasoning level for the session's next turn; `model` is what the snapshot's `model` field now
 * says). It comes in `seq` order like every delta, so a client holding a later snapshot ignores it.
 */
export type StreamFrame =
  | { type: "hello"; protocolVersion: 1; sessionId: string; serverTime: string }
  | { type: "snapshot"; snapshot: SessionSnapshot }
  | {
      type: "delta";
      seq: number;
      op:
        | { kind: "message_added"; message: TranscriptMessage }
        | { kind: "workflow_updated"; workflow: WorkflowState }
        | { kind: "approval_requested"; approval: PendingApproval }
        | { kind: "approval_resolved"; approvalId: string; approved: boolean; changeSetResult?: ChangeSetDecisionResult }
        | { kind: "question_requested"; question: UserDecisionRequest }
        | { kind: "question_resolved"; response: UserDecisionResponse }
        | { kind: "assistant_text"; messageId: string; text: string; final: boolean }
        | {
            kind: "tool_status";
            callId: string;
            tool: string;
            status: "running" | "done" | "error";
            summary: string;
          }
        | { kind: "turn_ended"; reason: string; message?: string; signIn?: true; error?: ModelErrorSummary }
        | { kind: "steer_accepted"; steer: PendingSteer }
        | { kind: "steer_waiting"; requestId: string; messageId: string; reason: "approval_pending"; message: string }
        | { kind: "steer_placed"; requestId: string; messageId: string }
        | { kind: "steer_withdrawn"; requestId: string; messageId: string; reason: string; message: string }
        | { kind: "steer_refused"; requestId: string; code: string; message: string }
        | { kind: "question"; question: SessionQuestion }
        | { kind: "question_answered"; questionId: string; answer: QuestionAnswer }
        | { kind: "question_withdrawn"; questionId: string; reason: "aborted" | "timeout" | "daemon_closed"; message: string }
        | { kind: "model_changed"; model: SessionModel };
    };

export interface CreateSessionRequest {
  /** Absolute path of a repository holding the client pack `.coop/project.yml`. */
  repoRoot: string;
  /** Resume this session when it exists in the client's storage; create it under this ID otherwise. */
  sessionId?: string;
}

export interface CreateSessionResponse {
  sessionId: string;
  /** True when the session already existed (in this daemon or in storage). */
  resumed: boolean;
  snapshot: SessionSnapshot;
}

export interface SubmitTurnRequest {
  requestId: string;
  text: string;
  /**
   * `turn` (default): start a turn; 409 while one runs, never queued. `steer`: add to the running turn,
   * placed after its current tool calls and before its next model call; 409 (`code: steer_no_turn`)
   * when no turn runs. Never implied: a request without `mode` is a turn.
   */
  mode?: "turn" | "steer";
  /** Images and text documents sent with the message (see docs/DESIGN.md, steer and attachments). */
  attachments?: AttachmentInput[];
}

export interface SubmitTurnResponse {
  accepted: boolean;
  duplicate: boolean;
  messageId?: string;
  /**
   * Steers only: `queued` for a running run's next boundary, or `waiting_for_approval` when the daemon
   * holds it until a pending approval is decided (no run was working to take it).
   */
  steer?: "queued" | "waiting_for_approval";
  /**
   * Duplicates the session's store still knows (added in slice 1c, fix round 1): what became of the
   * first request with this requestId. `pending` (queued, not placed yet), `placed` (in the
   * conversation, being answered), `answered`, `unanswered` (placed, but its run ended without an
   * answer; `reason` says why) or `withdrawn` (it never reached the model: Stop or a failed run;
   * `reason` says which). Nothing is sent again for a duplicate: send it with a new requestId.
   */
  prior?: { status: "pending" | "placed" | "answered" | "unanswered" | "withdrawn"; reason?: string };
}

export interface ApprovalDecisionBody {
  approved: boolean;
  typedPermit?: string;
  /** Required for a change-set decision. */
  changeSetHash?: string;
  rejectedHopIds?: string[];
  comment?: string;
}

export interface QuestionAnswerBody {
  selectedOptionId?: string;
  freeText?: string;
}

/** `POST /v1/sessions/:id/model`: the model and reasoning level for the session's next turn. */
export interface ModelChangeRequest {
  /** A model id of the live catalog for the signed-in account. */
  modelId: string;
  /** A level that model supports, within the effective cap. */
  reasoning: string;
}

export interface ModelChangeResponse {
  ok: true;
  /** What the snapshot's `model` field now says. */
  model: SessionModel;
  /** The pick was saved as the person's choice for this client (`user-config.json`, never the pack). */
  remembered: boolean;
  /** Why it could not be saved, when `remembered` is false. The session still uses the pick. */
  rememberProblem?: string;
  /**
   * The `seq` of the `model_changed` delta this change emitted. Once a client's stream is at or past it,
   * the stream holds this pick or a later change (another client's) that superseded it.
   */
  seq: number;
}

/** Where a value comes from: the built-in default, the client pack, or the person's own settings. */
export type ModelSettingSource = "default" | "pack" | "user";

/** One model the person may pick now, with what the catalog says about it (nothing else: no prices). */
export interface ModelOptionInfo {
  modelId: string;
  /** Reasoning levels the model supports, within the effective cap, lowest first. */
  levels: string[];
  /** Context window in tokens, only when the catalog gives one. */
  contextWindow?: number;
  /** The effective default model for a new session. */
  isDefault: boolean;
}

export interface ModelSettingInfo {
  name: "allow" | "default" | "reasoning_default" | "reasoning_max";
  value: string;
  source: ModelSettingSource;
}

export interface ModelRoleInfo {
  role: "main" | "explorer" | "reviewer" | "light";
  model: string;
  modelSource: ModelSettingSource;
  reasoning: string;
  reasoningSource: ModelSettingSource;
  enabled: boolean;
  enabledSource: ModelSettingSource;
  /** Configuration only: nothing runs this role in this version (every role but main). */
  configurationOnly: boolean;
}

/**
 * `GET /v1/sessions/:id/models`: what the picker offers and the settings it follows, each value with
 * its source. Read only; computed on each request from the live catalog for the signed-in account.
 */
export interface SessionModelsInfo {
  /** The model and level the session's next turn uses (the snapshot's `model`). */
  current?: SessionModel;
  /** A turn runs or waits for an approval: a change is refused (409) until it ends. */
  busy: boolean;
  /** What may be picked now: the account's live catalog, narrowed by the settings. */
  options: ModelOptionInfo[];
  /** Why `options` is empty (nobody signed in, nothing allowed), when it is. */
  unavailable?: string;
  /** The session runs on a fallback for the default, in words: "gpt-6.2-sol unavailable; using gpt-6.1-sol". */
  fallback?: string;
  settings: ModelSettingInfo[];
  roles: ModelRoleInfo[];
  /** Settings that were set and could not apply, each with why. */
  notes: string[];
  /** Where the settings are edited: they are files, not something the window changes. */
  files: { pack: string; user: string };
}

/** A page of the repository's artifact ledger, including rows from all its sessions. */
export interface ArtifactsResponse {
  artifacts: ArtifactRecord[];
  total: number;
  nextCursor?: string;
}

/** `POST /v1/sessions/:id/reflect`: what a reflection queued for a person to approve. */
export interface ReflectSessionResponse {
  /** `model`: the session's model proposed them; `heuristic`: the cue-word fallback did. */
  source: "model" | "heuristic";
  /** Why the model was not used, when the heuristic ran. */
  fallbackReason?: string;
  proposals: LearningInfo[];
  /** Model proposals the checks dropped (no evidence in the person's words, a duplicate, a secret shape). */
  rejected: number;
}

/** A proposed change to the client's modeling rules or memory (`GET /v1/sessions/:id/learnings`). */
export interface LearningInfo {
  id: string;
  /** `.coop/modeling-rules.md` or `memory.md` (the client directory's). */
  targetFile: string;
  action: "add" | "replace" | "remove";
  /** The change as a small diff: `-` the current line, `+` the new one. */
  diff: string;
  rationale: string;
  status: "pending" | "approved" | "rejected";
  /** The person's own words the proposal rests on. */
  evidence?: string;
}
