import type { DaemonRequest } from "../shared/bridge.ts";

/** Largest request body the renderer may send (serialized JSON). A turn's text is the only big one. */
export const MAX_IPC_BODY_BYTES = 256 * 1024;

/** Thrown for a request the host refuses to forward; the renderer sees only `message`. */
export class IpcRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IpcRefusal";
  }
}

const ID = "[A-Za-z0-9_-]{1,64}";

interface Route {
  method: "GET" | "POST";
  pattern: RegExp;
  /** Checks the body; returns the exact body to forward (unknown fields are refused, not dropped). */
  body: (body: unknown) => Record<string, unknown> | undefined;
}

function exactKeys(body: unknown, keys: string[]): Record<string, unknown> {
  if (typeof body !== "object" || body === null || Array.isArray(body) || Object.getPrototypeOf(body) !== Object.prototype) {
    throw new IpcRefusal("The request body must be a plain object.");
  }
  const record = body as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!keys.includes(key)) throw new IpcRefusal(`The request body may not carry "${key.slice(0, 40)}".`);
  }
  return record;
}

const noBody = (body: unknown) => {
  if (body !== undefined) exactKeys(body, []);
  return undefined;
};

/**
 * The daemon routes a window may use, for its own session only. Opening sessions, questions and
 * health stay with the host. The model picker reads `models` and posts `model` (`{ modelId, reasoning }`). An approval body is `{ approved }` alone: a typed permit never crosses.
 */
function routes(sid: string): Route[] {
  return [
    { method: "GET", pattern: new RegExp(`^/v1/sessions/${sid}/snapshot$`), body: noBody },
    {
      method: "POST",
      pattern: new RegExp(`^/v1/sessions/${sid}/turns$`),
      body: (raw) => {
        const b = exactKeys(raw, ["requestId", "text"]);
        if (typeof b.requestId !== "string" || !new RegExp(`^${ID}$`).test(b.requestId)) {
          throw new IpcRefusal("requestId must be 1-64 letters, digits, '_' or '-'.");
        }
        if (typeof b.text !== "string" || b.text.trim() === "") throw new IpcRefusal("text must be a non-empty string.");
        return { requestId: b.requestId, text: b.text };
      },
    },
    { method: "POST", pattern: new RegExp(`^/v1/sessions/${sid}/abort$`), body: () => ({}) },
    // The model picker: read what may be picked, and pick for the next turn. Nothing else crosses.
    { method: "GET", pattern: new RegExp(`^/v1/sessions/${sid}/models$`), body: noBody },
    {
      method: "POST",
      pattern: new RegExp(`^/v1/sessions/${sid}/model$`),
      body: (raw) => {
        const b = exactKeys(raw, ["modelId", "reasoning"]);
        if (typeof b.modelId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(b.modelId)) throw new IpcRefusal("modelId must be a model id.");
        if (typeof b.reasoning !== "string" || !/^(?:off|minimal|low|medium|high|xhigh|max)$/.test(b.reasoning)) throw new IpcRefusal("reasoning must be a reasoning level.");
        return { modelId: b.modelId, reasoning: b.reasoning };
      },
    },
    {
      method: "POST",
      pattern: new RegExp(`^/v1/sessions/${sid}/approvals/${ID}$`),
      body: (raw) => {
        const b = exactKeys(raw, ["approved"]);
        if (typeof b.approved !== "boolean") throw new IpcRefusal("approved must be true or false.");
        return { approved: b.approved };
      },
    },
  ];
}

/**
 * Validates a renderer request before the host forwards it to its own daemon. Only a path is given:
 * the host adds its loopback address and token, so a window can neither pick another host nor see
 * the token. Anything else (other routes, other sessions, query strings, oversize bodies) is refused.
 */
export function validateDaemonRequest(input: unknown, sessionId: string): DaemonRequest {
  if (!new RegExp(`^${ID}$`).test(sessionId)) throw new IpcRefusal("No session is open.");
  if (typeof input !== "object" || input === null) throw new IpcRefusal("A request must be an object.");
  const { method, path, body } = input as Record<string, unknown>;
  if (method !== "GET" && method !== "POST") throw new IpcRefusal("Only GET and POST are forwarded.");
  if (typeof path !== "string" || path.length > 256) throw new IpcRefusal("The path must be a short string.");
  if (body !== undefined) {
    let size: number;
    try {
      size = Buffer.byteLength(JSON.stringify(body) ?? "", "utf8");
    } catch {
      throw new IpcRefusal("The request body must be JSON.");
    }
    if (size > MAX_IPC_BODY_BYTES) throw new IpcRefusal(`The request body is larger than ${MAX_IPC_BODY_BYTES} bytes.`);
  }
  const route = routes(sessionId).find((r) => r.method === method && r.pattern.test(path));
  if (!route) throw new IpcRefusal("That daemon route is not available to the window.");
  const checked = route.body(body);
  return checked === undefined ? { method, path } : { method, path, body: checked };
}
