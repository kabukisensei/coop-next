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

/** Names that never resolve to a public site: loopback, mDNS and private or cloud-internal suffixes. */
const PRIVATE_NAME_PATTERNS: RegExp[] = [
  /^localhost$/,
  /\.localhost$/,
  /\.local$/,
  /\.internal$/,
  /\.lan$/,
  /\.home\.arpa$/,
];

/** The four octets of a dotted IPv4 literal, or undefined. The URL parser already turns 0x7f.1 or 2130706433 into this form. */
function ipv4Octets(host: string): number[] | undefined {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return undefined;
  const octets = m.slice(1).map(Number);
  return octets.every((o) => o <= 255) ? octets : undefined;
}

/** Whether an IPv4 address is anywhere but the public internet (RFC 6890 special-purpose ranges). */
function isNonPublicIpv4([a, b]: number[]): boolean {
  if (a === undefined || b === undefined) return true;
  return (
    a === 0 || // "this network"
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT
    (a === 169 && b === 254) || // link-local, cloud metadata (169.254.169.254)
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0) || // 192.0.0.0/24 protocol assignments, 192.0.2.0/24 documentation
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    a >= 224 // multicast, reserved, broadcast
  );
}

/** An IPv6 literal (without brackets) as eight 16-bit groups, or undefined if it is not one. */
function ipv6Groups(host: string): number[] | undefined {
  let text = host;
  const tail: number[] = [];
  const dotted = /^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (dotted) {
    const v4 = ipv4Octets(dotted[2]!);
    if (!v4) return undefined;
    tail.push((v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!);
    text = dotted[1]!.endsWith("::") ? dotted[1]! : dotted[1]!.slice(0, -1);
  }
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const parse = (part: string) => (part === "" ? [] : part.split(":"));
  const head = parse(halves[0]!);
  const rest = halves.length === 2 ? parse(halves[1]!) : [];
  if (![...head, ...rest].every((g) => /^[0-9a-f]{1,4}$/i.test(g))) return undefined;
  const known = head.length + rest.length + tail.length;
  if (halves.length === 1 ? known !== 8 : known > 7) return undefined;
  const fill = new Array<number>(8 - known).fill(0);
  return [...head.map((g) => parseInt(g, 16)), ...fill, ...rest.map((g) => parseInt(g, 16)), ...tail];
}

/** Whether an IPv6 address is anywhere but the public internet, including IPv4 addresses carried inside one. */
function isNonPublicIpv6(g: number[]): boolean {
  const first = g[0]!;
  const zeroUpTo = (n: number) => g.slice(0, n).every((x) => x === 0);
  const embedded = () => [g[6]! >> 8, g[6]! & 0xff, g[7]! >> 8, g[7]! & 0xff];
  if (zeroUpTo(8)) return true; // ::
  if (zeroUpTo(7) && g[7] === 1) return true; // ::1
  if (zeroUpTo(5) && g[5] === 0xffff) return isNonPublicIpv4(embedded()); // ::ffff:a.b.c.d (IPv4-mapped)
  if (zeroUpTo(6)) return true; // ::a.b.c.d (deprecated IPv4-compatible)
  if (first === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return isNonPublicIpv4(embedded()); // NAT64
  if (first === 0x2002) return isNonPublicIpv4([g[1]! >> 8, g[1]! & 0xff, g[2]! >> 8, g[2]! & 0xff]); // 6to4
  return (
    (first & 0xfe00) === 0xfc00 || // unique local fc00::/7
    (first & 0xffc0) === 0xfe80 || // link-local fe80::/10
    (first & 0xffc0) === 0xfec0 || // site-local fec0::/10
    (first & 0xff00) === 0xff00 || // multicast
    (first === 0x2001 && g[1] === 0x0db8) // documentation
  );
}

/** Why a URL's host is not a public site, or undefined when it is one. */
function nonPublicHostReason(rawHost: string): string | undefined {
  // `URL.hostname` keeps the brackets of an IPv6 literal and a trailing dot of a name ("localhost.").
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (host === "") return "an empty host";
  if (rawHost.startsWith("[")) {
    const groups = ipv6Groups(host);
    return !groups || isNonPublicIpv6(groups) ? "a loopback, private, link-local or reserved IPv6 address" : undefined;
  }
  const v4 = ipv4Octets(host);
  if (v4) return isNonPublicIpv4(v4) ? "a loopback, private, link-local, metadata or reserved IPv4 address" : undefined;
  if (PRIVATE_NAME_PATTERNS.some((re) => re.test(host))) return "a local or internal name";
  if (!host.includes(".")) return "a single-label name, which only resolves on a local network";
  return undefined;
}

/**
 * Validates that a URL is public HTTPS and does not target loopback, private or link-local
 * networks, cloud metadata endpoints (e.g. Azure IMDS), or an IPv4 address dressed as IPv6.
 * It checks the URL's own text; a public name whose DNS answer is private is not caught here.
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
  if (parsed.username !== "" || parsed.password !== "") {
    throw new WebFetchSecurityError("web_fetch does not send credentials in a URL.");
  }

  const reason = nonPublicHostReason(parsed.hostname);
  if (reason !== undefined) {
    throw new WebFetchSecurityError(
      `Blocked private, loopback, or metadata host: ${parsed.hostname} (${reason})`,
    );
  }

  return parsed;
}

/** Redirects web_fetch follows, each one checked like the first URL. */
export const WEB_FETCH_MAX_REDIRECTS = 5;
/** Bytes of a response body web_fetch reads before it stops; the rest is never downloaded. */
export const WEB_FETCH_MAX_BODY_BYTES = 2 * 1024 * 1024;

/** The body as text, reading at most `maxBytes` and cancelling the rest of the download. */
async function readBodyCapped(res: Response, maxBytes: number): Promise<{ body: string; cut: boolean }> {
  if (!res.body) return { body: "", cut: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let cut = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.byteLength > maxBytes) {
      chunks.push(value.subarray(0, maxBytes - size));
      size = maxBytes;
      cut = true;
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
    size += value.byteLength;
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return { body: new TextDecoder().decode(all), cut };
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
        // Redirects are followed by hand so that every hop passes the same host check as the first
        // URL: a public page must not be able to bounce the fetch to a metadata or private address.
        let current = parsed;
        let res: Response;
        for (let hop = 0; ; hop++) {
          res = await fetchImpl(current.toString(), {
            method: "GET",
            redirect: "manual",
            headers: {
              Accept: "text/markdown, text/plain, text/html, application/json;q=0.9",
              "User-Agent": "coop-next/0.1 (analytics-engineering-agent)",
            },
            signal: controller.signal,
          });
          const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
          if (location === null) break;
          await res.body?.cancel().catch(() => {});
          if (hop >= WEB_FETCH_MAX_REDIRECTS) {
            throw new WebFetchSecurityError(`web_fetch stopped after ${WEB_FETCH_MAX_REDIRECTS} redirects from ${parsed.toString()}.`);
          }
          let next: string;
          try {
            next = new URL(location, current).toString();
          } catch {
            throw new WebFetchSecurityError(`Invalid redirect location from ${current.toString()}.`);
          }
          current = assertSafePublicUrl(next);
        }

        const contentType = res.headers.get("content-type") ?? "text/plain";
        const { body, cut } = await readBodyCapped(res, WEB_FETCH_MAX_BODY_BYTES);
        const { title, text } = extractReadableText(body, contentType);
        const truncated = cut || text.length > maxChars;

        return {
          url: current.toString(),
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
