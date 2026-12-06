import type { ModelChangeResponse, SessionModelsInfo } from "@coop/daemon";
import type { AuthState, CoopBridge, HostEvent, HostStatus } from "../shared/bridge.ts";
import { connectAuth } from "./auth-sync.ts";
import { draw } from "./dom.ts";
import { HostStatusCopy } from "./host-status.ts";
import { keyAuth, type Command, type FocusZone } from "./keys.ts";
import { AnswerOrder, PickQueue } from "./model-sync.ts";
import { PageKeys } from "./page-keys.ts";
import { menuBlocked, menuKey, modelChipText, modelNoteText, openMenu, pickLevel, reconcileMenu, renderMenu, renderModelSettings, selectModel, type MenuState, type Pick } from "./picker.ts";
import { Outbox } from "./queue.ts";
import { initialViewState, reduce, type ViewAction, type ViewState } from "./state.ts";
import { authWord, elapsedText, renderAuth, renderMain, renderQueue, renderSide, renderTop, renderWorking, requestText, shownRequest } from "./view.ts";

const coop = (window as unknown as { coop: CoopBridge }).coop;
const $ = (id: string) => document.getElementById(id)!;
const stream = $("stream");
const composer = $("composer") as HTMLTextAreaElement;
const sendButton = $("send");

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

const sessionPath = (rest: string) => `/v1/sessions/${state.sessionId ?? ""}${rest}`;

const outbox = new Outbox({
  send: (requestId, text) => coop.request({ method: "POST", path: sessionPath("/turns"), body: { requestId, text } }),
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
let drawnStatus: HostStatus | undefined | null = null;
let drawnAuth: AuthState | null = null;
let queueDirty = true;
// The card the keys may answer: taken from what was drawn, and only once it has been on screen a frame.
const keys = new PageKeys();

function redrawQueue(): void {
  queueDirty = true;
  schedule();
}

/** The top bar's model chip. Also drawn at once when a pick is sent, so "pending" shows before any answer. */
function drawChip(): void {
  const open = host.current?.state === "open";
  const chip = $("model");
  chip.textContent = open ? modelChipText(state) : "";
  chip.hidden = !open || chip.textContent === "";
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
  draw(document, $("client"), top.client);
  $("session").textContent = top.session;
  const open = status?.state === "open";
  drawChip();
  $("model-note").textContent = open ? modelNoteText(modelsInfo) : "";
  draw(document, $("side"), status ? [...renderSide(status, connection), ...(open ? renderModelSettings(modelsInfo, state) : [])] : []);
  draw(document, $("auth"), renderAuth(auth));
  document.body.dataset.auth = auth.state;
  // The host's revision this drawing shows (the smoke waits on it).
  document.body.dataset.authRevision = String(authRevision);
  if (drawnState !== state || drawnStatus !== status || drawnAuth !== auth) {
    drawnState = state;
    drawnStatus = status;
    drawnAuth = auth;
    const atBottom = stream.scrollHeight - stream.scrollTop - stream.clientHeight < 40;
    draw(document, stream, renderMain(status, state, auth));
    if (atBottom) stream.scrollTop = stream.scrollHeight;
    const working = $("working");
    working.hidden = !(status?.state === "open" && state.busy);
    draw(document, working, working.hidden ? [] : renderWorking(state, Date.now() - busySince));
  }
  const generation = keys.drew(drawnState!, drawnStatus?.state === "open");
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
    if (editingId) (document.querySelector("[data-queue-edit] input") as HTMLInputElement | null)?.focus();
  }
  const queueing = state.busy || outbox.isBusy || outbox.items.length > 0;
  sendButton.firstChild!.textContent = queueing ? "Queue " : "Send ";
  composer.disabled = status?.state !== "open";
  (sendButton as HTMLButtonElement).disabled = status?.state !== "open";
  $("status").textContent = `${status?.state === "open" ? `${status.model} · ${connection}` : "no session"} · ${authWord(auth)}`;
  document.body.dataset.ready = status?.state === "open" && state.ready ? "1" : "0";
  document.body.dataset.busy = state.busy ? "1" : "0";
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
    const error = (res.body as { error?: unknown } | null)?.error;
    dispatch({ type: "model_refused", pickId, text: `Model not changed (${res.status || "no answer"})${typeof error === "string" ? `: ${error}` : "."}` });
  } else {
    const reply = res.body as ModelChangeResponse;
    dispatch({ type: "model_accepted", pickId, ...(typeof reply.seq === "number" ? { seq: reply.seq } : {}) });
    if (!reply.remembered && reply.rememberProblem) dispatch({ type: "notice", tone: "info", text: reply.rememberProblem });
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

async function run(cmd: Command): Promise<void> {
  switch (cmd.type) {
    case "approve":
    case "deny":
    case "decline":
      // Keys and clicks alike: only a card that is drawn, and still waiting, is answered; Approve also
      // needs the card, as drawn, to have shown the whole request.
      if (!keys.mayAnswer(cmd, state)) return;
      return post(sessionPath(`/approvals/${encodeURIComponent(cmd.approvalId)}`), { approved: cmd.type === "approve" });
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
      const text = composer.value.trim();
      if (text) {
        composer.value = "";
        outbox.submit(text);
      } else {
        outbox.retry();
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
      const input = document.querySelector("[data-queue-edit] input") as HTMLInputElement | null;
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
      await host.take(coop.openClient());
      return start();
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
  if (el && modelMenu.contains(el)) return { zone: "menu" };
  const editing = el?.closest("[data-queue-edit]");
  if (editing) return { zone: "queue-edit", id: editing.getAttribute("data-queue-edit")! };
  const queued = el?.closest("[data-queued]");
  if (queued) return { zone: "queued", id: queued.getAttribute("data-queued")! };
  return { zone: "page" };
}

document.addEventListener("keydown", (event) => {
  const status = host.current;
  const cmd = keys.command(event, focusZone(), state, status?.state !== "open", {
    recent: status?.state === "open" ? 0 : (status?.recent?.length ?? 0),
    auth: keyAuth(auth),
    ...(status?.state === "open" ? { modelMenu: menu ? ("open" as const) : ("closed" as const) } : {}),
  });
  if (!cmd) return;
  event.preventDefault();
  void run(cmd);
});

document.addEventListener("click", (event) => {
  const btn = (event.target as Element | null)?.closest("button[data-action]");
  if (!btn) return;
  const action = btn.getAttribute("data-action")!;
  const id = btn.getAttribute("data-id") ?? "";
  void run({ type: action, approvalId: id, id, index: Number(id) } as Command);
});

coop.onEvent((event: HostEvent) => {
  if (event.kind === "connection") {
    connection = event.state;
    if (event.state === "reconnecting") dispatch({ type: "disconnected" });
    return schedule();
  }
  const frame = event.frame;
  dispatch({ type: "frame", frame });
  if (frame.type === "snapshot") outbox.sync(frame.snapshot.busy);
  if (frame.type === "delta" && frame.op.kind === "turn_ended") outbox.turnEnded();
  // What the picker offers depends on the session (busy, its model): read it again when that changes.
  if (frame.type === "snapshot" || (frame.type === "delta" && (frame.op.kind === "turn_ended" || frame.op.kind === "model_changed"))) void refreshModels();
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
  const status = await host.take(coop.start());
  await authSync.refresh();
  schedule();
  if (status.state === "open") composer.focus();
}

void start();
