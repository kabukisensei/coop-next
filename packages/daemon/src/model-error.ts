/**
 * What a host may say about a failed model call. The provider's own error text is outside text that
 * can echo a request back (an API key in a URL query string or a JSON field, a local credential-file
 * path), so it never leaves the daemon: a turn_ended line is built only from a category on a fixed
 * list and an HTTP status code that is checked to be one.
 */

/** The fixed list of things a host says about a model error. */
export const MODEL_ERROR_CATEGORIES = [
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

export type ModelErrorCategory = (typeof MODEL_ERROR_CATEGORIES)[number];

/** A model error as it may leave the daemon: a category from the list, and a status code when one was found. */
export interface ModelErrorSummary {
  category: ModelErrorCategory;
  /** An HTTP status code (an integer from 100 to 599) read from the provider's text, when it states one. */
  status?: number;
}

const LINES: Record<ModelErrorCategory, string> = {
  rate_limited: "The model service is limiting requests right now. Wait a moment, then send your message again.",
  quota: "The model service says the account has used up its quota or credit.",
  overloaded: "The model service is overloaded or unavailable right now. Try again shortly.",
  context_too_long: "The conversation is too long for this model. Start a new session, or pick a model with a larger context.",
  auth: "The model service refused the credentials for this provider.",
  bad_request: "The model service rejected the request.",
  server_error: "The model service had an internal error. Try again.",
  network: "The model service could not be reached, or did not answer in time.",
  other: "The model service returned an error.",
};

/** A status code at the start (`429 {...}`) or named as one (`status: 503`, `"status_code":400`, `HTTP/1.1 502`). */
const STATUS_PATTERNS = [/^\s*([1-5]\d{2})(?!\d)/, /\b(?:status(?:[ _-]?code)?|http(?:\/\d(?:\.\d)?)?)["'\s:=]{0,4}([1-5]\d{2})(?!\d)/i];

function statusIn(detail: string): number | undefined {
  for (const pattern of STATUS_PATTERNS) {
    const digits = pattern.exec(detail)?.[1];
    if (digits === undefined) continue;
    const status = Number(digits);
    if (Number.isInteger(status) && status >= 100 && status <= 599) return status;
  }
  return undefined;
}

const BY_WORDS: [ModelErrorCategory, RegExp][] = [
  ["context_too_long", /context (?:length|window)|maximum context|too many tokens|prompt is too long|input is too long|token limit/i],
  ["quota", /quota|billing|credit balance|insufficient[ _](?:funds|credit|quota)/i],
  ["rate_limited", /rate[ _-]?limit|too many requests/i],
  ["overloaded", /overloaded|unavailable|capacity/i],
  ["auth", /unauthori[sz]ed|forbidden|invalid[ _-]?(?:api[ _-]?)?key|authentication|permission denied|not signed in/i],
  ["network", /timed? ?out|timeout|econnreset|econnrefused|enotfound|etimedout|fetch failed|network|socket hang up/i],
  ["bad_request", /bad request|invalid request|unsupported|invalid[ _]parameter|not supported/i],
];

const BY_STATUS: Record<number, ModelErrorCategory> = {
  400: "bad_request", 401: "auth", 402: "quota", 403: "auth", 404: "bad_request", 408: "network", 413: "context_too_long",
  422: "bad_request", 429: "rate_limited", 500: "server_error", 502: "server_error", 503: "overloaded", 504: "network", 529: "overloaded",
};

/**
 * Sorts a provider's error text into a category from the list. Words that name the cause most
 * exactly (a context overflow, a used-up quota) come before the status code, which comes before
 * the other words: a 400 about the context length is `context_too_long`, a 429 about quota `quota`.
 */
export function classifyModelError(detail: string): ModelErrorSummary {
  const status = statusIn(detail);
  const precise = BY_WORDS.slice(0, 2).find(([, words]) => words.test(detail))?.[0];
  const category = precise ?? (status !== undefined ? BY_STATUS[status] : undefined) ?? BY_WORDS.find(([, words]) => words.test(detail))?.[0] ?? (status !== undefined && status >= 500 ? "server_error" : "other");
  return { category, ...(status !== undefined ? { status } : {}) };
}

/** The turn_ended line for a model error: the category's own sentence, and the status code when there is one. */
export function modelErrorLine(summary: ModelErrorSummary): string {
  const line = LINES[summary.category] ?? LINES.other;
  return summary.status === undefined ? line : `${line} (HTTP ${summary.status})`;
}
