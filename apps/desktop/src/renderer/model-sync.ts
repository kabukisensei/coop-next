/**
 * Ordering for the model picker's two kinds of request (app.ts binds them to the page):
 *
 * - `PickQueue`: picks go to the daemon one at a time, in the order they were made. Each gets a local
 *   `pickId`, so the answer (accepted with its `seq`, or refused) settles only that pick (state.ts).
 * - `AnswerOrder`: `GET .../models` answers may arrive out of order (a slow one from before sign-in after
 *   a fast one from after it). An answer is applied only when no newer one was applied already.
 */

export interface QueuedPick {
  modelId: string;
  reasoning: string;
}

export class PickQueue {
  private readonly send: (pick: QueuedPick, pickId: string) => Promise<void>;
  private tail: Promise<void> = Promise.resolve();
  private count = 0;

  constructor(send: (pick: QueuedPick, pickId: string) => Promise<void>) {
    this.send = send;
  }

  /**
   * Queues `pick` behind any pick still in flight. Returns its id at once (the window shows it pending
   * under that id before it is sent) and a promise that settles when it was sent and answered. A failed
   * send does not stop the picks after it.
   */
  submit(pick: QueuedPick): { pickId: string; done: Promise<void> } {
    const pickId = `pick-${++this.count}`;
    const done = this.tail.then(() => this.send(pick, pickId)).catch(() => undefined);
    this.tail = done;
    return { pickId, done };
  }
}

export class AnswerOrder {
  private issued = 0;
  private applied = 0;

  /** A ticket for a request about to be sent: higher than every ticket before it. */
  begin(): number {
    return ++this.issued;
  }

  /** Whether the answer to `ticket` may be applied: none newer was. Taking it marks it applied. */
  accept(ticket: number): boolean {
    if (ticket <= this.applied) return false;
    this.applied = ticket;
    return true;
  }
}
