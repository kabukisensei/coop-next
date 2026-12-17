import { MAX_IMAGES, MAX_TEXT_DOCUMENTS } from "@coop/daemon";
import { MAX_CHANGE_SET_HOPS } from "@coop/runtime";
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

/** Most attachment ids one call names (the host never holds more unsent: attach.ts `MAX_HELD`). */
export const MAX_ATTACHMENT_IDS = 30;

/** Most attachment ids one turn or steer names: what one message may carry (5 images and 5 documents). */
export const MAX_MESSAGE_ATTACHMENTS = MAX_IMAGES + MAX_TEXT_DOCUMENTS;

/** An attachment id the window may name: what the host's `AttachmentStore` makes. */
const ATTACHMENT_ID = /^att_[0-9a-f]{16}$/;

/** A list of attachment ids from the window: at most `max`, each one the host could have made; duplicates dropped. */
export function attachmentIdList(raw: unknown, max = MAX_ATTACHMENT_IDS): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > max || !raw.every((id) => typeof id === "string" && ATTACHMENT_ID.test(id))) {
    throw new IpcRefusal("attachments must be a short list of attachment ids.");
  }
  return [...new Set(raw as string[])];
}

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
 * health stay with the host. The model picker reads `models` and posts `model` (`{ modelId, reasoning }`).
 * Change-set decisions can carry review data alongside the hash. A typed permit never crosses.
 */
function routes(sid: string): Route[] {
  return [
    { method: "GET", pattern: new RegExp(`^/v1/sessions/${sid}/artifacts$`), body: noBody },
    { method: "GET", pattern: new RegExp(`^/v1/sessions/${sid}/artifacts/[A-Za-z0-9_-]{43}$`), body: noBody },
    { method: "GET", pattern: new RegExp(`^/v1/sessions/${sid}/snapshot$`), body: noBody },
    {
      method: "POST",
      pattern: new RegExp(`^/v1/sessions/${sid}/turns$`),
      body: (raw) => {
        const b = exactKeys(raw, ["requestId", "text", "mode", "attachments"]);
        if (typeof b.requestId !== "string" || !new RegExp(`^${ID}$`).test(b.requestId)) {
          throw new IpcRefusal("requestId must be 1-64 letters, digits, '_' or '-'.");
        }
        if (typeof b.text !== "string" || b.text.trim() === "") throw new IpcRefusal("text must be a non-empty string.");
        // A steer is never implied: only the exact word, and a turn says so or says nothing.
        if (b.mode !== undefined && b.mode !== "turn" && b.mode !== "steer") throw new IpcRefusal('mode must be "turn" or "steer".');
        // Attachments cross as ids of what the host holds (attach.ts); the host puts the bytes in.
        const attachments = attachmentIdList(b.attachments, MAX_MESSAGE_ATTACHMENTS);
        return {
          requestId: b.requestId,
          text: b.text,
          ...(b.mode !== undefined ? { mode: b.mode } : {}),
          ...(attachments.length > 0 ? { attachments } : {}),
        };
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
        const b = exactKeys(raw, ["approved", "changeSetHash", "rejectedHopIds", "comment"]);
        if (typeof b.approved !== "boolean") throw new IpcRefusal("approved must be true or false.");
        const { approved, changeSetHash, rejectedHopIds, comment } = b;
        if (changeSetHash === undefined) {
          exactKeys(b, ["approved"]);
          return { approved };
        }
        if (typeof changeSetHash !== "string" || changeSetHash.length > 128) {
          throw new IpcRefusal("changeSetHash must be a string of at most 128 characters.");
        }
        // The copy that was checked is the one forwarded, so the window's array is never reused.
        const hopIds = Array.isArray(rejectedHopIds) && rejectedHopIds.length <= MAX_CHANGE_SET_HOPS
          ? Array.from(rejectedHopIds as unknown[])
          : undefined;
        if (rejectedHopIds !== undefined &&
            (hopIds === undefined || !hopIds.every((id) => typeof id === "string" && id.length <= 128))) {
          throw new IpcRefusal(`rejectedHopIds must be a list of at most ${MAX_CHANGE_SET_HOPS} strings of at most 128 characters.`);
        }
        if (comment !== undefined && (typeof comment !== "string" || comment.length > 2_000)) {
          throw new IpcRefusal("comment must be a string of at most 2,000 characters.");
        }
        // The daemon checks the hash and hop IDs against the held approval and returns 409 or 400.
        return {
          approved, changeSetHash,
          ...(hopIds !== undefined ? { rejectedHopIds: hopIds } : {}),
          ...(comment !== undefined ? { comment } : {}),
        };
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
