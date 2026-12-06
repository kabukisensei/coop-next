import crypto from "node:crypto";
import net from "node:net";
import type { OAuthAuth, OAuthCredential, ProviderAuthInteraction } from "@earendil-works/pi-ai";
import type { AuthState, AuthUpdate } from "../shared/bridge.ts";
import { CredentialStoreError, UNREADABLE_SIGN_IN, type StorageAvailability, type StoredState } from "./credential-store.ts";

/** The provider the app signs in to: ChatGPT Business, the runtime's `CONFIGURED_PROVIDER_ID`. */
export const AUTH_PROVIDER_ID = "openai-codex";

// ------------------------------------------------------------------ the URL the system browser opens

/**
 * The only hosts the app opens in the system browser. pi-ai's openai-codex flow
 * (`dist/auth/oauth/openai-codex.js`) builds both URLs it hands the host on `AUTH_BASE_URL`,
 * `https://auth.openai.com`: the browser flow's authorize URL (`/oauth/authorize`) and the device-code
 * flow's verification page (`/codex/device`). Its loopback redirect (`http://localhost:1455/...`) is
 * the browser's to follow, never ours to open.
 */
export const AUTH_HOSTS: readonly string[] = ["auth.openai.com"];

/** Longest URL opened (the authorize URL is about 600 characters). */
export const MAX_AUTH_URL = 2048;

export type UrlVerdict = { ok: true; url: string } | { ok: false; reason: string };

const refused = (why: string): UrlVerdict => ({ ok: false, reason: `The sign-in page address was refused: ${why}.` });

/**
 * Whether the app may hand `raw` to `shell.openExternal`: https, a host on `AUTH_HOSTS` exactly (an
 * IDN lookalike parses to punycode and fails), the default port, no user or password, no spaces,
 * control characters or backslashes, at most `MAX_AUTH_URL` long. Refusal reasons never repeat the URL.
 */
export function validateAuthUrl(raw: unknown): UrlVerdict {
  if (typeof raw !== "string") return refused("not text");
  if (raw.length > MAX_AUTH_URL) return refused("too long");
  if (/[\s\u0000-\u001f\u007f-\u009f\\]/.test(raw)) return refused("it holds spaces, control characters or backslashes");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return refused("not a URL");
  }
  if (url.protocol !== "https:") return refused("not https");
  if (url.username !== "" || url.password !== "") return refused("it carries a user name or password");
  if (!AUTH_HOSTS.includes(url.hostname)) return refused("not the sign-in provider's host");
  if (url.port !== "") return refused("not the default port");
  // The text itself must start with the host as parsed: no spelling the parser repairs.
  if (!raw.startsWith(`https://${url.hostname}/`)) return refused("an unusual spelling");
  return { ok: true, url: url.href };
}

// ------------------------------------------------------------------ sign-in state machine

/** Fixed lines for the window: a library error can hold URLs, codes or tokens, so none is shown. */
export const AUTH_MESSAGES = {
  cancelled: "Sign-in was cancelled.",
  timedOut: "Sign-in timed out. Press Sign in to try again.",
  failed: "Sign-in did not complete. Press Sign in to try again.",
  browser: "The browser could not be opened for sign-in.",
  signOutFailed: "Sign out could not remove the stored sign-in.",
} as const;

export interface LoginEvents {
  /** Opens a provider page in the system browser, after `validateAuthUrl`. Rejects when refused. */
  openUrl(url: string): Promise<void>;
  /** Device-code flow: the code the person types on the provider's page. */
  showCode(userCode: string): void;
}

/** Runs one provider login and returns its credential (it does not store it). */
export type LoginRunner = (signal: AbortSignal, events: LoginEvents) => Promise<OAuthCredential>;

export interface AuthStore {
  availability(): StorageAvailability;
  inspect(providerId: string): Promise<StoredState>;
  modify(providerId: string, fn: (current: unknown) => Promise<OAuthCredential | undefined>, options?: { signal?: AbortSignal }): Promise<unknown>;
  delete(providerId: string): Promise<void>;
}

export interface AuthControllerOptions {
  store: AuthStore;
  login: LoginRunner;
  /** `shell.openExternal`, or a recorder for `--fake-auth`. Only ever called with a validated URL. */
  openExternal(url: string): Promise<void>;
  /** The whole flow's limit. Default 15 minutes (the device code's own lifetime). */
  timeoutMs?: number;
  /** Every change, with its revision (one more than the last). */
  onChange?(state: AuthState, revision: number): void;
}

const USER_CODE = /^[A-Z0-9-]{4,16}$/;

/** A short, printable account label from the access token's profile claim, or none. Never the token. */
export function accountLabel(credential: OAuthCredential): string | undefined {
  try {
    const payload = JSON.parse(Buffer.from(String(credential.access).split(".")[1] ?? "", "base64url").toString("utf8")) as Record<string, unknown>;
    const email = (payload["https://api.openai.com/profile"] as { email?: unknown } | undefined)?.email;
    return typeof email === "string" && /^[^\s@]{1,64}@[A-Za-z0-9.-]{1,120}$/.test(email) ? email : undefined;
  } catch {
    return undefined;
  }
}

function isOAuthCredential(value: unknown): value is OAuthCredential {
  const v = value as Partial<OAuthCredential> | null;
  return !!v && v.type === "oauth" && typeof v.access === "string" && typeof v.refresh === "string" && typeof v.expires === "number";
}

/**
 * Signed out -> signing in -> signed in, and back. One flow at a time: a second Sign in while one runs
 * returns the running state. Cancel and the timeout abort the flow. The credential is written only
 * through the store, and nothing a state carries comes from a token, a URL or a library error.
 */
export class AuthController {
  state: AuthState = { state: "signedOut" };
  /** Rises by one on every change, so the window can tell a newer state from an older one. */
  revision = 0;
  private readonly opts: AuthControllerOptions;
  private flow: { abort: AbortController; why?: string } | undefined;
  /** The running flow, for tests to wait on. */
  running: Promise<void> = Promise.resolve();

  constructor(opts: AuthControllerOptions) {
    this.opts = opts;
  }

  private set(state: AuthState): AuthState {
    this.state = state;
    this.revision += 1;
    this.opts.onChange?.(state, this.revision);
    return state;
  }

  /** The current state and its revision, as the window receives it. */
  get update(): AuthUpdate {
    return { revision: this.revision, auth: this.state };
  }

  /** Reads what is stored: signed in, signed out (perhaps with an unreadable file), or unavailable. */
  async init(): Promise<AuthState> {
    const available = this.opts.store.availability();
    if (!available.ok) return this.set({ state: "unavailable", reason: available.reason });
    const stored = await this.opts.store.inspect(AUTH_PROVIDER_ID).catch((): StoredState => ({ kind: "unreadable" }));
    if (stored.kind === "unreadable") return this.set({ state: "signedOut", message: UNREADABLE_SIGN_IN, unreadable: true });
    if (stored.kind === "stored" && isOAuthCredential(stored.credential)) {
      const label = accountLabel(stored.credential);
      return this.set({ state: "signedIn", ...(label ? { accountLabel: label } : {}) });
    }
    return this.set({ state: "signedOut" });
  }

  signIn(): AuthState {
    if (this.state.state === "signingIn" || this.state.state === "unavailable") return this.state;
    if (this.state.state === "signedOut" && this.state.unreadable) return this.state;
    const flow: { abort: AbortController; why?: string } = { abort: new AbortController() };
    this.flow = flow;
    const stop = (why: string) => {
      flow.why ??= why;
      flow.abort.abort();
    };
    const timer = setTimeout(() => stop(AUTH_MESSAGES.timedOut), this.opts.timeoutMs ?? 15 * 60_000);
    const events: LoginEvents = {
      openUrl: async (url) => {
        const verdict = validateAuthUrl(url);
        if (!verdict.ok) {
          stop(verdict.reason);
          throw new Error("refused");
        }
        try {
          await this.opts.openExternal(verdict.url);
        } catch {
          stop(AUTH_MESSAGES.browser);
          throw new Error("refused");
        }
      },
      showCode: (userCode) => {
        if (this.flow === flow && typeof userCode === "string" && USER_CODE.test(userCode)) this.set({ state: "signingIn", userCode });
      },
    };
    this.set({ state: "signingIn" });
    this.running = (async () => {
      let stored = false;
      try {
        // A login that ignores its signal still ends here on Cancel or timeout.
        const credential = await Promise.race([this.opts.login(flow.abort.signal, events), untilAborted(flow.abort.signal)]);
        flow.abort.signal.throwIfAborted();
        if (!isOAuthCredential(credential)) throw new Error("not an OAuth credential");
        await this.opts.store.modify(AUTH_PROVIDER_ID, async () => credential, { signal: flow.abort.signal });
        stored = true;
        if (this.flow === flow || this.flow === undefined) {
          const label = accountLabel(credential);
          this.set({ state: "signedIn", ...(label ? { accountLabel: label } : {}) });
        }
      } catch (error) {
        if (!stored && this.flow === flow) {
          // The file went unreadable while the app ran: the same state as finding it so at startup.
          const unreadable = flow.why === undefined && error instanceof CredentialStoreError && error.message === UNREADABLE_SIGN_IN;
          this.set({
            state: "signedOut",
            message: flow.why ?? (error instanceof CredentialStoreError ? error.message : AUTH_MESSAGES.failed),
            ...(unreadable ? { unreadable: true as const } : {}),
          });
        }
      } finally {
        clearTimeout(timer);
        if (this.flow === flow) this.flow = undefined;
      }
    })();
    return this.state;
  }

  cancel(): AuthState {
    const flow = this.flow;
    if (!flow) return this.state;
    flow.why ??= AUTH_MESSAGES.cancelled;
    flow.abort.abort();
    this.flow = undefined;
    return this.set({ state: "signedOut", message: AUTH_MESSAGES.cancelled });
  }

  /** Deletes the stored credential (and an unreadable file). */
  async signOut(): Promise<AuthState> {
    if (this.flow) this.cancel();
    try {
      await this.opts.store.delete(AUTH_PROVIDER_ID);
    } catch {
      await this.init();
      return this.state.state === "signedOut" ? this.set({ ...this.state, message: AUTH_MESSAGES.signOutFailed }) : this.state;
    }
    const available = this.opts.store.availability();
    return this.set(available.ok ? { state: "signedOut" } : { state: "unavailable", reason: available.reason });
  }
}

// ------------------------------------------------------------------ the real flow (pi-ai's openai-codex)

/** The host pi-ai's callback listener binds: pinned, so a `PI_OAUTH_CALLBACK_HOST` such as 0.0.0.0 is never used. */
export const CALLBACK_HOST = "127.0.0.1";

/** Binds `port` on `host` and lets it go: null when that worked, else the error's code. */
export function probeListen(port: number, host: string): Promise<string | null> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? "ERROR"));
    server.listen(port, host, () => server.close(() => resolve(null)));
  });
}

/**
 * Whether the browser flow's fixed loopback port (1455, shared with the Codex CLI) is free here, on
 * both loopbacks: the redirect is `http://localhost:1455/...`, and `localhost` may resolve to ::1
 * first, where another listener would take the callback. 127.0.0.1 must bind (pi-ai listens there);
 * ::1 counts as busy unless the machine has no IPv6 loopback (EADDRNOTAVAIL, EAFNOSUPPORT).
 */
export async function loopbackPortFree(port = 1455, probe: (port: number, host: string) => Promise<string | null> = probeListen): Promise<boolean> {
  if ((await probe(port, CALLBACK_HOST)) !== null) return false;
  const v6 = await probe(port, "::1");
  return v6 === null || v6 === "EADDRNOTAVAIL" || v6 === "EAFNOSUPPORT";
}

function untilAborted(...signals: (AbortSignal | undefined)[]): Promise<never> {
  return new Promise((_resolve, reject) => {
    for (const signal of signals) {
      if (!signal) continue;
      if (signal.aborted) return reject(new Error("aborted"));
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    }
  });
}

/**
 * pi-ai's openai-codex OAuth login, driven by the host. The browser flow (PKCE, loopback callback on
 * 127.0.0.1:1455) is used when its port is free; otherwise the library's device-code flow, whose code
 * the window shows. The library's "paste the redirect URL" prompt is never answered: the window has
 * no paste box, so the callback (or the timeout, or Cancel) ends the flow. pi-ai takes the callback's
 * bind address from `PI_OAUTH_CALLBACK_HOST`; it is pinned to 127.0.0.1 before every login.
 */
export function codexLogin(deps: { loadOAuth: () => OAuthAuth | Promise<OAuthAuth>; portFree?: () => Promise<boolean> }): LoginRunner {
  return async (signal, events) => {
    process.env.PI_OAUTH_CALLBACK_HOST = CALLBACK_HOST;
    const oauth = await deps.loadOAuth();
    const method = (await (deps.portFree ?? loopbackPortFree)()) ? "browser" : "device_code";
    const interaction: ProviderAuthInteraction = {
      signal,
      prompt: (p) => {
        if (p.type === "select") {
          return p.options.some((o) => o.id === method) ? Promise.resolve(method) : Promise.reject(new Error("unexpected login choice"));
        }
        if (p.type === "manual_code") return untilAborted(p.signal, signal);
        return Promise.reject(new Error("unsupported prompt"));
      },
      notify: (event) => {
        if (event.type === "auth_url") void events.openUrl(event.url).catch(() => undefined);
        if (event.type === "device_code") {
          events.showCode(event.userCode);
          void events.openUrl(event.verificationUri).catch(() => undefined);
        }
      },
    };
    return oauth.login(interaction);
  };
}

// ------------------------------------------------------------------ --fake-auth (tests and the demo)

/** A JWT-shaped fake access token (unsigned) with a profile email, so the label path is exercised. */
function fakeAccessToken(email: string): string {
  const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  return `${part({ alg: "none" })}.${part({ "https://api.openai.com/profile": { email }, n: crypto.randomBytes(24).toString("hex") })}.${crypto.randomBytes(16).toString("base64url")}`;
}

/**
 * `--fake-auth`: a sign-in that never leaves the machine. It asks to open a provider URL (validated,
 * then handed to the recorder that stands in for the browser), shows a device code, waits for
 * `release` (or `delayMs`), and returns a random fake credential.
 */
export function fakeLogin(opts: { release?: () => Promise<void>; delayMs?: number } = {}): LoginRunner {
  return async (signal, events) => {
    const state = crypto.randomBytes(16).toString("hex");
    await events.openUrl(`https://auth.openai.com/oauth/authorize?client_id=coop-fake&response_type=code&state=${state}`);
    events.showCode(`FAKE-${crypto.randomBytes(2).toString("hex").toUpperCase()}`);
    const wait = opts.release ? opts.release() : new Promise<void>((r) => setTimeout(r, opts.delayMs ?? 1500));
    await Promise.race([wait, untilAborted(signal)]);
    return {
      type: "oauth",
      access: fakeAccessToken("demo@acme.invalid"),
      refresh: `fake-refresh-${crypto.randomBytes(24).toString("hex")}`,
      expires: Date.now() + 60 * 60_000,
      accountId: "fake-account",
    };
  };
}
