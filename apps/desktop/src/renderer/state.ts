import type { AttachmentChip, PendingApproval, PendingSteer, SessionModel, StreamFrame, TranscriptMessage } from "@coop/daemon";
import { requestClips } from "./request.ts";

export type ApprovalOutcome = "pending" | "approved" | "declined";

export type ChatItem =
  /** `steer`: a user message sent as a steer and placed in the turn. `attachments`: its chips (display only). */
  | { kind: "message"; id: string; role: "user" | "assistant" | "system"; text: string; streaming: boolean; steer?: true; attachments?: AttachmentChip[] }
  | { kind: "tool"; callId: string; tool: string; status: "running" | "done" | "error"; summary: string }
  /** `expanded`: the person asked to see all of a request too long to show whole (`requestClips`). */
  | { kind: "approval"; approval: PendingApproval; outcome: ApprovalOutcome; dismissed: boolean; expanded?: boolean }
  | { kind: "notice"; id: string; tone: "info" | "error"; text: string; signIn?: true };

export interface ViewState {
  /** A snapshot arrived since the stream (re)connected. */
  ready: boolean;
  sessionId: string | null;
  seq: number;
  /** A turn runs or waits for a person: a new turn would be refused (409), so messages queue. */
  busy: boolean;
  items: ChatItem[];
  /** For notice ids. */
  notices: number;
  /**
   * Steers as the daemon reports them (snapshot `pendingSteers`, then `steer_*` deltas), by requestId.
   * Never an approval: a steer answers, grants and withdraws no card.
   */
  steers: SteerState[];
  /** The session's model and reasoning level, from the last snapshot (absent: an older daemon, or none known). */
  model?: SessionModel;
}

/** One steer's state, from the daemon: accepted (queued for a safe point), waiting behind an approval, placed, withdrawn or refused. */
export interface SteerState {
  requestId: string;
  text: string;
  attachments?: AttachmentChip[];
  status: "accepted" | "waiting" | "placed" | "withdrawn" | "refused";
  /** The daemon's line for the person (waiting, withdrawn, refused), verbatim. */
  message?: string;
  /** Refused: `steer_no_turn` or `steer_turn_ended`. Withdrawn: why (`aborted`, `run_failed`, ...). */
  code?: string;
}

export type ViewAction =
  | { type: "frame"; frame: StreamFrame }
  /** The daemon accepted a turn this window sent, and it has not ended yet. */
  | { type: "turn_started" }
  | { type: "dismiss"; approvalId: string }
  /** Show all of a long request ("Show all"). */
  | { type: "expand"; approvalId: string }
  | { type: "notice"; tone: "info" | "error"; text: string }
  /** The person put a withdrawn or refused steer's row away. */
  | { type: "forget_steer"; requestId: string }
  | { type: "disconnected" };

export function initialViewState(): ViewState {
  return { ready: false, sessionId: null, seq: 0, busy: false, items: [], notices: 0, steers: [] };
}

/** The production card: the kernel wants a production go-ahead, which this app can never give. */
export function isProductionApproval(approval: PendingApproval): boolean {
  return approval.decision.action === "require_prod_permit";
}

function notice(state: ViewState, tone: "info" | "error", text: string, signIn = false): ViewState {
  const id = `notice-${state.notices + 1}`;
  return { ...state, notices: state.notices + 1, items: [...state.items, { kind: "notice", id, tone, text, ...(signIn ? { signIn: true as const } : {}) }] };
}

/** A model error whose line is the daemon's sign-in message: the window offers Sign in right there. */
export function isSignInEnd(reason: string, message: string | undefined): boolean {
  return reason === "model_error" && typeof message === "string" && /\bsign[- ]in\b/i.test(message);
}

/** Why a turn ended, as one line; `answered` needs none. */
function turnEndLine(reason: string, message: string | undefined): { tone: "info" | "error"; text: string } | undefined {
  if (reason === "answered") return undefined;
  if (reason === "aborted") return { tone: "info", text: "Stopped. The turn was aborted; anything it was waiting on was withdrawn." };
  return { tone: "error", text: `The turn ended: ${reason}${message ? `. ${message}` : ""}` };
}

function upsert(items: ChatItem[], match: (item: ChatItem) => boolean, next: (prev: ChatItem | undefined) => ChatItem): ChatItem[] {
  const index = items.findIndex(match);
  if (index < 0) return [...items, next(undefined)];
  const copy = items.slice();
  copy[index] = next(items[index]);
  return copy;
}

/**
 * The renderer's state: a pure function of the stream frames (and a few local actions). A snapshot
 * replaces everything; a delta at or below the current seq is a repeat and is ignored.
 */
export function reduce(state: ViewState, action: ViewAction): ViewState {
  switch (action.type) {
    case "turn_started":
      return { ...state, busy: true };
    case "dismiss":
      return {
        ...state,
        items: state.items.map((item) =>
          item.kind === "approval" && item.approval.approvalId === action.approvalId ? { ...item, dismissed: true } : item,
        ),
      };
    case "expand":
      return {
        ...state,
        items: state.items.map((item) =>
          item.kind === "approval" && item.approval.approvalId === action.approvalId ? { ...item, expanded: true } : item,
        ),
      };
    case "notice":
      return notice(state, action.tone, action.text);
    case "forget_steer":
      return { ...state, steers: state.steers.filter((s) => s.requestId !== action.requestId) };
    case "disconnected":
      return { ...state, ready: false };
    case "frame":
      return applyFrame(state, action.frame);
  }
}

function applyFrame(state: ViewState, frame: StreamFrame): ViewState {
  if (frame.type === "hello") return { ...state, sessionId: frame.sessionId };
  if (frame.type === "snapshot") {
    const snap = frame.snapshot;
    const items: ChatItem[] = snap.messages.map(messageItem);
    for (const approval of snap.pendingApprovals) items.push({ kind: "approval", approval, outcome: "pending", dismissed: false });
    // Older daemons send no pendingSteers. What the snapshot does not hold was placed (it is in the
    // messages) or never reached the model.
    const steers = (snap.pendingSteers ?? []).map(pendingSteer);
    return { ready: true, sessionId: snap.sessionId, seq: snap.seq, busy: snap.busy, items, notices: state.notices, steers, ...(snap.model ? { model: snap.model } : {}) };
  }
  if (!state.ready || frame.seq <= state.seq) return state;
  const next = { ...state, seq: frame.seq };
  const op = frame.op;
  switch (op.kind) {
    case "message_added": {
      const m = op.message;
      return {
        ...next,
        items: upsert(
          next.items,
          (item) => item.kind === "message" && item.id === m.id,
          () => messageItem(m),
        ),
      };
    }
    case "steer_accepted":
      return { ...next, steers: upsertSteer(next.steers, op.steer.requestId, (prev) => ({ ...pendingSteer(op.steer), ...(prev?.message && op.steer.waiting === "approval" ? { message: prev.message } : {}) })) };
    case "steer_waiting":
      return { ...next, steers: upsertSteer(next.steers, op.requestId, (prev) => ({ requestId: op.requestId, text: prev?.text ?? "", ...(prev?.attachments ? { attachments: prev.attachments } : {}), status: "waiting", message: op.message })) };
    case "steer_placed":
      return { ...next, steers: upsertSteer(next.steers, op.requestId, (prev) => ({ requestId: op.requestId, text: prev?.text ?? "", ...(prev?.attachments ? { attachments: prev.attachments } : {}), status: "placed" })) };
    case "steer_withdrawn":
      return {
        ...next,
        steers: upsertSteer(next.steers, op.requestId, (prev) => ({ requestId: op.requestId, text: prev?.text ?? "", ...(prev?.attachments ? { attachments: prev.attachments } : {}), status: "withdrawn", message: op.message, code: op.reason })),
      };
    case "steer_refused":
      return {
        ...next,
        steers: upsertSteer(next.steers, op.requestId, (prev) => ({ requestId: op.requestId, text: prev?.text ?? "", status: "refused", message: op.message, code: op.code })),
      };
    case "assistant_text":
      return {
        ...next,
        busy: true,
        items: upsert(
          next.items,
          (item) => item.kind === "message" && item.id === op.messageId,
          () => ({ kind: "message", id: op.messageId, role: "assistant", text: op.text, streaming: !op.final }),
        ),
      };
    case "tool_status":
      return {
        ...next,
        busy: true,
        items: upsert(
          next.items,
          (item) => item.kind === "tool" && item.callId === op.callId,
          () => ({ kind: "tool", callId: op.callId, tool: op.tool, status: op.status, summary: op.summary }),
        ),
      };
    case "approval_requested": {
      const a = op.approval;
      // The blocked call's tool line comes first, as in the stream it belongs to; its status follows.
      const withTool = next.items.some((item) => item.kind === "tool" && item.callId === a.turnId)
        ? next.items
        : [...next.items, { kind: "tool" as const, callId: a.turnId, tool: a.toolName, status: "running" as const, summary: "" }];
      return {
        ...next,
        busy: true,
        items: upsert(
          withTool,
          (item) => item.kind === "approval" && item.approval.approvalId === a.approvalId,
          () => ({ kind: "approval", approval: a, outcome: "pending", dismissed: false }),
        ),
      };
    }
    case "approval_resolved":
      return {
        ...next,
        items: next.items.map((item) =>
          item.kind === "approval" && item.approval.approvalId === op.approvalId && item.outcome === "pending"
            ? { ...item, outcome: op.approved ? "approved" : "declined" }
            : item,
        ),
      };
    case "question_requested":
      return notice(
        { ...next, busy: true },
        "info",
        "The model asked a question. This version of the app cannot answer questions yet; Stop ends the turn.",
      );
    case "turn_ended": {
      const ended: ViewState = {
        ...next,
        busy: false,
        // A placed steer is in the transcript now; withdrawn and refused ones stay until put away.
        steers: next.steers.filter((s) => s.status === "withdrawn" || s.status === "refused"),
        items: next.items.map((item) => (item.kind === "message" && item.streaming ? { ...item, streaming: false } : item)),
      };
      const line = turnEndLine(op.reason, op.message);
      return line ? notice(ended, line.tone, line.text, isSignInEnd(op.reason, op.message)) : ended;
    }
    default:
      // workflow_updated, question_resolved, and ops added later: nothing to draw in A1.
      return next;
  }
}

/** A transcript message as a chat item: its text, and for a user message its steer mark and chips. */
function messageItem(m: TranscriptMessage): ChatItem {
  return {
    kind: "message",
    id: m.id,
    role: m.role,
    text: m.text,
    streaming: false,
    ...(m.steer === true ? { steer: true as const } : {}),
    ...(Array.isArray(m.attachments) && m.attachments.length > 0 ? { attachments: m.attachments } : {}),
  };
}

function pendingSteer(p: PendingSteer): SteerState {
  return {
    requestId: p.requestId,
    text: p.text,
    ...(Array.isArray(p.attachments) && p.attachments.length > 0 ? { attachments: p.attachments } : {}),
    status: p.waiting === "approval" ? "waiting" : "accepted",
  };
}

function upsertSteer(steers: SteerState[], requestId: string, next: (prev: SteerState | undefined) => SteerState): SteerState[] {
  const index = steers.findIndex((s) => s.requestId === requestId);
  if (index < 0) return [...steers, next(undefined)];
  const copy = steers.slice();
  copy[index] = next(steers[index]);
  return copy;
}

/** A card whose request is too long to show whole, and that the person has not asked to see all of. */
export function isClipped(item: Extract<ChatItem, { kind: "approval" }>): boolean {
  return item.expanded !== true && requestClips(item.approval);
}

/**
 * The card the keyboard acts on: the oldest pending approval that was not dismissed. `clipped` is set
 * while its request is cut short on the card: then nothing may approve it.
 */
export function activeCard(state: ViewState): { kind: "approval" | "prod"; approvalId: string; clipped?: true } | null {
  for (const item of state.items) {
    if (item.kind === "approval" && item.outcome === "pending" && !item.dismissed) {
      return { kind: isProductionApproval(item.approval) ? "prod" : "approval", approvalId: item.approval.approvalId, ...(isClipped(item) ? { clipped: true as const } : {}) };
    }
  }
  return null;
}

/**
 * Whether an approval may be approved from the window: its card, as last drawn, showed the whole
 * request (it was short enough, or the person had shown all of it). Checked on top of `answerable`.
 */
export function shownWhole(drawn: ViewState | null, approvalId: string): boolean {
  const item = drawn?.items.find((i) => i.kind === "approval" && i.approval.approvalId === approvalId);
  return item?.kind === "approval" && !isClipped(item);
}

/**
 * Whether an approval may be answered from the window: it is a pending card in the state last drawn
 * (so the id is one a person saw) and still pending in the live state (so it is not already answered).
 */
export function answerable(drawn: ViewState | null, live: ViewState, approvalId: string): boolean {
  const pending = (state: ViewState) =>
    state.items.some((item) => item.kind === "approval" && item.outcome === "pending" && item.approval.approvalId === approvalId);
  return drawn !== null && pending(drawn) && pending(live);
}
