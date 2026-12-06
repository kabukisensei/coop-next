import type { AuthUpdate, CoopBridge } from "../shared/bridge.ts";

/**
 * The window's copy of the host's sign-in state. The host pushes every change and answers calls, each
 * with a revision; a reply and a push travel separately and may arrive in either order, and a push sent
 * before the window listened is lost. So the copy keeps the highest revision only (an older or repeated
 * one is ignored), and it pulls the current state after subscribing and after every action.
 */
export class AuthMirror {
  private latest: AuthUpdate | undefined;
  private readonly onChange: (update: AuthUpdate) => void;

  constructor(onChange: (update: AuthUpdate) => void) {
    this.onChange = onChange;
  }

  get current(): AuthUpdate | undefined {
    return this.latest;
  }

  /** Takes `update` if it is newer than what is held. Returns whether it was taken. */
  accept(update: AuthUpdate | undefined): boolean {
    if (!update || typeof update.revision !== "number" || !Number.isSafeInteger(update.revision) || typeof update.auth?.state !== "string") return false;
    if (this.latest && update.revision <= this.latest.revision) return false;
    this.latest = update;
    this.onChange(update);
    return true;
  }
}

export interface AuthSync {
  mirror: AuthMirror;
  /** Pulls the host's current state. */
  refresh(): Promise<void>;
  /** Runs a sign-in call, takes its reply, then pulls the current state. */
  act(call: () => Promise<AuthUpdate>): Promise<void>;
}

/** Subscribes to the host's pushes first, then pulls, so no change between the two is missed. */
export function connectAuth(bridge: Pick<CoopBridge, "auth" | "onAuth">, onChange: (update: AuthUpdate) => void): AuthSync {
  const mirror = new AuthMirror(onChange);
  bridge.onAuth((update) => mirror.accept(update));
  const refresh = async () => {
    mirror.accept(await bridge.auth());
  };
  void refresh();
  return {
    mirror,
    refresh,
    act: async (call) => {
      mirror.accept(await call());
      await refresh();
    },
  };
}
