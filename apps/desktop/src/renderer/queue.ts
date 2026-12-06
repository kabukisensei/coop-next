import type { DaemonResponse } from "../shared/bridge.ts";

export interface QueuedMessage {
  id: string;
  /** Sent with the turn; a retry reuses it, so the daemon never runs one message twice. */
  requestId: string;
  text: string;
  sending: boolean;
  /** Why the last attempt failed (not a 409: that only means "wait"). */
  error?: string | undefined;
}

export interface OutboxDeps {
  send(requestId: string, text: string): Promise<DaemonResponse>;
  newId(): string;
  /** The queue changed (draw it again). */
  onChange(): void;
  /** The daemon accepted a message and its turn is running. */
  onStarted(): void;
}

function errorText(res: DaemonResponse): string {
  const message = (res.body as { error?: unknown } | null)?.error;
  return `not sent (${res.status || "no answer"})${typeof message === "string" ? `: ${message}` : ""}`;
}

/**
 * Messages typed while a turn runs wait here and go out one at a time, oldest first, each when the
 * session is free. Nothing is dropped: a message leaves the queue only when the daemon accepted it
 * (or the person removed it). A 409 (busy) keeps it queued for the next `turn_ended`; any other
 * failure keeps it too, marked, and pauses the queue until the next turn ends or a retry.
 */
export class Outbox {
  items: QueuedMessage[] = [];
  private busy = false;
  private paused = false;
  private endedDuringSend = false;
  private readonly deps: OutboxDeps;

  constructor(deps: OutboxDeps) {
    this.deps = deps;
  }

  submit(text: string): void {
    this.items.push({ id: this.deps.newId(), requestId: this.deps.newId(), text, sending: false });
    this.deps.onChange();
    void this.pump();
  }

  /**
   * The session's busy flag from a snapshot (connect or reconnect). Between snapshots the outbox
   * follows its own sends and `turn_ended`, so other frames cannot make it send into a busy session.
   */
  sync(busy: boolean): void {
    this.busy = busy;
    void this.pump();
  }

  /** A `turn_ended` frame: the session is free, send the next message. */
  turnEnded(): void {
    if (this.items.some((m) => m.sending)) this.endedDuringSend = true;
    this.paused = false;
    this.sync(false);
  }

  get isBusy(): boolean {
    return this.busy;
  }

  /** Sends the queue again after a failure. */
  retry(): void {
    this.paused = false;
    void this.pump();
  }

  /** Changes a waiting message. It gets a new requestId: the daemon must not take it for the old text. */
  edit(id: string, text: string): void {
    const item = this.items.find((m) => m.id === id);
    if (!item || item.sending || text.trim() === "") return;
    item.text = text;
    item.requestId = this.deps.newId();
    item.error = undefined;
    this.deps.onChange();
  }

  remove(id: string): void {
    const before = this.items.length;
    this.items = this.items.filter((m) => m.id !== id || m.sending);
    if (this.items.length !== before) this.deps.onChange();
  }

  private async pump(): Promise<void> {
    const head = this.items[0];
    if (!head || head.sending || this.busy || this.paused) return;
    head.sending = true;
    this.endedDuringSend = false;
    this.deps.onChange();
    let res: DaemonResponse;
    try {
      res = await this.deps.send(head.requestId, head.text);
    } catch (error) {
      res = { status: 0, body: { error: error instanceof Error ? error.message : String(error) } };
    }
    head.sending = false;
    // A turn that ended while this request was out: after a 200 it was this message's turn (it was
    // already over); after a 409 it was the turn that refused it. Either way the session is free.
    // A duplicate: an earlier attempt whose answer was lost already started this message's turn, which
    // may be over, its turn_ended already counted. Do not wait for it: if it still runs, the next send
    // gets a 409 and waits for its turn_ended.
    const free = this.endedDuringSend || (res.status === 200 && (res.body as { duplicate?: unknown } | null)?.duplicate === true);
    this.endedDuringSend = false;
    if (res.status === 200) {
      this.items = this.items.filter((m) => m !== head);
      this.busy = !free;
      if (!free) this.deps.onStarted();
    } else if (res.status === 409) {
      head.error = undefined;
      this.busy = !free;
    } else {
      head.error = errorText(res);
      this.paused = true;
    }
    this.deps.onChange();
    void this.pump();
  }
}
