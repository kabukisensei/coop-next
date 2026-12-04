import test from "node:test";
import assert from "node:assert/strict";

import { resolveScope } from "../packages/config/src/index.ts";
import { CoopToolRegistry } from "../packages/policy/src/index.ts";
import type { ExecutionEnv } from "../packages/policy/src/types.ts";
import {
  AskUserValidationError,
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
