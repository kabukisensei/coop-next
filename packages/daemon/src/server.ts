import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { MAX_ATTACHMENT_TOTAL_BYTES } from "./attachments.ts";
import { DaemonHttpError, type SessionHub } from "./session-hub.ts";
import type {
  AnswerQuestionRequest,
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
  /**
   * How long an SSE stream may stay above `maxStreamBufferBytes` without draining (a large first
   * snapshot to a client that stopped reading, say). Past it the stream is closed. Default
   * `DEFAULT_STREAM_DRAIN_TIMEOUT_MS`.
   */
  streamDrainTimeoutMs?: number;
  /**
   * Allow `host` to be an address other than loopback. Off by default: the daemon trusts the bearer
   * token alone, so a LAN or wildcard listener is refused unless the host asks for it explicitly.
   */
  allowNonLoopbackBind?: boolean;
}

/** Default cap on a request body: far above any turn, approval or session request. */
export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

/** Default cap on what an SSE stream buffers for a client that does not read. */
export const DEFAULT_MAX_STREAM_BUFFER_BYTES = 4 * 1024 * 1024;

/** Cap on an answer's body (`POST .../answers`): far above 2000 characters of text, far below a turn. */
export const MAX_ANSWER_BODY_BYTES = 16 * 1024;

/** Default time an SSE stream may stay above its buffer cap before it is closed. */
export const DEFAULT_STREAM_DRAIN_TIMEOUT_MS = 30_000;

/**
 * Extra bytes a turn or steer body may carry for its attachments' base64 (4 bytes per 3, plus the
 * names and types). Everything else in the body still has to fit `maxBodyBytes`, exactly as before.
 */
export const ATTACHMENT_BODY_ALLOWANCE = Math.ceil(MAX_ATTACHMENT_TOTAL_BYTES / 3) * 4 + 64 * 1024;

/** Whether `host` is a loopback bind address: 127.0.0.0/8, ::1 or localhost. */
function isLoopbackBind(host: string): boolean {
  return /^(?:localhost|::1|\[::1\]|127(?:\.\d{1,3}){3}|::ffff:127(?:\.\d{1,3}){3})$/i.test(host);
}

/** Host headers a loopback daemon answers: anything else is a rebound DNS name (421). */
const LOOPBACK_HOST = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i;

/** Compares two secrets in time independent of where they differ (hashing makes the lengths equal). */
function sameSecret(given: string, expected: string): boolean {
  const a = crypto.createHash("sha256").update(given, "utf8").digest();
  const b = crypto.createHash("sha256").update(expected, "utf8").digest();
  return crypto.timingSafeEqual(a, b);
}

/** A path segment, percent-decoded; malformed encoding is the client's error (400), not ours. */
function segment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new DaemonHttpError(400, "Malformed percent-encoding in the URL.");
  }
}

async function readJsonBody<T>(req: http.IncomingMessage, maxBytes: number): Promise<T> {
  return (await readSizedJsonBody<T>(req, maxBytes)).value;
}

/**
 * `readJsonBody`, with the body's size in bytes. An oversized body is drained for up to `drainBytes`
 * past the cap, so the client reads the 413; past that the connection is dropped. Default: 15 times the
 * cap (16 times in all, as always). A route whose cap is raised by an allowance passes its own bound,
 * so the allowance does not multiply the drain.
 */
async function readSizedJsonBody<T>(
  req: http.IncomingMessage,
  maxBytes: number,
  drainBytes = maxBytes * 15,
): Promise<{ value: T; size: number }> {
  const chunks: Buffer[] = [];
  let size = 0;
  let tooLarge = Number(req.headers["content-length"]) > maxBytes;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > maxBytes) tooLarge = true;
    // Drain a moderately oversized body so the client reads the 413; drop the connection past that.
    if (size > maxBytes + drainBytes) {
      req.destroy();
      break;
    }
    if (!tooLarge) chunks.push(buf);
  }
  if (tooLarge) throw new DaemonHttpError(413, `Request body is larger than ${maxBytes} bytes.`);
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  try {
    return { value: (raw ? JSON.parse(raw) : {}) as T, size };
  } catch {
    throw new DaemonHttpError(400, "Request body is not valid JSON.");
  }
}

/** Bytes of attachment data (base64) in a turn body, which the attachment allowance covers. */
function attachmentDataBytes(body: unknown): number {
  const list = (body as { attachments?: unknown } | null)?.attachments;
  if (!Array.isArray(list)) return 0;
  let bytes = 0;
  for (const item of list) {
    const data = (item as { data?: unknown } | null)?.data;
    if (typeof data === "string") bytes += data.length; // base64 is ASCII: one byte per character
  }
  return bytes;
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
    if (typeof opts.bearerToken !== "string" || opts.bearerToken === "") {
      throw new Error("CoopDaemonServer needs a non-empty bearerToken.");
    }
    this.host = opts.host ?? "127.0.0.1";
    if (!isLoopbackBind(this.host) && opts.allowNonLoopbackBind !== true) {
      throw new Error("CoopDaemonServer binds to a loopback address only (127.0.0.1, ::1 or localhost); set allowNonLoopbackBind to bind elsewhere.");
    }
    this.port = opts.port ?? 0;
    const maxBody = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    const maxStreamBuffer = opts.maxStreamBufferBytes ?? DEFAULT_MAX_STREAM_BUFFER_BYTES;
    const drainTimeoutMs = opts.streamDrainTimeoutMs ?? DEFAULT_STREAM_DRAIN_TIMEOUT_MS;
    const expectedAuth = `Bearer ${opts.bearerToken}`;

    this.server = http.createServer(async (req, res) => {
      try {
        if (!LOOPBACK_HOST.test(req.headers.host ?? "") && !this.boundHost(req.headers.host)) {
          return sendJson(res, 421, { error: "Misdirected request: this daemon answers loopback hosts only." });
        }
        if (!sameSecret(req.headers.authorization ?? "", expectedAuth)) {
          return sendJson(res, 401, { error: "Unauthorized" });
        }
        // Parsed only after the Host and bearer checks. Only the path is used; a fixed base keeps an
        // IPv6 bind address from breaking URL parsing.
        let url: URL;
        try {
          url = new URL(req.url ?? "/", "http://localhost");
        } catch {
          return sendJson(res, 400, { error: "Malformed request target." });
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
          const snap = opts.hub.getSnapshot(segment(snapMatch[1]!));
          return snap ? sendJson(res, 200, snap) : sendJson(res, 404, { error: "Not found" });
        }

        const streamMatch = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/stream$/);
        if (req.method === "GET" && streamMatch) {
          const sessionId = segment(streamMatch[1]!);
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
          let drainTimer: NodeJS.Timeout | undefined;
          const cleanup = () => {
            if (done) return;
            done = true;
            if (drainTimer) clearTimeout(drainTimer);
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
            // Above the cap with no next frame to notice it (an idle session's large snapshot): the
            // client must drain within the deadline, or the stream is closed and its buffer freed.
            if (res.writableLength > maxStreamBuffer && drainTimer === undefined) {
              drainTimer = setTimeout(() => {
                cleanup();
                res.destroy();
              }, drainTimeoutMs);
              drainTimer.unref();
              res.once("drain", () => {
                if (drainTimer) clearTimeout(drainTimer);
                drainTimer = undefined;
              });
            }
          });
          if (done) unsub(); // closed while the first frames were written
          return;
        }

        const turnMatch = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/turns$/);
        if (req.method === "POST" && turnMatch) {
          const sessionId = segment(turnMatch[1]!);
          // Attachment data may add up to the allowance; the rest of the body (the text) keeps the usual cap.
          // The drain past the raised cap stays what it was for the text alone (15 x maxBody).
          const { value: body, size } = await readSizedJsonBody<SubmitTurnRequest>(req, maxBody + ATTACHMENT_BODY_ALLOWANCE, maxBody * 15);
          if (size - attachmentDataBytes(body) > maxBody) {
            throw new DaemonHttpError(413, `Request body is larger than ${maxBody} bytes.`);
          }
          const result = await opts.hub.submitTurn(sessionId, body);
          return sendJson(res, 200, result);
        }

        const artifactsMatch = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/artifacts(?:\/(.*))?$/);
        if (req.method === "GET" && artifactsMatch) {
          const sessionId = segment(artifactsMatch[1]!);
          const cursor = artifactsMatch[2];
          const page = await opts.hub.listArtifacts(sessionId, cursor === undefined ? undefined : segment(cursor));
          return sendJson(res, 200, page);
        }

        const modelsMatch = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/models$/);
        if (req.method === "GET" && modelsMatch) {
          return sendJson(res, 200, await opts.hub.modelsInfo(segment(modelsMatch[1]!)));
        }

        const modelMatch = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/model$/);
        if (req.method === "POST" && modelMatch) {
          const sessionId = segment(modelMatch[1]!);
          const body = await readJsonBody<unknown>(req, maxBody);
          return sendJson(res, 200, await opts.hub.changeModel(sessionId, body));
        }

        const reflectMatch = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/reflect$/);
        if (req.method === "POST" && reflectMatch) {
          await readJsonBody<unknown>(req, maxBody);
          return sendJson(res, 200, await opts.hub.reflectSession(segment(reflectMatch[1]!)));
        }

        const learningsMatch = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/learnings$/);
        if (req.method === "GET" && learningsMatch) {
          return sendJson(res, 200, await opts.hub.pendingLearnings(segment(learningsMatch[1]!)));
        }

        const learningMatch = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/learnings\/([^/]+)$/);
        if (req.method === "POST" && learningMatch) {
          const body = await readJsonBody<unknown>(req, maxBody);
          return sendJson(res, 200, await opts.hub.decideLearning(segment(learningMatch[1]!), segment(learningMatch[2]!), body));
        }

        const abortMatch = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/abort$/);
        if (req.method === "POST" && abortMatch) {
          // The body is not used, but the same limits apply before anything is aborted (413 first).
          await readJsonBody<unknown>(req, maxBody);
          return sendJson(res, 200, await opts.hub.abortTurn(segment(abortMatch[1]!)));
        }

        const apprMatch = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/approvals\/([^/]+)$/);
        if (req.method === "POST" && apprMatch) {
          const sessionId = segment(apprMatch[1]!);
          const approvalId = segment(apprMatch[2]!);
          // The hub validates change-set hashes and hop decisions under the session lock.
          const body = await readJsonBody<ApprovalDecisionBody>(req, maxBody);
          const { status, ...result } = await opts.hub.resolveApproval(sessionId, approvalId, body);
          return sendJson(res, status ?? (result.ok ? 200 : 403), result);
        }

        // Charter questions (slice 1d). Never an approval route: it takes question ids only, and the
        // approval route never takes a question id.
        const answerMatch = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/answers$/);
        if (req.method === "POST" && answerMatch) {
          const sessionId = segment(answerMatch[1]!);
          const body = await readJsonBody<AnswerQuestionRequest>(req, Math.min(maxBody, MAX_ANSWER_BODY_BYTES));
          return sendJson(res, 200, await opts.hub.answerQuestionCharter(sessionId, body));
        }

        const qMatch = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/questions\/([^/]+)$/);
        if (req.method === "POST" && qMatch) {
          const sessionId = segment(qMatch[1]!);
          const questionId = segment(qMatch[2]!);
          // The legacy route has the answers route's cap (fix round 1).
          const body = await readJsonBody<QuestionAnswerBody>(req, Math.min(maxBody, MAX_ANSWER_BODY_BYTES));
          const result = await opts.hub.answerQuestion(sessionId, questionId, body);
          return sendJson(res, result.ok ? 200 : 404, result);
        }

        return sendJson(res, 404, { error: "Route not found" });
      } catch (err) {
        try {
          if (err instanceof DaemonHttpError) {
            return sendJson(res, err.status, { error: err.message, ...(err.code ? { code: err.code } : {}) });
          }
          // Unexpected: a generic text. The error's own message can name the daemon's private storage paths.
          return sendJson(res, 500, { error: "Internal error in the daemon; the request may not have completed." });
        } catch {
          res.destroy(); // nothing more can be said on this connection
        }
      }
    });
  }

  /**
   * Whether a Host header names the loopback address this server is bound to (127.0.0.2, say), so the
   * URL `start()` returns is one the server answers. Only for a loopback bind.
   */
  private boundHost(header: string | undefined): boolean {
    if (header === undefined || !isLoopbackBind(this.host) || /^localhost$/i.test(this.host)) return false;
    const bound = this.host.includes(":") ? `[${this.host.replace(/^\[|\]$/g, "")}]` : this.host;
    const port = (this.server.address() as AddressInfo | null)?.port;
    return header.toLowerCase() === bound.toLowerCase() || header.toLowerCase() === `${bound}:${port}`.toLowerCase();
  }

  async start(): Promise<{ url: string; port: number }> {
    await new Promise<void>((resolve, reject) => {
      // A listen error (port in use, an address the machine does not have) rejects instead of being
      // thrown as an unhandled 'error' event.
      const onError = (error: Error) => reject(error);
      this.server.once("error", onError);
      this.server.listen(this.port, this.host, () => {
        this.server.off("error", onError);
        resolve();
      });
    });
    const addr = this.server.address() as AddressInfo;
    const host = this.host.includes(":") ? `[${this.host}]` : this.host; // an IPv6 address is bracketed in a URL
    return { url: `http://${host}:${addr.port}`, port: addr.port };
  }

  async stop(): Promise<void> {
    const closed = new Promise<void>((resolve, reject) => {
      this.server.close((err) => (err ? reject(err) : resolve()));
    });
    this.server.closeAllConnections(); // open SSE streams would otherwise keep the server alive
    await closed;
  }
}
