/**
 * The session's model and reasoning level (pi-ai 1.8 slice): the reasoning level a session's model
 * choice names reaches every model call as pi-ai's `reasoning` option.
 */
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

import { createModels, fauxAssistantMessage, fauxProvider, type SimpleStreamOptions } from "@earendil-works/pi-ai";

import { resolveScope } from "../packages/config/src/index.ts";
import { openCoopHarness, type ReasoningLevel } from "../packages/runtime/src/index.ts";
import { call, cleanup, createSession, makeFixture, startDaemon, waitFor, type Daemon } from "./daemon-helpers.ts";

/** A faux provider with a reasoning model whose every call records the options it got. */
function reasoningFaux() {
  const faux = fauxProvider({ models: [{ id: "faux-reasoner", reasoning: true }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const seen: (SimpleStreamOptions | undefined)[] = [];
  const answer = (text: string) => (_context: unknown, options: SimpleStreamOptions | undefined) => {
    seen.push(options);
    return fauxAssistantMessage(text);
  };
  const m = faux.getModel();
  return { faux, models, model: { provider: m.provider, modelId: m.id }, seen, answer };
}

test("model reasoning: the harness sends the root conversation's reasoning level with each model call, and none without one", async () => {
  const fx = await makeFixture("coop-model-harness-");
  const scope = resolveScope({
    repoRoot: fx.repoRoot,
    clientBaseDir: fx.clientBaseDir,
    project: { schema_version: 1, client_id: "acme", repositories: [{ name: "docs", path: "./docs", role: "docs" }] },
  });
  try {
    for (const [reasoning, sent] of [["medium", "medium"], ["high", "high"], [undefined, undefined]] as const) {
      const r = reasoningFaux();
      r.faux.setResponses([r.answer("ok")]);
      const coop = await openCoopHarness({
        sessionId: `s_reasoning_${reasoning ?? "none"}`,
        scope,
        cwd: fx.repoRoot,
        models: r.models,
        model: r.model,
        ...(reasoning ? { reasoning: reasoning as ReasoningLevel } : {}),
        storage: "memory",
        codingTools: false,
      });
      try {
        await coop.prompt("hello");
        assert.equal(r.seen.length, 1);
        assert.equal(r.seen[0]?.reasoning, sent, `reasoning ${reasoning ?? "unset"}`);
      } finally {
        await coop.close();
      }
    }
  } finally {
    await cleanup(undefined, fx);
  }
});

test("model reasoning: the daemon passes its model choice's reasoning level to the model call, and a resumed session keeps the stored one", async () => {
  const fx = await makeFixture("coop-model-daemon-");
  const r = reasoningFaux();
  let d: Daemon | undefined;
  try {
    d = await startDaemon(fx, { hub: { modelFactory: () => ({ models: r.models, model: r.model, reasoning: "medium" }) } });
    await createSession(d, fx, "s_model");
    r.faux.setResponses([r.answer("first")]);
    assert.equal((await call(d, "POST", "/v1/sessions/s_model/turns", { requestId: "q1", text: "hi" })).status, 200);
    await waitFor("the first call", () => r.seen.length === 1);
    assert.equal(r.seen[0]?.reasoning, "medium");
    await waitFor("the turn to end", () => d!.hub.getSnapshot("s_model")?.busy === false);
    await d.stop();

    // The level is stored with the conversation when it is created: a later factory without one keeps it.
    d = await startDaemon(fx, { hub: { modelFactory: () => ({ models: r.models, model: r.model }) } });
    await createSession(d, fx, "s_model");
    r.faux.setResponses([r.answer("second")]);
    assert.equal((await call(d, "POST", "/v1/sessions/s_model/turns", { requestId: "q2", text: "again" })).status, 200);
    await waitFor("the second call", () => r.seen.length === 2);
    assert.equal(r.seen[1]?.reasoning, "medium");
    await waitFor("the turn to end", () => d!.hub.getSnapshot("s_model")?.busy === false);
  } finally {
    await cleanup(d, fx);
  }
});
