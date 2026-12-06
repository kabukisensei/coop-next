/**
 * The daemon's model picker routes: `GET /v1/sessions/:id/models` (what may be picked, the settings and
 * their sources) and `POST /v1/sessions/:id/model` (the model and level for the next turn), with the
 * pack's and the person's `models:` settings, the `model_changed` delta, and a restart.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";

import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryCredentialStore, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";

import { SIGN_IN_MESSAGE } from "../packages/runtime/src/index.ts";
import type { SessionModelsInfo, StreamFrame } from "../packages/daemon/src/index.ts";
import { call, cleanup, createSession, makeFixture, openStream, opsOf, snapshotOf, startDaemon, TOKEN, waitFor, type Daemon, type Fixture } from "./daemon-helpers.ts";

/** A faux provider with a reasoning model (faux-a) and one that does not reason (faux-b); every call is recorded. */
function twoModels() {
  const faux = fauxProvider({ models: [{ id: "faux-a", reasoning: true, contextWindow: 64_000 }, { id: "faux-b", reasoning: false }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const seen: { model: string; reasoning: string | undefined }[] = [];
  const answer =
    (text: string, gate?: Promise<void>) =>
    async (_c: unknown, options: SimpleStreamOptions | undefined, _s: unknown, model: { id: string }) => {
      seen.push({ model: model.id, reasoning: options?.reasoning });
      await gate;
      return fauxAssistantMessage(text);
    };
  return { faux, models, provider: faux.provider.id, seen, answer };
}

type Two = ReturnType<typeof twoModels>;
const factory = (t: Two, extra: { defaultModelId?: string } = {}) => () => ({
  models: t.models,
  model: { provider: t.provider, modelId: "faux-a" },
  reasoning: "medium" as const,
  ...extra,
});

async function writePack(fx: Fixture, models: string[]): Promise<void> {
  const base = await fs.readFile(path.join(fx.repoRoot, ".coop", "project.yml"), "utf8");
  await fs.writeFile(path.join(fx.repoRoot, ".coop", "project.yml"), `${base.split("models:")[0]!.trimEnd()}\n${["models:", ...models].join("\n")}\n`, "utf8");
}

const userFile = (fx: Fixture) => path.join(fx.clientBaseDir, "acme", "user-config.json");
const turn = (d: Daemon, sid: string, requestId: string, text = "hi") => call(d, "POST", `/v1/sessions/${sid}/turns`, { requestId, text });
const idle = (d: Daemon, sid: string) => waitFor("the turn to end", () => d.hub.getSnapshot(sid)?.busy === false);

test("model picker: the models route lists the catalog with levels and context, marks the default, and shows every setting's source", async () => {
  const fx = await makeFixture("coop-picker-info-");
  const t = twoModels();
  let d: Daemon | undefined;
  try {
    d = await startDaemon(fx, { hub: { modelFactory: factory(t) } });
    await createSession(d, fx, "s_info");
    const res = await call(d, "GET", "/v1/sessions/s_info/models");
    assert.equal(res.status, 200);
    const info = res.json as SessionModelsInfo;
    assert.deepEqual(info.current, { provider: t.provider, modelId: "faux-a", reasoning: "medium" });
    assert.equal(info.busy, false);
    assert.deepEqual(info.options, [
      { modelId: "faux-a", levels: ["off", "minimal", "low", "medium", "high"], contextWindow: 64_000, isDefault: true },
      { modelId: "faux-b", levels: ["off"], contextWindow: 128_000, isDefault: false },
    ]);
    assert.equal("unavailable" in info, false);
    assert.equal("fallback" in info, false);
    assert.deepEqual(info.settings, [
      { name: "allow", value: "every model in the live catalog", source: "default" },
      { name: "default", value: "faux-a", source: "default" },
      { name: "reasoning_default", value: "medium", source: "default" },
      { name: "reasoning_max", value: "no cap", source: "default" },
    ]);
    assert.deepEqual(
      info.roles.map((r) => [r.role, r.model, r.reasoning, r.enabled, r.configurationOnly]),
      [
        ["main", "faux-a", "medium", true, false],
        ["explorer", "faux-a", "low", false, true],
        ["reviewer", "faux-a", "high", false, true],
        ["light", "faux-a", "low", false, true],
      ],
    );
    assert.match(info.files.pack, /^\.coop\/project\.yml \(models:\)/);
    assert.match(info.files.user, /^user-config\.json \(models:\)/);
    assert.deepEqual(info.notes, []);
    assert.equal((await call(d, "GET", "/v1/sessions/s_nope/models")).status, 404);
  } finally {
    await cleanup(d, fx);
  }
});

test("model picker: a change applies to the next turn, is reported in order on the stream, remembered for the client, and kept across a restart", async () => {
  const fx = await makeFixture("coop-picker-change-");
  const t = twoModels();
  let d: Daemon | undefined;
  try {
    d = await startDaemon(fx, { hub: { modelFactory: factory(t) } });
    await createSession(d, fx, "s_change");
    const packBefore = await fs.readFile(path.join(fx.repoRoot, ".coop", "project.yml"), "utf8");
    const stream = await openStream(d, "s_change");
    const before = (stream.frames.find((f) => f.type === "snapshot") as Extract<StreamFrame, { type: "snapshot" }>).snapshot.seq;

    const res = await call(d, "POST", "/v1/sessions/s_change/model", { modelId: "faux-b", reasoning: "off" });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const changed = { provider: t.provider, modelId: "faux-b", reasoning: "off" };
    assert.deepEqual(res.json, { ok: true, model: changed, remembered: true, seq: before + 1 });

    // One delta, next in seq; a snapshot taken after holds the same model at that seq.
    const delta = await waitFor("model_changed", () => stream.frames.find((f) => f.type === "delta" && f.op.kind === "model_changed"));
    assert.deepEqual(delta, { type: "delta", seq: before + 1, op: { kind: "model_changed", model: changed } });
    const snap = await snapshotOf(d, "s_change");
    assert.deepEqual([snap.seq, snap.model], [before + 1, changed]);
    stream.close();

    // The next turn's model call uses it.
    t.faux.setResponses([t.answer("from b")]);
    assert.equal((await turn(d, "s_change", "q1")).status, 200);
    await idle(d, "s_change");
    assert.deepEqual(t.seen, [{ model: "faux-b", reasoning: undefined }]);

    // Remembered as the person's choice for this client, never in the pack.
    assert.deepEqual(JSON.parse(await fs.readFile(userFile(fx), "utf8")), { models: { default: "faux-b", reasoning_default: "off" } });
    assert.equal(await fs.readFile(path.join(fx.repoRoot, ".coop", "project.yml"), "utf8"), packBefore);

    // A second change, then a restart with a host that still names faux-a: the session resumes with the change.
    assert.equal((await call(d, "POST", "/v1/sessions/s_change/model", { modelId: "faux-a", reasoning: "high" })).status, 200);
    await d.stop();
    d = await startDaemon(fx, { hub: { modelFactory: factory(t) } });
    assert.deepEqual((await createSession(d, fx, "s_change")).model, { provider: t.provider, modelId: "faux-a", reasoning: "high" });
    t.faux.setResponses([t.answer("again")]);
    assert.equal((await turn(d, "s_change", "q2")).status, 200);
    await idle(d, "s_change");
    assert.deepEqual(t.seen[1], { model: "faux-a", reasoning: "high" });

    // A new session of the same client starts with the remembered pick.
    assert.deepEqual((await createSession(d, fx, "s_fresh")).model, { provider: t.provider, modelId: "faux-a", reasoning: "high" });
  } finally {
    await cleanup(d, fx);
  }
});

test("model picker: refused while a turn runs (409, nothing queued), and the running turn keeps its model", async () => {
  const fx = await makeFixture("coop-picker-busy-");
  const t = twoModels();
  let d: Daemon | undefined;
  try {
    d = await startDaemon(fx, { hub: { modelFactory: factory(t) } });
    await createSession(d, fx, "s_busy");
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    t.faux.setResponses([t.answer("held", gate)]);
    const stream = await openStream(d, "s_busy");
    assert.equal((await turn(d, "s_busy", "q1")).status, 200);
    await waitFor("the model call", () => t.seen.length === 1);

    const res = await call(d, "POST", "/v1/sessions/s_busy/model", { modelId: "faux-b", reasoning: "off" });
    assert.equal(res.status, 409);
    assert.equal(res.json.code, "model_change_busy");
    assert.match(res.json.error, /only between turns\. Nothing was changed/);
    assert.equal((await call(d, "GET", "/v1/sessions/s_busy/models")).json.busy, true);

    release();
    await idle(d, "s_busy");
    assert.deepEqual((await snapshotOf(d, "s_busy")).model, { provider: t.provider, modelId: "faux-a", reasoning: "medium" });
    assert.deepEqual(opsOf(stream, "model_changed"), [], "no change was reported");
    assert.equal(await fs.access(userFile(fx)).then(() => true, () => false), false, "nothing was remembered");
    // Nothing was queued: the next turn still runs on faux-a.
    t.faux.setResponses([t.answer("next")]);
    assert.equal((await turn(d, "s_busy", "q2")).status, 200);
    await idle(d, "s_busy");
    assert.deepEqual(t.seen.map((s) => s.model), ["faux-a", "faux-a"]);
    stream.close();
  } finally {
    await cleanup(d, fx);
  }
});

test("model picker: a pending approval or production go-ahead holds the change off, and a change never answers either", async () => {
  const fx = await makeFixture("coop-picker-approval-");
  const t = twoModels();
  let d: Daemon | undefined;
  try {
    d = await startDaemon(fx, { hub: { modelFactory: factory(t) } });
    await createSession(d, fx, "s_appr");
    // A production deploy: the kernel wants a production go-ahead the daemon never gives.
    const prodCall = fauxAssistantMessage(fauxToolCall("bash", { command: "sqlsc deploy --target prod --project sql/Acme.sqlproj" }), { stopReason: "toolUse" });
    t.faux.setResponses([prodCall, fauxAssistantMessage("waiting")]);
    const stream = await openStream(d, "s_appr");
    assert.equal((await turn(d, "s_appr", "q1")).status, 200);
    const approval = await waitFor("approval_requested", () => opsOf(stream, "approval_requested")[0]?.approval);
    assert.equal(approval.decision.action, "require_prod_permit");
    await waitFor("the run to wait", () => t.faux.state.callCount >= 2);

    for (const body of [{ modelId: "faux-b", reasoning: "off" }, { modelId: "faux-a", reasoning: "high" }]) {
      const res = await call(d, "POST", "/v1/sessions/s_appr/model", body);
      assert.equal(res.status, 409);
      assert.equal(res.json.code, "model_change_busy");
    }
    const snap = await snapshotOf(d, "s_appr");
    assert.deepEqual(snap.pendingApprovals.map((a) => a.approvalId), [approval.approvalId], "the card still waits");
    assert.deepEqual(opsOf(stream, "approval_resolved"), []);
    // Approving it is still refused: no model choice changes what production needs.
    assert.equal((await call(d, "POST", `/v1/sessions/s_appr/approvals/${approval.approvalId}`, { approved: true })).status, 403);

    assert.equal((await call(d, "POST", "/v1/sessions/s_appr/abort", {})).status, 200);
    await idle(d, "s_appr");
    assert.equal((await call(d, "POST", "/v1/sessions/s_appr/model", { modelId: "faux-b", reasoning: "off" })).status, 200);
    // The same production call on the new model asks for the same go-ahead.
    t.faux.setResponses([prodCall, fauxAssistantMessage("waiting")]);
    assert.equal((await turn(d, "s_appr", "q2")).status, 200);
    const again = await waitFor("a second approval", () => opsOf(stream, "approval_requested")[1]?.approval);
    assert.equal(again.decision.action, "require_prod_permit");
    assert.equal((await call(d, "POST", `/v1/sessions/s_appr/approvals/${again.approvalId}`, { approved: true })).status, 403);
    stream.close();
  } finally {
    await cleanup(d, fx);
  }
});

test("model picker: the route keeps the daemon's sender, size and validation rules", async () => {
  const fx = await makeFixture("coop-picker-rules-");
  const t = twoModels();
  let d: Daemon | undefined;
  try {
    d = await startDaemon(fx, { maxBodyBytes: 512, hub: { modelFactory: factory(t) } });
    await createSession(d, fx, "s_rules");
    const route = `${d.url}/v1/sessions/s_rules/model`;
    const body = JSON.stringify({ modelId: "faux-b", reasoning: "off" });
    assert.equal((await fetch(route, { method: "POST", body })).status, 401, "no token");
    assert.equal((await fetch(route, { method: "POST", body, headers: { authorization: "Bearer wrong" } })).status, 401);
    // A rebound DNS name (fetch cannot set Host, so a raw request).
    const rebound = await new Promise<number>((resolve, reject) => {
      const req = http.request(route, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, host: "evil.example" } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", reject);
      req.end(body);
    });
    assert.equal(rebound, 421);
    assert.equal((await call(d, "POST", "/v1/sessions/s_rules/model", { modelId: "faux-b", reasoning: "off", pad: "x".repeat(600) })).status, 413);
    assert.equal((await call(d, "POST", "/v1/sessions/s_rules/model", "{not json")).status, 400);
    const invalid: unknown[] = [
      [],
      JSON.stringify("faux-b"),
      { modelId: "faux-b" },
      { modelId: "faux-b", reasoning: "loud" },
      { modelId: "../faux-b", reasoning: "off" },
      { modelId: "faux-b", reasoning: "off", approved: true },
      { modelId: "faux-b", reasoning: "off", typedPermit: "x" },
    ];
    for (const b of invalid) {
      const res = await call(d, "POST", "/v1/sessions/s_rules/model", b);
      assert.equal(res.status, 400, JSON.stringify(b));
      assert.equal(res.json.code, "model_request_invalid");
    }
    assert.equal((await call(d, "POST", "/v1/sessions/s_other/model", { modelId: "faux-b", reasoning: "off" })).status, 404);
    // A model outside the live catalog, and a level the model does not support.
    const missing = await call(d, "POST", "/v1/sessions/s_rules/model", { modelId: "faux-z", reasoning: "off" });
    assert.deepEqual([missing.status, missing.json.code], [422, "model_unavailable"]);
    const level = await call(d, "POST", "/v1/sessions/s_rules/model", { modelId: "faux-b", reasoning: "high" });
    assert.deepEqual([level.status, level.json.code], [422, "reasoning_unsupported"]);
    assert.deepEqual((await snapshotOf(d, "s_rules")).model?.modelId, "faux-a", "nothing changed");
  } finally {
    await cleanup(d, fx);
  }
});

test("model picker: the pack restricts the choice, a person's settings only narrow it, and a stored model the pack no longer allows is changed and said", async () => {
  const fx = await makeFixture("coop-picker-pack-");
  const t = twoModels();
  let d: Daemon | undefined;
  try {
    d = await startDaemon(fx, { hub: { modelFactory: factory(t) } });
    await createSession(d, fx, "s_old");
    await d.stop();

    await writePack(fx, ["  allow: [faux-b]", "  reasoning_max: low"]);
    // The person's own file asks for faux-a: outside the pack, so ignored, and said.
    await fs.mkdir(path.dirname(userFile(fx)), { recursive: true });
    await fs.writeFile(userFile(fx), JSON.stringify({ models: { default: "faux-a", reasoning_default: "high" } }));
    d = await startDaemon(fx, { hub: { modelFactory: factory(t) } });

    // A new session starts on what the pack allows.
    assert.deepEqual((await createSession(d, fx, "s_new")).model, { provider: t.provider, modelId: "faux-b", reasoning: "off" });
    const info = (await call(d, "GET", "/v1/sessions/s_new/models")).json as SessionModelsInfo;
    assert.deepEqual(info.options.map((o) => o.modelId), ["faux-b"]);
    assert.deepEqual(info.settings.slice(0, 2), [
      { name: "allow", value: "faux-b", source: "pack" },
      { name: "default", value: "faux-b", source: "default" },
    ]);
    assert.deepEqual(info.settings[3], { name: "reasoning_max", value: "low", source: "pack" });
    assert.ok(info.notes.includes("Your default faux-a is not allowed by the pack: it is not used."), info.notes.join("|"));
    assert.equal(info.fallback, "faux-a not allowed by the pack; using faux-b");
    const refused = await call(d, "POST", "/v1/sessions/s_new/model", { modelId: "faux-a", reasoning: "low" });
    assert.deepEqual([refused.status, refused.json.code], [403, "model_not_allowed"]);

    // The session created before the pack changed: moved to an allowed model before any turn, and said.
    const resumed = await createSession(d, fx, "s_old");
    assert.deepEqual(resumed.model, { provider: t.provider, modelId: "faux-b", reasoning: "off" });
    const oldInfo = (await call(d, "GET", "/v1/sessions/s_old/models")).json as SessionModelsInfo;
    assert.equal(oldInfo.notes[0], "This session's stored model faux-a · medium is not allowed by the model settings: it now uses faux-b · off.");

    // The cap: a level above it is refused even on a model that supports it.
    await d.stop();
    await writePack(fx, ["  reasoning_max: low"]);
    await fs.rm(userFile(fx));
    d = await startDaemon(fx, { hub: { modelFactory: factory(t) } });
    await createSession(d, fx, "s_cap");
    const high = await call(d, "POST", "/v1/sessions/s_cap/model", { modelId: "faux-a", reasoning: "high" });
    assert.deepEqual([high.status, high.json.code], [403, "reasoning_above_max"]);
    assert.deepEqual(((await call(d, "GET", "/v1/sessions/s_cap/models")).json as SessionModelsInfo).options[0]!.levels, ["off", "minimal", "low"]);

    // An invalid file of the person's own is never ignored: a pick is refused and says why.
    await fs.writeFile(userFile(fx), JSON.stringify({ models: { reasoning_max: "turbo" } }));
    const bad = await call(d, "POST", "/v1/sessions/s_cap/model", { modelId: "faux-a", reasoning: "low" });
    assert.deepEqual([bad.status, bad.json.code], [422, "user_config_invalid"]);
    assert.match(bad.json.error, /user-config\.json.*reasoning_max must be one of/);
  } finally {
    await cleanup(d, fx);
  }
});

test("model picker: signed out, nothing is offered and a pick is refused with the sign-in line; a fallback default is said in words", async () => {
  const fx = await makeFixture("coop-picker-signin-");
  let d: Daemon | undefined;
  try {
    const credentials = new InMemoryCredentialStore();
    const models = createModels({ credentials });
    models.setProvider(openaiCodexProvider());
    d = await startDaemon(fx, {
      hub: {
        modelFactory: () => ({
          models,
          model: { provider: "openai-codex", modelId: "gpt-6.2-sol" },
          defaultModelId: "gpt-9-sol",
          reasoning: "medium",
          signInProblem: async () => SIGN_IN_MESSAGE,
        }),
      },
    });
    await createSession(d, fx, "s_codex");
    const info = (await call(d, "GET", "/v1/sessions/s_codex/models")).json as SessionModelsInfo;
    assert.deepEqual(info.options, []);
    assert.equal(info.unavailable, SIGN_IN_MESSAGE);
    // The host's default is not in the catalog; the session uses the documented fallback, and says so.
    assert.equal(info.fallback, "gpt-9-sol unavailable; using gpt-6.2-sol");
    const res = await call(d, "POST", "/v1/sessions/s_codex/model", { modelId: "gpt-6.2-sol", reasoning: "medium" });
    assert.deepEqual([res.status, res.json.code], [422, "model_unavailable"]);
    assert.ok(res.json.error.startsWith(SIGN_IN_MESSAGE));

    // Signed in: the account's catalog is offered.
    await credentials.modify("openai-codex", async () => ({ type: "oauth", access: "fake-access", refresh: "fake-refresh", expires: Date.now() + 3_600_000 }));
    const live = (await call(d, "GET", "/v1/sessions/s_codex/models")).json as SessionModelsInfo;
    assert.ok(live.options.some((o) => o.modelId === "gpt-6.2-sol" && o.levels.includes("medium")));
    assert.equal("unavailable" in live, false);
  } finally {
    await cleanup(d, fx);
  }
});
