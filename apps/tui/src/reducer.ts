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
  // A delta at or below the seq already held is stale or replayed (fix round 1): it changes nothing.
  if (frame.seq <= state.snapshot.seq) return state;

  const snap = state.snapshot;
  const op = frame.op;
  switch (op.kind) {
    case "message_added":
      return {
        ...state,
        snapshot: {
          ...snap,
          seq: frame.seq,
          messages: [...snap.messages, op.message],
        },
      };
    case "workflow_updated":
      return {
        ...state,
        snapshot: {
          ...snap,
          seq: frame.seq,
          workflow: op.workflow,
        },
      };
    case "approval_requested":
      return {
        ...state,
        snapshot: {
          ...snap,
          seq: frame.seq,
          pendingApprovals: [...snap.pendingApprovals, op.approval],
        },
      };
    case "approval_resolved":
      return {
        ...state,
        snapshot: {
          ...snap,
          seq: frame.seq,
          pendingApprovals: snap.pendingApprovals.filter(
            (a) => a.approvalId !== op.approvalId,
          ),
        },
      };
    case "question_requested":
      return {
        ...state,
        snapshot: {
          ...snap,
          seq: frame.seq,
          pendingQuestions: [...snap.pendingQuestions, op.question],
        },
      };
    case "question_resolved":
      return {
        ...state,
        snapshot: {
          ...snap,
          seq: frame.seq,
          pendingQuestions: snap.pendingQuestions.filter(
            (q) => q.questionId !== op.response.questionId,
          ),
        },
      };
    case "question":
      return {
        ...state,
        snapshot: {
          ...snap,
          seq: frame.seq,
          questions: [...(snap.questions ?? []).filter((q) => q.questionId !== op.question.questionId), op.question],
        },
      };
    case "question_answered":
    case "question_withdrawn":
      return {
        ...state,
        snapshot: {
          ...snap,
          seq: frame.seq,
          questions: (snap.questions ?? []).filter((q) => q.questionId !== op.questionId),
        },
      };
    case "model_changed":
      // In seq order: a change older than the snapshot held is a repeat.
      if (frame.seq <= snap.seq) return state;
      return { ...state, snapshot: { ...snap, seq: frame.seq, model: op.model } };
    default:
      // Ops this client does not render (streaming, tool status, turn end, or newer ones): only seq moves.
      return { ...state, snapshot: { ...snap, seq: frame.seq } };
  }
}
