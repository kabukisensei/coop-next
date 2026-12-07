/**
 * Model picker, fix round 1: a hostile or malformed catalog, a reasoning cap no level fits, picks that
 * cross on the stream, and the smaller findings. Each test drives the real code path the finding names.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createModels, fauxAssistantMessage, fauxProvider, InMemoryCredentialStore, type Models, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";

import type { ModelChangeResponse, SessionModelsInfo, SessionSnapshot, StreamFrame } from "../packages/daemon/src/index.ts";
import { displayText as daemonDisplayText } from "../packages/daemon/src/index.ts";
import { loadUserConfig, ProjectConfigError, saveUserModelChoice, UserConfigError, validateProjectConfig } from "../packages/config/src/index.ts";
import { accountCatalog, fitReasoning, lastKnownCatalog, offeredModels, resolveModelSettings, sessionStartChoice, SIGN_IN_MESSAGE, type CatalogModel } from "../packages/runtime/src/index.ts";
import { formatModelsInfo, runModelCommand, type TuiDaemon } from "../apps/tui/src/index.ts";
import { mount, type DocLike, type VNode } from "../apps/desktop/src/renderer/dom.ts";
import { displayText as rendererDisplayText } from "../apps/desktop/src/renderer/display-text.ts";
import { clarityLine, modelChipText, modelNoteText, openMenu, renderMenu, renderModelSettings, selectModel } from "../apps/desktop/src/renderer/picker.ts";
import { initialViewState, reduce, type ViewState } from "../apps/desktop/src/renderer/state.ts";
import { commandForKey, type KeyContext, type KeyInput } from "../apps/desktop/src/renderer/keys.ts";
import { AnswerOrder, PickQueue } from "../apps/desktop/src/renderer/model-sync.ts";
import { call, cleanup, createSession, makeFixture, openStream, snapshotOf, startDaemon, waitFor, type Daemon, type Fixture } from "./daemon-helpers.ts";

/** Hostile catalog ids: a line break that spoofs rows, a bidi override, ANSI and OSC escapes, oversized, empty. */
const HOSTILE = [
  "gpt-6.2-sol\n  default\n‮fake",
  "gpt-6.3-sol‮los",
  "\x1b[31mgpt-red\x1b[0m",
  "gpt-6.4-sol\x1b]52;c;aGk=\x07",
  `gpt-${"9".repeat(200)}-sol`,
  "",
  "gpt​-6.5-sol",
];
/** Anything a person cannot see, or that moves the text around it (the classes of request.ts). */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Default_Ignorable_Code_Point}]/u;

function hostileModels() {
  const faux = fauxProvider({ models: [...HOSTILE.map((id) => ({ id, reasoning: true })), { id: "faux-ok", reasoning: true }] });
  const models = createModels();
  models.setProvider(faux.provider);
  return { faux, models, provider: faux.provider.id };
}

/** Every text node a view mounts, one string each (a tiny DOM: text, tags and attributes only). */
function textNodes(nodes: VNode[]): string[] {
  const out: string[] = [];
  const doc: DocLike = {
    createElement: (tag) => {
      const el = { tag, attrs: {} as Record<string, string>, kids: [] as unknown[], setAttribute(n: string, v: string) { this.attrs[n] = v; }, appendChild(c: unknown) { this.kids.push(c); return c; } };
      return el as unknown as Element;
    },
    createTextNode: (text) => {
      out.push(text);
      return { text } as unknown as Text;
    },
  };
  for (const n of nodes) mount(doc, n);
  return out;
}

test("fix1 major 1: catalog entries whose id is not a model id are left out, fail closed, and counted", async () => {
  const t = hostileModels();
  const seen = { dropped: 0 };
  assert.deepEqual(lastKnownCatalog(t.models, t.provider, seen).map((c) => c.modelId), ["faux-ok"]);
  assert.equal(seen.dropped, HOSTILE.length);
  const live = { dropped: 0 };
  assert.deepEqual((await accountCatalog(t.models, t.provider, live)).map((c) => c.modelId), ["faux-ok"]);
  assert.equal(live.dropped, HOSTILE.length);
  // Without a counter the result is the same list.
  assert.deepEqual(lastKnownCatalog(t.models, t.provider).map((c) => c.modelId), ["faux-ok"]);
});

test("fix1 major 1: the daemon never offers, falls back to, or echoes a malformed catalog id; a one-line note gives the count", async () => {
  const fx = await makeFixture("coop-fix1-hostile-");
  const t = hostileModels();
  let d: Daemon | undefined;
  try {
    // The host's default is missing, so the fallback order runs over the catalog: a Sol-looking hostile id would come first.
    d = await startDaemon(fx, { hub: { modelFactory: () => ({ models: t.models, model: { provider: t.provider, modelId: "faux-ok" }, reasoning: "medium" as const, defaultModelId: "gpt-6.2-sol" }) } });
    await createSession(d, fx, "s_hostile");
    const res = await call(d, "GET", "/v1/sessions/s_hostile/models");
    assert.equal(res.status, 200);
    const info = res.json as SessionModelsInfo;
    assert.deepEqual(info.options.map((o) => o.modelId), ["faux-ok"]);
    assert.equal(info.settings.find((s) => s.name === "default")?.value, "faux-ok");
    assert.equal(info.fallback, "gpt-6.2-sol unavailable; using faux-ok");
    assert.ok(info.notes.includes(`${HOSTILE.length} catalog entries were left out: their ids are not well-formed model ids.`), info.notes.join("\n"));
    const whole = JSON.stringify(info);
    for (const id of HOSTILE.filter(Boolean)) assert.ok(!whole.includes(JSON.stringify(id).slice(1, -1)), `echoed: ${JSON.stringify(id)}`);
    // A pick of one is refused by the request rules before the catalog is even read.
    assert.equal((await call(d, "POST", "/v1/sessions/s_hostile/model", { modelId: HOSTILE[0], reasoning: "low" })).status, 400);
  } finally {
    await cleanup(d, fx);
  }
});

test("fix2: an entirely malformed live catalog reports each dropped entry once", async () => {
  const fx = await makeFixture("coop-fix2-catalog-");
  let d: Daemon | undefined;
  try {
    d = await startDaemon(fx);
    await createSession(d, fx, "s_malformed");
    const malformed = fauxProvider({ provider: fx.model.provider, models: ["faux a", "faux/b", "faux\nb"].map((id) => ({ id })) });
    fx.models.setProvider(malformed.provider);
    const res = await call(d, "GET", "/v1/sessions/s_malformed/models");
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.options, []);
    assert.deepEqual(
      res.json.notes.filter((note: string) => note.includes("catalog entries were left out")),
      ["3 catalog entries were left out: their ids are not well-formed model ids."],
    );
  } finally {
    await cleanup(d, fx);
  }
});

const SOL = { provider: "openai-codex", modelId: "gpt-6.2-sol", reasoning: "medium" };
function snapshotFrame(extra: Partial<SessionSnapshot> = {}): StreamFrame {
  return {
    type: "snapshot",
    snapshot: { sessionId: "s_1", clientId: "acme", seq: 3, workflow: {} as never, messages: [], busy: false, pendingApprovals: [], pendingQuestions: [], model: SOL, ...extra },
  };
}

/** What an older or hostile daemon could send: every string the views draw carries the hostile ids. */
function hostileInfo(): SessionModelsInfo {
  return {
    current: { provider: "openai-codex", modelId: HOSTILE[0]!, reasoning: "medium\x1b[2J" },
    busy: false,
    options: HOSTILE.map((modelId, i) => ({ modelId, levels: ["low", `high\n\u202E${i}\x1b[1m`], isDefault: i === 0 })),
    unavailable: `Sign in\n‮to continue ${HOSTILE[3]}`,
    fallback: `${HOSTILE[0]} unavailable; using ${HOSTILE[2]}`,
    settings: [
      { name: "allow", value: HOSTILE.join(", "), source: "pack" },
      { name: "default", value: HOSTILE[1]!, source: "default" },
      { name: "reasoning_default", value: "medium", source: "user" },
      { name: "reasoning_max", value: "high", source: "pack" },
    ],
    roles: [{ role: "explorer", model: HOSTILE[3]!, modelSource: "pack", reasoning: "low", reasoningSource: "default", enabled: true, enabledSource: "pack", configurationOnly: true }],
    notes: [`A note naming ${HOSTILE[0]}`],
    files: { pack: `.coop/project.yml\n${HOSTILE[2]}`, user: "user-config.json" },
  };
}

test("fix2: the panel writes out hidden characters in setting and role labels", () => {
  const info = hostileInfo();
  info.settings[0]!.name = "extra\nsetting" as SessionModelsInfo["settings"][number]["name"];
  info.roles[0]!.role = "extra\u202Erole" as SessionModelsInfo["roles"][number]["role"];
  const panel = textNodes(renderModelSettings(info, initialViewState()));
  assert.ok(panel.includes("extra<U+000A>setting"));
  assert.ok(panel.includes("extra<U+202E>role"));
});

test("fix1 major 1: the menu, chip, fallback note and settings panel draw hostile text on one line, escaped and bounded", () => {
  const info = hostileInfo();
  let state = reduce(initialViewState(), { type: "frame", frame: snapshotFrame({ model: info.current! }) });
  const views: [string, string[]][] = [
    ["menu", textNodes(renderMenu(selectModel(openMenu(info, state), info, HOSTILE[0]!, state), info, state))],
    ["panel", textNodes(renderModelSettings(info, state))],
    ["chip", [modelChipText(state)]],
    ["note", [modelNoteText(info)]],
  ];
  state = reduce(state, { type: "model_pending", modelId: HOSTILE[3]!, reasoning: "low\n" } as never);
  views.push(["pending chip", [modelChipText(state)]]);
  for (const [where, texts] of views) {
    for (const text of texts) {
      assert.ok(!UNSEEN.test(text), `${where}: ${JSON.stringify(text)}`);
      assert.ok(!text.includes("\n"), `${where}: a line break would draw another row: ${JSON.stringify(text)}`);
      assert.ok([...text].length <= 300, `${where}: ${[...text].length} characters`);
    }
  }
  const menuText = views[0]![1].join("|");
  assert.ok(menuText.includes("gpt-6.2-sol<U+000A>  default<U+000A><U+202E>fake"), "the hidden characters are written out, so the spoof shows");
  assert.ok(menuText.includes("<U+001B>[31mgpt-red<U+001B>[0m"));
  assert.ok(!menuText.includes("9".repeat(200)), "an oversized id is cut short");
  assert.ok(modelNoteText(info).startsWith("gpt-6.2-sol<U+000A>"));
  assert.equal(modelNoteText(undefined), "");
});

test("fix1 major 1: the TUI's /model output never writes a raw escape or a line break from the daemon", async () => {
  const info = hostileInfo();
  for (const line of formatModelsInfo(info)) {
    assert.ok(!UNSEEN.test(line), JSON.stringify(line));
    assert.ok(!line.includes("\x1b"), JSON.stringify(line));
  }
  const reply: ModelChangeResponse = { ok: true, model: { provider: "p", modelId: HOSTILE[3]!, reasoning: "low\x1b]0;title\x07" }, remembered: false, rememberProblem: `Could not save\n${HOSTILE[2]}`, seq: 9 } as ModelChangeResponse;
  const daemon: TuiDaemon = {
    get: async () => ({ status: 200, body: { ...info, options: [{ modelId: "faux-ok", levels: ["low"], isDefault: true }] } }),
    post: async (_p, body) => (body.reasoning === "low" ? { status: 200, body: reply } : { status: 422, body: { error: `refused\n${HOSTILE[0]}` } }),
  };
  const outputs = [
    await runModelCommand("/model faux-ok low", daemon, "s_1"),
    await runModelCommand("/model faux-ok medium", daemon, "s_1"),
    await runModelCommand("/model gpt‮-x", daemon, "s_1"),
    await runModelCommand("/reasoning", daemon, "s_1"),
  ];
  for (const out of outputs) {
    assert.ok(out && out.length > 0);
    for (const line of out!) {
      assert.ok(!UNSEEN.test(line), JSON.stringify(line));
      assert.ok(!line.includes("\n"), JSON.stringify(line));
    }
  }
  assert.ok(outputs[0]!.join(" ").includes("<U+001B>]52;c;aGk=<U+0007>"), outputs[0]!.join(" "));
});

test("fix1 major 1: the window's and the terminal's display helpers are one rule: the same output for every code point", () => {
  for (let cp = 0; cp <= 0x10ffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    const c = String.fromCodePoint(cp);
    const a = rendererDisplayText(`a${c}b`);
    if (a !== daemonDisplayText(`a${c}b`)) assert.fail(`U+${cp.toString(16)}: ${JSON.stringify(a)} vs ${JSON.stringify(daemonDisplayText(`a${c}b`))}`);
  }
  // Lone surrogates too, and the bound.
  assert.equal(rendererDisplayText("a\ud800b"), daemonDisplayText("a\ud800b"));
  assert.equal(rendererDisplayText("a\ud800b"), "a<U+D800>b");
  assert.equal(rendererDisplayText("x".repeat(400)), daemonDisplayText("x".repeat(400)));
  assert.equal([...rendererDisplayText("x".repeat(400))].length, 300);
  assert.equal(rendererDisplayText("plain gpt-6.2-sol · medium"), "plain gpt-6.2-sol · medium", "ordinary text is unchanged");
});

// ---------------------------------------------------------------------------------------------
// Major 2: a reasoning cap below a model's lowest level
// ---------------------------------------------------------------------------------------------

/** As pi-ai 1.8's catalog has them: gpt-6.2-sol and gpt-6.1-sol have no "off"; gpt-6-luna has it. */
const NO_OFF = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
const cm = (modelId: string, levels: readonly string[]): CatalogModel => ({ modelId, levels: [...levels] }) as CatalogModel;
const REAL_LIKE = [cm("gpt-6.2-sol", NO_OFF), cm("gpt-6.1-sol", NO_OFF), cm("gpt-6-luna", ["off", ...NO_OFF])];
const BUILT_IN = { model: "gpt-6.2-sol", reasoning: "medium" as const };

test("fix1 major 2: fitReasoning gives no level when none the model supports is within the cap", () => {
  assert.equal(fitReasoning(NO_OFF, "medium", "off"), undefined);
  assert.equal(fitReasoning(NO_OFF, "off", "off"), undefined);
  assert.equal(fitReasoning(NO_OFF, "medium", "minimal"), "minimal");
  assert.equal(fitReasoning(["off", ...NO_OFF], "medium", "off"), "off");
});

test("fix1 major 2: reasoning_max off leaves gpt-6.2-sol out; the default falls back to a model that fits, and says why", () => {
  const s = resolveModelSettings({ catalog: REAL_LIKE, builtIn: BUILT_IN, pack: { reasoning_max: "off" } });
  assert.deepEqual([s.defaultModel?.value, s.defaultModel?.wanted], ["gpt-6-luna", "gpt-6.2-sol"]);
  assert.equal(s.defaultModel?.why, "gpt-6.2-sol has no level within reasoning_max off; using gpt-6-luna");
  assert.ok(s.notes.includes("reasoning_max off leaves no level for gpt-6.2-sol, gpt-6.1-sol: they are not offered."), s.notes.join("|"));
  assert.deepEqual(offeredModels(REAL_LIKE, s), [{ modelId: "gpt-6-luna", levels: ["off"], isDefault: true }]);
  assert.deepEqual(sessionStartChoice(s, REAL_LIKE, "medium"), { modelId: "gpt-6-luna", reasoning: "off" });
  // A pack default that does not fit is named, with why.
  const named = resolveModelSettings({ catalog: REAL_LIKE, builtIn: BUILT_IN, pack: { default: "gpt-6.1-sol", reasoning_max: "off" } });
  assert.ok(named.notes.includes("The pack's default gpt-6.1-sol has no level within reasoning_max off: it is not used."), named.notes.join("|"));
  assert.equal(named.defaultModel?.value, "gpt-6-luna");
  // A role's model that does not fit is not shown as the role's.
  const role = resolveModelSettings({ catalog: REAL_LIKE, builtIn: BUILT_IN, pack: { reasoning_max: "off", roles: { reviewer: { model: "gpt-6.1-sol" } } } });
  assert.equal(role.roles.reviewer.model.value, "gpt-6-luna");
  assert.ok(role.notes.some((n) => n.startsWith("roles.reviewer.model gpt-6.1-sol (pack) has no level within reasoning_max off")), role.notes.join("|"));
});

test("fix1 major 2: when no model fits the cap there is no default, nothing is offered, and it is said in words", () => {
  const s = resolveModelSettings({ catalog: REAL_LIKE, builtIn: BUILT_IN, pack: { allow: ["gpt-6.2-sol", "gpt-6.1-sol"], reasoning_max: "off" } });
  assert.equal(s.defaultModel, undefined);
  assert.deepEqual(offeredModels(REAL_LIKE, s), []);
  assert.equal(sessionStartChoice(s, REAL_LIKE, "medium"), undefined);
  assert.equal(s.noModel?.cause, "cap");
  assert.equal(s.noModel?.why, "reasoning_max off leaves no level for any model the settings allow (gpt-6.2-sol, gpt-6.1-sol): nothing can be picked.");
  // Allowed but out of the catalog is the other cause.
  assert.equal(resolveModelSettings({ catalog: REAL_LIKE, builtIn: BUILT_IN, pack: { allow: ["gpt-9-sol"] } }).noModel?.cause, "allow");
  // The clarity line never prints an empty list of levels.
  assert.equal(clarityLine({ modelId: "gpt-6.2-sol", levels: [], isDefault: false }), "no reasoning level within the cap");
});

async function writePackModels(fx: Fixture, lines: string[]): Promise<void> {
  const file = path.join(fx.repoRoot, ".coop", "project.yml");
  const base = await fs.readFile(file, "utf8");
  await fs.writeFile(file, `${base.split("models:")[0]!.trimEnd()}\n${["models:", ...lines].join("\n")}\n`, "utf8");
}

function codex() {
  const credentials = new InMemoryCredentialStore();
  const models = createModels({ credentials });
  models.setProvider(openaiCodexProvider());
  const factory = () => ({ models, model: { provider: "openai-codex", modelId: "gpt-6.2-sol" }, reasoning: "medium" as const, signInProblem: async () => SIGN_IN_MESSAGE });
  const signIn = () => credentials.modify("openai-codex", async () => ({ type: "oauth", access: "fake-access", refresh: "fake-refresh", expires: Date.now() + 3_600_000 }));
  return { factory, signIn };
}

test("fix2: an idle resumed session with no usable model tells the person how to proceed", async () => {
  const fx = await makeFixture("coop-fix2-idle-cap-");
  const c = codex();
  let d: Daemon | undefined;
  try {
    d = await startDaemon(fx, { hub: { modelFactory: c.factory } });
    await createSession(d, fx, "s_idle");
    await d.stop();
    d = undefined;
    await writePackModels(fx, ["  allow: [gpt-6.2-sol]", "  reasoning_max: off"]);
    d = await startDaemon(fx, { hub: { modelFactory: c.factory } });
    await createSession(d, fx, "s_idle");
    const res = await call(d, "GET", "/v1/sessions/s_idle/models");
    assert.equal(res.status, 200);
    assert.equal(res.json.busy, false);
    assert.match(res.json.notes[0], /no model can be used\. Change the model settings, then pick a model\.$/);
  } finally {
    await cleanup(d, fx);
  }
});

test("fix1 major 2: on pi-ai's real catalog, reasoning_max off opens the session on a model that has off, never on gpt-6.2-sol · off", async () => {
  const fx = await makeFixture("coop-fix1-cap-off-");
  const c = codex();
  let d: Daemon | undefined;
  try {
    await writePackModels(fx, ["  reasoning_max: off"]);
    d = await startDaemon(fx, { hub: { modelFactory: c.factory } });
    const snap = await createSession(d, fx, "s_off");
    assert.equal(snap.model?.reasoning, "off");
    assert.notEqual(snap.model?.modelId, "gpt-6.2-sol");
    await c.signIn();
    const info = (await call(d, "GET", "/v1/sessions/s_off/models")).json as SessionModelsInfo;
    assert.ok(info.options.length > 0);
    for (const o of info.options) assert.deepEqual(o.levels, ["off"], o.modelId);
    assert.ok(!info.options.some((o) => o.modelId === "gpt-6.2-sol"));
    assert.equal(info.fallback, `gpt-6.2-sol has no level within reasoning_max off; using ${snap.model?.modelId}`);
    assert.ok(info.notes.some((n) => n.startsWith("reasoning_max off leaves no level for ") && n.includes("gpt-6.2-sol")), info.notes.join("|"));
  } finally {
    await cleanup(d, fx);
  }
});

test("fix1 major 2: when the cap leaves no model, GET /models says so, a turn is refused in plain words, and /model offers no empty level list", async () => {
  const fx = await makeFixture("coop-fix1-cap-none-");
  const c = codex();
  let d: Daemon | undefined;
  try {
    await writePackModels(fx, ["  allow: [gpt-6.2-sol, gpt-6.1-sol]", "  reasoning_max: off"]);
    d = await startDaemon(fx, { hub: { modelFactory: c.factory } });
    await createSession(d, fx, "s_none");
    await c.signIn();
    const info = (await call(d, "GET", "/v1/sessions/s_none/models")).json as SessionModelsInfo;
    assert.deepEqual(info.options, []);
    assert.equal(info.unavailable, "reasoning_max off leaves no level for any model the settings allow (gpt-6.1-sol, gpt-6.2-sol): nothing can be picked.");
    const turn = await call(d, "POST", "/v1/sessions/s_none/turns", { requestId: "q1", text: "hi" });
    assert.deepEqual([turn.status, turn.json.code], [422, "model_none_usable"]);
    assert.equal(
      turn.json.error,
      "No turn was started: reasoning_max off leaves no level for any model the settings allow (gpt-6.1-sol, gpt-6.2-sol): nothing can be picked. Change the model settings (.coop/project.yml, or your user-config.json), then pick a model.",
    );
    assert.equal((await snapshotOf(d, "s_none")).messages.length, 0, "nothing was stored");
    const pick = await call(d, "POST", "/v1/sessions/s_none/model", { modelId: "gpt-6.2-sol", reasoning: "minimal" });
    assert.deepEqual([pick.status, pick.json.code], [403, "reasoning_above_max"]);
    const tui: TuiDaemon = {
      get: async (p) => {
        const r = await call(d!, "GET", p);
        return { status: r.status, body: r.json };
      },
      post: async (p, body) => {
        const r = await call(d!, "POST", p, body);
        return { status: r.status, body: r.json };
      },
    };
    const out = (await runModelCommand("/model gpt-6.2-sol", tui, "s_none"))!.join("\n");
    assert.ok(!out.includes("<>"), out);
    assert.match(out, /reasoning_max off leaves no level/);
  } finally {
    await cleanup(d, fx);
  }
});

// ---------------------------------------------------------------------------------------------
// Major 3: picks that cross on the stream, overlapping picks, and models answers out of order
// ---------------------------------------------------------------------------------------------

const fr = (f: StreamFrame) => ({ type: "frame" as const, frame: f });
const changedAt = (seq: number, modelId: string, reasoning: string): StreamFrame => ({ type: "delta", seq, op: { kind: "model_changed", model: { provider: "coop-fake", modelId, reasoning } } });
const FAUX1 = { provider: "coop-fake", modelId: "faux-1", reasoning: "off" };
const lastNotice = (s: ViewState) => s.items.filter((i) => i.kind === "notice").at(-1) as { text: string; tone: string } | undefined;

test("fix1 major 3: a pick another client superseded (TUI) is not left pending: the reconnect's snapshot settles it and says so", () => {
  // Neon's scenario: the window picks faux-2 · high (200, seq 6); the TUI picks faux-1 · off (seq 7); the window reconnects.
  let s = reduce(initialViewState(), fr(snapshotFrame({ seq: 5, model: FAUX1 })));
  s = reduce(s, { type: "model_pending", modelId: "faux-2", reasoning: "high", pickId: "p1" });
  s = reduce(s, { type: "model_accepted", pickId: "p1", seq: 6 });
  assert.equal(modelChipText(s), "faux-2 · high · pending");
  s = reduce(s, { type: "disconnected" });
  s = reduce(s, fr(snapshotFrame({ seq: 7, model: FAUX1 })));
  assert.equal(modelChipText(s), "faux-1 · off");
  assert.equal("pendingModel" in s, false);
  assert.equal(lastNotice(s)?.text, "Your pick faux-2 · high was replaced by a later change from another window or client: the next turn uses faux-1 · off.");

  // The same when the snapshot comes before the daemon's answer: settled once the answer says seq 6.
  let t = reduce(initialViewState(), fr(snapshotFrame({ seq: 5, model: FAUX1 })));
  t = reduce(t, { type: "model_pending", modelId: "faux-2", reasoning: "high", pickId: "p1" });
  t = reduce(t, fr(snapshotFrame({ seq: 7, model: FAUX1 })));
  assert.equal(modelChipText(t), "faux-2 · high · pending", "seq not known yet: still pending");
  t = reduce(t, { type: "model_accepted", pickId: "p1", seq: 6 });
  assert.equal(modelChipText(t), "faux-1 · off");
  assert.match(lastNotice(t)!.text, /was replaced by a later change/);

  // Confirmed by its own model_changed: settled, no notice.
  let c = reduce(initialViewState(), fr(snapshotFrame({ seq: 5, model: FAUX1 })));
  c = reduce(c, { type: "model_pending", modelId: "faux-2", reasoning: "high", pickId: "p1" });
  c = reduce(c, { type: "model_accepted", pickId: "p1", seq: 6 });
  c = reduce(c, fr(changedAt(6, "faux-2", "high")));
  assert.equal(modelChipText(c), "faux-2 · high");
  assert.equal(lastNotice(c), undefined);
  // A delta past the pick's seq that carries a later model (another client's change in one frame run) settles it too.
  let d = reduce(initialViewState(), fr(snapshotFrame({ seq: 5, model: FAUX1 })));
  d = reduce(d, { type: "model_pending", modelId: "faux-2", reasoning: "high", pickId: "p1" });
  d = reduce(d, { type: "model_accepted", pickId: "p1", seq: 6 });
  d = reduce(d, fr(changedAt(6, "faux-2", "high")));
  d = reduce(d, fr(changedAt(7, "faux-1", "off")));
  assert.equal(modelChipText(d), "faux-1 · off");
});

test("fix1 major 3: an earlier pick's refusal does not clear a later pick's pending state", () => {
  let s = reduce(initialViewState(), fr(snapshotFrame({ seq: 5, model: FAUX1 })));
  s = reduce(s, { type: "model_pending", modelId: "faux-2", reasoning: "high", pickId: "p1" });
  s = reduce(s, { type: "model_pending", modelId: "faux-2", reasoning: "low", pickId: "p2" });
  s = reduce(s, { type: "model_refused", pickId: "p1", text: "Model not changed (409): busy." });
  assert.equal(modelChipText(s), "faux-2 · low · pending", "pick 2 is still pending");
  assert.equal(lastNotice(s)?.text, "Model not changed (409): busy.", "the refusal is still said");
  s = reduce(s, { type: "model_accepted", pickId: "p1", seq: 6 });
  assert.equal(s.pendingModel?.seq, undefined, "an answer to another pick sets nothing");
  s = reduce(s, { type: "model_refused", pickId: "p2", text: "Model not changed (403)." });
  assert.equal(modelChipText(s), "faux-1 · off");
});

test("fix1 major 3: picks go to the daemon one at a time, in order", async () => {
  const log: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let inFlight = 0;
  let most = 0;
  const q = new PickQueue(async (pick, pickId) => {
    inFlight++;
    most = Math.max(most, inFlight);
    log.push(`send ${pickId} ${pick.modelId}`);
    if (pickId === "pick-1") await gate;
    log.push(`done ${pickId}`);
    inFlight--;
  });
  const a = q.submit({ modelId: "faux-2", reasoning: "high" });
  const b = q.submit({ modelId: "faux-1", reasoning: "off" });
  assert.deepEqual([a.pickId, b.pickId], ["pick-1", "pick-2"]);
  await waitFor("the first pick to be sent", () => log.length === 1);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(log, ["send pick-1 faux-2"], "the second waits while the first is in flight");
  release();
  await b.done;
  assert.deepEqual(log, ["send pick-1 faux-2", "done pick-1", "send pick-2 faux-1", "done pick-2"]);
  assert.equal(most, 1);
  // A failed send does not stop the queue.
  const bad = new PickQueue(async (_p, id) => {
    if (id === "pick-1") throw new Error("no answer");
    log.push(`after ${id}`);
  });
  bad.submit({ modelId: "x", reasoning: "off" });
  await bad.submit({ modelId: "y", reasoning: "off" }).done;
  assert.equal(log.at(-1), "after pick-2");
});

test("fix1 major 3: a late signed-out models answer never overwrites a newer signed-in one", async () => {
  const order = new AnswerOrder();
  let info: string | undefined;
  // What refreshModels does: take a ticket, await the answer, apply it only if nothing newer was applied.
  const refresh = async (answer: Promise<string>) => {
    const ticket = order.begin();
    const body = await answer;
    if (order.accept(ticket)) info = body;
  };
  let answerSignedOut!: (v: string) => void;
  const signedOut = refresh(new Promise((r) => (answerSignedOut = r)));
  const signedIn = refresh(Promise.resolve("signed in: 10 options"));
  await signedIn;
  assert.equal(info, "signed in: 10 options");
  answerSignedOut("signed out: no options");
  await signedOut;
  assert.equal(info, "signed in: 10 options", "the older answer is discarded");
  // In order, each answer is applied.
  await refresh(Promise.resolve("third"));
  assert.equal(info, "third");
});

test("fix1 major 3: the daemon's answer to a pick carries the seq of its model_changed; a TUI pick after it settles the window's", async () => {
  const fx = await makeFixture("coop-fix1-seq-");
  const faux = fauxProvider({ models: [{ id: "faux-a", reasoning: true }, { id: "faux-b", reasoning: false }] });
  const models = createModels();
  models.setProvider(faux.provider);
  let d: Daemon | undefined;
  try {
    d = await startDaemon(fx, { hub: { modelFactory: () => ({ models, model: { provider: faux.provider.id, modelId: "faux-a" }, reasoning: "medium" as const }) } });
    await createSession(d, fx, "s_seq");
    const stream = await openStream(d, "s_seq");
    let w = initialViewState();
    for (const f of stream.frames) w = reduce(w, fr(f));
    // The window picks faux-b · off.
    w = reduce(w, { type: "model_pending", modelId: "faux-b", reasoning: "off", pickId: "pick-1" });
    const mine = await call(d, "POST", "/v1/sessions/s_seq/model", { modelId: "faux-b", reasoning: "off" });
    assert.equal(mine.status, 200);
    const delta = await waitFor("model_changed", () => stream.frames.find((f) => f.type === "delta" && f.op.kind === "model_changed"));
    assert.equal(mine.json.seq, (delta as { seq: number }).seq);
    // The TUI picks faux-a · high before the window hears either; the window's stream drops and reconnects.
    const tui = await call(d, "POST", "/v1/sessions/s_seq/model", { modelId: "faux-a", reasoning: "high" });
    assert.equal(tui.json.seq, mine.json.seq + 1);
    stream.close();
    w = reduce(w, { type: "model_accepted", pickId: "pick-1", seq: mine.json.seq });
    w = reduce(w, { type: "disconnected" });
    const again = await openStream(d, "s_seq");
    for (const f of again.frames) w = reduce(w, fr(f));
    again.close();
    assert.equal(modelChipText(w), "faux-a · high");
    assert.match(lastNotice(w)!.text, /^Your pick faux-b · off was replaced by a later change/);
  } finally {
    await cleanup(d, fx);
  }
});

// ---------------------------------------------------------------------------------------------
// Minor 4: a session opened before sign-in, whose model the signed-in account's catalog lacks
// ---------------------------------------------------------------------------------------------

/** pi-ai's models, with an account filter as a provider may have one: before sign-in nothing; after, only `liveIds`. */
function accountFiltered(models: Models, liveIds: string[]) {
  const gate = { signedIn: false };
  const filtered = new Proxy(models, {
    get(target, prop, receiver) {
      if (prop === "getAvailable") {
        return async (provider?: string) => (gate.signedIn ? (await target.getAvailable(provider)).filter((m) => liveIds.includes(m.id)) : []);
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { models: filtered, gate };
}

test("fix1 minor 4: a session opened before sign-in on a model the account lacks says so, and its next turn re-resolves against the live catalog", async () => {
  const fx = await makeFixture("coop-fix1-relive-");
  const faux = fauxProvider({ models: [{ id: "faux-a", reasoning: true }, { id: "faux-b", reasoning: true }] });
  const base = createModels();
  base.setProvider(faux.provider);
  const { models, gate } = accountFiltered(base, ["faux-b"]);
  const seen: { model: string; reasoning: string | undefined }[] = [];
  faux.setResponses([
    (_c: unknown, options: SimpleStreamOptions | undefined, _s: unknown, model: { id: string }) => {
      seen.push({ model: model.id, reasoning: options?.reasoning });
      return fauxAssistantMessage("ok");
    },
  ]);
  let d: Daemon | undefined;
  try {
    d = await startDaemon(fx, { hub: { modelFactory: () => ({ models, model: { provider: faux.provider.id, modelId: "faux-a" }, reasoning: "medium" as const }) } });
    assert.equal((await createSession(d, fx, "s_relive")).model?.modelId, "faux-a", "opened signed out, on the last-known catalog's default");
    gate.signedIn = true;
    const info = (await call(d, "GET", "/v1/sessions/s_relive/models")).json as SessionModelsInfo;
    assert.deepEqual(info.options.map((o) => o.modelId), ["faux-b"]);
    assert.equal(info.fallback, "faux-a is not in the live catalog for this account; your next message uses faux-b");
    const stream = await openStream(d, "s_relive");
    const turn = await call(d, "POST", "/v1/sessions/s_relive/turns", { requestId: "q1", text: "hi" });
    assert.equal(turn.status, 200, JSON.stringify(turn.json));
    await waitFor("the turn to end", () => d!.hub.getSnapshot("s_relive")?.busy === false);
    assert.deepEqual(seen, [{ model: "faux-b", reasoning: "medium" }]);
    const changed = (await waitFor("model_changed", () => stream.frames.find((f) => f.type === "delta" && f.op.kind === "model_changed"))) as Extract<StreamFrame, { type: "delta" }>;
    assert.deepEqual(changed?.op, { kind: "model_changed", model: { provider: faux.provider.id, modelId: "faux-b", reasoning: "medium" } });
    stream.close();
    const after = (await call(d, "GET", "/v1/sessions/s_relive/models")).json as SessionModelsInfo;
    assert.deepEqual(after.current, { provider: faux.provider.id, modelId: "faux-b", reasoning: "medium" });
    assert.equal(after.fallback, "faux-a unavailable; using faux-b");
    assert.ok(after.notes.includes("This session's model faux-a is not in the live catalog for this account: it now uses faux-b · medium."), after.notes.join("|"));
  } finally {
    await cleanup(d, fx);
  }
});

// ---------------------------------------------------------------------------------------------
// Minor 5: a remembered pick is not shadowed by roles.main
// ---------------------------------------------------------------------------------------------

test("fix1 minor 5: a pick saved over a person's roles.main updates it too, so the next session opens on the pick", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "coop-fix1-rolesmain-"));
  try {
    await fs.writeFile(path.join(dir, "user-config.json"), JSON.stringify({ models: { roles: { main: { model: "gpt-6.1-sol", reasoning: "low" }, explorer: { model: "gpt-6-luna" } } } }));
    await saveUserModelChoice(dir, { modelId: "gpt-6.2-sol", reasoning: "high" });
    const saved = await loadUserConfig(dir);
    assert.deepEqual(saved.models?.roles?.main, { model: "gpt-6.2-sol", reasoning: "high" });
    assert.deepEqual(saved.models?.roles?.explorer, { model: "gpt-6-luna" }, "other roles are kept");
    const s = resolveModelSettings({ catalog: REAL_LIKE, builtIn: BUILT_IN, user: saved.models });
    assert.deepEqual([s.defaultModel?.value, s.defaultModel?.source, s.reasoningDefault.value], ["gpt-6.2-sol", "user", "high"]);
    // Only the fields a person set are written: a roles.main with only a model keeps no level of its own.
    await fs.writeFile(path.join(dir, "user-config.json"), JSON.stringify({ models: { roles: { main: { model: "gpt-6.1-sol" } } } }));
    await saveUserModelChoice(dir, { modelId: "gpt-6-luna", reasoning: "off" });
    assert.deepEqual((await loadUserConfig(dir)).models, { roles: { main: { model: "gpt-6-luna" } }, default: "gpt-6-luna", reasoning_default: "off" });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// Minor 6: a misspelled top-level models: key fails closed; unrelated keys stay allowed
// ---------------------------------------------------------------------------------------------

test("fix1 minor 6: a case or spelling variant of the top-level models: key is refused, not silently dropped", () => {
  const pack = (extra: Record<string, unknown>) => validateProjectConfig({ schema_version: 1, client_id: "acme", repositories: [], ...extra });
  const limits = { allow: ["gpt-6.1-sol"], reasoning_max: "low" };
  for (const key of ["Models", "MODELS", "model", "Model", "modles", "modelss", "mdoels", "model_s", "models_", " models", "mod\u200bels", "modeIs"]) {
    assert.throws(
      () => pack({ [key]: limits }),
      (e: unknown) => e instanceof ProjectConfigError && /looks like a misspelling of models/.test(e.message) && !e.message.includes("\u200b"),
      JSON.stringify(key),
    );
  }
  // The exact key still works, and unrelated keys (dropped as before) are still allowed, near words included.
  assert.deepEqual(pack({ models: limits }).models, limits);
  for (const key of ["mcp", "notes", "modes", "mode", "motels", "modal", "labels", "metadata", "x_models_note", "model_router_hint"]) {
    assert.doesNotThrow(() => pack({ [key]: { anything: true } }), key);
  }
});

// ---------------------------------------------------------------------------------------------
// Minor 7: user-config.json is read with a bound, checked after open; Windows rename is retried
// ---------------------------------------------------------------------------------------------

/** Runs `body` with fs.lstat swapping `file` for `swap()` right after it was checked (the race the open must catch). */
async function withSwapAfterCheck(file: string, swap: () => Promise<void>, body: () => Promise<void>): Promise<void> {
  const real = fs.lstat;
  (fs as { lstat: typeof fs.lstat }).lstat = (async (p: Parameters<typeof fs.lstat>[0], ...rest: unknown[]) => {
    const stat = await (real as (...a: unknown[]) => Promise<unknown>)(p, ...rest);
    if (String(p) === file) await swap();
    return stat;
  }) as typeof fs.lstat;
  try {
    await body();
  } finally {
    (fs as { lstat: typeof fs.lstat }).lstat = real;
  }
}

test("fix1 minor 7: user-config.json swapped after its check is read with the same bound and regular-file rule as the pack", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "coop-fix1-userread-"));
  const file = path.join(dir, "user-config.json");
  try {
    // Grown past the byte limit (in characters it is under it: 40,000 three-byte characters).
    await fs.writeFile(file, JSON.stringify({ models: { default: "gpt-6.1-sol" } }));
    await withSwapAfterCheck(
      file,
      () => fs.writeFile(file, JSON.stringify({ models: { default: "\u20ac".repeat(40_000) } })),
      () => assert.rejects(loadUserConfig(dir), (e: unknown) => e instanceof UserConfigError && /larger than 65536 bytes/.test(e.message)),
    );
    // Replaced by a directory: refused as not a regular file once opened.
    await fs.writeFile(file, JSON.stringify({ models: { default: "gpt-6.1-sol" } }));
    await withSwapAfterCheck(
      file,
      async () => {
        await fs.rm(file);
        await fs.mkdir(file);
      },
      () => assert.rejects(loadUserConfig(dir), (e: unknown) => e instanceof UserConfigError && /not a regular file/.test(e.message)),
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("fix1 minor 7: on Windows a rename the file system briefly refuses (EPERM, EBUSY, EACCES) is retried, so the pick is remembered", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "coop-fix1-rename-"));
  const file = path.join(dir, "user-config.json");
  const busy = (code: string) => Object.assign(new Error(`${code}: held by another process`), { code });
  try {
    const calls: string[] = [];
    let left = 2;
    const flaky = async (from: string, to: string) => {
      calls.push(path.basename(to));
      if (left-- > 0) throw busy(left === 1 ? "EPERM" : "EBUSY");
      await fs.rename(from, to);
    };
    await saveUserModelChoice(dir, { modelId: "gpt-6.1-sol", reasoning: "low" }, { platform: "win32", rename: flaky, wait: async () => undefined });
    assert.equal(calls.length, 3);
    assert.deepEqual((await loadUserConfig(dir)).models, { default: "gpt-6.1-sol", reasoning_default: "low" });
    // Elsewhere, or for another error, there is no retry: the first refusal is the answer, and no temporary file is left.
    let tries = 0;
    const refuse = async () => {
      tries++;
      throw busy("EPERM");
    };
    await assert.rejects(saveUserModelChoice(dir, { modelId: "gpt-6-luna", reasoning: "off" }, { platform: "linux", rename: refuse, wait: async () => undefined }), /EPERM/);
    assert.equal(tries, 1);
    tries = 0;
    await assert.rejects(saveUserModelChoice(dir, { modelId: "gpt-6-luna", reasoning: "off" }, { platform: "win32", rename: refuse, wait: async () => undefined }), /EPERM/);
    assert.ok(tries > 1 && tries <= 10, `bounded: ${tries} tries`);
    assert.deepEqual(await fs.readdir(dir), ["user-config.json"]);
    assert.deepEqual((await loadUserConfig(dir)).models, { default: "gpt-6.1-sol", reasoning_default: "low" }, "a failed save leaves the file as it was");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// Minor 8: role sources shown, the menu's busy line, the cap's source on a tie, and test gaps
// ---------------------------------------------------------------------------------------------

const ROLE_INFO: SessionModelsInfo = {
  current: SOL,
  busy: false,
  options: [{ modelId: "gpt-6.2-sol", levels: ["low", "medium"], isDefault: true }],
  settings: [],
  roles: [
    { role: "main", model: "gpt-6.2-sol", modelSource: "default", reasoning: "medium", reasoningSource: "user", enabled: true, enabledSource: "default", configurationOnly: false },
    { role: "explorer", model: "gpt-6-luna", modelSource: "pack", reasoning: "low", reasoningSource: "default", enabled: true, enabledSource: "user", configurationOnly: true },
  ],
  notes: [],
  files: { pack: ".coop/project.yml (models:)", user: "user-config.json (models:)" },
};

test("fix1 minor 8: every role value is shown with its source, in the window's panel (not only on hover) and in the TUI", () => {
  const state = reduce(initialViewState(), { type: "frame", frame: snapshotFrame() });
  const panel = textNodes(renderModelSettings(ROLE_INFO, state)).join("|");
  assert.ok(panel.includes("model built-in · reasoning yours"), panel);
  assert.ok(panel.includes("model pack · reasoning built-in · on yours"), panel);
  const lines = formatModelsInfo(ROLE_INFO);
  const at = lines.indexOf("  explorer: gpt-6-luna · low · on");
  assert.ok(at > 0, lines.join("\n"));
  assert.equal(lines[at + 1], "      from: model pack · reasoning built-in · enabled yours");
  assert.equal(lines[lines.indexOf("  main: gpt-6.2-sol · medium") + 1], "      from: model built-in · reasoning yours");
});

test("fix1 minor 8: the open menu says a pick is refused while this window knows a turn runs, even before the models answer says busy", () => {
  let state = reduce(initialViewState(), { type: "frame", frame: snapshotFrame() });
  state = reduce(state, { type: "turn_started" });
  const text = textNodes(renderMenu(openMenu(ROLE_INFO, state), { ...ROLE_INFO, busy: false }, state)).join("|");
  assert.match(text, /A turn is running: a pick is refused until it ends\./);
});

test("fix1 minor 8: a person's reasoning_max equal to the pack's leaves the cap the pack's", () => {
  const s = resolveModelSettings({ catalog: REAL_LIKE, builtIn: BUILT_IN, pack: { reasoning_max: "high" }, user: { reasoning_max: "high" } });
  assert.deepEqual(s.reasoningMax, { value: "high", source: "pack" });
  assert.deepEqual(s.notes, []);
  const lower = resolveModelSettings({ catalog: REAL_LIKE, builtIn: BUILT_IN, pack: { reasoning_max: "high" }, user: { reasoning_max: "low" } });
  assert.deepEqual(lower.reasoningMax, { value: "low", source: "user" });
});

const keyIn = (k: string, mods: Partial<KeyInput> = {}): KeyInput => ({ key: k, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, isComposing: false, repeat: false, ...mods });

test("fix1 minor 8: a key that is part of an IME composition does nothing in the menu", () => {
  const inMenu: KeyContext = { focus: { zone: "menu" }, card: null, busy: false, canOpenClient: false, modelMenu: "open" };
  for (const k of ["Enter", "ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Escape"]) {
    assert.equal(commandForKey(keyIn(k, { isComposing: true }), inMenu), null, k);
    assert.equal(commandForKey(keyIn(k), inMenu)?.type, "menu-key", k);
  }
  assert.equal(commandForKey(keyIn("m", { ctrlKey: true, isComposing: true }), inMenu), null);
});

test("fix1 minor 8: the live catalog failing to load offers nothing and refuses a pick, without an error page", async () => {
  const fx = await makeFixture("coop-fix1-catalog-throws-");
  const faux = fauxProvider({ models: [{ id: "faux-a", reasoning: true }] });
  const base = createModels();
  base.setProvider(faux.provider);
  const models = new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === "getAvailable") return async () => Promise.reject(new Error("fetch failed: ECONNRESET"));
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  let d: Daemon | undefined;
  try {
    d = await startDaemon(fx, { hub: { modelFactory: () => ({ models, model: { provider: faux.provider.id, modelId: "faux-a" }, reasoning: "medium" as const }) } });
    await createSession(d, fx, "s_throw");
    const info = await call(d, "GET", "/v1/sessions/s_throw/models");
    assert.equal(info.status, 200);
    assert.deepEqual(info.json.options, []);
    assert.equal(info.json.unavailable, "The live catalog lists no model for this account.");
    const pick = await call(d, "POST", "/v1/sessions/s_throw/model", { modelId: "faux-a", reasoning: "low" });
    assert.deepEqual([pick.status, pick.json.code], [422, "model_unavailable"]);
  } finally {
    await cleanup(d, fx);
  }
});

test("fix1 minor 8: a pick racing a turn that is starting is refused (409) and the turn keeps its model", async () => {
  const fx = await makeFixture("coop-fix1-race-");
  const faux = fauxProvider({ models: [{ id: "faux-a", reasoning: true }, { id: "faux-b", reasoning: true }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const seen: string[] = [];
  let release!: () => void;
  const answered = new Promise<void>((r) => (release = r));
  faux.setResponses([
    async (_c: unknown, _o: SimpleStreamOptions | undefined, _s: unknown, model: { id: string }) => {
      seen.push(model.id);
      await answered;
      return fauxAssistantMessage("ok");
    },
  ]);
  let entered!: () => void;
  const submitting = new Promise<void>((r) => (entered = r));
  let letSubmit!: () => void;
  const submitGate = new Promise<void>((r) => (letSubmit = r));
  let d: Daemon | undefined;
  try {
    d = await startDaemon(fx, {
      hub: {
        modelFactory: () => ({ models, model: { provider: faux.provider.id, modelId: "faux-a" }, reasoning: "medium" as const }),
        beforeSubmit: async (_sid, kind) => {
          if (kind !== "turn") return;
          entered();
          await submitGate;
        },
      },
    });
    await createSession(d, fx, "s_race");
    const turn = call(d, "POST", "/v1/sessions/s_race/turns", { requestId: "q1", text: "hi" });
    await submitting; // the turn is being submitted: the pick comes now
    const pick = call(d, "POST", "/v1/sessions/s_race/model", { modelId: "faux-b", reasoning: "high" });
    await new Promise((r) => setTimeout(r, 30));
    letSubmit();
    assert.equal((await turn).status, 200);
    const refused = await pick;
    assert.deepEqual([refused.status, refused.json.code], [409, "model_change_busy"]);
    release();
    await waitFor("the turn to end", () => d!.hub.getSnapshot("s_race")?.busy === false);
    assert.deepEqual(seen, ["faux-a"]);
    assert.equal(d.hub.getSnapshot("s_race")?.model?.modelId, "faux-a");
  } finally {
    release?.();
    await cleanup(d, fx);
  }
});

// ---------------------------------------------------------------------------------------------
// Found by the smoke runs of this round: a client that reacts to model_changed reads the saved pick
// ---------------------------------------------------------------------------------------------

test("fix1 smoke: when model_changed is reported, the pick is already saved, so a models read it triggers shows it as yours", async () => {
  const fx = await makeFixture("coop-fix1-saved-first-");
  const faux = fauxProvider({ models: [{ id: "faux-a", reasoning: true }, { id: "faux-b", reasoning: true }] });
  const models = createModels();
  models.setProvider(faux.provider);
  let d: Daemon | undefined;
  try {
    d = await startDaemon(fx, { hub: { modelFactory: () => ({ models, model: { provider: faux.provider.id, modelId: "faux-a" }, reasoning: "medium" as const }) } });
    await createSession(d, fx, "s_saved");
    const file = path.join(fx.clientBaseDir, "acme", "user-config.json");
    const atReport: string[] = [];
    // Read in the delta's own call, before any other work runs: what a client's next read can see at best.
    const stop = d.hub.watch("s_saved", (f) => {
      if (f.type === "delta" && f.op.kind === "model_changed") {
        try {
          atReport.push(readFileSync(file, "utf8"));
        } catch (error) {
          atReport.push(String((error as NodeJS.ErrnoException).code));
        }
      }
    });
    const res = await call(d, "POST", "/v1/sessions/s_saved/model", { modelId: "faux-b", reasoning: "high" });
    stop();
    assert.equal(res.status, 200);
    assert.equal(atReport.length, 1);
    assert.deepEqual(JSON.parse(atReport[0]!), { models: { default: "faux-b", reasoning_default: "high" } });
    const info = (await call(d, "GET", "/v1/sessions/s_saved/models")).json as SessionModelsInfo;
    assert.deepEqual(info.settings[1], { name: "default", value: "faux-b", source: "user" });
  } finally {
    await cleanup(d, fx);
  }
});
