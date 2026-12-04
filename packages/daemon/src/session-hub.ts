import crypto from "node:crypto";
import type { CoopSessionRuntime } from "@coop/runtime";
import type { UserDecisionRequest, UserDecisionResponse } from "@coop/tools-coop";
import type {
  ApprovalDecisionBody,
  PendingApproval,
  QuestionAnswerBody,
  SessionSnapshot,
  StreamFrame,
  SubmitTurnRequest,
  TranscriptMessage,
} from "./protocol.ts";

interface ManagedSession {
  runtime: CoopSessionRuntime;
  seq: number;
  messages: TranscriptMessage[];
  seenRequestIds: Set<string>;
  pendingApprovals: Map<string, PendingApproval>;
  pendingQuestions: Map<
    string,
    {
      req: UserDecisionRequest;
      resolve: (res: UserDecisionResponse) => void;
    }
  >;
  subscribers: Set<(frame: StreamFrame) => void>;
}

/**
 * Owns active CoopSessionRuntime instances, enforces idempotent requestIds,
 * manages durable pending approvals / ask_user questions, and streams
 * hello -> snapshot -> delta frames to TUI, Desktop, and CI clients.
 */
export class SessionHub {
  private readonly sessions = new Map<string, ManagedSession>();

  attachRuntime(runtime: CoopSessionRuntime): SessionSnapshot {
    const managed: ManagedSession = {
      runtime,
      seq: 0,
      messages: [],
      seenRequestIds: new Set(),
      pendingApprovals: new Map(),
      pendingQuestions: new Map(),
      subscribers: new Set(),
    };
    this.sessions.set(runtime.sessionId, managed);
    return this.buildSnapshot(managed);
  }

  getSnapshot(sessionId: string): SessionSnapshot | undefined {
    const s = this.sessions.get(sessionId);
    return s ? this.buildSnapshot(s) : undefined;
  }

  watch(sessionId: string, listener: (frame: StreamFrame) => void): () => void {
    const s = this.requireSession(sessionId);
    s.subscribers.add(listener);

    listener({
      type: "hello",
      protocolVersion: 1,
      sessionId,
      serverTime: new Date().toISOString(),
    });
    listener({
      type: "snapshot",
      snapshot: this.buildSnapshot(s),
    });

    return () => {
      s.subscribers.delete(listener);
    };
  }

  /** Idempotent turn submission: duplicate requestIds are ignored cleanly. */
  submitTurn(
    sessionId: string,
    req: SubmitTurnRequest,
  ): { accepted: boolean; duplicate: boolean; messageId?: string } {
    const s = this.requireSession(sessionId);
    if (s.seenRequestIds.has(req.requestId)) {
      return { accepted: true, duplicate: true };
    }
    s.seenRequestIds.add(req.requestId);

    const message: TranscriptMessage = {
      id: `msg_${crypto.randomUUID().slice(0, 8)}`,
      ts: new Date().toISOString(),
      role: "user",
      text: req.text,
    };
    s.messages.push(message);
    this.emitDelta(s, { kind: "message_added", message });
    return { accepted: true, duplicate: false, messageId: message.id };
  }

  /** Queues a PolicyKernel-paused tool call as a durable PendingApproval. */
  async requestToolExecution(
    sessionId: string,
    turnId: string,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<{ executed: boolean; approval?: PendingApproval; result?: unknown }> {
    const s = this.requireSession(sessionId);
    const outcome = await s.runtime.invokeTool(turnId, toolName, args, false);
    if (outcome.executed) {
      this.emitDelta(s, { kind: "workflow_updated", workflow: s.runtime.getWorkflowState() });
      return { executed: true, result: outcome.result };
    }

    if (
      outcome.decision.action === "require_approval" ||
      outcome.decision.action === "require_prod_permit"
    ) {
      const approval: PendingApproval = {
        approvalId: `apr_${crypto.randomUUID().slice(0, 8)}`,
        sessionId,
        turnId,
        toolName,
        args,
        decision: outcome.decision,
        createdAt: new Date().toISOString(),
      };
      s.pendingApprovals.set(approval.approvalId, approval);
      this.emitDelta(s, { kind: "approval_requested", approval });
      return { executed: false, approval };
    }

    return { executed: false };
  }

  /** Resolves a pending approval (validating typedPermit for production mutations). */
  async resolveApproval(
    sessionId: string,
    approvalId: string,
    body: ApprovalDecisionBody,
  ): Promise<{ ok: boolean; error?: string; result?: unknown }> {
    const s = this.requireSession(sessionId);
    const pending = s.pendingApprovals.get(approvalId);
    if (!pending) {
      return { ok: false, error: `Unknown approvalId: ${approvalId}` };
    }

    if (!body.approved) {
      s.pendingApprovals.delete(approvalId);
      this.emitDelta(s, { kind: "approval_resolved", approvalId, approved: false });
      return { ok: true };
    }

    if (pending.decision.action === "require_prod_permit") {
      const expected = pending.decision.requiredPermitPhrase ?? "";
      if (!body.typedPermit || body.typedPermit.trim() !== expected) {
        return {
          ok: false,
          error: `Production permit mismatch. Expected exact phrase: "${expected}"`,
        };
      }
      const target = expected.replace(/^PERMIT PROD\s+/i, "").trim() || "production";
      s.runtime.grantProdPermit(target);
    }

    s.pendingApprovals.delete(approvalId);
    this.emitDelta(s, { kind: "approval_resolved", approvalId, approved: true });

    const outcome = await s.runtime.invokeTool(
      pending.turnId,
      pending.toolName,
      pending.args,
      true,
    );
    this.emitDelta(s, { kind: "workflow_updated", workflow: s.runtime.getWorkflowState() });
    return { ok: true, result: outcome.result };
  }

  /** Creates a durable pending question for ask_user and waits for client answer. */
  createQuestionHandler(sessionId: string) {
    return (req: UserDecisionRequest): Promise<UserDecisionResponse> => {
      const s = this.requireSession(sessionId);
      return new Promise<UserDecisionResponse>((resolve) => {
        s.pendingQuestions.set(req.questionId, { req, resolve });
        this.emitDelta(s, { kind: "question_requested", question: req });
      });
    };
  }

  answerQuestion(
    sessionId: string,
    questionId: string,
    body: QuestionAnswerBody,
  ): { ok: boolean; error?: string; response?: UserDecisionResponse } {
    const s = this.requireSession(sessionId);
    const entry = s.pendingQuestions.get(questionId);
    if (!entry) {
      return { ok: false, error: `Unknown questionId: ${questionId}` };
    }
    const response: UserDecisionResponse = {
      questionId,
      ...(body.selectedOptionId ? { selectedOptionId: body.selectedOptionId } : {}),
      ...(body.freeText ? { freeText: body.freeText } : {}),
      answeredAt: new Date().toISOString(),
    };
    s.pendingQuestions.delete(questionId);
    this.emitDelta(s, { kind: "question_resolved", response });
    entry.resolve(response);
    return { ok: true, response };
  }

  private requireSession(sessionId: string): ManagedSession {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error(`Session not found: ${sessionId}`);
    return s;
  }

  private buildSnapshot(s: ManagedSession): SessionSnapshot {
    return {
      sessionId: s.runtime.sessionId,
      clientId: s.runtime.scope.clientId,
      seq: s.seq,
      workflow: s.runtime.getWorkflowState(),
      messages: [...s.messages],
      pendingApprovals: Array.from(s.pendingApprovals.values()),
      pendingQuestions: Array.from(s.pendingQuestions.values()).map((q) => q.req),
    };
  }

  private emitDelta(
    s: ManagedSession,
    op: Extract<StreamFrame, { type: "delta" }>["op"],
  ): void {
    s.seq += 1;
    const frame: StreamFrame = { type: "delta", seq: s.seq, op };
    for (const sub of s.subscribers) {
      sub(frame);
    }
  }
}
