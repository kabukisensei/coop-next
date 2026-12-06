/**
 * The session's model and reasoning level (pi-ai 1.8 slice): the reasoning level a session's model
 * choice names reaches every model call as pi-ai's `reasoning` option, and the snapshot reports the
 * model and level in use in an additive `model` field.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { createModels, fauxAssistantMessage, fauxProvider, type SimpleStreamOptions } from "@earendil-works/pi-ai";

import { resolveScope } from "../packages/config/src/index.ts";
import { openCoopHarness, type ReasoningLevel } from "../packages/runtime/src/index.ts";
import type { SessionSnapshot, StreamFrame } from "../packages/daemon/src/index.ts";
import { applyStreamFrame, createInitialViewState } from "../apps/tui/src/reducer.ts";
import { call, cleanup, createSession, makeFixture, openStream, snapshotOf, startDaemon, waitFor, type Daemon } from "./daemon-helpers.ts";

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

/** The snapshot's fields before the `model` field was added (`questions` came with the charter slice, merged after this test was written). */
const PRE_MODEL_KEYS = ["busy", "clientId", "messages", "pendingApprovals", "pendingQuestions", "pendingSteers", "questions", "seq", "sessionId", "workflow"];

test("model snapshot: the snapshot and the stream's snapshot frame carry the session's model and reasoning level, additively", async () => {
  const fx = await makeFixture("coop-model-snap-");
  const r = reasoningFaux();
  let d: Daemon | undefined;
  try {
    d = await startDaemon(fx, { hub: { modelFactory: () => ({ models: r.models, model: r.model, reasoning: "medium" }) } });
    const expected = { provider: r.model.provider, modelId: "faux-reasoner", reasoning: "medium" };

    // In the create reply, before any turn (the root conversation is created with these).
    const created = await createSession(d, fx, "s_snap");
    assert.deepEqual(created.model, expected);
    // Every field that was there before is still there, with nothing else new.
    assert.deepEqual(Object.keys(created).filter((k) => k !== "model").sort(), PRE_MODEL_KEYS);

    // The snapshot route and the stream's snapshot frame say the same, also after a turn.
    r.faux.setResponses([r.answer("done")]);
    assert.equal((await call(d, "POST", "/v1/sessions/s_snap/turns", { requestId: "t1", text: "hi" })).status, 200);
    await waitFor("the turn to end", () => d!.hub.getSnapshot("s_snap")?.busy === false);
    assert.deepEqual((await snapshotOf(d, "s_snap")).model, expected);
    const stream = await openStream(d, "s_snap");
    try {
      const frame = stream.frames.find((f) => f.type === "snapshot") as Extract<StreamFrame, { type: "snapshot" }>;
      assert.deepEqual(frame.snapshot.model, expected);
      assert.equal(frame.snapshot.messages.length, 2, "the transcript is unchanged by the new field");
    } finally {
      stream.close();
    }
  } finally {
    await cleanup(d, fx);
  }
});

test("model snapshot: it shows the level the session really uses: off for a session created without one, kept on resume", async () => {
  const fx = await makeFixture("coop-model-off-");
  const r = reasoningFaux();
  let d: Daemon | undefined;
  try {
    d = await startDaemon(fx, { hub: { modelFactory: () => ({ models: r.models, model: r.model }) } });
    const created = await createSession(d, fx, "s_off");
    assert.deepEqual(created.model, { provider: r.model.provider, modelId: "faux-reasoner", reasoning: "off" });
    r.faux.setResponses([r.answer("done")]);
    assert.equal((await call(d, "POST", "/v1/sessions/s_off/turns", { requestId: "t1", text: "hi" })).status, 200);
    await waitFor("the turn to end", () => d!.hub.getSnapshot("s_off")?.busy === false);
    assert.equal(r.seen[0]?.reasoning, undefined, "off sends no reasoning option");
    await d.stop();

    // A later daemon whose factory names medium: the stored conversation still runs at off, and says so.
    d = await startDaemon(fx, { hub: { modelFactory: () => ({ models: r.models, model: r.model, reasoning: "medium" }) } });
    const resumed = await createSession(d, fx, "s_off");
    assert.equal(resumed.model?.reasoning, "off");
  } finally {
    await cleanup(d, fx);
  }
});

test("model snapshot: no model known, no field: the snapshot keeps its old shape, and an old-shaped client reads either the same", async () => {
  const fx = await makeFixture("coop-model-none-");
  let d: Daemon | undefined;
  try {
    // A factory naming no model (the harness's own default): nothing to report.
    d = await startDaemon(fx, { hub: { modelFactory: () => ({ models: fx.models }) } });
    const created = await createSession(d, fx, "s_none");
    assert.equal("model" in created, false);
    assert.deepEqual(Object.keys(created).sort(), PRE_MODEL_KEYS);
  } finally {
    await cleanup(d, fx);
  }

  // The TUI's reducer predates the field: with or without it, every delta lands the same.
  const base: SessionSnapshot = {
    sessionId: "s_x",
    clientId: "acme",
    seq: 0,
    workflow: { phase: "discover" } as SessionSnapshot["workflow"],
    messages: [],
    busy: false,
    pendingApprovals: [],
    pendingQuestions: [],
    pendingSteers: [],
  };
  const deltas: StreamFrame[] = [
    { type: "delta", seq: 1, op: { kind: "message_added", message: { id: "m1", role: "user", text: "hi", ts: "2026-01-01T00:00:00.000Z" } as never } },
    { type: "delta", seq: 2, op: { kind: "turn_ended", reason: "answered" } },
  ];
  const run = (snapshot: SessionSnapshot) =>
    [{ type: "snapshot", snapshot } as StreamFrame, ...deltas].reduce(applyStreamFrame, createInitialViewState());
  const withModel = run({ ...base, model: { provider: "openai-codex", modelId: "gpt-6.2-sol", reasoning: "medium" } });
  const without = run(base);
  const { model, ...rest } = withModel.snapshot!;
  assert.deepEqual(model, { provider: "openai-codex", modelId: "gpt-6.2-sol", reasoning: "medium" });
  assert.deepEqual(rest, without.snapshot);
  assert.equal(without.snapshot!.messages.length, 1);
});
