import type { AttachmentChip } from "@coop/daemon";
import type { AttachmentView, CoopBridge, DaemonResponse } from "../shared/bridge.ts";
import type { SteerState, ViewState } from "./state.ts";

/**
 * The message being written: its attachments as chips. The host holds the bytes (main/attach.ts); the
 * page holds ids. A refused chip (red, with the daemon's reason) is shown, and never sent.
 */
export class Draft {
  chips: AttachmentView[] = [];

  /** Adds chips the host answered (a repeated id is not added twice). */
  add(views: AttachmentView[]): void {
    for (const v of views) if (!this.chips.some((c) => c.id === v.id)) this.chips.push(v);
  }

  /** Removes a chip; returns it (the page then tells the host to forget it). */
  remove(id: string): AttachmentView | undefined {
    const chip = this.chips.find((c) => c.id === id);
    this.chips = this.chips.filter((c) => c.id !== id);
    return chip;
  }

  /** The ids the host counts against the per-message limits: the chips it holds (not the refused ones). */
  ids(): string[] {
    return this.chips.filter((c) => !c.refused).map((c) => c.id);
  }

  /** Takes the chips that go with the message being sent and empties the draft. Refused chips are dropped, never sent. */
  take(): AttachmentView[] {
    const sendable = this.chips.filter((c) => !c.refused);
    this.chips = [];
    return sendable;
  }
}

/**
 * Pickers (the file or folder dialog) on top of the window, counted from when one opens to when it
 * closes: while one is open no key or click acts on the page. Not while the files picked in it are read
 * after it closed: Stop, Send and the approvals are the person's again then.
 */
export class Dialogs {
  private count = 0;

  get open(): boolean {
    return this.count > 0;
  }

  /** Runs `dialog` with the window under it; `changed` (a redraw) runs when it opens and when it closes. */
  async around<T>(dialog: () => Promise<T>, changed: () => void): Promise<T> {
    this.count++;
    changed();
    try {
      return await dialog();
    } finally {
      this.count--;
      changed();
    }
  }
}

/**
 * The file picker (`+`, Ctrl+U): the dialog, under `dialogs`, answers an id for what was picked (never a
 * path); the host then reads those files, with the window free again. `draftIds` is asked after the
 * dialog, so the limits count what the message holds then.
 */
export async function pickFiles(
  bridge: Pick<CoopBridge, "attachPick" | "attachPicked">,
  dialogs: Dialogs,
  changed: () => void,
  draftIds: () => string[],
): Promise<AttachmentView[]> {
  const picked = await dialogs.around(() => bridge.attachPick(), changed);
  return picked ? bridge.attachPicked(picked, draftIds()) : [];
}

/**
 * What a send in the composer does. `send` (Enter, the Send/Queue button): a turn when the session is
 * free, otherwise the client-side queue, as before. `steer` (Alt+Enter, the Steer button): a steer, only
 * while a turn runs; never otherwise, and never while a dialog is on top. A steer is never the default.
 */
export type SendPath = "turn" | "queue" | "steer" | "none";

export function sendPath(action: "send" | "steer", s: { open: boolean; ready: boolean; busy: boolean; queueing: boolean; dialog: boolean }): SendPath {
  if (!s.open || s.dialog) return "none";
  if (action === "steer") return s.ready && s.busy ? "steer" : "none";
  return s.busy || s.queueing ? "queue" : "turn";
}

/**
 * Enter or Send/Queue: the composer's text and the draft's chips as a new message (`outbox.submit`
 * sends or queues it), or with no text a retry of the queue. Nothing at all while no session is open
 * or a dialog is on top: the draft keeps its chips. The caller empties the composer on "submitted".
 */
export function sendDraft(
  p: Parameters<typeof sendPath>[1],
  text: string,
  draft: Draft,
  outbox: { submit(text: string, attachments: AttachmentView[]): void; retry(): void },
): "submitted" | "retried" | "none" {
  if (sendPath("send", p) === "none") return "none";
  if (!text) {
    outbox.retry();
    return "retried";
  }
  // The attachments go with the message, also while it waits in the queue.
  outbox.submit(text, draft.take());
  return "submitted";
}

/**
 * Whether a paste event in the composer asks the host for the clipboard's image: a real paste (not an
 * event the page made, `isTrusted`), of an image, with no text (text stays text). The host checks the
 * paste again for itself (main/paste-gate.ts) before it reads the clipboard.
 */
export function pastedImageOnly(event: {
  isTrusted: boolean;
  clipboardData: { types: ArrayLike<string>; items: ArrayLike<{ kind: string; type: string }> } | null;
}): boolean {
  const data = event.clipboardData;
  if (!event.isTrusted || !data) return false;
  const image = Array.from(data.items).some((item) => item.kind === "file" && item.type.startsWith("image/"));
  return image && !Array.from(data.types).includes("text/plain");
}

/** The key shown in the Steer button: ⌥↵ on macOS, Alt+↵ elsewhere. */
export function steerKeyLabel(platform: string): string {
  return /^mac/i.test(platform) ? "⌥↵" : "Alt+↵";
}

/** A steer this window sent, with what it needs to send it again as a new message. */
export interface LocalSteer {
  requestId: string;
  text: string;
  attachments: AttachmentView[];
  /** `sending`: no answer yet. `sent`: the daemon took it (200). `refused`: any other answer. */
  status: "sending" | "sent" | "refused";
  code?: string;
  message?: string;
}

/** One row of the running strip's steer list. */
export interface SteerRow {
  requestId: string;
  text: string;
  /** Chip names, sizes and kinds (display only). */
  attachments: Array<Pick<AttachmentChip, "name" | "size" | "kind">>;
  status: "sending" | "accepted" | "waiting" | "placed" | "withdrawn" | "refused";
  message?: string;
  code?: string;
  /** Refused, and this window still has its words and attachments: "Send as a new message" and "Queue it". */
  canResend: boolean;
}

function answerOf(res: DaemonResponse): { code?: string; message: string } {
  const body = res.body as { error?: unknown; code?: unknown } | null;
  const message = typeof body?.error === "string" ? body.error : `not sent (${res.status || "no answer"})`;
  return { ...(typeof body?.code === "string" ? { code: body.code } : {}), message };
}

/**
 * The steers this window sent, until their fate is known. The daemon's states (`ViewState.steers`,
 * from the snapshot and the stream, in seq order) win over what this window knows from the HTTP reply;
 * the reply and the stream travel separately and may arrive in either order. Nothing here sends: a
 * refused steer is offered as "Send as a new message" and "Queue it", and goes only when one is pressed.
 */
export class SteerBook {
  items: LocalSteer[] = [];

  start(requestId: string, text: string, attachments: AttachmentView[]): void {
    this.items.push({ requestId, text, attachments, status: "sending" });
  }

  /**
   * The daemon's answer. 200: sent; its fate comes from the stream. If the turn is already over when the
   * answer comes (`busy` false), the stream has told it all: nothing is kept. Anything else: refused,
   * with the daemon's code and line, kept for the person to send again or put away.
   */
  reply(requestId: string, res: DaemonResponse, busy: boolean): void {
    const item = this.items.find((s) => s.requestId === requestId);
    if (!item) return;
    if (res.status === 200) {
      if (busy) item.status = "sent";
      else this.items = this.items.filter((s) => s !== item);
      return;
    }
    const { code, message } = answerOf(res);
    item.status = "refused";
    item.message = message;
    if (code) item.code = code;
    else delete item.code;
  }

  /** A turn ended: what was sent is placed (in the transcript) or withdrawn (the stream's row says so). */
  turnEnded(): void {
    this.items = this.items.filter((s) => s.status !== "sent");
  }

  /**
   * A snapshot (a reconnect): a steer the daemon took (`sent`) that it no longer holds as pending was
   * placed or withdrawn while the stream was away, so it is dropped here too. One still sending, or
   * refused (kept for the person to send again), stays.
   */
  sync(snapshot: { pendingSteers?: ReadonlyArray<{ requestId: string }> }): void {
    const pending = new Set((snapshot.pendingSteers ?? []).map((s) => s.requestId));
    this.items = this.items.filter((s) => s.status !== "sent" || pending.has(s.requestId));
  }

  /** Takes a steer out of the book (to send it again, queue it, or put it away). */
  take(requestId: string): LocalSteer | undefined {
    const item = this.items.find((s) => s.requestId === requestId);
    this.items = this.items.filter((s) => s !== item);
    return item;
  }

  /** The strip's rows: the daemon's steers in its order, then this window's that the daemon has not reported. */
  rows(state: Pick<ViewState, "steers">): SteerRow[] {
    const rows: SteerRow[] = [];
    const local = new Map(this.items.map((s) => [s.requestId, s]));
    const chips = (l: LocalSteer | undefined, d: SteerState | undefined) =>
      d?.attachments ?? (l?.attachments ?? []).map((a) => ({ name: a.name, size: a.size ?? 0, kind: a.kind === "image" ? ("image" as const) : ("text" as const) }));
    for (const d of state.steers) {
      const l = local.get(d.requestId);
      local.delete(d.requestId);
      // A refusal from the HTTP reply is final, even if the stream's row says less so far.
      const refused = d.status === "refused" || l?.status === "refused";
      const message = d.message ?? l?.message;
      const code = d.code ?? l?.code;
      rows.push({
        requestId: d.requestId,
        text: d.text || l?.text || "",
        attachments: chips(l, d),
        status: refused ? "refused" : d.status,
        ...(message !== undefined ? { message } : {}),
        ...(code !== undefined ? { code } : {}),
        canResend: refused && l !== undefined,
      });
    }
    for (const l of local.values()) {
      rows.push({
        requestId: l.requestId,
        text: l.text,
        attachments: chips(l, undefined),
        status: l.status === "refused" ? "refused" : l.status === "sent" ? "accepted" : "sending",
        ...(l.message !== undefined ? { message: l.message } : {}),
        ...(l.code !== undefined ? { code: l.code } : {}),
        canResend: l.status === "refused",
      });
    }
    return rows;
  }
}
