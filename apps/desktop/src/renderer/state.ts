import type { AttachmentChip, ChangeSetDecisionResult, PendingApproval, PendingSteer, SessionModel, StreamFrame, TranscriptMessage } from "@coop/daemon";
import type { ShownCardRef } from "./keys.ts";
import { displayText } from "./display-text.ts";
import { requestClips } from "./request.ts";

export type ApprovalOutcome = "pending" | "approved" | "declined";

export type ChatItem =
  /** `steer`: a user message sent as a steer and placed in the turn. `attachments`: its chips (display only). */
  | { kind: "message"; id: string; role: "user" | "assistant" | "system"; text: string; streaming: boolean; steer?: true; attachments?: AttachmentChip[] }
  | { kind: "tool"; callId: string; tool: string; status: "running" | "done" | "error"; summary: string }
  /** `expanded`: the person asked to see all of a request too long to show whole (`requestClips`). */
  | { kind: "approval"; approval: PendingApproval; outcome: ApprovalOutcome; dismissed: boolean; expanded?: boolean; review?: ReviewDraft; changeSetResult?: ChangeSetDecisionResult }
  | { kind: "notice"; id: string; tone: "info" | "error"; text: string; signIn?: true };

interface ReviewDraft {
  rejected?: string[];
  expanded?: string[];
  comment?: string;
}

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
  /**
   * A pick this window sent that the daemon has not confirmed yet: the top bar shows it as pending until
   * the stream reports that model (`model_changed`, or a snapshot), the daemon refuses it, or the stream
   * reaches the `seq` the daemon answered with (`seq`, once known): by then the stream holds the pick or a
   * later change that superseded it, and either way it is no longer pending. `pickId` ties the daemon's
   * answer to this pick, so an earlier pick's answer never settles it.
   */
  pendingModel?: PendingPick;
}

export interface PendingPick {
  modelId: string;
  reasoning: string;
  pickId?: string;
  /** The `seq` of the pick's `model_changed`, from the daemon's answer. */
  seq?: number;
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
  | { type: "review-toggle" | "review-expand"; approvalId: string; hopId: string }
  | { type: "review-comment"; approvalId: string; comment: string }
  | { type: "notice"; tone: "info" | "error"; text: string }
  /** The window made a model pick: shown as pending until the stream confirms (or supersedes) it. */
  | { type: "model_pending"; modelId: string; reasoning: string; pickId?: string }
  /** The daemon took the pick: its `model_changed` is at `seq` (absent from an older daemon). */
  | { type: "model_accepted"; pickId: string; seq?: number }
  /** The daemon refused a pick: that pick is no longer pending, and the refusal is a notice. */
  | { type: "model_refused"; text: string; pickId?: string }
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

export function approvalKind(approval: PendingApproval): "prod" | "change-set" | "approval" {
  if (isProductionApproval(approval)) return "prod";
  return approval.changeSet ? "change-set" : "approval";
}

function findApproval(state: ViewState | null, approvalId: string) {
  return state?.items.find((item): item is Extract<ChatItem, { kind: "approval" }> =>
    item.kind === "approval" && item.approval.approvalId === approvalId);
}

export function pendingCard(state: ViewState | null, approvalId: string) {
  const card = findApproval(state, approvalId);
  return card?.outcome === "pending" && !card.dismissed ? card : undefined;
}

function toggle(ids: string[] = [], id: string): string[] {
  return ids.includes(id) ? ids.filter((value) => value !== id) : [...ids, id];
}

function notice(state: ViewState, tone: "info" | "error", text: string, signIn = false): ViewState {
  const id = `notice-${state.notices + 1}`;
  return { ...state, notices: state.notices + 1, items: [...state.items, { kind: "notice", id, tone, text, ...(signIn ? { signIn: true as const } : {}) }] };
}

/** What the window says while a question is open: it has no question card yet (slice A4). */
const QUESTION_NOTICE = "The model asked a question. This version of the app cannot answer questions yet; Stop ends the turn.";

/**
 * A model error whose line the daemon marks as its sign-in line (`signIn: true`): the window offers Sign
 * in right there. The flag decides, never the words: another error's line may say "sign in" too.
 */
export function isSignInEnd(op: { reason: string; message?: string; signIn?: true }): boolean {
  return op.reason === "model_error" && op.signIn === true && typeof op.message === "string";
}

/**
 * Why a turn ended, as one line. `answered` needs none, unless it carries a line of its own (fix round
 * 1: a question left open by the idle limit).
 */
function turnEndLine(reason: string, message: string | undefined): { tone: "info" | "error"; text: string } | undefined {
  if (reason === "answered") return message ? { tone: "info", text: message } : undefined;
  if (reason === "aborted") return { tone: "info", text: "Stopped. The turn was aborted; anything it was waiting on was withdrawn." };
  return { tone: "error", text: `The turn ended: ${reason}${message ? `. ${message}` : ""}` };
}

/** The stream's model is the pick this window is waiting on. */
function confirms(model: SessionModel | undefined, pending: { modelId: string; reasoning: string }): boolean {
  return model !== undefined && model.modelId === pending.modelId && model.reasoning === pending.reasoning;
}

function withoutPending(state: ViewState): ViewState {
  const { pendingModel: _settled, ...rest } = state;
  return rest;
}

/**
 * Settles the pending pick against the stream: confirmed when a model frame (`modelFrame`) reports it;
 * settled either way once the stream is at or past the pick's `seq`. Then the model in use is the pick or
 * a later change by another client, which a notice says.
 */
function settlePick(state: ViewState, modelFrame: boolean): ViewState {
  const p = state.pendingModel;
  if (!p) return state;
  const reached = p.seq !== undefined && state.ready && state.seq >= p.seq;
  if ((modelFrame || reached) && confirms(state.model, p)) return withoutPending(state);
  if (!reached) return state;
  const now = state.model ? `${displayText(state.model.modelId, 130)} · ${displayText(state.model.reasoning, 24)}` : "another model";
  return notice(
    withoutPending(state),
    "info",
    `Your pick ${displayText(p.modelId, 130)} · ${displayText(p.reasoning, 24)} was replaced by a later change from another window or client: the next turn uses ${now}.`,
  );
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
    case "review-toggle":
    case "review-expand":
    case "review-comment": {
      const card = action.type === "review-expand" ? findApproval(state, action.approvalId) : pendingCard(state, action.approvalId);
      if (!card || card.dismissed || approvalKind(card.approval) !== "change-set") return state;
      const review = { ...card.review };
      if (action.type === "review-comment") review.comment = action.comment;
      else {
        if (!card.approval.changeSet?.hops.some((hop) => hop.id === action.hopId)) return state;
        const field = action.type === "review-toggle" ? "rejected" : "expanded";
        review[field] = toggle(review[field], action.hopId);
      }
      return { ...state, items: state.items.map((item) => item === card ? { ...card, review } : item) };
    }
    case "notice":
      return notice(state, action.tone, action.text);
    case "model_pending":
      return { ...state, pendingModel: { modelId: action.modelId, reasoning: action.reasoning, ...(action.pickId !== undefined ? { pickId: action.pickId } : {}) } };
    case "model_accepted": {
      const p = state.pendingModel;
      if (!p || p.pickId !== action.pickId || action.seq === undefined || !Number.isSafeInteger(action.seq)) return state;
      return settlePick({ ...state, pendingModel: { ...p, seq: action.seq } }, false);
    }
    case "model_refused": {
      // Only the refused pick stops being pending: a later pick waits for its own answer.
      const mine = state.pendingModel !== undefined && state.pendingModel.pickId === action.pickId;
      return notice(mine ? withoutPending(state) : state, "error", action.text);
    }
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
    const pending = state.pendingModel ? { pendingModel: state.pendingModel } : {};
    const replaced: ViewState = { ready: true, sessionId: snap.sessionId, seq: snap.seq, busy: snap.busy, items, notices: state.notices, steers, ...(snap.model ? { model: snap.model } : {}), ...pending };
    const settled = settlePick(replaced, true);
    // (Re)connected while a question is open (fix round 1): say so, as when it was asked.
    return (snap.questions?.length ?? 0) > 0 || snap.pendingQuestions.length > 0 ? notice(settled, "info", QUESTION_NOTICE) : settled;
  }
  if (!state.ready || frame.seq <= state.seq) return state;
  const applied = applyDelta(state, frame);
  return settlePick(applied, frame.op.kind === "model_changed");
}

function applyDelta(state: ViewState, frame: Extract<StreamFrame, { type: "delta" }>): ViewState {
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
      // The blocked call's tool line comes first. A staged review has no tool status to follow.
      const withTool = a.changeSet !== undefined || next.items.some((item) => item.kind === "tool" && item.callId === a.turnId)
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
            ? { ...item, outcome: op.approved ? "approved" : "declined", ...(op.changeSetResult ? { changeSetResult: op.changeSetResult } : {}) }
            : item,
        ),
      };
    case "question_requested":
    case "question": // slice 1d's charter question: the card is slice A4; until then, the same notice
      return notice({ ...next, busy: true }, "info", QUESTION_NOTICE);
    case "question_withdrawn":
      // Stop says so in its own turn-end line; the idle limit and a daemon stop are said here.
      if (op.reason === "aborted") return next;
      return notice(
        next,
        "info",
        op.reason === "timeout"
          ? "The question got no answer within the idle limit and was withdrawn; the agent was told to stop the work that depends on it."
          : "The question was withdrawn: the daemon stopped.",
      );
    case "model_changed":
      return { ...next, model: op.model };
    case "turn_ended": {
      const ended: ViewState = {
        ...next,
        busy: false,
        // A placed steer is in the transcript now; withdrawn and refused ones stay until put away.
        steers: next.steers.filter((s) => s.status === "withdrawn" || s.status === "refused"),
        items: next.items.map((item) => (item.kind === "message" && item.streaming ? { ...item, streaming: false } : item)),
      };
      const line = turnEndLine(op.reason, op.message);
      return line ? notice(ended, line.tone, line.text, isSignInEnd(op)) : ended;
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
export function activeCard(state: ViewState): ShownCardRef | null {
  for (const item of state.items) {
    if (item.kind === "approval" && item.outcome === "pending" && !item.dismissed) {
      const kind = approvalKind(item.approval);
      return {
        kind, approvalId: item.approval.approvalId,
        ...(kind !== "change-set" && isClipped(item) ? { clipped: true as const } : {}),
        ...(kind === "change-set" && !item.approval.changeSet?.complete ? { incomplete: true as const } : {}),
        ...(kind === "change-set" && item.review?.rejected?.length ? { hasRejected: true as const } : {}),
      };
    }
  }
  return null;
}

/**
 * Whether an approval may be approved from the window: its card, as last drawn, showed the whole
 * request (it was short enough, or the person had shown all of it). Checked on top of `answerable`.
 */
export function shownWhole(drawn: ViewState | null, approvalId: string): boolean {
  const item = findApproval(drawn, approvalId);
  return item !== undefined && approvalKind(item.approval) === "approval" && !isClipped(item);
}

/**
 * Whether an approval may be answered from the window: it is a pending card in the state last drawn
 * (so the id is one a person saw) and still pending in the live state (so it is not already answered).
 */
export function answerable(drawn: ViewState | null, live: ViewState, approvalId: string): boolean {
  return pendingCard(drawn, approvalId) !== undefined && pendingCard(live, approvalId) !== undefined;
}
