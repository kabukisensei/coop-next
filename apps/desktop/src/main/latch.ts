/**
 * A gate that something waits at until it is opened, once per wait. An `open()` that comes before
 * anyone waits is kept for the next `wait()`, so the order of the two never loses a release (the
 * self-test opens the fake model's held answer; see fake-model.ts `DEMO_STEER_PROMPT`).
 */
export class Latch {
  private opens = 0;
  private waiting: Array<() => void> = [];

  wait(): Promise<void> {
    if (this.opens > 0) {
      this.opens--;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => this.waiting.push(resolve));
  }

  open(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.opens++;
  }
}
