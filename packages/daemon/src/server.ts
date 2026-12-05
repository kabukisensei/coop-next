import http from "node:http";
import type { AddressInfo } from "node:net";
import { DaemonHttpError, type SessionHub } from "./session-hub.ts";
import type {
  ApprovalDecisionBody,
  CreateSessionRequest,
  QuestionAnswerBody,
  SubmitTurnRequest,
} from "./protocol.ts";

export interface DaemonServerOptions {
  hub: SessionHub;
  bearerToken: string;
  host?: string;
  port?: number;
  /** Largest request body accepted; larger ones are answered 413. Default `DEFAULT_MAX_BODY_BYTES`. */
  maxBodyBytes?: number;
  /**
   * Most bytes an SSE stream may have waiting for a slow client. Past it the stream is closed; the
   * client reconnects and starts again from a fresh snapshot. Default `DEFAULT_MAX_STREAM_BUFFER_BYTES`.
   */
  maxStreamBufferBytes?: number;
}

/** Default cap on a request body: far above any turn, approval or session request. */
export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

/** Default cap on what an SSE stream buffers for a client that does not read. */
export const DEFAULT_MAX_STREAM_BUFFER_BYTES = 4 * 1024 * 1024;

async function readJsonBody<T>(req: http.IncomingMessage, maxBytes: number): Promise<T> {
  const chunks: Buffer[] = [];
  let size = 0;
  let tooLarge = Number(req.headers["content-length"]) > maxBytes;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > maxBytes) tooLarge = true;
    // Drain a moderately oversized body so the client reads the 413; drop the connection past that.
    if (size > maxBytes * 16) {
      req.destroy();
      break;
    }
    if (!tooLarge) chunks.push(buf);
  }
  if (tooLarge) throw new DaemonHttpError(413, `Request body is larger than ${maxBytes} bytes.`);
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  try {
    return (raw ? JSON.parse(raw) : {}) as T;
  } catch {
    throw new DaemonHttpError(400, "Request body is not valid JSON.");
  }
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  if (res.headersSent) {
    // A stream already answered 200: no JSON can follow. End it; the client reconnects.
    if (!res.writableEnded) res.end();
    return;
  }
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

/**
 * Localhost-only authenticated HTTP + SSE daemon server.
 * Streams hello -> snapshot -> deltas so TUI, Desktop, and CI clients share one live state.
 */
export class CoopDaemonServer {
  private readonly server: http.Server;
  private readonly host: string;
  private readonly port: number;

  constructor(opts: DaemonServerOptions) {
    this.host = opts.host ?? "127.0.0.1";
    this.port = opts.port ?? 0;
    const maxBody = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    const maxStreamBuffer = opts.maxStreamBufferBytes ?? DEFAULT_MAX_STREAM_BUFFER_BYTES;

    this.server = http.createServer(async (req, res) => {
      try {
        const url = new URL(req.url ?? "/", `http://${this.host}`);
        const auth = req.headers.authorization;
        if (auth !== `Bearer ${opts.bearerToken}`) {
          return sendJson(res, 401, { error: "Unauthorized" });
        }

        if (req.method === "GET" && url.pathname === "/v1/health") {
          return sendJson(res, 200, { ok: true, service: "coop-daemon" });
        }

        if (req.method === "POST" && url.pathname === "/v1/sessions") {
          const body = await readJsonBody<CreateSessionRequest>(req, maxBody);
          return sendJson(res, 200, await opts.hub.openSession(body));
        }

        const snapMatch = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/snapshot$/);
        if (req.method === "GET" && snapMatch) {
          const snap = opts.hub.getSnapshot(decodeURIComponent(snapMatch[1]!));
          return snap ? sendJson(res, 200, snap) : sendJson(res, 404, { error: "Not found" });
        }

        const streamMatch = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/stream$/);
        if (req.method === "GET" && streamMatch) {
          const sessionId = decodeURIComponent(streamMatch[1]!);
          if (!opts.hub.getSnapshot(sessionId)) {
            return sendJson(res, 404, { error: "Session not found" });
          }
          res.writeHead(200, {
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
            connection: "keep-alive",
          });
          let unsub: (() => void) | undefined;
          let done = false;
          const cleanup = () => {
            if (done) return;
            done = true;
            unsub?.();
          };
          res.on("close", cleanup);
          res.on("error", cleanup);
          req.on("close", cleanup);
          unsub = opts.hub.watch(sessionId, (frame) => {
            if (done || res.destroyed || res.writableEnded) return cleanup();
            // A client that does not read must not grow the daemon: once more than the cap waits for
            // it, drop it (it reconnects from a snapshot). One frame always goes out, however large.
            if (res.writableLength > maxStreamBuffer) {
              cleanup();
              res.destroy();
              return;
            }
            res.write(`data: ${JSON.stringify(frame)}\n\n`);
          });
          if (done) unsub(); // closed while the first frames were written
          return;
        }

        const turnMatch = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/turns$/);
        if (req.method === "POST" && turnMatch) {
          const sessionId = decodeURIComponent(turnMatch[1]!);
          const body = await readJsonBody<SubmitTurnRequest>(req, maxBody);
          const result = await opts.hub.submitTurn(sessionId, body);
          return sendJson(res, 200, result);
        }

        const abortMatch = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/abort$/);
        if (req.method === "POST" && abortMatch) {
          return sendJson(res, 200, await opts.hub.abortTurn(decodeURIComponent(abortMatch[1]!)));
        }

        const apprMatch = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/approvals\/([^/]+)$/);
        if (req.method === "POST" && apprMatch) {
          const sessionId = decodeURIComponent(apprMatch[1]!);
          const approvalId = decodeURIComponent(apprMatch[2]!);
          const body = await readJsonBody<ApprovalDecisionBody>(req, maxBody);
          const { status, ...result } = await opts.hub.resolveApproval(sessionId, approvalId, body);
          return sendJson(res, status ?? (result.ok ? 200 : 403), result);
        }

        const qMatch = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/questions\/([^/]+)$/);
        if (req.method === "POST" && qMatch) {
          const sessionId = decodeURIComponent(qMatch[1]!);
          const questionId = decodeURIComponent(qMatch[2]!);
          const body = await readJsonBody<QuestionAnswerBody>(req, maxBody);
          const result = await opts.hub.answerQuestion(sessionId, questionId, body);
          return sendJson(res, result.ok ? 200 : 404, result);
        }

        return sendJson(res, 404, { error: "Route not found" });
      } catch (err) {
        try {
          if (err instanceof DaemonHttpError) {
            return sendJson(res, err.status, { error: err.message });
          }
          return sendJson(res, 500, {
            error: err instanceof Error ? err.message : String(err),
          });
        } catch {
          res.destroy(); // nothing more can be said on this connection
        }
      }
    });
  }

  async start(): Promise<{ url: string; port: number }> {
    await new Promise<void>((resolve) => {
      this.server.listen(this.port, this.host, () => resolve());
    });
    const addr = this.server.address() as AddressInfo;
    return { url: `http://${this.host}:${addr.port}`, port: addr.port };
  }

  async stop(): Promise<void> {
    const closed = new Promise<void>((resolve, reject) => {
      this.server.close((err) => (err ? reject(err) : resolve()));
    });
    this.server.closeAllConnections(); // open SSE streams would otherwise keep the server alive
    await closed;
  }
}
