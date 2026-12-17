/**
 * What an eval keeps of an adapter error. A provider's error text can echo an API key (in a URL query
 * string or a JSON field), a local credential-file path or terminal control characters, so neither the
 * table nor a `--record` file holds it: only a category from a fixed list and an HTTP status code that
 * is checked to be one.
 */

export const ADAPTER_ERROR_CATEGORIES = [
  "rate_limited",
  "quota",
  "overloaded",
  "context_too_long",
  "auth",
  "bad_request",
  "server_error",
  "network",
  "other",
] as const;

export type AdapterErrorCategory = (typeof ADAPTER_ERROR_CATEGORIES)[number];

export interface AdapterErrorSummary {
  category: AdapterErrorCategory;
  /** An HTTP status code (an integer from 100 to 599) that the error text states as one. */
  status?: number;
}

/** A status code at the start (`429 {...}`) or named as one (`status: 503`, `"status_code":400`, `HTTP/1.1 502`). */
const STATUS_PATTERNS = [/^\s*([1-5]\d{2})(?!\d)/, /\b(?:status(?:[ _-]?code)?|http(?:\/\d(?:\.\d)?)?)["'\s:=]{0,4}([1-5]\d{2})(?!\d)/i];

const PRECISE: [AdapterErrorCategory, RegExp][] = [
  ["context_too_long", /context (?:length|window)|maximum context|too many tokens|prompt is too long|input is too long|token limit/i],
  ["quota", /quota|billing|credit balance|insufficient[ _](?:funds|credit|quota)/i],
];

const BROAD: [AdapterErrorCategory, RegExp][] = [
  ["rate_limited", /rate[ _-]?limit|too many requests/i],
  ["overloaded", /overloaded|unavailable|capacity/i],
  ["auth", /unauthori[sz]ed|forbidden|invalid[ _-]?(?:api[ _-]?)?key|authentication|permission denied/i],
  ["network", /timed? ?out|timeout|econnreset|econnrefused|enotfound|etimedout|fetch failed|network|socket hang up/i],
  ["bad_request", /bad request|invalid request|unsupported|invalid[ _]parameter|not supported/i],
];

const BY_STATUS: Record<number, AdapterErrorCategory> = {
  400: "bad_request", 401: "auth", 402: "quota", 403: "auth", 404: "bad_request", 408: "network", 413: "context_too_long",
  422: "bad_request", 429: "rate_limited", 500: "server_error", 502: "server_error", 503: "overloaded", 504: "network", 529: "overloaded",
};

function statusIn(text: string): number | undefined {
  for (const pattern of STATUS_PATTERNS) {
    const digits = pattern.exec(text)?.[1];
    if (digits === undefined) continue;
    const status = Number(digits);
    if (Number.isInteger(status) && status >= 100 && status <= 599) return status;
  }
  return undefined;
}

/** Sorts an adapter's error into a category from the list; the adapters' own `Model error on <id>:` prefix is set aside first. */
export function classifyAdapterError(error: unknown): AdapterErrorSummary {
  const raw = error instanceof Error ? error.message : String(error);
  const text = raw.replace(/^\s*Model error(?: on [^:]*)?:\s*/i, "");
  const status = statusIn(text);
  const category = PRECISE.find(([, words]) => words.test(text))?.[0]
    ?? (status !== undefined ? BY_STATUS[status] : undefined)
    ?? BROAD.find(([, words]) => words.test(text))?.[0]
    ?? (status !== undefined && status >= 500 ? "server_error" : "other");
  return { category, ...(status !== undefined ? { status } : {}) };
}

/** The category and status as a few words for the table: `rate_limited (HTTP 429)`. */
export function describeAdapterError(summary: AdapterErrorSummary): string {
  return summary.status === undefined ? summary.category : `${summary.category} (HTTP ${summary.status})`;
}
