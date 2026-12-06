import { CHANNELS, type AuthState } from "../shared/bridge.ts";
import type { AuthController } from "./auth.ts";
import { IpcRefusal } from "./ipc.ts";

type Handler = (...args: unknown[]) => AuthState | Promise<AuthState>;

/**
 * The four sign-in channels. None takes an argument: the window can ask for the state, start, cancel
 * or end a sign-in, and nothing else (no URL, no provider, no flag). Each reply is the state alone.
 */
export function authIpcHandlers(controller: AuthController): Array<[string, Handler]> {
  const noArgs =
    (fn: () => AuthState | Promise<AuthState>): Handler =>
    (...args) => {
      if (args.length > 0) throw new IpcRefusal("This call takes no arguments.");
      return fn();
    };
  return [
    [CHANNELS.authState, noArgs(() => controller.state)],
    [CHANNELS.signIn, noArgs(() => controller.signIn())],
    [CHANNELS.cancelSignIn, noArgs(() => controller.cancel())],
    [CHANNELS.signOut, noArgs(() => controller.signOut())],
  ];
}
