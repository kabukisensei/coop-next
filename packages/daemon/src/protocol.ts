import type { PolicyDecision, WorkflowState } from "@coop/policy";
import type { UserDecisionRequest, UserDecisionResponse } from "@coop/tools-coop";

export interface TranscriptMessage {
  id: string;
  ts: string;
  role: "user" | "assistant" | "system";
  text: string;
}

export interface PendingApproval {
  approvalId: string;
  sessionId: string;
  turnId: string;
  toolName: string;
  args: Record<string, unknown>;
  decision: PolicyDecision;
  createdAt: string;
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
        | { kind: "approval_resolved"; approvalId: string; approved: boolean }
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
        | { kind: "turn_ended"; reason: string; message?: string };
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
}

export interface ApprovalDecisionBody {
  approved: boolean;
  typedPermit?: string;
}

export interface QuestionAnswerBody {
  selectedOptionId?: string;
  freeText?: string;
}
