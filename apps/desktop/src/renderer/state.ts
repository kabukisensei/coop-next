import type { PendingApproval, SessionModel, StreamFrame } from "@coop/daemon";
import { displayText } from "./display-text.ts";
import { requestClips } from "./request.ts";

export type ApprovalOutcome = "pending" | "approved" | "declined";

export type ChatItem =
  | { kind: "message"; id: string; role: "user" | "assistant" | "system"; text: string; streaming: boolean }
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

export type ViewAction =
  | { type: "frame"; frame: StreamFrame }
  /** The daemon accepted a turn this window sent, and it has not ended yet. */
  | { type: "turn_started" }
  | { type: "dismiss"; approvalId: string }
  /** Show all of a long request ("Show all"). */
  | { type: "expand"; approvalId: string }
  | { type: "notice"; tone: "info" | "error"; text: string }
  /** The window made a model pick: shown as pending until the stream confirms (or supersedes) it. */
  | { type: "model_pending"; modelId: string; reasoning: string; pickId?: string }
  /** The daemon took the pick: its `model_changed` is at `seq` (absent from an older daemon). */
  | { type: "model_accepted"; pickId: string; seq?: number }
  /** The daemon refused a pick: that pick is no longer pending, and the refusal is a notice. */
  | { type: "model_refused"; text: string; pickId?: string }
  | { type: "disconnected" };

export function initialViewState(): ViewState {
  return { ready: false, sessionId: null, seq: 0, busy: false, items: [], notices: 0 };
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
    const items: ChatItem[] = snap.messages.map((m) => ({ kind: "message", id: m.id, role: m.role, text: m.text, streaming: false }));
    for (const approval of snap.pendingApprovals) items.push({ kind: "approval", approval, outcome: "pending", dismissed: false });
    const pending = state.pendingModel ? { pendingModel: state.pendingModel } : {};
    const replaced: ViewState = { ready: true, sessionId: snap.sessionId, seq: snap.seq, busy: snap.busy, items, notices: state.notices, ...(snap.model ? { model: snap.model } : {}), ...pending };
    return settlePick(replaced, true);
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
          () => ({ kind: "message", id: m.id, role: m.role, text: m.text, streaming: false }),
        ),
      };
    }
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
    case "model_changed":
      return { ...next, model: op.model };
    case "turn_ended": {
      const ended: ViewState = {
        ...next,
        busy: false,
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
