import type { ModelChangeResponse, SessionModelsInfo } from "@coop/daemon";
import type { AttachmentView, AuthState, CoopBridge, HostEvent, HostStatus } from "../shared/bridge.ts";
import { ArtifactsView } from "./artifacts.ts";
import { REVIEW_COMMENT_MAX, reviewDecisionBody } from "./change-set-card.ts";
import { connectAuth } from "./auth-sync.ts";
import { Dialogs, Draft, pastedImageOnly, pickFiles, sendDraft, sendPath, SteerBook, steerKeyLabel } from "./composer.ts";
import { draw } from "./dom.ts";
import { HostStatusCopy } from "./host-status.ts";
import { keyAuth, type Command, type FocusZone } from "./keys.ts";
import { AnswerOrder, PickQueue } from "./model-sync.ts";
import { PageKeys } from "./page-keys.ts";
import { menuBlocked, menuKey, modelChipText, modelNoteText, modelRefusedText, openMenu, pickLevel, reconcileMenu, rememberProblemText, renderMenu, renderModelSettings, selectModel, type MenuState, type Pick } from "./picker.ts";
import { Outbox } from "./queue.ts";
import { initialViewState, pendingCard, reduce, type ViewAction, type ViewState } from "./state.ts";
import { ThemeMenu } from "./theme-menu.ts";
import { authWord, elapsedText, renderAuth, renderDraft, renderMain, renderQueue, renderSide, renderSteers, renderTop, renderWorking, requestText, shownRequest } from "./view.ts";

const coop = (window as unknown as { coop: CoopBridge }).coop;
const $ = (id: string) => document.getElementById(id)!;
const modelNote = $("model-note");
const modelChip = $("model");
const stream = $("stream");
const composerSection = $("composer-section");
const chatTab = $("chat-tab") as HTMLButtonElement;
const artifactsTab = $("artifacts-tab") as HTMLButtonElement;
const composer = $("composer") as HTMLTextAreaElement;
const sendButton = $("send");
const steerButton = $("steer") as HTMLButtonElement;
const attachButton = $("attach") as HTMLButtonElement;
steerButton.querySelector("kbd")!.textContent = steerKeyLabel(navigator.platform);
// The message being written: its attachments (ids; the host holds the bytes), and the steers sent.
const draft = new Draft();
const steers = new SteerBook();
// A picker (file or folder) is on top of the window: no key acts on the page behind it. Only while
// the dialog is open, not while the files picked in it are read afterwards.
const dialogs = new Dialogs();
const themes = new ThemeMenu(document, coop, () => {
  if (dialogs.open) return false;
  closeMenu(false);
  return true;
}, () => dispatch({ type: "notice", tone: "error", text: "Could not save the window theme." }));

// The host's status, undefined until its first answer: nothing is drawn from a status it did not send.
const host = new HostStatusCopy();
let auth: AuthState = { state: "signedOut" };
let authRevision = -1;
let state: ViewState = initialViewState();
let connection = "connecting";
let editingId: string | null = null;
let busySince = 0;
// The model picker: what the daemon offers (read on demand), and the menu when it is open.
let modelsInfo: SessionModelsInfo | undefined;
let menu: MenuState | null = null;
let menuFocusPending = false;
let focusBeforeMenu: HTMLElement | null = null;
const modelMenu = $("model-menu");
let ids = 0;
const newId = () => `d${Date.now().toString(36)}${(ids++).toString(36)}${Math.random().toString(36).slice(2, 8)}`;

const sessionPath = (rest: string, sessionId = state.sessionId) => `/v1/sessions/${sessionId ?? ""}${rest}`;
const artifacts = new ArtifactsView(coop, sessionPath, schedule);

const outbox = new Outbox({
  send: (requestId, text, attachments) =>
    coop.request({ method: "POST", path: sessionPath("/turns"), body: { requestId, text, ...(attachments.length > 0 ? { attachments } : {}) } }),
  release: (ids) => void coop.releaseAttachments(ids),
  newId,
  onChange: () => redrawQueue(),
  onStarted: () => dispatch({ type: "turn_started" }),
});

function dispatch(action: ViewAction): void {
  const wasBusy = state.busy;
  state = reduce(state, action);
  if (state.busy && !wasBusy) busySince = Date.now();
  schedule();
}

// What was last drawn: the stream is redrawn only when the state changed, and the queue only when it
// changed, so a redraw never takes a person's text selection or a half-edited queued message.
let drawnState: ViewState | null = null;
let drewArtifacts = false;
let chatScrollTop = 0;
let chatAtBottom = true;
let drawnStatus: HostStatus | undefined | null = null;
let drawnAuth: AuthState | null = null;
let queueDirty = true;
let draftDirty = true;
let drawnSteers = "";
let drawnClientKey = "";
let drawnAuthKey = "";
// The card the keys may answer: taken from what was drawn, and only once it has been on screen a frame.
const keys = new PageKeys();

function redrawQueue(): void {
  queueDirty = true;
  schedule();
}

/** Fit the full row first, then hide inactive views if its shrinkable labels cannot make room. */
function fitTopBar(): void {
  const topBar = document.querySelector<HTMLElement>(".top");
  const themeChip = document.getElementById("theme");
  if (!topBar || !themeChip) return;
  if (topBarSmoke) topBarSmoke.fitCount++;
  delete topBar.dataset.compact;
  delete topBar.dataset.tight;
  delete topBar.dataset.spent;
  for (const item of [modelNote, $("client")]) delete item.dataset.spent;
  const available = topBar.clientWidth;
  const rightEdge = available - parseFloat(getComputedStyle(topBar).paddingRight);
  const fits = () => topBar.scrollWidth <= available && themeChip.getBoundingClientRect().right <= rightEdge + 1 / 64;
  const width = (element: Element | null) => element?.getBoundingClientRect().width ?? 0;
  const account = $("auth").querySelector("[data-signed-in], .am, [data-auth-unavailable], [data-auth-prompt]");
  const measure = () => {
    topBar.style.width = "max-content";
    try {
      return {
        "--deficit": width(topBar) - available,
        "--client-width": width($("client")),
        "--model-width": width(modelChip),
        "--note-width": width(modelNote),
        "--account-width": width(account),
      };
    } finally {
      topBar.style.removeProperty("width");
    }
  };
  const tighten = () => {
    for (const [name, value] of Object.entries(measure())) topBar.style.setProperty(name, `${value}px`);
    topBar.dataset.tight = "";
  };
  if (!fits()) {
    tighten();
    if (!fits()) {
      delete topBar.dataset.tight;
      topBar.dataset.compact = "";
      if (!fits()) tighten();
    }
  }
  // At the narrowest widths the model note and the client chips can shrink to nothing and still keep
  // their flex gaps, which push the theme chip into the right padding. Take those empty items out.
  if (!fits() && topBar.dataset.tight !== undefined) {
    const spent = [modelNote, $("client")].filter((item) => width(item) < 1);
    if (spent.length > 0) {
      topBar.dataset.spent = "";
      for (const item of spent) item.dataset.spent = "";
    }
  }
  if (topBar.dataset.tight === undefined && topBar.hasAttribute("style")) {
    for (const name of Array.from(topBar.style)) {
      if (name.startsWith("--")) topBar.style.removeProperty(name);
    }
  }
}

const smokeWindow = window as Window & {
  coopSmoke?: true;
  topBarSmoke?: { fitCount: number; render: () => void };
};
const topBarSmoke = smokeWindow.coopSmoke ? (smokeWindow.topBarSmoke = { fitCount: 0, render }) : undefined;

const topBarText = new MutationObserver(fitTopBar);
for (const item of [$("client"), $("session"), $("auth"), $("theme"), modelChip, modelNote]) {
  topBarText.observe(item, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["hidden"] });
}
topBarText.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
new ResizeObserver(fitTopBar).observe(document.documentElement);
void document.fonts.ready.then(fitTopBar);
document.fonts.addEventListener("loadingdone", fitTopBar);

/** The top bar's model chip. Also drawn at once when a pick is sent, so "pending" shows before any answer. */
function drawChip(): void {
  const open = host.current?.state === "open";
  const chip = modelChip;
  const label = open ? modelChipText(state) : "";
  if (chip.textContent !== label) chip.textContent = label;
  const hint = "model, reasoning for your next message (Ctrl+M)";
  chip.title = label ? `${label} - ${hint}` : hint;
  const hidden = !open || label === "";
  if (chip.hidden !== hidden) chip.hidden = hidden;
  chip.dataset.pending = state.pendingModel ? "1" : "0";
}

let pending = false;
function schedule(): void {
  if (pending) return;
  pending = true;
  requestAnimationFrame(() => {
    pending = false;
    render();
  });
}

function render(): void {
  const status = host.current;
  const top = status ? renderTop(status) : { client: [], session: "" };
  const clientKey = JSON.stringify(top.client);
  if (drawnClientKey !== clientKey) {
    drawnClientKey = clientKey;
    draw(document, $("client"), top.client);
  }
  if ($("session").textContent !== top.session) $("session").textContent = top.session;
  const open = status?.state === "open";
  drawChip();
  const note = open ? modelNoteText(modelsInfo) : "";
  if (modelNote.textContent !== note) modelNote.textContent = note;
  modelNote.title = note;
  draw(document, $("side"), status ? [...renderSide(status, connection), ...(open ? renderModelSettings(modelsInfo, state) : [])] : []);
  const authNodes = renderAuth(auth);
  const authKey = JSON.stringify(authNodes);
  if (drawnAuthKey !== authKey) {
    drawnAuthKey = authKey;
    draw(document, $("auth"), authNodes);
  }
  document.body.dataset.auth = auth.state;
  // The host's revision this drawing shows (the smoke waits on it).
  document.body.dataset.authRevision = String(authRevision);
  artifacts.setSession(open ? status.sessionId : undefined);
  const showingArtifacts = artifacts.active;
  const inChat = !showingArtifacts;
  artifactsTab.disabled = !open;
  for (const [tab, selected] of [[chatTab, inChat], [artifactsTab, showingArtifacts]] as const) {
    tab.classList.toggle("on", selected);
    if (selected) tab.setAttribute("aria-current", "page");
    else tab.removeAttribute("aria-current");
  }
  if (showingArtifacts && !drewArtifacts) {
    chatScrollTop = stream.scrollTop;
    chatAtBottom = stream.scrollHeight - chatScrollTop - stream.clientHeight < 40;
  }
  const artifactScrollTop = drewArtifacts ? stream.scrollTop : 0;
  keepFocus("data-artifact-focus", () => artifacts.draw(document, stream, composerSection));
  if (showingArtifacts) {
    if (stream.scrollTop !== artifactScrollTop) stream.scrollTop = artifactScrollTop;
  } else if (drewArtifacts || drawnState !== state || drawnStatus !== status || drawnAuth !== auth) {
    drawnState = state;
    drawnStatus = status;
    drawnAuth = auth;
    const atBottom = drewArtifacts ? chatAtBottom : stream.scrollHeight - stream.scrollTop - stream.clientHeight < 40;
    const focused = document.activeElement;
    const field = focused instanceof HTMLInputElement ? focused.dataset.reviewComment : undefined;
    const reviewButton = focused instanceof HTMLButtonElement ? focused.dataset : undefined;
    draw(document, stream, renderMain(status, state, auth));
    if (field && focused instanceof HTMLInputElement) {
      const input = stream.querySelector<HTMLInputElement>(`[data-review-comment="${CSS.escape(field)}"]`);
      input?.focus({ preventScroll: true });
      input?.setSelectionRange(focused.selectionStart, focused.selectionEnd, focused.selectionDirection ?? undefined);
    }
    if (reviewButton?.hopId && reviewButton.id && reviewButton.action) {
      stream.querySelector<HTMLButtonElement>(
        `[data-id="${CSS.escape(reviewButton.id)}"][data-action="${CSS.escape(reviewButton.action)}"][data-hop-id="${CSS.escape(reviewButton.hopId)}"]`,
      )?.focus({ preventScroll: true });
    }
    if (atBottom) stream.scrollTop = stream.scrollHeight;
    else if (drewArtifacts) stream.scrollTop = chatScrollTop;
    const working = $("working");
    working.hidden = !(status?.state === "open" && state.busy);
    draw(document, working, working.hidden ? [] : renderWorking(state, Date.now() - busySince));
  }
  drewArtifacts = showingArtifacts;
  const generation = keys.drew(state, inChat && open);
  // The menu never sits over a card: one drawn (or waiting to be) closes it, and nothing is picked.
  if (menu && (menuBlocked(state, { settling: keys.settling, keysFor: keys.keysFor() }) || !open)) {
    closeMenu(false);
    if (open) state = reduce(state, { type: "notice", tone: "info", text: "The model menu closed: a card is waiting for you. Nothing was picked." });
    schedule();
  }
  draw(document, modelMenu, menu ? renderMenu(menu, modelsInfo, state) : []);
  modelMenu.hidden = menu === null;
  document.body.dataset.menu = menu ? "open" : "closed";
  if (menu && menuFocusPending) {
    menuFocusPending = false;
    modelMenu.focus();
  }
  document.body.dataset.keysFor = keys.keysFor();
  if (keys.settling) {
    // The next frame's callback runs after this frame was painted.
    requestAnimationFrame(() => {
      keys.painted(generation);
      document.body.dataset.keysFor = keys.keysFor();
    });
  }
  if (queueDirty) {
    queueDirty = false;
    draw(document, $("queue"), renderQueue(outbox.items, editingId));
    if (editingId) (document.querySelector("[data-queue-edit] .qe") as HTMLTextAreaElement | null)?.focus();
  }
  if (draftDirty) {
    draftDirty = false;
    keepFocus("data-chip", () => draw(document, $("chips"), renderDraft(draft.chips)));
  }
  // Steer rows are redrawn only when they change, so a focused row keeps its focus.
  const rows = status?.state === "open" ? steers.rows(state) : [];
  const rowsKey = JSON.stringify(rows);
  if (rowsKey !== drawnSteers) {
    drawnSteers = rowsKey;
    keepFocus("data-steer", () => draw(document, $("steers"), renderSteers(rows)));
  }
  const queueing = state.busy || outbox.isBusy || outbox.items.length > 0;
  sendButton.firstChild!.textContent = queueing ? "Queue " : "Send ";
  // Steer is offered only while a turn runs, beside Queue (which stays what Enter does).
  const steerable = sendPath("steer", pathState()) === "steer";
  steerButton.hidden = !(status?.state === "open" && state.ready && state.busy);
  steerButton.disabled = !steerable;
  sendButton.classList.toggle("p", steerButton.hidden);
  attachButton.disabled = status?.state !== "open" || dialogs.open;
  document.body.dataset.dialog = dialogs.open ? "1" : "0";
  composer.disabled = status?.state !== "open";
  // Nothing on the page acts while a picker is on top of it: Send included (the keys: keys.ts).
  (sendButton as HTMLButtonElement).disabled = status?.state !== "open" || dialogs.open;
  $("status").textContent = `${status?.state === "open" ? `${status.model} · ${connection}` : "no session"} · ${authWord(auth)}`;
  document.body.dataset.ready = status?.state === "open" && state.ready ? "1" : "0";
  document.body.dataset.busy = state.busy ? "1" : "0";
}
/** Redraws a region, then gives the focus back to the element that had it (same `attr` value), if it is still there. */
function keepFocus(attr: string, redraw: () => void): void {
  const had = document.activeElement?.closest(`[${attr}]`)?.getAttribute(attr);
  redraw();
  if (had) (document.querySelector(`[${attr}="${CSS.escape(had)}"]`) as HTMLElement | null)?.focus();
}

function pathState() {
  return { open: host.current?.state === "open", ready: state.ready, busy: state.busy, queueing: outbox.isBusy || outbox.items.length > 0, dialog: dialogs.open };
}

/** Takes in files the host chose and read (the picker, a drop, a pasted screenshot) as chips. */
async function attach(call: () => Promise<AttachmentView[]>): Promise<void> {
  if (host.current?.state !== "open" || dialogs.open) return;
  schedule();
  try {
    draft.add(await call());
  } catch (error) {
    dispatch({ type: "notice", tone: "error", text: `Nothing was attached: ${error instanceof Error ? error.message : String(error)}` });
  } finally {
    draftDirty = true;
    schedule();
  }
}

/** Alt+Enter or the Steer button: the composer's text and attachments into the running turn. Only while one runs. */
async function steer(): Promise<void> {
  if (sendPath("steer", pathState()) !== "steer") return;
  const text = composer.value.trim();
  if (!text) return;
  composer.value = "";
  const attachments = draft.take();
  draftDirty = true;
  const requestId = newId();
  steers.start(requestId, text, attachments);
  schedule();
  const ids = attachments.map((a) => a.id);
  const res = await coop
    .request({ method: "POST", path: sessionPath("/turns"), body: { requestId, text, mode: "steer", ...(ids.length > 0 ? { attachments: ids } : {}) } })
    .catch((e: unknown) => ({ status: 0, body: { error: String(e) } }));
  // Refused (no turn to take it, or the turn ended first): kept, with "Send as a new message" and
  // "Queue it". Nothing is sent again by itself.
  steers.reply(requestId, res, state.busy);
  schedule();
}

setInterval(() => {
  const elapsed = document.querySelector("[data-elapsed]");
  if (elapsed && state.busy) elapsed.textContent = elapsedText(Date.now() - busySince);
}, 1000);

/**
 * Reads what the picker offers (the live catalog for the account, the settings and their sources).
 * Answers can cross (one sent before sign-in may come after one sent after it): an answer older than one
 * already applied is dropped (`AnswerOrder`).
 */
const modelsOrder = new AnswerOrder();
async function refreshModels(): Promise<void> {
  const status = host.current;
  if (status?.state !== "open") return;
  const ticket = modelsOrder.begin();
  const res = await coop.request({ method: "GET", path: `/v1/sessions/${status.sessionId}/models` }).catch(() => undefined);
  if (res?.status !== 200 || host.current !== status || !modelsOrder.accept(ticket)) return;
  modelsInfo = res.body as SessionModelsInfo;
  if (menu) menu = reconcileMenu(menu, modelsInfo, state);
  schedule();
}

function closeMenu(restoreFocus = true): void {
  if (!menu) return;
  menu = null;
  menuFocusPending = false;
  const back = focusBeforeMenu;
  focusBeforeMenu = null;
  if (restoreFocus && back?.isConnected) back.focus();
  else if (modelMenu.contains(document.activeElement)) stream.focus();
  schedule();
}

/** Opens the menu, unless a card waits (or is about to be shown): it never sits over one. */
function toggleMenu(): void {
  if (menu) return closeMenu();
  if (host.current?.state !== "open") return;
  if (menuBlocked(state, { settling: keys.settling, keysFor: keys.keysFor() })) {
    dispatch({ type: "notice", tone: "info", text: "A card is waiting for you: answer it first. The model menu does not open over it." });
    return;
  }
  focusBeforeMenu = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  menu = openMenu(modelsInfo, state);
  menuFocusPending = true;
  schedule();
  void refreshModels();
}

/** Picks go to the daemon one at a time, in order; each answer settles only its own pick (state.ts). */
const picks = new PickQueue(async (pick, pickId) => {
  const status = host.current;
  if (status?.state !== "open") return dispatch({ type: "model_refused", pickId, text: "Model not changed: the session closed first." });
  const res = await coop
    .request({ method: "POST", path: `/v1/sessions/${status.sessionId}/model`, body: { modelId: pick.modelId, reasoning: pick.reasoning } })
    .catch((e: unknown) => ({ status: 0, body: { error: String(e) } }));
  if (host.current !== status) return;
  if (res.status !== 200) {
    dispatch({ type: "model_refused", pickId, text: modelRefusedText(res.status, res.body) });
  } else {
    const reply = res.body as ModelChangeResponse;
    dispatch({ type: "model_accepted", pickId, ...(typeof reply.seq === "number" ? { seq: reply.seq } : {}) });
    const problem = rememberProblemText(reply);
    if (problem !== undefined) dispatch({ type: "notice", tone: "info", text: problem });
  }
  void refreshModels();
});

/** Sends a pick for the next turn; the bar shows it pending until the stream confirms (or supersedes) it. */
async function choose(pick: Pick): Promise<void> {
  if (host.current?.state !== "open") return;
  const { pickId, done } = picks.submit(pick);
  dispatch({ type: "model_pending", modelId: pick.modelId, reasoning: pick.reasoning, pickId });
  drawChip(); // now, not at the next frame: the daemon's confirmation may come first
  await done;
}

async function post(path: string, body: Record<string, unknown>): Promise<void> {
  const res = await coop.request({ method: "POST", path, body }).catch((e: unknown) => ({ status: 0, body: { error: String(e) } }));
  if (res.status !== 200) {
    const error = (res.body as { error?: unknown } | null)?.error;
    dispatch({ type: "notice", tone: "error", text: `The daemon refused that (${res.status || "no answer"})${typeof error === "string" ? `: ${error}` : "."}` });
  }
}

function approvalById(id: string) {
  for (const item of state.items) if (item.kind === "approval" && item.approval.approvalId === id) return item.approval;
  return undefined;
}

const sendingReviews = new Set<string>();

async function run(cmd: Command): Promise<void> {
  switch (cmd.type) {
    case "approve":
    case "deny":
    case "decline":
      // Keys and clicks alike: only a card that is drawn, and still waiting, is answered; Approve also
      // needs the card, as drawn, to have shown the whole request.
      if (!keys.mayAnswer(cmd, state)) return;
      return post(sessionPath(`/approvals/${encodeURIComponent(cmd.approvalId)}`), { approved: cmd.type === "approve" });
    case "review-all":
    case "review-approve":
    case "review-reject": {
      if (!keys.mayAnswer(cmd, state) || sendingReviews.has(cmd.approvalId)) return;
      const card = pendingCard(state, cmd.approvalId);
      const set = card?.approval.changeSet;
      if (!set) return;
      const body = reviewDecisionBody(set, cmd.type, card.review?.rejected ?? [], card.review?.comment ?? "");
      if (!body) return;
      sendingReviews.add(cmd.approvalId);
      try {
        await post(sessionPath(`/approvals/${encodeURIComponent(cmd.approvalId)}`), { ...body });
      } finally {
        sendingReviews.delete(cmd.approvalId);
      }
      return;
    }
    case "copy": {
      const a = approvalById(cmd.approvalId);
      const status = host.current;
      if (a) await coop.copy(`coop-next production request\nclient: ${status?.state === "open" ? status.clientId : ""}\ntool: ${a.toolName}\nrequested: ${shownRequest(requestText(a)).text}`);
      return dispatch({ type: "notice", tone: "info", text: "Request copied. It still needs a person's go-ahead, given outside this session." });
    }
    case "dismiss":
      return dispatch({ type: "dismiss", approvalId: cmd.approvalId });
    case "expand":
      return dispatch({ type: "expand", approvalId: cmd.approvalId });
    case "stop":
      return post(sessionPath("/abort"), {});
    case "send": {
      // Nothing while no session is open or a picker is on top (composer.ts).
      if (sendDraft(pathState(), composer.value.trim(), draft, outbox) === "submitted") {
        composer.value = "";
        draftDirty = true;
      }
      return;
    }
    case "leave-composer":
      composer.blur();
      stream.focus();
      return;
    case "edit-queued":
      editingId = cmd.id;
      return redrawQueue();
    case "save-queued": {
      const input = document.querySelector("[data-queue-edit] .qe") as HTMLTextAreaElement | null;
      if (input) outbox.edit(cmd.id, input.value);
      editingId = null;
      return redrawQueue();
    }
    case "cancel-edit":
      editingId = null;
      return redrawQueue();
    case "remove-queued":
      return outbox.remove(cmd.id);
    case "open-client":
      await host.take(dialogs.around(() => coop.openClient(), schedule));
      return start();
    case "attach":
      closeMenu(false);
      // The window is under the picker until it closes, not while the picked files are read after.
      return attach(() => pickFiles(coop, dialogs, schedule, () => draft.ids()));
    case "steer":
      return steer();
    case "remove-chip": {
      const chip = draft.remove(cmd.id);
      if (chip && !chip.refused) void coop.releaseAttachments([chip.id]);
      draftDirty = true;
      schedule();
      // After the redraw (frame callbacks run in order), back to the message being written.
      requestAnimationFrame(() => composer.focus());
      return;
    }
    case "steer-send":
    case "steer-queue": {
      // The person's choice for a refused steer: a new message (first in line), or the end of the queue.
      // It keeps its requestId: a refused steer did not use it up.
      const refused = steers.take(cmd.id);
      dispatch({ type: "forget_steer", requestId: cmd.id });
      if (refused) outbox.submit(refused.text, refused.attachments, { requestId: refused.requestId, front: cmd.type === "steer-send" });
      return;
    }
    case "steer-dismiss": {
      const gone = steers.take(cmd.id);
      if (gone?.status === "refused" && gone.attachments.length > 0) void coop.releaseAttachments(gone.attachments.map((a) => a.id));
      dispatch({ type: "forget_steer", requestId: cmd.id });
      return;
    }
    case "open-recent":
      await host.take(coop.openRecent(cmd.index));
      return start();
    case "sign-in":
      return authSync.act(() => coop.signIn());
    case "cancel-sign-in":
      return authSync.act(() => coop.cancelSignIn());
    case "sign-out":
      return authSync.act(() => coop.signOut());
    case "model-menu":
      return toggleMenu();
    case "menu-key": {
      if (!menu) return;
      const result = menuKey(menu, modelsInfo, cmd.key, state);
      if (result.menu === null) closeMenu();
      else menu = result.menu;
      schedule();
      if (result.pick) await choose(result.pick);
      return;
    }
    case "pick-model":
      if (menu) menu = selectModel(menu, modelsInfo, cmd.id, state);
      modelMenu.focus();
      return schedule();
    case "pick-level": {
      const pick = menu ? pickLevel(menu, modelsInfo, cmd.id) : undefined;
      if (!pick) return;
      closeMenu();
      return choose(pick);
    }
  }
}

function focusZone(): FocusZone {
  const el = document.activeElement;
  if (el === composer) return { zone: "composer" };
  if (el?.matches("[data-review-comment]")) return { zone: "review-comment" };
  if (el && modelMenu.contains(el)) return { zone: "menu" };
  const editing = el?.closest("[data-queue-edit]");
  if (editing) return { zone: "queue-edit", id: editing.getAttribute("data-queue-edit")! };
  const queued = el?.closest("[data-queued]");
  if (queued) return { zone: "queued", id: queued.getAttribute("data-queued")! };
  const chip = el?.closest("[data-chip]");
  if (chip) return { zone: "chip", id: chip.getAttribute("data-chip")! };
  // The steer row itself (its buttons are ordinary buttons: Enter presses the one that has focus).
  if (el?.matches("[data-steer]")) return { zone: "steer", id: el.getAttribute("data-steer")!, canResend: el.getAttribute("data-can-resend") === "1" };
  return { zone: "page" };
}

document.addEventListener("keydown", (event) => {
  if (themes.key(event)) return;
  const status = host.current;
  const cmd = keys.command(event, focusZone(), state, status?.state !== "open", {
    recent: status?.state === "open" ? 0 : (status?.recent?.length ?? 0),
    auth: keyAuth(auth),
    ...(status?.state === "open" ? { modelMenu: menu ? ("open" as const) : ("closed" as const) } : {}),
    dialog: dialogs.open,
    canAttach: status?.state === "open" && state.ready && !artifacts.active,
  });
  if (!cmd || (artifacts.active && cmd.type === "stop")) return;
  event.preventDefault();
  void run(cmd);
});

document.addEventListener("click", (event) => {
  // A picker is on top: no button on the page acts (a chip's ✕, a card's Approve, Send, ...).
  if (dialogs.open) return;
  const btn = (event.target as Element | null)?.closest("button[data-action]");
  if (!btn) return;
  const action = btn.getAttribute("data-action")!;
  const id = btn.getAttribute("data-id") ?? "";
  if (action === "show-chat" || action === "show-artifacts") {
    closeMenu(false);
    artifacts.select(action === "show-chat" ? "chat" : "artifacts");
    if (artifacts.active) keys.drew(state, false);
    return;
  }
  if (action.startsWith("artifacts-")) return void artifacts.act(action, id);
  if (action === "review-toggle" || action === "review-expand") {
    return dispatch({ type: action, approvalId: id, hopId: btn.getAttribute("data-hop-id") ?? "" });
  }
  void run({ type: action, approvalId: id, id, index: Number(id) } as Command);
});

stream.addEventListener("input", (event) => {
  const input = event.target;
  if (!(input instanceof HTMLInputElement) || !input.dataset.reviewComment) return;
  // Keep the native input in place while typing, including during an IME composition.
  state = reduce(state, { type: "review-comment", approvalId: input.dataset.reviewComment, comment: input.value.slice(0, REVIEW_COMMENT_MAX) });
});

await themes.load();

coop.onEvent((event: HostEvent) => {
  if (event.kind === "connection") {
    connection = event.state;
    if (event.state === "reconnecting") dispatch({ type: "disconnected" });
    return schedule();
  }
  const frame = event.frame;
  dispatch({ type: "frame", frame });
  if (frame.type === "snapshot") {
    outbox.sync(frame.snapshot.busy);
    steers.sync(frame.snapshot);
  }
  if (frame.type === "delta" && frame.op.kind === "turn_ended") {
    steers.turnEnded();
    outbox.turnEnded();
  }
  // What the picker offers depends on the session (busy, its model): read it again when that changes.
  if (frame.type === "snapshot" || (frame.type === "delta" && (frame.op.kind === "turn_ended" || frame.op.kind === "model_changed"))) void refreshModels();
});

// Files dropped anywhere on the window: only while a session is open. The page never learns their paths.
document.addEventListener("dragover", (event) => {
  if (!event.dataTransfer?.types.includes("Files")) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = host.current?.state === "open" && !artifacts.active ? "copy" : "none";
});
document.addEventListener("drop", (event) => {
  if (!event.dataTransfer?.types.includes("Files")) return;
  event.preventDefault();
  if (artifacts.active) return;
  const files = Array.from(event.dataTransfer.files);
  void attach(() => coop.attachDropped(files, draft.ids()));
});
// A pasted screenshot (an image with no text) is attached; pasted text stays text.
composer.addEventListener("paste", (event) => {
  if (!pastedImageOnly(event)) return;
  event.preventDefault();
  void attach(() => coop.attachClipboard(draft.ids()));
});

// Pushes and replies may cross: the newest revision wins (auth-sync.ts).
const authSync = connectAuth(coop, (update) => {
  const signedIn = update.auth.state === "signedIn" && auth.state !== "signedIn";
  auth = update.auth;
  authRevision = update.revision;
  if (signedIn || update.auth.state === "signedOut") void refreshModels(); // the account's catalog changes with the sign-in
  schedule();
});

async function start(): Promise<void> {
  state = initialViewState();
  modelsInfo = undefined;
  closeMenu(false);
  // The host forgets unsent attachments when the window starts over; so does the page.
  draft.chips = [];
  steers.items = [];
  draftDirty = true;
  const status = await host.take(coop.start());
  await authSync.refresh();
  schedule();
  if (status.state === "open" && !artifacts.active) composer.focus();
}

void start();
