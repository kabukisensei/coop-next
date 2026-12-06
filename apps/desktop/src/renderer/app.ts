import type { CoopBridge, HostEvent, HostStatus } from "../shared/bridge.ts";
import { draw } from "./dom.ts";
import { commandForKey, ShownCard, type Command, type FocusZone } from "./keys.ts";
import { Outbox } from "./queue.ts";
import { activeCard, answerable, initialViewState, reduce, shownWhole, type ViewAction, type ViewState } from "./state.ts";
import { elapsedText, renderGate, renderQueue, renderSide, renderStream, renderTop, renderWorking, requestText, shownRequest } from "./view.ts";

const coop = (window as unknown as { coop: CoopBridge }).coop;
const $ = (id: string) => document.getElementById(id)!;
const stream = $("stream");
const composer = $("composer") as HTMLTextAreaElement;
const sendButton = $("send");

let status: HostStatus = { state: "none" };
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
let drawnStatus: HostStatus | null = null;
let queueDirty = true;
// The card the keys may answer: taken from what was drawn, and only once it has been on screen a frame.
const shown = new ShownCard();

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
  const top = renderTop(status);
  draw(document, $("client"), top.client);
  $("session").textContent = top.session;
  draw(document, $("side"), renderSide(status, connection));
  if (drawnState !== state || drawnStatus !== status) {
    drawnState = state;
    drawnStatus = status;
    const atBottom = stream.scrollHeight - stream.scrollTop - stream.clientHeight < 40;
    draw(document, stream, status.state === "open" ? renderStream(state) : renderGate(status));
    if (atBottom) stream.scrollTop = stream.scrollHeight;
    const working = $("working");
    working.hidden = !(status.state === "open" && state.busy);
    draw(document, working, working.hidden ? [] : renderWorking(state, Date.now() - busySince));
  }
  const generation = shown.drawn(drawnStatus?.state === "open" && drawnState ? activeCard(drawnState) : null);
  document.body.dataset.keysFor = shown.current()?.approvalId ?? "";
  if (shown.settling) {
    // The next frame's callback runs after this frame was painted.
    requestAnimationFrame(() => {
      shown.painted(generation);
      document.body.dataset.keysFor = shown.current()?.approvalId ?? "";
    });
  }
  if (queueDirty) {
    queueDirty = false;
    draw(document, $("queue"), renderQueue(outbox.items, editingId));
    if (editingId) (document.querySelector("[data-queue-edit] input") as HTMLInputElement | null)?.focus();
  }
  const queueing = state.busy || outbox.isBusy || outbox.items.length > 0;
  sendButton.firstChild!.textContent = queueing ? "Queue " : "Send ";
  composer.disabled = status.state !== "open";
  (sendButton as HTMLButtonElement).disabled = status.state !== "open";
  $("status").textContent = status.state === "open" ? `${status.model} · ${connection}` : "no session";
  document.body.dataset.ready = status.state === "open" && state.ready ? "1" : "0";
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
      // Keys and clicks alike: only a card that is drawn, and still waiting, is answered.
      if (!answerable(drawnState, state, cmd.approvalId)) return;
      // Approve also needs the card, as drawn, to have shown the whole request.
      if (cmd.type === "approve" && !shownWhole(drawnState, cmd.approvalId)) return;
      return post(sessionPath(`/approvals/${encodeURIComponent(cmd.approvalId)}`), { approved: cmd.type === "approve" });
    case "copy": {
      const a = approvalById(cmd.approvalId);
      if (a) await coop.copy(`coop-next production request\nclient: ${status.state === "open" ? status.clientId : ""}\ntool: ${a.toolName}\nrequested: ${shownRequest(requestText(a)).text}`);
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
      status = await coop.openClient();
      return start();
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
  const cmd = commandForKey(event, {
    focus: focusZone(),
    card: shown.current(),
    settling: shown.settling,
    busy: state.busy,
    canOpenClient: status.state !== "open",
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
  void run({ type: action, approvalId: id, id } as Command);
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

async function start(): Promise<void> {
  state = initialViewState();
  status = await coop.start();
  schedule();
  if (status.state === "open") composer.focus();
}

void start();
