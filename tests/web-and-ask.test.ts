import test from "node:test";
import assert from "node:assert/strict";

import { resolveScope } from "../packages/config/src/index.ts";
import { CoopToolRegistry } from "../packages/policy/src/index.ts";
import type { ExecutionEnv } from "../packages/policy/src/types.ts";
import {
  AskUserValidationError,
  WEB_FETCH_MAX_BODY_BYTES,
  WEB_FETCH_MAX_REDIRECTS,
  WebFetchSecurityError,
  assertSafePublicUrl,
  createAskUserTool,
  createWebFetchTool,
  extractReadableText,
} from "../packages/tools-coop/src/index.ts";

const dummyScope = resolveScope({
  repoRoot: "/tmp/acme-repo",
  clientBaseDir: "/tmp/coop-clients",
  project: { schema_version: 1, client_id: "acme", repositories: [] },
});

const dummyEnv: ExecutionEnv = {
  readFile: async () => "",
  writeFile: async () => {},
  exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
};

test("web_fetch blocks HTTP, localhost, RFC1918, and Azure IMDS metadata endpoints", () => {
  assert.throws(() => assertSafePublicUrl("http://learn.microsoft.com/"), WebFetchSecurityError);
  assert.throws(() => assertSafePublicUrl("https://localhost:8080/secret"), WebFetchSecurityError);
  assert.throws(() => assertSafePublicUrl("https://169.254.169.254/metadata/instance"), WebFetchSecurityError);
  assert.throws(() => assertSafePublicUrl("https://10.0.0.5/internal"), WebFetchSecurityError);
  assert.equal(
    assertSafePublicUrl("https://learn.microsoft.com/en-us/fabric/").hostname,
    "learn.microsoft.com",
  );
});

test("web_fetch strips HTML scripts/tags and truncates cleanly", async () => {
  const parsed = extractReadableText(
    "<html><head><title>Fabric Docs</title><script>alert(1)</script></head><body><h1>Warehouse</h1><p>T-SQL &amp; DAX</p></body></html>",
    "text/html; charset=utf-8",
  );
  assert.equal(parsed.title, "Fabric Docs");
  assert.equal(parsed.text, "Warehouse T-SQL & DAX");

  const tool = createWebFetchTool();
  const registry = new CoopToolRegistry();
  registry.register(tool.contract);
  assert.equal(tool.contract.replay, "safe");

  const res = await tool.execute(
    { url: "https://learn.microsoft.com/en-us/fabric/", maxChars: 500 },
    {
      scope: dummyScope,
      env: dummyEnv,
      cwd: "/tmp/acme-repo",
      fetchFn: (async () =>
        new Response("<html><title>MS Learn</title><body>Hello Fabric</body></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        })) as typeof fetch,
    },
  );
  assert.equal(res.status, 200);
  assert.equal(res.title, "MS Learn");
  assert.equal(res.content, "Hello Fabric");
});

test("web_fetch blocks private addresses in every spelling the URL parser accepts", () => {
  const blocked = [
    "https://[::ffff:127.0.0.1]/", // IPv4-mapped IPv6 loopback
    "https://[::ffff:a9fe:a9fe]/", // IPv4-mapped metadata address, hex form
    "https://[::]/",
    "https://[0:0:0:0:0:0:0:1]/",
    "https://[64:ff9b::a9fe:a9fe]/", // NAT64 metadata
    "https://[2002:a9fe:a9fe::]/", // 6to4 metadata
    "https://[fd00::1]/",
    "https://[fe80::1]/",
    "https://localhost./", // trailing dot
    "https://foo.localhost/",
    "https://2130706433/", // 127.0.0.1 as one number
    "https://0x7f.1/",
    "https://100.100.100.200/", // carrier-grade NAT range (some clouds' metadata)
    "https://224.0.0.1/",
    "https://intranet/", // single-label name
    "https://metadata.google.internal/",
    "https://printer.lan/",
  ];
  for (const url of blocked) assert.throws(() => assertSafePublicUrl(url), WebFetchSecurityError, url);
  assert.throws(() => assertSafePublicUrl("https://user:pw@learn.microsoft.com/"), /credentials/);
  for (const url of ["https://[2606:4700:4700::1111]/", "https://1.1.1.1/", "https://[::ffff:8.8.8.8]/", "https://learn.microsoft.com./x", "https://fdic.gov/", "https://fc00.example.com/"]) {
    assert.doesNotThrow(() => assertSafePublicUrl(url), url);
  }
});

const fetchCtx = (fetchFn: typeof fetch) => ({ scope: dummyScope, env: dummyEnv, cwd: "/tmp/acme-repo", fetchFn });

test("web_fetch checks every redirect hop and refuses one that points at a private address", async () => {
  const tool = createWebFetchTool();
  const asked: string[] = [];
  const hops: Record<string, Response | (() => Response)> = {};
  const fetchFn = (async (url: string, init?: RequestInit) => {
    asked.push(url);
    assert.equal(init?.redirect, "manual", "redirects are never followed by fetch itself");
    const next = hops[url];
    if (!next) throw new Error(`unexpected fetch ${url}`);
    return typeof next === "function" ? next() : next;
  }) as typeof fetch;
  const redirect = (to: string, status = 302) => () => new Response(null, { status, headers: { location: to } });

  hops["https://docs.example.com/a"] = redirect("/b", 301);
  hops["https://docs.example.com/b"] = () => new Response("landed", { status: 200, headers: { "content-type": "text/plain" } });
  const ok = await tool.execute({ url: "https://docs.example.com/a" }, fetchCtx(fetchFn));
  assert.equal(ok.content, "landed");
  assert.equal(ok.url, "https://docs.example.com/b", "the result names the page that answered");

  asked.length = 0;
  hops["https://docs.example.com/to-metadata"] = redirect("https://169.254.169.254/metadata/instance");
  await assert.rejects(() => tool.execute({ url: "https://docs.example.com/to-metadata" }, fetchCtx(fetchFn)), WebFetchSecurityError);
  assert.deepEqual(asked, ["https://docs.example.com/to-metadata"], "the private hop is never fetched");

  hops["https://docs.example.com/to-http"] = redirect("http://docs.example.com/plain");
  await assert.rejects(() => tool.execute({ url: "https://docs.example.com/to-http" }, fetchCtx(fetchFn)), /Only https/);

  hops["https://docs.example.com/loop"] = redirect("https://docs.example.com/loop", 307);
  asked.length = 0;
  await assert.rejects(() => tool.execute({ url: "https://docs.example.com/loop" }, fetchCtx(fetchFn)), /stopped after 5 redirects/);
  assert.equal(asked.length, WEB_FETCH_MAX_REDIRECTS + 1);

  hops["https://docs.example.com/not-modified"] = () => new Response(null, { status: 304 });
  const notModified = await tool.execute({ url: "https://docs.example.com/not-modified" }, fetchCtx(fetchFn));
  assert.equal(notModified.status, 304, "a 3xx without a location is the answer, not a redirect");
});

test("web_fetch stops downloading a huge body at its byte cap", async () => {
  const tool = createWebFetchTool();
  const chunk = new TextEncoder().encode("a".repeat(64 * 1024));
  let served = 0;
  let cancelled = false;
  const fetchFn = (async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          served += chunk.byteLength;
          controller.enqueue(chunk);
        },
        cancel() {
          cancelled = true;
        },
      }),
      { status: 200, headers: { "content-type": "text/plain" } },
    )) as typeof fetch;
  const res = await tool.execute({ url: "https://docs.example.com/endless", maxChars: 1_000 }, fetchCtx(fetchFn));
  assert.equal(res.truncated, true);
  assert.ok(res.content.endsWith("...[truncated]"));
  assert.ok(cancelled, "the rest of the download is cancelled");
  assert.ok(served <= WEB_FETCH_MAX_BODY_BYTES + 2 * chunk.byteLength, `served ${served} bytes for an endless body`);
});

test("ask_user validates options and pauses cleanly via requestUserDecision", async () => {
  const tool = createAskUserTool();
  const registry = new CoopToolRegistry();
  registry.register(tool.contract);
  assert.equal(tool.contract.replay, "unsafe");

  // Rejects fewer than 2 options
  await assert.rejects(
    () =>
      tool.execute(
        {
          question: "Which grain?",
          context: "Fact table grain is ambiguous.",
          options: [{ id: "line", label: "Order line" }],
        },
        {
          scope: dummyScope,
          env: dummyEnv,
          cwd: "/tmp/acme-repo",
          requestUserDecision: async (req) => ({
            questionId: req.questionId,
            selectedOptionId: "line",
            answeredAt: new Date().toISOString(),
          }),
        },
      ),
    AskUserValidationError,
  );

  // Resolves valid 2-option decision
  const reply = await tool.execute(
    {
      question: "Which grain should gold.fact_sales use?",
      context: "Upstream silver.orders has both header and line records.",
      options: [
        { id: "line", label: "Order line grain", tradeoff: "Supports item-level DAX; larger table" },
        { id: "header", label: "Order header grain", tradeoff: "Smaller; loses SKU breakdown" },
      ],
      recommendedOptionId: "line",
    },
    {
      scope: dummyScope,
      env: dummyEnv,
      cwd: "/tmp/acme-repo",
      requestUserDecision: async (req) => {
        assert.equal(req.recommendedOptionId, "line");
        return {
          questionId: req.questionId,
          selectedOptionId: "line",
          answeredAt: new Date().toISOString(),
        };
      },
    },
  );
  assert.equal(reply.selectedOptionId, "line");
});
