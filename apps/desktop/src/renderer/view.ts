import type { PendingApproval } from "@coop/daemon";
import type { AuthState, HostStatus, RecentClient } from "../shared/bridge.ts";
import { h, type VNode } from "./dom.ts";
import { parseMarkdownLite } from "./markup.ts";
import type { QueuedMessage } from "./queue.ts";
import { activeCard, isProductionApproval, type ChatItem, type ViewState } from "./state.ts";

/** Longest one-line tool summary shown; the rest is cut (approvals always show the request whole). */
export const TOOL_LINE_MAX = 240;

function oneLine(text: string, max = TOOL_LINE_MAX): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function button(action: string, label: string, key: string, cls: string, id?: string): VNode {
  const attrs = { type: "button", class: `btn ${cls}`.trim(), "data-action": action, ...(id ? { "data-id": id } : {}) };
  return key ? h("button", attrs, `${label} `, h("kbd", {}, key)) : h("button", attrs, label);
}

/** The request as it will run: a shell command verbatim, any other call as its exact arguments. */
export function requestText(approval: PendingApproval): string {
  const command = approval.args.command;
  return typeof command === "string" ? command : JSON.stringify(approval.args, null, 2);
}

function assistantBody(text: string): VNode[] {
  return parseMarkdownLite(text).map((block) =>
    block.kind === "fence"
      ? h("pre", { class: "fence", ...(block.lang ? { "data-lang": block.lang.toLowerCase() } : {}) }, h("code", {}, block.code))
      : h("div", { class: "p" }, ...block.spans.map((s) => (s.code ? h("code", { class: "cs" }, s.text) : s.text))),
  );
}

function toolLine(item: Extract<ChatItem, { kind: "tool" }>, waiting: PendingApproval | undefined): VNode {
  const mark =
    item.status === "running"
      ? h("span", { class: "dim" }, "…")
      : item.status === "done"
        ? h("span", { class: "g" }, "✓")
        : waiting && isProductionApproval(waiting)
          ? h("span", { class: "r" }, "✗ blocked")
          : waiting
            ? h("span", { class: "y" }, "waiting for approval")
            : h("span", { class: "r" }, "✗");
  return h(
    "div",
    { class: "tool", "data-item": "tool", "data-status": item.status },
    "● ",
    h("span", { class: "nm" }, oneLine(item.tool, 64)),
    " ",
    waiting ? h("span", { class: "ar" }, oneLine(requestText(waiting))) : h("span", { class: "ar" }, oneLine(item.summary)),
    " ",
    mark,
  );
}

function approvalCard(item: Extract<ChatItem, { kind: "approval" }>, active: boolean): VNode {
  const a = item.approval;
  const id = a.approvalId;
  const prod = isProductionApproval(a);
  const attrs = {
    class: `card${prod ? " prod" : ""}${active ? " active" : ""}`,
    "data-item": "approval",
    "data-kind": prod ? "prod" : "approval",
    "data-state": item.outcome,
    "data-id": id,
  };
  const request = h("pre", { class: "command" }, requestText(a));
  const resolved = item.outcome === "approved" ? "approved once" : "declined";
  if (prod && item.dismissed && item.outcome === "pending") {
    return h(
      "div",
      { ...attrs, class: "tool", "data-dismissed": "1" },
      "● ",
      h("span", { class: "r" }, "production go-ahead required"),
      h("span", { class: "dim" }, " · dismissed. It still holds the turn until you stop it."),
    );
  }
  if (prod) {
    return h(
      "div",
      attrs,
      h("div", { class: "h" }, h("span", {}, "PRODUCTION · go-ahead required")),
      h(
        "div",
        { class: "b" },
        h("div", {}, "This action targets production. Coop can't approve it from this chat, and nobody can approve it by typing a phrase here."),
        h("div", { class: "dim gap" }, "requested"),
        request,
        h("div", { class: "dim gap" }, "what happens next"),
        h(
          "ol",
          {},
          h("li", {}, "A person with authority gives the production go-ahead at the desk, outside this session."),
          h("li", {}, "Ask coop to try again. It will check the go-ahead, not a message."),
        ),
        item.outcome === "pending"
          ? h("div", { class: "actions" }, button("copy", "Copy request", "c", "", id), button("decline", "Decline", "n", "dg", id), button("dismiss", "Dismiss", "esc", "no", id))
          : h("div", { class: "dim gap", "data-outcome": item.outcome }, resolved),
      ),
    );
  }
  const where = [a.decision.effectiveCapability, a.decision.environment].filter(Boolean).join(" · ");
  return h(
    "div",
    attrs,
    h("div", { class: "h" }, h("span", {}, `approval · ${oneLine(a.toolName, 64)}`), h("span", { class: "dim" }, where)),
    h(
      "div",
      { class: "b" },
      h("div", { class: "dim" }, "exact command, as it will run"),
      request,
      item.outcome === "pending"
        ? h("div", { class: "actions" }, button("approve", "Approve once", "y", "ok", id), button("deny", "Deny", "n", "dg", id))
        : h("div", { class: "dim gap", "data-outcome": item.outcome }, resolved),
      h("div", { class: "dim small" }, "approvals are per call, never remembered"),
    ),
  );
}

/** A notice; the daemon's sign-in line carries the Sign in action while nobody is signed in. */
function noticeLine(item: Extract<ChatItem, { kind: "notice" }>, auth: AuthState | undefined): VNode {
  const action =
    item.signIn && auth
      ? auth.state === "signedOut"
        ? h("span", { class: "na" }, button("sign-in", "Sign in", "^S", "p"))
        : auth.state === "signingIn"
          ? h("span", { class: "na dim" }, "signing in… finish in your browser")
          : auth.state === "signedIn"
            ? h("span", { class: "na g" }, "signed in · send your message again")
            : h("span", { class: "na r" }, auth.reason)
      : null;
  return h("div", { class: `notice ${item.tone}`, "data-item": "notice", "data-tone": item.tone, ...(item.signIn ? { "data-sign-in": "1" } : {}) }, item.text, action);
}

/** The chat stream: messages, tool lines, cards and notices, in order. */
export function renderStream(state: ViewState, auth?: AuthState): VNode[] {
  const active = activeCard(state);
  const waiting = new Map<string, PendingApproval>();
  for (const item of state.items) {
    if (item.kind === "approval" && item.outcome === "pending") waiting.set(item.approval.turnId, item.approval);
  }
  return state.items.map((item) => {
    switch (item.kind) {
      case "message":
        if (item.role === "user") return h("div", { class: "msg u", "data-role": "user" }, item.text);
        if (item.role === "system") return h("div", { class: "msg sys", "data-role": "system" }, item.text);
        return h(
          "div",
          { class: "msg a", "data-role": "assistant", "data-streaming": item.streaming ? "1" : "0" },
          ...assistantBody(item.text),
          item.streaming && h("span", { class: "cur" }),
        );
      case "tool":
        return toolLine(item, waiting.get(item.callId));
      case "approval":
        return approvalCard(item, active?.approvalId === item.approval.approvalId);
      case "notice":
        return noticeLine(item, auth);
    }
  });
}

/** What the working strip says the turn is doing. */
export function activity(state: ViewState): string {
  for (let i = state.items.length - 1; i >= 0; i--) {
    const item = state.items[i]!;
    if (item.kind === "approval" && item.outcome === "pending") return "waiting for you";
    if (item.kind === "tool" && item.status === "running") return `running ${oneLine(item.tool, 64)}`;
    if (item.kind === "message" && item.streaming) return "writing";
  }
  return "thinking";
}

export function elapsedText(ms: number): string {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export function renderWorking(state: ViewState, elapsedMs: number): VNode[] {
  return [
    h("span", { class: "dot" }, "●"),
    h("span", { class: "fg2" }, "working"),
    h("span", {}, activity(state)),
    h("span", { "data-elapsed": "" }, elapsedText(elapsedMs)),
    h("span", { class: "sp" }),
    button("stop", "Stop", "esc", "dg"),
  ];
}

export function renderQueue(items: QueuedMessage[], editingId: string | null): VNode[] {
  return items.map((m, i) => {
    const label = h("span", { class: "t" }, `queued ${i + 1}`);
    if (m.id === editingId) {
      return h(
        "div",
        { class: "q", "data-queue-edit": m.id },
        label,
        h("input", { class: "qe", type: "text", value: m.text, "aria-label": "Edit queued message" }),
        button("save-queued", "Save", "↵", "", m.id),
        button("cancel-edit", "Cancel", "esc", "no", m.id),
      );
    }
    return h(
      "div",
      { class: `q${m.error ? " err" : ""}`, "data-queued": m.id, tabindex: "0" },
      label,
      h("span", { class: "qt" }, m.text),
      m.sending ? h("span", { class: "dim" }, "sending…") : m.error ? h("span", { class: "r" }, oneLine(m.error, 160)) : null,
      !m.sending && button("edit-queued", "edit ✎", "e", "no", m.id),
      !m.sending && button("remove-queued", "✕", "del", "no", m.id),
    );
  });
}

/** The environment pill: green names for nonprod, red for a pack that declares production. */
export function renderTop(status: HostStatus): { client: VNode[]; session: string } {
  if (status.state === "none") return { client: [], session: "" };
  const prod = status.environments.filter((e) => e.tier === "production");
  const shown = prod.length > 0 ? prod : status.environments;
  const names = shown.map((e) => e.name.toUpperCase()).join(" · ") || "NO ENVIRONMENTS";
  const client = [
    h("span", { class: "chip", "data-client": "" }, status.clientId),
    h("span", { class: `chip ${prod.length > 0 ? "envp" : status.environments.length > 0 ? "env" : ""}`, "data-env": prod.length > 0 ? "production" : "nonprod" }, names),
  ];
  return { client, session: status.state === "open" ? `session ${status.sessionId.replace(/^s_/, "").slice(0, 4)}` : "" };
}

/**
 * The sign-in, at the right of the top bar: a Sign in button (signed out), the device code and Cancel
 * (signing in), "signed in" with Sign out, or why sign-in is off on this machine.
 */
export function renderAuth(auth: AuthState): VNode[] {
  switch (auth.state) {
    case "signedOut":
      return [
        auth.message ? h("span", { class: "dim am", "data-auth-message": "", title: auth.message }, auth.message) : null,
        auth.unreadable ? button("sign-out", "Sign out", "", "no") : button("sign-in", "Sign in", "^S", "p"),
      ].filter((n): n is VNode => n !== null);
    case "signingIn":
      return [
        h("span", { class: "y" }, "signing in…"),
        auth.userCode ? h("span", { class: "dim" }, "code ", h("b", { class: "code", "data-user-code": "" }, auth.userCode)) : h("span", { class: "dim" }, "finish in your browser"),
        button("cancel-sign-in", "Cancel", "esc", "no"),
      ];
    case "signedIn":
      return [h("span", { class: "g", "data-signed-in": "", ...(auth.accountLabel ? { title: auth.accountLabel } : {}) }, "● signed in"), button("sign-out", "Sign out", "", "no")];
    case "unavailable":
      return [h("span", { class: "r", "data-auth-unavailable": "", title: auth.reason }, "no secure storage on this machine")];
  }
}

/** The status bar's sign-in word. */
export function authWord(auth: AuthState): string {
  return auth.state === "signedIn" ? "signed in" : auth.state === "signingIn" ? "signing in" : auth.state === "unavailable" ? "sign-in off: no secure storage" : "signed out";
}

export function renderSide(status: HostStatus, connection: string): VNode[] {
  if (status.state !== "open") return [];
  const row = (n: string, v: string, cls = "") => h("div", { class: "row" }, h("span", { class: "n" }, n), h("span", { class: cls }, v));
  return [
    h("div", { class: "h3" }, "session ", h("span", {}, "guardrails")),
    row("client", status.clientId),
    row("environments", status.environments.map((e) => e.name).join(", ") || "none declared", "g"),
    row("production", "locked here", "r"),
    row("approvals", "per call"),
    row("model", status.model),
    row("daemon", connection),
  ];
}

/** The pane shown while no session is open: why, and the way to open one. */
export function renderGate(status: HostStatus): VNode[] {
  if (status.state === "open") return [];
  if (status.state === "refused") {
    return [
      h(
        "div",
        { class: "card prod", "data-item": "refusal" },
        h("div", { class: "h" }, h("span", {}, status.reason === "no-nonprod" ? "NOT OPENED · no nonprod environment" : "NOT OPENED · production declared")),
        h("div", { class: "b" }, h("div", {}, status.message), h("div", { class: "actions" }, button("open-client", "Open another client", "^O", "")), ...recentButtons(status.recent)),
      ),
    ];
  }
  return [
    h(
      "div",
      { class: "card", "data-item": "no-client" },
      h("div", { class: "h" }, h("span", {}, "no client open")),
      h(
        "div",
        { class: "b" },
        h("div", {}, status.message ?? "Open a client folder: a repository with .coop/project.yml."),
        h("div", { class: "actions" }, button("open-client", "Open a client folder", "^O", "p")),
        ...recentButtons(status.recent),
      ),
    ),
  ];
}

/** The remembered folders, newest first, each with its number key. Folder names only. */
function recentButtons(recent: RecentClient[] | undefined): VNode[] {
  if (!recent || recent.length === 0) return [];
  return [
    h("div", { class: "dim gap" }, "recent"),
    h("div", { class: "actions recent" }, ...recent.slice(0, 5).map((r, i) => button("open-recent", r.label, String(i + 1), "", String(i)))),
  ];
}
