/**
 * The window's model picker: the chip's pending state and the stream's confirmation, the menu's state
 * machine and views, its keys next to the approval cards' "painted card only" rules, and the two daemon
 * routes the window may use for it.
 */
import test from "node:test";
import assert from "node:assert/strict";

import type { SessionModelsInfo, SessionSnapshot, StreamFrame } from "../packages/daemon/src/index.ts";
import { IpcRefusal, validateDaemonRequest } from "../apps/desktop/src/main/ipc.ts";
import { createFakeModel } from "../apps/desktop/src/main/fake-model.ts";
import { mount, type DocLike, type VNode } from "../apps/desktop/src/renderer/dom.ts";
import { commandForKey, type KeyContext, type KeyInput } from "../apps/desktop/src/renderer/keys.ts";
import { clarityLine, menuBlocked, menuKey, modelChipText, modelRefusedText, openMenu, pickLevel, rememberProblemText, renderMenu, renderModelSettings, selectModel } from "../apps/desktop/src/renderer/picker.ts";
import { initialViewState, reduce, type ViewState } from "../apps/desktop/src/renderer/state.ts";

const SOL = { provider: "openai-codex", modelId: "gpt-6.2-sol", reasoning: "medium" };

function snapshot(extra: Partial<SessionSnapshot> = {}): StreamFrame {
  return {
    type: "snapshot",
    snapshot: { sessionId: "s_1", clientId: "acme", seq: 3, workflow: {} as never, messages: [], busy: false, pendingApprovals: [], pendingQuestions: [], model: SOL, ...extra },
  };
}
const frame = (f: StreamFrame) => ({ type: "frame" as const, frame: f });
const changed = (seq: number, modelId: string, reasoning: string): StreamFrame => ({
  type: "delta",
  seq,
  op: { kind: "model_changed", model: { provider: "openai-codex", modelId, reasoning } },
});

test("model chip: a pick shows pending until the stream reports it; a refusal drops it with a notice", () => {
  let s = reduce(initialViewState(), frame(snapshot()));
  assert.equal(modelChipText(s), "gpt-6.2-sol · medium");
  s = reduce(s, { type: "model_pending", modelId: "gpt-6.1-sol", reasoning: "high" });
  assert.equal(modelChipText(s), "gpt-6.1-sol · high · pending");
  // Another change on the stream (not this pick) does not confirm it.
  s = reduce(s, frame(changed(4, "gpt-6-sol", "low")));
  assert.equal(modelChipText(s), "gpt-6.1-sol · high · pending");
  assert.equal(s.model?.modelId, "gpt-6-sol");
  s = reduce(s, frame(changed(5, "gpt-6.1-sol", "high")));
  assert.equal(modelChipText(s), "gpt-6.1-sol · high");
  assert.equal("pendingModel" in s, false);

  // Revision rules: a model_changed at or below the seq already applied is a repeat, and is ignored.
  const stale = reduce(s, frame(changed(5, "gpt-5.6-sol", "off")));
  assert.equal(stale, s);
  const old = reduce(s, frame(changed(2, "gpt-5.6-sol", "off")));
  assert.equal(modelChipText(old), "gpt-6.1-sol · high");

  // A reconnect's snapshot confirms a pick, or keeps it pending when it says otherwise.
  let r = reduce(reduce(initialViewState(), frame(snapshot())), { type: "model_pending", modelId: "gpt-6.1-sol", reasoning: "low" });
  r = reduce(r, frame(snapshot({ seq: 9 })));
  assert.equal(modelChipText(r), "gpt-6.1-sol · low · pending");
  r = reduce(r, frame(snapshot({ seq: 10, model: { ...SOL, modelId: "gpt-6.1-sol", reasoning: "low" } })));
  assert.equal(modelChipText(r), "gpt-6.1-sol · low");

  // Refused: not pending any more, the model in use is shown, and the refusal is a notice.
  let f = reduce(reduce(initialViewState(), frame(snapshot())), { type: "model_pending", modelId: "gpt-6.1-sol", reasoning: "high" });
  f = reduce(f, { type: "model_refused", text: "Model not changed (409): A turn is running." });
  assert.equal(modelChipText(f), "gpt-6.2-sol · medium");
  assert.equal("pendingModel" in f, false);
  assert.deepEqual(f.items.at(-1), { kind: "notice", id: "notice-1", tone: "error", text: "Model not changed (409): A turn is running." });
});

const INFO: SessionModelsInfo = {
  current: SOL,
  busy: false,
  options: [
    { modelId: "gpt-6.2-sol", levels: ["minimal", "low", "medium", "high"], contextWindow: 400_000, isDefault: true },
    { modelId: "gpt-6.1-sol", levels: ["low", "high"], isDefault: false },
    { modelId: "gpt-6-luna", levels: ["off"], contextWindow: 128_500, isDefault: false },
  ],
  settings: [
    { name: "allow", value: "gpt-6.2-sol, gpt-6.1-sol, gpt-6-luna", source: "pack" },
    { name: "default", value: "gpt-6.2-sol", source: "default" },
    { name: "reasoning_default", value: "medium", source: "user" },
    { name: "reasoning_max", value: "high", source: "pack" },
  ],
  roles: [
    { role: "main", model: "gpt-6.2-sol", modelSource: "default", reasoning: "medium", reasoningSource: "user", enabled: true, enabledSource: "default", configurationOnly: false },
    { role: "explorer", model: "gpt-6-luna", modelSource: "pack", reasoning: "low", reasoningSource: "default", enabled: true, enabledSource: "pack", configurationOnly: true },
    { role: "reviewer", model: "gpt-6.2-sol", modelSource: "default", reasoning: "high", reasoningSource: "default", enabled: false, enabledSource: "default", configurationOnly: true },
    { role: "light", model: "gpt-6.2-sol", modelSource: "default", reasoning: "low", reasoningSource: "default", enabled: false, enabledSource: "default", configurationOnly: true },
  ],
  notes: ["Your reasoning_max xhigh is above the pack's high: the pack's applies."],
  files: { pack: ".coop/project.yml (models:)", user: "user-config.json (models:)" },
};

test("model menu: keys move through models then levels; Enter picks model and level; Esc and ← behave", () => {
  const state = reduce(initialViewState(), frame(snapshot()));
  let menu = openMenu(INFO, state);
  assert.deepEqual(menu, { section: "model", modelIndex: 0, levelIndex: 2, draft: "gpt-6.2-sol" });
  assert.deepEqual(menuKey(menu, INFO, "up", state).menu, menu, "the top stays the top");
  menu = menuKey(menu, INFO, "down", state).menu!;
  assert.equal(menu.draft, "gpt-6.1-sol");
  // gpt-6.1-sol has low and high, not medium: the keys land on the lower of the two nearest.
  menu = menuKey(menu, INFO, "enter", state).menu!;
  assert.deepEqual(menu, { section: "level", modelIndex: 1, levelIndex: 0, draft: "gpt-6.1-sol" });
  menu = menuKey(menu, INFO, "down", state).menu!;
  assert.equal(menuKey(menu, INFO, "down", state).menu!.levelIndex, 1, "the bottom stays the bottom");
  assert.deepEqual(menuKey(menu, INFO, "left", state).menu!.section, "model");
  assert.deepEqual(menuKey(menu, INFO, "enter", state), { menu: null, pick: { modelId: "gpt-6.1-sol", reasoning: "high" } });
  assert.deepEqual(menuKey(menu, INFO, "escape", state), { menu: null });

  // Clicks: a model row lists its levels; a level row of that model picks; another level is no pick.
  const clicked = selectModel(openMenu(INFO, state), INFO, "gpt-6-luna", state);
  assert.deepEqual(clicked, { section: "level", modelIndex: 2, levelIndex: 0, draft: "gpt-6-luna" });
  assert.deepEqual(pickLevel(clicked, INFO, "off"), { modelId: "gpt-6-luna", reasoning: "off" });
  assert.equal(pickLevel(clicked, INFO, "high"), undefined);
  // Nothing offered (signed out): keys move nothing and pick nothing; Esc still closes.
  const empty = { ...INFO, options: [], unavailable: "Sign in first." };
  const none = openMenu(empty, state);
  assert.deepEqual(menuKey(none, empty, "enter", state), { menu: none });
  assert.deepEqual(menuKey(none, empty, "escape", state), { menu: null });
});

/** A tiny DOM for the views: text, tag names and attributes only. */
function textOf(nodes: VNode[]): string {
  const doc: DocLike = {
    createElement: (tag) => {
      const el = { tag, attrs: {} as Record<string, string>, kids: [] as unknown[], setAttribute(n: string, v: string) { this.attrs[n] = v; }, appendChild(c: unknown) { this.kids.push(c); return c; } };
      return el as unknown as Element;
    },
    createTextNode: (text) => ({ text }) as unknown as Text,
  };
  const flat = (n: unknown): string => {
    const e = n as { text?: string; kids?: unknown[] };
    return e.text ?? (e.kids ?? []).map(flat).join("");
  };
  return nodes.map((n) => flat(mount(doc, n))).join("\n");
}

test("model menu: one plain line per model from the catalog only (context window, levels), the default marked, never a price", () => {
  assert.equal(clarityLine(INFO.options[0]!), "400k-token context · reasoning minimal, low, medium, high");
  assert.equal(clarityLine(INFO.options[1]!), "reasoning low, high", "no context window in the catalog: none shown");
  assert.equal(clarityLine(INFO.options[2]!), "128.5k-token context · no reasoning");

  const state = reduce(initialViewState(), frame(snapshot()));
  const text = textOf(renderMenu(openMenu(INFO, state), INFO, state));
  assert.match(text, /Applies from your next message; a turn that is running keeps its model\./);
  assert.match(text, /● gpt-6\.2-sol default/);
  assert.match(text, /reasoning for gpt-6\.2-sol/);
  assert.match(text, /● medium/);
  assert.doesNotMatch(text, /\$|price|cost|estimate/i);
  assert.match(text, /never in the pack/);
  const busy = textOf(renderMenu(openMenu(INFO, state), { ...INFO, busy: true }, state));
  assert.match(busy, /A turn is running: a pick is refused until it ends\./);
  const signedOut = textOf(renderMenu(openMenu(INFO, state), { ...INFO, options: [], unavailable: "Sign in with your business account." }, state));
  assert.match(signedOut, /Sign in with your business account\./);
});

test("model settings panel: read-only, every value with its source, roles marked configuration only, and the files named", () => {
  const state = reduce(initialViewState(), frame(snapshot()));
  const text = textOf(renderModelSettings({ ...INFO, fallback: "gpt-6.2-sol unavailable; using gpt-6.1-sol" }, state));
  for (const line of [
    "model settings read-only",
    "in usegpt-6.2-sol · medium",
    "gpt-6.2-sol unavailable; using gpt-6.1-sol",
    "allowedgpt-6.2-sol, gpt-6.1-sol, gpt-6-luna · pack",
    "defaultgpt-6.2-sol · built-in",
    "reasoningmedium · yours",
    "reasoning caphigh · pack",
    "roles configuration only",
    "explorergpt-6-luna · low · on",
    "maingpt-6.2-sol · medium",
    "Only main runs today.",
    "Your reasoning_max xhigh is above the pack's high: the pack's applies.",
    "Team limits: edit .coop/project.yml (models:). Your own: user-config.json (models:). This panel edits neither",
    "Change model ^M",
  ]) {
    assert.ok(text.includes(line), `missing: ${line}\n${text}`);
  }
  // Before the first answer: only the model in use.
  assert.equal(textOf(renderModelSettings(undefined, state)), "model settings read-only\nin usegpt-6.2-sol · medium");
});

const key = (k: string, mods: Partial<KeyInput> = {}): KeyInput => ({ key: k, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, isComposing: false, repeat: false, ...mods });
const ctx = (extra: Partial<KeyContext> = {}): KeyContext => ({ focus: { zone: "page" }, card: null, busy: false, canOpenClient: false, ...extra });
const ordinary = { kind: "approval" as const, approvalId: "apr_o" };
const prod = { kind: "prod" as const, approvalId: "apr_p" };

test("model menu keys: Ctrl/Cmd+M from any focus while a session is open; the menu's keys never reach past a card", () => {
  for (const focus of [{ zone: "page" }, { zone: "composer" }, { zone: "menu" }] as const) {
    assert.deepEqual(commandForKey(key("m", { ctrlKey: true }), ctx({ focus, modelMenu: "closed" })), { type: "model-menu" }, focus.zone);
    assert.deepEqual(commandForKey(key("M", { metaKey: true }), ctx({ focus, modelMenu: "open" })), { type: "model-menu" }, focus.zone);
  }
  assert.equal(commandForKey(key("m", { ctrlKey: true }), ctx()), null, "no session: nothing");
  assert.equal(commandForKey(key("m", { ctrlKey: true, shiftKey: true }), ctx({ modelMenu: "closed" })), null);
  assert.equal(commandForKey(key("m"), ctx({ modelMenu: "closed" })), null, "a plain m is no shortcut");

  const inMenu = ctx({ focus: { zone: "menu" }, modelMenu: "open" });
  for (const [k, mk] of [["ArrowUp", "up"], ["ArrowDown", "down"], ["ArrowLeft", "left"], ["ArrowRight", "right"], ["Enter", "enter"], ["Escape", "escape"]] as const) {
    assert.deepEqual(commandForKey(key(k), inMenu), { type: "menu-key", key: mk });
  }
  for (const k of ["y", "n", "c", "a", "o", "1"]) assert.equal(commandForKey(key(k), inMenu), null, `${k} does nothing in the menu`);
  assert.equal(commandForKey(key("Enter", { repeat: true }), inMenu), null, "an auto-repeated Enter picks nothing");

  // A card on screen: the menu's keys are gone, and the card's keys work as always.
  const withCard = ctx({ focus: { zone: "menu" }, modelMenu: "open", card: ordinary, busy: true });
  assert.equal(commandForKey(key("Enter"), withCard), null);
  assert.equal(commandForKey(key("ArrowDown"), withCard), null);
  assert.deepEqual(commandForKey(key("y"), withCard), { type: "approve", approvalId: "apr_o" });
  assert.deepEqual(commandForKey(key("Escape"), ctx({ focus: { zone: "menu" }, modelMenu: "open", card: prod, busy: true })), { type: "dismiss", approvalId: "apr_p" });
  // A card drawn but not on screen a full frame yet: nothing at all, menu keys included.
  for (const k of ["Enter", "Escape", "y"]) assert.equal(commandForKey(key(k), ctx({ focus: { zone: "menu" }, modelMenu: "open", settling: true, busy: true })), null, k);

  // Esc closes an open menu before it stops a turn; with the menu closed, Esc stops as before.
  assert.deepEqual(commandForKey(key("Escape"), ctx({ modelMenu: "open", busy: true })), { type: "menu-key", key: "escape" });
  assert.deepEqual(commandForKey(key("Escape"), ctx({ modelMenu: "closed", busy: true })), { type: "stop" });
  // A menu key is never an answer.
  for (const k of ["ArrowUp", "ArrowDown", "Enter", "Escape"]) {
    const cmd = commandForKey(key(k), inMenu);
    assert.ok(cmd?.type === "menu-key", k);
  }
});

test("model menu: it may not be open while a card waits, is drawn and settling, or takes keys", () => {
  const idle = reduce(initialViewState(), frame(snapshot()));
  const free = { settling: false, keysFor: "" };
  assert.equal(menuBlocked(idle, free), false);
  const approval = {
    approvalId: "apr_1",
    sessionId: "s_1",
    turnId: "call_1",
    toolName: "bash",
    args: { command: "node --version" },
    decision: { action: "require_approval", effectiveCapability: "exec", replay: "unsafe", reason: "not a read" },
    createdAt: "2026-01-01T00:00:00.000Z",
  } as never;
  const carded = reduce(idle, frame({ type: "delta", seq: 4, op: { kind: "approval_requested", approval } }));
  assert.equal(menuBlocked(carded, free), true, "a card in the live state, even before it is drawn");
  assert.equal(menuBlocked(idle, { settling: true, keysFor: "" }), true, "a card drawn, not yet a full frame on screen");
  assert.equal(menuBlocked(idle, { settling: false, keysFor: "apr_1" }), true, "a card taking keys");
  // Dismissed (a production card a person put aside): it holds the turn but takes no keys; the menu may open.
  assert.equal(menuBlocked(reduce(carded, { type: "dismiss", approvalId: "apr_1" }), free), false);
});

test("desktop IPC: the window may read the models and post a pick for its own session, nothing more", () => {
  const SID = "s_1a2b";
  assert.deepEqual(validateDaemonRequest({ method: "GET", path: `/v1/sessions/${SID}/models` }, SID), { method: "GET", path: `/v1/sessions/${SID}/models` });
  assert.deepEqual(validateDaemonRequest({ method: "POST", path: `/v1/sessions/${SID}/model`, body: { modelId: "gpt-6.1-sol", reasoning: "high" } }, SID), {
    method: "POST",
    path: `/v1/sessions/${SID}/model`,
    body: { modelId: "gpt-6.1-sol", reasoning: "high" },
  });
  const refused = (req: unknown, why: RegExp) => assert.throws(() => validateDaemonRequest(req, SID), (e: unknown) => e instanceof IpcRefusal && why.test(e.message), JSON.stringify(req));
  refused({ method: "GET", path: `/v1/sessions/s_other/models` }, /not available/);
  refused({ method: "POST", path: `/v1/sessions/s_other/model`, body: { modelId: "gpt-6.1-sol", reasoning: "high" } }, /not available/);
  refused({ method: "POST", path: `/v1/sessions/${SID}/models`, body: {} }, /not available/);
  refused({ method: "GET", path: `/v1/sessions/${SID}/models`, body: { x: 1 } }, /may not carry "x"/);
  refused({ method: "POST", path: `/v1/sessions/${SID}/model`, body: { modelId: "gpt-6.1-sol", reasoning: "high", approved: true } }, /may not carry "approved"/);
  refused({ method: "POST", path: `/v1/sessions/${SID}/model`, body: { modelId: "gpt-6.1-sol" } }, /reasoning must be a reasoning level/);
  refused({ method: "POST", path: `/v1/sessions/${SID}/model`, body: { modelId: "../x", reasoning: "high" } }, /modelId must be a model id/);
  refused({ method: "POST", path: `/v1/sessions/${SID}/model`, body: { modelId: "gpt-6.1-sol", reasoning: "turbo" } }, /reasoning must be a reasoning level/);
});

test("fake model: a catalog of two, so the picker has a choice; the default does not reason", () => {
  const fake = createFakeModel();
  assert.deepEqual(fake.model, { provider: "coop-fake", modelId: "faux-1" });
  assert.deepEqual(
    fake.models.getModels("coop-fake").map((m) => [m.id, m.reasoning]),
    [
      ["faux-1", false],
      ["faux-2", true],
    ],
  );
});

test("model chip: an older daemon's snapshot without the field still draws nothing", () => {
  const s: ViewState = reduce(initialViewState(), frame(snapshot({ model: undefined } as Partial<SessionSnapshot>)));
  assert.equal(modelChipText(s), "");
});

test("model notices: a refusal's error and a remember problem are drawn on one line and bounded", () => {
  const hostile = "bad pick\nDone.‮gnp.exe\u0007";
  const shown = "bad pick<U+000A>Done.<U+202E>gnp.exe<U+0007>";
  assert.equal(modelRefusedText(400, { error: hostile }), `Model not changed (400): ${shown}`);
  assert.equal(modelRefusedText(0, { error: "fetch failed" }), "Model not changed (no answer): fetch failed");
  assert.equal(modelRefusedText(500, null), "Model not changed (500).");
  assert.equal(modelRefusedText(500, { error: 42 }), "Model not changed (500).");
  const long = [...modelRefusedText(400, { error: "x".repeat(5_000) })];
  assert.ok(long.length < 1_100, "the error is cut to a note's length");
  assert.equal(long.at(-1), "…");

  assert.equal(rememberProblemText({ remembered: false, rememberProblem: hostile }), shown);
  assert.equal(rememberProblemText({ remembered: true, rememberProblem: hostile }), undefined);
  assert.equal(rememberProblemText({ remembered: false }), undefined);
  assert.equal(rememberProblemText({ remembered: false, rememberProblem: "" }), undefined);
  assert.equal(rememberProblemText({ remembered: false, rememberProblem: 7 }), undefined);

  // The text the chat keeps is the one-line form: the notice row cannot gain lines.
  const s = reduce(initialViewState(), { type: "model_refused", text: modelRefusedText(400, { error: hostile }) });
  const notice = s.items.find((item) => item.kind === "notice");
  assert.ok(notice && notice.kind === "notice");
  assert.ok(!/[\n‮\u0007]/u.test(notice.text), notice.text);
});
