/**
 * The terminal client's /model and /reasoning: the window picker's effect through the same daemon
 * routes, and the shared reducer's model_changed.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";

import type { SessionSnapshot, StreamFrame } from "../packages/daemon/src/index.ts";
import { applyStreamFrame, createInitialViewState, filterSlashAutocomplete, parseModelCommand, runModelCommand, type TuiDaemon } from "../apps/tui/src/index.ts";
import { call, cleanup, createSession, makeFixture, snapshotOf, startDaemon, waitFor, type Daemon } from "./daemon-helpers.ts";

function twoModels() {
  const faux = fauxProvider({ models: [{ id: "faux-a", reasoning: true, contextWindow: 64_000 }, { id: "faux-b", reasoning: false }] });
  const models = createModels();
  models.setProvider(faux.provider);
  return { faux, models, provider: faux.provider.id };
}

const client = (d: Daemon): TuiDaemon => ({
  get: async (p) => {
    const r = await call(d, "GET", p);
    return { status: r.status, body: r.json };
  },
  post: async (p, body) => {
    const r = await call(d, "POST", p, body);
    return { status: r.status, body: r.json };
  },
});

test("tui: /model and /reasoning parse strictly; anything else is not theirs", () => {
  assert.deepEqual(parseModelCommand("/model"), { kind: "list" });
  assert.deepEqual(parseModelCommand("  /model gpt-6.1-sol  "), { kind: "model", modelId: "gpt-6.1-sol" });
  assert.deepEqual(parseModelCommand("/model gpt-6.1-sol high"), { kind: "model", modelId: "gpt-6.1-sol", reasoning: "high" });
  assert.equal(parseModelCommand("/model a b c")?.kind, "usage");
  assert.deepEqual(parseModelCommand("/reasoning"), { kind: "reasoning" });
  assert.deepEqual(parseModelCommand("/reasoning low"), { kind: "reasoning", level: "low" });
  assert.equal(parseModelCommand("/reasoning low high")?.kind, "usage");
  for (const other of ["/models", "model gpt", "/router", "hello", "/modelx a"]) assert.equal(parseModelCommand(other), undefined, other);
  assert.deepEqual(filterSlashAutocomplete("/mo"), ["/model"]);
  assert.deepEqual(filterSlashAutocomplete("/rea"), ["/reasoning"]);
});

test("tui: /model lists and picks, /reasoning changes the level, with the daemon's refusals word for word", async () => {
  const fx = await makeFixture("coop-tui-model-");
  const t = twoModels();
  let d: Daemon | undefined;
  try {
    d = await startDaemon(fx, { hub: { modelFactory: () => ({ models: t.models, model: { provider: t.provider, modelId: "faux-a" }, reasoning: "medium" }) } });
    await createSession(d, fx, "s_tui");
    const c = client(d);

    const list = (await runModelCommand("/model", c, "s_tui"))!;
    assert.equal(list[0], "Model in use: faux-a · medium");
    assert.ok(list.includes("* faux-a (default): 64k-token context · reasoning off, minimal, low, medium, high"), list.join("\n"));
    assert.ok(list.includes("  faux-b: 128k-token context · no reasoning"), list.join("\n"));
    assert.ok(list.includes("  reasoning_max: no cap (built-in)"));
    assert.ok(list.includes("  explorer: faux-a · low · off"));

    // faux-b has no "medium": a level must be named, and nothing is sent until it is.
    assert.deepEqual(await runModelCommand("/model faux-b", c, "s_tui"), ["faux-b does not have the level in use; name one: /model faux-b <off>"]);
    assert.equal((await snapshotOf(d, "s_tui")).model?.modelId, "faux-a");
    assert.deepEqual(await runModelCommand("/model faux-b off", c, "s_tui"), ["Model for your next message: faux-b · off.", "Saved as your choice for this client (not in the pack)."]);
    assert.deepEqual((await snapshotOf(d, "s_tui")).model, { provider: t.provider, modelId: "faux-b", reasoning: "off" });

    // /reasoning keeps the model; a level it lacks is the daemon's refusal.
    // Without a level: the level in use, when the model has it (faux-a has off).
    assert.deepEqual(await runModelCommand("/model faux-a", c, "s_tui"), ["Model for your next message: faux-a · off.", "Saved as your choice for this client (not in the pack)."]);
    assert.deepEqual(await runModelCommand("/reasoning high", c, "s_tui"), ["Model for your next message: faux-a · high.", "Saved as your choice for this client (not in the pack)."]);
    assert.deepEqual(await runModelCommand("/reasoning", c, "s_tui"), ["Reasoning in use: high (faux-a offers off, minimal, low, medium, high)."]);
    const unknown = await runModelCommand("/model faux-z low", c, "s_tui");
    assert.match(unknown![0]!, /^Not changed \(422\): faux-z is not in the live catalog for this account; nothing was changed\.$/);

    // While a turn runs: the daemon's 409, nothing queued.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    t.faux.setResponses([async () => (await gate, fauxAssistantMessage("held"))]);
    assert.equal((await call(d, "POST", "/v1/sessions/s_tui/turns", { requestId: "q1", text: "hi" })).status, 200);
    await waitFor("the turn to run", () => t.faux.state.callCount === 1);
    const busy = await runModelCommand("/reasoning low", c, "s_tui");
    assert.match(busy![0]!, /^Not changed \(409\): A turn is running or waiting for an approval/);
    release();
    await waitFor("the turn to end", () => d!.hub.getSnapshot("s_tui")?.busy === false);
    assert.equal((await snapshotOf(d, "s_tui")).model?.reasoning, "high");
  } finally {
    await cleanup(d, fx);
  }
});

test("tui reducer: model_changed updates the session's model in seq order; an older one is ignored", () => {
  const snapshot: SessionSnapshot = {
    sessionId: "s_x",
    clientId: "acme",
    seq: 5,
    workflow: { phase: "discover" } as SessionSnapshot["workflow"],
    messages: [],
    busy: false,
    pendingApprovals: [],
    pendingQuestions: [],
    model: { provider: "openai-codex", modelId: "gpt-6.2-sol", reasoning: "medium" },
  };
  const change = (seq: number, modelId: string): StreamFrame => ({ type: "delta", seq, op: { kind: "model_changed", model: { provider: "openai-codex", modelId, reasoning: "high" } } });
  let s = applyStreamFrame(createInitialViewState(), { type: "snapshot", snapshot });
  s = applyStreamFrame(s, change(6, "gpt-6.1-sol"));
  assert.deepEqual([s.snapshot!.seq, s.snapshot!.model?.modelId], [6, "gpt-6.1-sol"]);
  s = applyStreamFrame(s, change(4, "gpt-5.6-sol"));
  assert.equal(s.snapshot!.model?.modelId, "gpt-6.1-sol");
});
