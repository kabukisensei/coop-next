/**
 * Model picker, fix round 1: a hostile or malformed catalog, a reasoning cap no level fits, picks that
 * cross on the stream, and the smaller findings. Each test drives the real code path the finding names.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { createModels, fauxProvider } from "@earendil-works/pi-ai";

import type { ModelChangeResponse, SessionModelsInfo, SessionSnapshot, StreamFrame } from "../packages/daemon/src/index.ts";
import { displayText as daemonDisplayText } from "../packages/daemon/src/index.ts";
import { accountCatalog, lastKnownCatalog } from "../packages/runtime/src/index.ts";
import { formatModelsInfo, runModelCommand, type TuiDaemon } from "../apps/tui/src/index.ts";
import { mount, type DocLike, type VNode } from "../apps/desktop/src/renderer/dom.ts";
import { displayText as rendererDisplayText } from "../apps/desktop/src/renderer/display-text.ts";
import { modelChipText, modelNoteText, openMenu, renderMenu, renderModelSettings, selectModel } from "../apps/desktop/src/renderer/picker.ts";
import { initialViewState, reduce } from "../apps/desktop/src/renderer/state.ts";
import { call, cleanup, createSession, makeFixture, startDaemon, type Daemon } from "./daemon-helpers.ts";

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
