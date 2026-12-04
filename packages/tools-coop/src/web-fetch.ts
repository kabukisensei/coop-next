import type { RegisteredCoopTool } from "./types.ts";

export interface WebFetchArgs {
  url: string;
  maxChars?: number;
  timeoutMs?: number;
}

export interface WebFetchResult {
  url: string;
  status: number;
  contentType: string;
  title?: string;
  content: string;
  truncated: boolean;
}

export class WebFetchSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebFetchSecurityError";
  }
}

const PRIVATE_HOST_PATTERNS: RegExp[] = [
  /^localhost$/i,
  /\.local$/i,
  /\.internal$/i,
  /^127\./,
  /^10\./,
  /^192\.168\./,
  /^169\.254\./, // Link-local & Azure/cloud IMDS (169.254.169.254)
  /^172\.(1[6-9]|2\d|3[0-1])\./,
  /^0\./,
  /^\[?::1\]?$/,
  /^\[?fe80:/i,
  /^\[?fc00:/i,
  /^\[?fd/i,
];

/**
 * Validates that a URL is public HTTPS and does not target loopback,
 * RFC1918 private networks, or cloud metadata endpoints (e.g. Azure IMDS).
 */
export function assertSafePublicUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new WebFetchSecurityError(`Invalid URL: ${rawUrl}`);
  }

  if (parsed.protocol !== "https:") {
    throw new WebFetchSecurityError(
      `Only https:// URLs are permitted by web_fetch (got ${parsed.protocol}).`,
    );
  }

  const host = parsed.hostname.toLowerCase();
  if (PRIVATE_HOST_PATTERNS.some((re) => re.test(host))) {
    throw new WebFetchSecurityError(
      `Blocked private, loopback, or metadata host: ${host}`,
    );
  }

  return parsed;
}

export function extractReadableText(htmlOrText: string, contentType: string): {
  title?: string;
  text: string;
} {
  if (!contentType.toLowerCase().includes("html")) {
    return { text: htmlOrText.trim() };
  }

  const titleMatch = htmlOrText.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch?.[1]?.replace(/\s+/g, " ").trim();

  const stripped = htmlOrText
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<title\b[^>]*>[\s\S]*?<\/title>/gi, " ")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/\s+/g, " ")
    .trim();

  return { ...(title ? { title } : {}), text: stripped };
}

/**
 * Read-only, SSRF-hardened web_fetch tool for looking up public docs,
 * GitHub repos, specs, and release notes when the agent is uncertain.
 */
export function createWebFetchTool(): RegisteredCoopTool<WebFetchArgs, WebFetchResult> {
  return {
    contract: {
      name: "web_fetch",
      capability: "read",
      replay: "safe",
      // Model-only: a tool or script must not be able to reach the network behind the model's back.
      callers: ["model"],
    },
    async execute(args, ctx) {
      const parsed = assertSafePublicUrl(args.url);
      const maxChars = Math.min(Math.max(args.maxChars ?? 20_000, 500), 60_000);
      const timeoutMs = Math.min(Math.max(args.timeoutMs ?? 15_000, 1_000), 30_000);
      const fetchImpl = ctx.fetchFn ?? fetch;

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetchImpl(parsed.toString(), {
          method: "GET",
          headers: {
            Accept: "text/markdown, text/plain, text/html, application/json;q=0.9",
            "User-Agent": "coop-next/0.1 (analytics-engineering-agent)",
          },
          signal: controller.signal,
        });

        const contentType = res.headers.get("content-type") ?? "text/plain";
        const body = await res.text();
        const { title, text } = extractReadableText(body, contentType);
        const truncated = text.length > maxChars;

        return {
          url: parsed.toString(),
          status: res.status,
          contentType,
          ...(title ? { title } : {}),
          content: truncated ? `${text.slice(0, maxChars)}\n...[truncated]` : text,
          truncated,
        };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
