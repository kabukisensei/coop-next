import type { SessionSnapshot, StreamFrame } from "@coop/daemon";

export interface ClientViewState {
  connected: boolean;
  snapshot: SessionSnapshot | null;
}

export function createInitialViewState(): ClientViewState {
  return { connected: false, snapshot: null };
}

/**
 * Pure stream-frame reducer shared by TUI and Desktop renderers.
 * Reconnecting always resets cleanly from a fresh snapshot frame.
 */
export function applyStreamFrame(
  state: ClientViewState,
  frame: StreamFrame,
): ClientViewState {
  if (frame.type === "hello") {
    return { ...state, connected: true };
  }
  if (frame.type === "snapshot") {
    return { connected: true, snapshot: frame.snapshot };
  }
  if (!state.snapshot) return state;

  const snap = state.snapshot;
  switch (frame.op.kind) {
    case "message_added":
      return {
        ...state,
        snapshot: {
          ...snap,
          seq: frame.seq,
          messages: [...snap.messages, frame.op.message],
        },
      };
    case "workflow_updated":
      return {
        ...state,
        snapshot: {
          ...snap,
          seq: frame.seq,
          workflow: frame.op.workflow,
        },
      };
    case "approval_requested":
      return {
        ...state,
        snapshot: {
          ...snap,
          seq: frame.seq,
          pendingApprovals: [...snap.pendingApprovals, frame.op.approval],
        },
      };
    case "approval_resolved":
      return {
        ...state,
        snapshot: {
          ...snap,
          seq: frame.seq,
          pendingApprovals: snap.pendingApprovals.filter(
            (a) => a.approvalId !== frame.op.approvalId,
          ),
        },
      };
    case "question_requested":
      return {
        ...state,
        snapshot: {
          ...snap,
          seq: frame.seq,
          pendingQuestions: [...snap.pendingQuestions, frame.op.question],
        },
      };
    case "question_resolved":
      return {
        ...state,
        snapshot: {
          ...snap,
          seq: frame.seq,
          pendingQuestions: snap.pendingQuestions.filter(
            (q) => q.questionId !== frame.op.response.questionId,
          ),
        },
      };
  }
}
