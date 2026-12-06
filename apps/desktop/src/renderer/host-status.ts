import type { HostStatus } from "../shared/bridge.ts";

/**
 * The window's copy of the host's status: which client is open, or why none is, with the remembered
 * folders. There is none until the host has answered a status call: the window starts no status of its
 * own. A made-up "no client open" drawn by an earlier frame (the sign-in state's reply may arrive and
 * draw first) would show the first-run card without the remembered folders, and take keys for it.
 *
 * Each answer replaces the copy. Unlike the sign-in state there are no pushes: the host answers each
 * call (start, open a client, open a recent one) with its status as of that answer, in order on this
 * window's one channel, so the answer that arrives last is the newest and needs no revision.
 */
export class HostStatusCopy {
  private latest: HostStatus | undefined;

  /** The host's last answer, or undefined before its first. */
  get current(): HostStatus | undefined {
    return this.latest;
  }

  /** Waits for the host's answer to a status call and takes it. */
  async take(answer: Promise<HostStatus>): Promise<HostStatus> {
    const status = await answer;
    this.latest = status;
    return status;
  }
}
