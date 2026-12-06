import { CHANNELS, type AuthUpdate } from "../shared/bridge.ts";
import type { AuthController } from "./auth.ts";
import { IpcRefusal } from "./ipc.ts";

type Handler = (...args: unknown[]) => AuthUpdate | Promise<AuthUpdate>;

/**
 * The four sign-in channels. None takes an argument: the window can ask for the state, start, cancel
 * or end a sign-in, and nothing else (no URL, no provider, no flag). Each reply is the state and its
 * revision, read when the call is done (an `AuthUpdate`), and nothing else.
 */
export function authIpcHandlers(controller: AuthController): Array<[string, Handler]> {
  const noArgs =
    (fn: () => unknown): Handler =>
    (...args) => {
      if (args.length > 0) throw new IpcRefusal("This call takes no arguments.");
      const done = fn();
      return done instanceof Promise ? done.then(() => controller.update) : controller.update;
    };
  return [
    [CHANNELS.authState, noArgs(() => undefined)],
    [CHANNELS.signIn, noArgs(() => controller.signIn())],
    [CHANNELS.cancelSignIn, noArgs(() => controller.cancel())],
    [CHANNELS.signOut, noArgs(() => controller.signOut())],
  ];
}
