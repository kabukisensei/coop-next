import test from "node:test";
import assert from "node:assert/strict";
import { classifyModelError, MODEL_ERROR_CATEGORIES, modelErrorLine } from "../packages/daemon/src/index.ts";

test("model errors sort into a category from the fixed list, with a checked status code", () => {
  const cases: [string, { category: string; status?: number }][] = [
    ["429 {\"error\":{\"type\":\"rate_limit_error\"}}", { category: "rate_limited", status: 429 }],
    ["429 You exceeded your current quota, please check your plan and billing details", { category: "quota", status: 429 }],
    ["529 overloaded_error", { category: "overloaded", status: 529 }],
    ["status: 503 Service Unavailable", { category: "overloaded", status: 503 }],
    ["400 prompt is too long: 212000 tokens > 200000 maximum", { category: "context_too_long", status: 400 }],
    ["Bad request: context length exceeded", { category: "context_too_long" }],
    ["{\"status_code\":401,\"detail\":\"Unauthorized\"}", { category: "auth", status: 401 }],
    ["HTTP/1.1 502 Bad Gateway", { category: "server_error", status: 502 }],
    ["Bad request: unsupported parameter", { category: "bad_request" }],
    ["fetch failed: ECONNRESET", { category: "network" }],
    ["something odd happened", { category: "other" }],
  ];
  for (const [detail, expected] of cases) assert.deepEqual(classifyModelError(detail), expected, detail);
  for (const [detail] of cases) assert.ok(MODEL_ERROR_CATEGORIES.includes(classifyModelError(detail).category), detail);
});

test("a number that is not a status code is never sent as one", () => {
  for (const detail of ["status: 999 nope", "1429 tokens", "status 42", "request 4290 failed", "token sk-429abc"]) {
    assert.equal(classifyModelError(detail).status, undefined, detail);
  }
});

test("a model error line is built only from the category and status: echoed keys and paths never reach it", () => {
  const fakeKey = "sk-proj-" + "A".repeat(48);
  const probes = [
    `400 invalid request to https://api.example.test/v1/chat?api_key=${fakeKey}&model=x`,
    `{"error":{"message":"bad key","api_key":"${fakeKey}"}}`,
    "401 could not read credentials from /home/acme/.config/acme/auth.json",
    `Invalid key ${fakeKey}`,
  ];
  for (const detail of probes) {
    const summary = classifyModelError(detail);
    const line = modelErrorLine(summary);
    const sent = JSON.stringify({ line, summary });
    for (const leak of ["sk-proj", "AAAA", "api.example.test", "auth.json", "/home/acme", "api_key"]) {
      assert.ok(!sent.includes(leak), `${leak} not sent for: ${detail}`);
    }
    assert.match(line, /^The (model service|conversation)/);
  }
  assert.equal(modelErrorLine({ category: "rate_limited", status: 429 }), "The model service is limiting requests right now. Wait a moment, then send your message again. (HTTP 429)");
});
