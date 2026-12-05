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
  messages: TranscriptMessage[];
  pendingApprovals: PendingApproval[];
  pendingQuestions: UserDecisionRequest[];
}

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
        | { kind: "question_resolved"; response: UserDecisionResponse };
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
