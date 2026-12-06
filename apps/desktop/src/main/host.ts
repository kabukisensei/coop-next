import crypto from "node:crypto";
import path from "node:path";
import { loadProjectConfig, ProjectConfigError, ConfigSecurityError, verifyRepositoryRoot } from "@coop/config";
import { CoopDaemonServer, DaemonHttpError, SessionHub, type SessionModelChoice, type StreamFrame } from "@coop/daemon";
import { createConfiguredModels, type CoopCredentialStore } from "@coop/runtime";
import type { DaemonRequest, DaemonResponse, EnvironmentLabel, HostStatus } from "../shared/bridge.ts";
import { createFakeModel } from "./fake-model.ts";
import { assertNonprodScope, assertNoProductionScope, judgePack, NO_NONPROD_REFUSAL, nonprodRefusal, PRODUCTION_REFUSAL } from "./pack-gate.ts";
import { openEventStream } from "./events.ts";

export interface HostOptions {
  repoRoot: string;
  fakeModel: boolean;
  /**
   * The sign-in store model requests are authenticated from (and a token refresh writes back to). With
   * `fakeModel`, the fake model requires a stored credential in it, as the real provider would.
   */
  credentials?: CoopCredentialStore;
  /** Where client directories live. Default the daemon's (`~/.coop/clients`); the smoke run uses a temp dir. */
  clientBaseDir?: string;
  machineDir?: string;
}

/** A client opened by this host: its daemon, its session, and nothing the window may not see. */
export interface OpenHost {
  status: Extract<HostStatus, { state: "open" }>;
  request(req: DaemonRequest): Promise<DaemonResponse>;
  /** Streams the session's frames (hello, snapshot, deltas); reconnects from a fresh snapshot. */
  subscribe(onFrame: (frame: StreamFrame) => void, onState: (state: "connected" | "reconnecting") => void): () => void;
  close(): Promise<void>;
}

export type OpenResult = { kind: "open"; host: OpenHost } | { kind: "closed"; status: Exclude<HostStatus, { state: "open" }> };

/** The one line a window shows for a pack it cannot open: never the path or the pack's text. */
function packProblem(error: unknown): string {
  if (error instanceof ProjectConfigError || error instanceof ConfigSecurityError || error instanceof DaemonHttpError) {
    return error.message;
  }
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ENOENT") return "No client pack: .coop/project.yml does not exist in that folder.";
  return `The folder cannot be opened as a client (${code ?? "unknown error"}).`;
}

/**
 * Opens a client: reads its pack, refuses one that declares production, then starts the daemon
 * in-process on loopback with a random port and a per-run token, and opens one session.
 */
export async function openHost(opts: HostOptions): Promise<OpenResult> {
  let realRoot: string;
  let verdict: ReturnType<typeof judgePack>;
  try {
    realRoot = (await verifyRepositoryRoot(path.resolve(opts.repoRoot))).path;
    verdict = judgePack(await loadProjectConfig(realRoot));
  } catch (error) {
    return { kind: "closed", status: { state: "none", message: packProblem(error) } };
  }
  const environments: EnvironmentLabel[] = verdict.environments;
  if (verdict.refusal !== undefined) {
    return { kind: "closed", status: { state: "refused", clientId: verdict.clientId, environments, message: verdict.refusal } };
  }
  const noNonprod = nonprodRefusal(verdict);
  if (noNonprod !== undefined) {
    return { kind: "closed", status: { state: "refused", clientId: verdict.clientId, environments, message: noNonprod, reason: "no-nonprod" } };
  }

  const modelFactory = ({ scope }: { scope: Parameters<typeof assertNoProductionScope>[0] }): SessionModelChoice => {
    assertNoProductionScope(scope);
    assertNonprodScope(scope);
    const credentials = opts.credentials;
    if (opts.fakeModel) return createFakeModel(credentials ? { credentials } : {});
    return createConfiguredModels({}, credentials ? { credentials } : {});
  };
  const hub = new SessionHub({
    modelFactory,
    ...(opts.clientBaseDir ? { clientBaseDir: opts.clientBaseDir } : {}),
    ...(opts.machineDir ? { machineDir: opts.machineDir } : {}),
  });
  const token = crypto.randomBytes(32).toString("base64url");
  const server = new CoopDaemonServer({ hub, bearerToken: token, host: "127.0.0.1", port: 0 });
  const { url } = await server.start();
  const close = async () => {
    await server.stop().catch(() => undefined);
    await hub.close();
  };
  let sessionId: string;
  try {
    sessionId = (await hub.openSession({ repoRoot: realRoot })).sessionId;
  } catch (error) {
    await close();
    if (error instanceof Error && error.message === PRODUCTION_REFUSAL) {
      return { kind: "closed", status: { state: "refused", clientId: verdict.clientId, environments, message: PRODUCTION_REFUSAL } };
    }
    if (error instanceof Error && error.message === NO_NONPROD_REFUSAL) {
      return { kind: "closed", status: { state: "refused", clientId: verdict.clientId, environments, message: NO_NONPROD_REFUSAL, reason: "no-nonprod" } };
    }
    return { kind: "closed", status: { state: "none", message: packProblem(error) } };
  }

  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  return {
    kind: "open",
    host: {
      status: {
        state: "open",
        clientId: verdict.clientId,
        environments,
        sessionId,
        model: opts.fakeModel ? "fake model" : "openai-codex",
      },
      async request(req) {
        // `req.path` was validated against the daemon's own routes; the base is always this daemon.
        const res = await fetch(new URL(req.path, url), {
          method: req.method,
          headers,
          ...(req.body === undefined ? {} : { body: JSON.stringify(req.body) }),
        });
        const text = await res.text();
        let body: unknown = null;
        try {
          body = text ? JSON.parse(text) : null;
        } catch {
          body = { error: "The daemon answered with something other than JSON." };
        }
        return { status: res.status, body };
      },
      subscribe: (onFrame, onState) => openEventStream(new URL(`/v1/sessions/${sessionId}/stream`, url), headers.authorization, onFrame, onState),
      close,
    },
  };
}
