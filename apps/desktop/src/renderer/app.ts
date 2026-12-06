import type { AttachmentView, AuthState, CoopBridge, HostEvent, HostStatus } from "../shared/bridge.ts";
import { connectAuth } from "./auth-sync.ts";
import { Dialogs, Draft, pastedImageOnly, pickFiles, sendDraft, sendPath, SteerBook, steerKeyLabel } from "./composer.ts";
import { draw } from "./dom.ts";
import { HostStatusCopy } from "./host-status.ts";
import { keyAuth, type Command, type FocusZone } from "./keys.ts";
import { PageKeys } from "./page-keys.ts";
import { Outbox } from "./queue.ts";
import { initialViewState, reduce, type ViewAction, type ViewState } from "./state.ts";
import { authWord, elapsedText, modelLabel, renderAuth, renderDraft, renderMain, renderQueue, renderSide, renderSteers, renderTop, renderWorking, requestText, shownRequest } from "./view.ts";

const coop = (window as unknown as { coop: CoopBridge }).coop;
const $ = (id: string) => document.getElementById(id)!;
const stream = $("stream");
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

// The host's status, undefined until its first answer: nothing is drawn from a status it did not send.
const host = new HostStatusCopy();
let auth: AuthState = { state: "signedOut" };
let authRevision = -1;
let state: ViewState = initialViewState();
let connection = "connecting";
let editingId: string | null = null;
let busySince = 0;
let ids = 0;
const newId = () => `d${Date.now().toString(36)}${(ids++).toString(36)}${Math.random().toString(36).slice(2, 8)}`;

const sessionPath = (rest: string) => `/v1/sessions/${state.sessionId ?? ""}${rest}`;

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
let drawnStatus: HostStatus | undefined | null = null;
let drawnAuth: AuthState | null = null;
let queueDirty = true;
let draftDirty = true;
let drawnSteers = "";
// The card the keys may answer: taken from what was drawn, and only once it has been on screen a frame.
const keys = new PageKeys();

function redrawQueue(): void {
  queueDirty = true;
  schedule();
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
  $("model").textContent = status?.state === "open" ? modelLabel(state) : "";
  draw(document, $("side"), status ? renderSide(status, connection) : []);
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
      await host.take(dialogs.around(() => coop.openClient(), schedule));
      return start();
    case "attach":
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
  }
}

function focusZone(): FocusZone {
  const el = document.activeElement;
  if (el === composer) return { zone: "composer" };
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
  const status = host.current;
  const cmd = keys.command(event, focusZone(), state, status?.state !== "open", {
    recent: status?.state === "open" ? 0 : (status?.recent?.length ?? 0),
    auth: keyAuth(auth),
    dialog: dialogs.open,
    canAttach: status?.state === "open" && state.ready,
  });
  if (!cmd) return;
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
  if (frame.type === "snapshot") {
    outbox.sync(frame.snapshot.busy);
    steers.sync(frame.snapshot);
  }
  if (frame.type === "delta" && frame.op.kind === "turn_ended") {
    steers.turnEnded();
    outbox.turnEnded();
  }
});

// Files dropped anywhere on the window: only while a session is open. The page never learns their paths.
document.addEventListener("dragover", (event) => {
  if (!event.dataTransfer?.types.includes("Files")) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = host.current?.state === "open" ? "copy" : "none";
});
document.addEventListener("drop", (event) => {
  if (!event.dataTransfer?.types.includes("Files")) return;
  event.preventDefault();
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
  auth = update.auth;
  authRevision = update.revision;
  schedule();
});

async function start(): Promise<void> {
  state = initialViewState();
  // The host forgets unsent attachments when the window starts over; so does the page.
  draft.chips = [];
  steers.items = [];
  draftDirty = true;
  const status = await host.take(coop.start());
  await authSync.refresh();
  schedule();
  if (status.state === "open") composer.focus();
}

void start();
