import type { AuthState, CoopBridge, HostEvent, HostStatus } from "../shared/bridge.ts";
import { connectAuth } from "./auth-sync.ts";
import { draw } from "./dom.ts";
import { HostStatusCopy } from "./host-status.ts";
import { keyAuth, type Command, type FocusZone } from "./keys.ts";
import { PageKeys } from "./page-keys.ts";
import { Outbox } from "./queue.ts";
import { initialViewState, reduce, type ViewAction, type ViewState } from "./state.ts";
import { authWord, elapsedText, modelLabel, renderAuth, renderMain, renderQueue, renderSide, renderTop, renderWorking, requestText, shownRequest } from "./view.ts";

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
  }
}

function focusZone(): FocusZone {
  const el = document.activeElement;
  if (el === composer) return { zone: "composer" };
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
});

// Pushes and replies may cross: the newest revision wins (auth-sync.ts).
const authSync = connectAuth(coop, (update) => {
  auth = update.auth;
  authRevision = update.revision;
  schedule();
});

async function start(): Promise<void> {
  state = initialViewState();
  const status = await host.take(coop.start());
  await authSync.refresh();
  schedule();
  if (status.state === "open") composer.focus();
}

void start();
