import crypto from "node:crypto";
import path from "node:path";
import { loadProjectPack, ProjectConfigError, ConfigSecurityError, verifyRepositoryRoot, type ResolvedScope } from "@coop/config";
import { CoopDaemonServer, DaemonHttpError, SessionHub, type SessionModelChoice, type StreamFrame } from "@coop/daemon";
import { createConfiguredModels, type CoopCredentialStore } from "@coop/runtime";
import type { DaemonRequest, DaemonResponse, EnvironmentLabel, HostStatus } from "../shared/bridge.ts";
import { createFakeModel } from "./fake-model.ts";
import { assertOpenedScope, judgePackDocument, judgeRepositoryPacks, PackRefusal, refusedStatus } from "./pack-gate.ts";
import { openEventStream } from "./events.ts";
import { clientPathProblem } from "./recent.ts";

export interface HostOptions {
  repoRoot: string;
  fakeModel: boolean;
  /** Only the host-created temporary demo repository can run the scripted file edits. */
  changeSetDemo?: true;
  /**
   * The sign-in store model requests are authenticated from (and a token refresh writes back to). With
   * `fakeModel`, the fake model requires a stored credential in it, as the real provider would.
   */
  credentials?: CoopCredentialStore;
  /** Where client directories live. Default the daemon's (`~/.coop/clients`); the smoke run uses a temp dir. */
  clientBaseDir?: string;
  machineDir?: string;
  /** Whose path rules apply (`clientPathProblem`). Default this machine's; tests play Windows on Linux. */
  platform?: NodeJS.Platform;
  /** With `fakeModel`: what the steer demo's first answer waits for (fake-model.ts `DEMO_STEER_PROMPT`). */
  fakeHold?: () => Promise<void>;
}

/** A client opened by this host: its daemon, its session, and nothing the window may not see. */
export interface OpenHost {
  status: Extract<HostStatus, { state: "open" }>;
  request(req: DaemonRequest): Promise<DaemonResponse>;
  /** Streams the session's frames (hello, snapshot, deltas); reconnects from a fresh snapshot. */
  subscribe(onFrame: (frame: StreamFrame) => void, onState: (state: "connected" | "reconnecting") => void): () => void;
  close(): Promise<void>;
}

export type OpenResult = { kind: "open"; host: OpenHost; repoRoot: string } | { kind: "closed"; status: Exclude<HostStatus, { state: "open" }> };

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
 * Opens a client: reads its pack and every declared repository's own pack, refuses unless all of them
 * pass the production gate (`judgePackDocument`), then starts the daemon in-process on loopback with a
 * random port and a per-run token, and opens one session.
 */
export async function openHost(opts: HostOptions): Promise<OpenResult> {
  // From the text alone, before anything is resolved or read: a UNC share would be an SMB connection.
  const pathProblem = clientPathProblem(opts.repoRoot, opts.platform ?? process.platform);
  if (pathProblem) return { kind: "closed", status: { state: "none", message: `The folder cannot be opened as a client: it ${pathProblem}.` } };
  let realRoot: string;
  let verdict: ReturnType<typeof judgePackDocument>;
  try {
    realRoot = (await verifyRepositoryRoot(path.resolve(opts.repoRoot))).path;
    const { config, document } = await loadProjectPack(realRoot);
    verdict = judgePackDocument(config, document);
    if (verdict.refusal === undefined) {
      const nested = await judgeRepositoryPacks(realRoot, config.repositories);
      if (nested !== undefined) verdict = { ...verdict, refusal: nested };
    }
  } catch (error) {
    return { kind: "closed", status: { state: "none", message: packProblem(error) } };
  }
  const environments: EnvironmentLabel[] = verdict.environments;
  if (verdict.refusal !== undefined) {
    return { kind: "closed", status: refusedStatus(verdict.clientId, environments, verdict.refusal) };
  }

  // Again on what the daemon actually opened: its own read of the pack, and the repositories it lists.
  const modelFactory = async ({ scope }: { scope: ResolvedScope }): Promise<SessionModelChoice> => {
    await assertOpenedScope(realRoot, scope);
    const credentials = opts.credentials;
    if (opts.fakeModel) return createFakeModel({ ...(credentials ? { credentials } : {}), ...(opts.fakeHold ? { hold: opts.fakeHold } : {}), ...(opts.changeSetDemo ? { changeSetDemo: true } : {}) });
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
    if (error instanceof PackRefusal) {
      return { kind: "closed", status: refusedStatus(verdict.clientId, error.environments ?? environments, error.message) };
    }
    return { kind: "closed", status: { state: "none", message: packProblem(error) } };
  }

  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  return {
    kind: "open",
    repoRoot: realRoot,
    host: {
      status: {
        state: "open",
        clientId: verdict.clientId,
        environments,
        sessionId,
        model: opts.fakeModel ? "fake model" : "openai-codex",
        ...(opts.fakeModel && opts.changeSetDemo ? { changeSetDemo: true as const } : {}),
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
