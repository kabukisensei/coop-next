import type { AttachmentChip, ChangeSetPreview, PendingApproval } from "@coop/daemon";
import type { ArtifactsPage, AttachmentView, AuthState, HostStatus, RecentClient } from "../shared/bridge.ts";
import { shownName } from "../shared/hidden-chars.ts";
import { changeSetCard, INCOMPLETE_REVIEW, REVIEW_COMMENT_MAX, reviewOutcome } from "./change-set-card.ts";
import type { SteerRow } from "./composer.ts";
import { h, thumbnail, type VNode } from "./dom.ts";
import { parseMarkdownLite } from "./markup.ts";
import type { QueuedMessage } from "./queue.ts";
import { markBlankRuns, requestSize, requestText, shownRequest } from "./request.ts";
import { activeCard, isClipped, isProductionApproval, type ChatItem, type ViewState } from "./state.ts";

/** Longest one-line tool summary shown; the rest is cut (approvals always show the request whole). */
export const TOOL_LINE_MAX = 240;

function oneLine(text: string, max = TOOL_LINE_MAX): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function button(action: string, label: string, key: string, cls: string, id?: string, extra: Record<string, string> = {}): VNode {
  const attrs = { type: "button", class: `btn ${cls}`.trim(), "data-action": action, ...(id ? { "data-id": id } : {}), ...extra };
  return key ? h("button", attrs, `${label} `, h("kbd", {}, key)) : h("button", attrs, label);
}

export { requestText, shownRequest } from "./request.ts";

/**
 * The request block of a card: the request as it runs, hidden characters written out, a marker where
 * three or more blank lines follow, and (above the buttons) how long it is when that is more than a
 * glance shows. A request too long to show whole is cut short until the person asks for all of it.
 */
function requestBlock(item: Extract<ChatItem, { kind: "approval" }>): { block: VNode; clipped: boolean } {
  const a = item.approval;
  const text = requestText(a);
  const size = requestSize(text);
  const clipped = isClipped(item);
  const shown = shownRequest(text);
  const pieces = markBlankRuns(shown.text).map((p) => (typeof p === "number" ? h("span", { class: "blank-run", "data-blank-run": String(p) }) : p));
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const howLong = `${plural(size.lines, "line")}, ${plural(size.chars, "character")}`;
  const block = h(
    "div",
    {},
    h("pre", { class: "command", ...(clipped ? { "data-clipped": "1" } : {}) }, ...pieces),
    shown.hidden > 0 &&
      h("div", { class: "r", "data-hidden-chars": String(shown.hidden) }, `⚠ ${shown.hidden} hidden or direction-changing character${shown.hidden === 1 ? "" : "s"} in this request, written out as <U+…>.`),
    size.long &&
      h(
        "div",
        { class: "y long", "data-long": `${size.lines}:${size.chars}` },
        clipped
          ? `⚠ ${howLong}: only the start is shown. Show all of it and read it before approving.`
          : `⚠ ${howLong}: scroll to read all of it before approving.`,
        clipped && " ",
        clipped && button("expand", `Show all ${plural(size.lines, "line")}`, "a", "", a.approvalId),
      ),
  );
  return { block, clipped };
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
    waiting ? h("span", { class: "ar" }, oneLine(shownRequest(requestText(waiting)).text)) : h("span", { class: "ar" }, oneLine(item.summary)),
    " ",
    mark,
  );
}

function diffBlock(hunks: ChangeSetPreview["parts"][number]["hunks"]): VNode {
  let lastOld = 0;
  const rows: VNode[] = [];
  for (const hunk of hunks) {
    const before = hunk.oldStart - Number(hunk.oldLines > 0);
    if (before > lastOld) {
      rows.push(h("div", { class: "review-gap" }, `${before - lastOld} unchanged lines not shown`));
    }
    lastOld = before + hunk.oldLines;
    rows.push(h("div", { class: "review-gap" }, `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`));
    let gapIndex = 0;
    for (let i = 0; i <= hunk.lines.length; i++) {
      while (hunk.omitted?.[gapIndex]?.at === i) {
        const gap = hunk.omitted[gapIndex++]!;
        rows.push(h("div", { class: "review-gap" }, `${gap.count} ${gap.op === "del" ? "deleted" : "added"} lines not shown`));
      }
      const line = hunk.lines[i];
      if (!line) continue;
      rows.push(h("div", { class: "review-line", "data-diff-op": line.op },
        h("span", { class: "review-no" }, String(line.oldNo ?? "")),
        h("span", { class: "review-no" }, String(line.newNo ?? "")),
        h("span", {}, line.op === "add" ? "+" : line.op === "del" ? "-" : " "),
        h("code", { class: "review-text", ...(line.eol ? { title: line.eol === "none" ? "No final newline" : line.eol.toUpperCase() } : {}) }, line.text),
      ));
      if (line.noNewline || line.eol === "none") rows.push(h("div", { class: "review-gap" }, "No newline at end of file"));
    }
  }
  return h("div", { class: "review-diff", tabindex: "0", role: "region", "aria-label": "Unified diff" }, ...rows);
}

function reviewCard(item: Extract<ChatItem, { kind: "approval" }>, set: ChangeSetPreview, active: boolean, demo: boolean): VNode {
  const { approvalId } = item.approval;
  const pending = item.outcome === "pending" && !item.dismissed;
  const outcome = item.changeSetResult;
  const card = changeSetCard(set, pending ? item.review?.rejected : outcome?.rejectedHopIds, item.review?.expanded);
  return h(
    "div",
    { class: `card review${active ? " active" : ""}`, "data-item": "approval", "data-kind": "change-set",
      "data-id": approvalId, "data-state": item.outcome, ...(item.dismissed ? { hidden: "" } : {}) },
    h("div", { class: "h" },
      h("span", {}, `review · ${card.files} ${card.files === 1 ? "file" : "files"}, +${card.added} −${card.removed}`),
      demo && h("span", {}, "demo · temp folder"),
    ),
    h("div", { class: "b" },
      !set.complete && h("div", { class: "review-status" }, INCOMPLETE_REVIEW),
      card.checks.length > 0 && h("div", { class: "review-checks", role: "group", "aria-label": "Checks" },
        ...card.checks.map((check) => h("div", { class: "review-check", "data-check": check.id, "data-status": check.status },
          h("b", {}, check.heading),
          h("span", {}, check.summary),
          check.findings.length > 0 && h("ul", {},
            ...check.findings.map((f) => h("li", { "data-severity": f.severity }, h("span", { class: "review-where" }, f.where), " ", f.message))),
          check.more && h("div", { class: "review-status" }, check.more),
        ))),
      ...card.hops.map((hop) => h("div", { class: "review-hop", "data-hop": hop.id },
        h("div", { class: "review-file" },
          h("b", {}, hop.path),
          h("span", {}, `${hop.kind === "create" ? "new file" : "modified"} · +${hop.added} −${hop.removed}`),
          hop.approximate && h("span", {}, "approximate diff"),
          ...hop.formatChange.map(({ text }) => h("span", { class: "chip" }, text)),
          hop.lineEndings && h("span", { class: "chip" }, hop.lineEndings),
          pending && button("review-toggle", "Reject this file", "", "", approvalId, { "data-hop-id": hop.id, "aria-pressed": String(hop.rejected) }),
          !pending && hop.rejected && h("span", {}, "rejected"),
        ),
        hop.folded ? button("review-expand", `Show ${hop.added + hop.removed} lines`, "", "", approvalId, { "data-hop-id": hop.id, "aria-expanded": "false" })
          : hop.hunks.length > 0 && diffBlock(hop.hunks),
        !hop.folded && hop.added + hop.removed > 60 &&
          button("review-expand", "Hide diff", "", "", approvalId, { "data-hop-id": hop.id, "aria-expanded": "true" }),
      )),
      pending ? h("div", { class: "actions" },
        h("input", { class: "review-comment", type: "text", "data-review-comment": approvalId, "aria-label": "Tell coop what to change",
          placeholder: "tell coop what to change", maxlength: String(REVIEW_COMMENT_MAX), value: item.review?.comment ?? "" }),
        set.complete && card.kept > 0 && button("review-approve", card.label, card.kept === card.files ? "y" : "", "ok", approvalId),
        button("review-reject", "Reject all", "n", "dg", approvalId),
      ) : h("div", { class: "review-status", role: "status", "data-outcome": outcome?.outcome ?? "withdrawn" },
        outcome ? reviewOutcome(set, outcome) : "review closed"),
    ),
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
  // What is shown is what runs: hidden characters are written out, and the card says they are there.
  const { block: request, clipped } = requestBlock(item);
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
        ? h("div", { class: "actions" }, button("approve", "Approve once", "y", "ok", id, clipped ? { disabled: "", title: "Show all of the request first" } : {}), button("deny", "Deny", "n", "dg", id))
        : h("div", { class: "dim gap", "data-outcome": item.outcome }, resolved),
      h("div", { class: "dim small" }, "approvals are per call, never remembered"),
    ),
  );
}

/**
 * A notice; the daemon's sign-in line carries the Sign in action while nobody is signed in (Sign out
 * instead while the stored sign-in cannot be read: only Sign out clears it, as in the top bar).
 */
function noticeLine(item: Extract<ChatItem, { kind: "notice" }>, auth: AuthState | undefined): VNode {
  const action =
    item.signIn && auth
      ? auth.state === "signedOut"
        ? h("span", { class: "na" }, auth.unreadable ? button("sign-out", "Sign out", "", "no") : button("sign-in", "Sign in", "^S", "p"))
        : auth.state === "signingIn"
          ? h("span", { class: "na dim" }, "signing in… finish in your browser")
          : auth.state === "signedIn"
            ? h("span", { class: "na g" }, "signed in · send your message again")
            : h("span", { class: "na r" }, auth.reason)
      : null;
  return h("div", { class: `notice ${item.tone}`, "data-item": "notice", "data-tone": item.tone, ...(item.signIn ? { "data-sign-in": "1" } : {}) }, item.text, action);
}

/** The chat stream: messages, tool lines, cards and notices, in order. */
export function renderStream(state: ViewState, auth?: AuthState, demo = false): VNode[] {
  const active = activeCard(state);
  const waiting = new Map<string, PendingApproval>();
  for (const item of state.items) {
    if (item.kind === "approval" && item.outcome === "pending") waiting.set(item.approval.turnId, item.approval);
  }
  return state.items.map((item) => {
    switch (item.kind) {
      case "message":
        if (item.role === "user" && item.steer) {
          // A steer the daemon placed in the turn: marked as one, never drawn like a card.
          return h(
            "div",
            { class: "msg u steer", "data-role": "user", "data-steer": "placed" },
            h("span", { class: "y" }, "steer "),
            item.text,
            h("span", { class: "dim" }, " · placed at a safe point"),
            item.attachments && messageChips(item.attachments),
          );
        }
        if (item.role === "user" && item.attachments) return h("div", { class: "msg u", "data-role": "user" }, item.text, messageChips(item.attachments));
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
      case "approval": {
        const selected = active?.approvalId === item.approval.approvalId;
        const set = item.approval.changeSet;
        return set && !isProductionApproval(item.approval) ? reviewCard(item, set, selected, demo) : approvalCard(item, selected);
      }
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

/** A size for a person: bytes, KB or MB. */
export function sizeText(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 102.4) / 10} KB`;
  return `${Math.round(bytes / 104857.6) / 10} MB`;
}

/** The short type label of a chip: the name's extension (letters and digits only), else the kind. */
export function chipLabel(name: string, kind: "image" | "text" | "file"): string {
  const ext = /\.([A-Za-z0-9]{1,5})$/.exec(name)?.[1];
  return ext ? ext.toUpperCase() : kind === "image" ? "IMG" : kind === "text" ? "TXT" : "FILE";
}

/** The chips under a sent message (from the daemon's transcript: name, type, size; never the bytes). */
function messageChips(chips: AttachmentChip[]): VNode {
  return h(
    "div",
    { class: "att sent", "data-attachments": String(chips.length) },
    ...chips.map((c) => {
      const name = shownName(c.name);
      return h(
        "span",
        { class: "chipf", "data-sent-chip": c.kind, title: `${name} · ${c.mediaType} · ${sizeText(c.size)}` },
        h("span", { class: "ft" }, chipLabel(name, c.kind)),
        h("span", { class: "nm" }, name),
        h("span", { class: "dim" }, sizeText(c.size)),
      );
    }),
  );
}

/**
 * The attachments of the message being written, above the composer: name, kind, size, a preview for an
 * image, and a remove button (`del` on a focused chip). A refused chip is red, says the daemon's reason,
 * and is never sent.
 */
export function renderDraft(chips: AttachmentView[]): VNode[] {
  return chips.map((c) => {
    const name = shownName(c.name);
    const preview = c.kind === "image" && c.thumbnail ? thumbnail(c.thumbnail) : null;
    return h(
      "span",
      {
        class: `chipf${c.refused ? " bad" : ""}`,
        "data-chip": c.id,
        "data-kind": c.kind,
        tabindex: "0",
        title: c.refused ? `${name}: not sent. ${c.refused.message}` : `${name} · ${sizeText(c.size)}`,
        ...(c.refused ? { "data-refused": c.refused.code } : {}),
      },
      preview ?? h("span", { class: "ft" }, chipLabel(name, c.kind)),
      h("span", { class: "nm" }, name),
      c.size !== undefined && h("span", { class: "dim" }, sizeText(c.size)),
      c.refused && h("span", { class: "why", "data-why": "" }, `not sent: ${c.refused.message}`),
      button("remove-chip", "✕", "del", "no x", c.id, { "aria-label": `Remove ${name}` }),
    );
  });
}

/** What a steer row says after its text, by state. The daemon's own line where it gives one. */
function steerWords(row: SteerRow): string {
  switch (row.status) {
    case "sending":
      return "sending…";
    case "accepted":
      return "accepted · goes in at the next safe point";
    case "waiting":
      return row.message ?? "waiting behind a pending approval";
    case "placed":
      return "placed";
    case "withdrawn":
      return `withdrawn${row.code === "aborted" ? " by Stop" : ""} · ${row.message ?? "it was not sent"}`;
    case "refused":
      return `refused · ${row.message ?? "nothing was sent"}`;
  }
}

/**
 * The steers in the running strip: each one's state as the daemon reports it. A refused steer offers
 * "Send as a new message" and "Queue it" (nothing is sent again by itself); a refused or withdrawn one
 * can be put away. Steer rows are never cards: they carry no approval id and no approval action.
 */
export function renderSteers(rows: SteerRow[]): VNode[] {
  return rows.map((row) => {
    const settled = row.status === "refused" || row.status === "withdrawn";
    const tone = row.status === "refused" ? " bad" : row.status === "withdrawn" ? " gone" : "";
    return h(
      "div",
      { class: `steerrow${tone}`, "data-steer": row.requestId, "data-steer-status": row.status, ...(settled ? { tabindex: "0" } : {}), ...(row.canResend ? { "data-can-resend": "1" } : {}) },
      h("span", { class: "dot" }, "●"),
      h("span", { class: "y" }, "steer"),
      h("span", { class: "st" }, oneLine(row.text, 160)),
      row.attachments.length > 0 && h("span", { class: "dim" }, `+${row.attachments.length} attached`),
      h("span", { class: row.status === "refused" ? "r why" : "dim why", "data-steer-words": "" }, steerWords(row)),
      h("span", { class: "sp" }),
      row.canResend && button("steer-send", "Send as a new message", "↵", "", row.requestId),
      row.canResend && button("steer-queue", "Queue it", "q", "", row.requestId),
      settled && button("steer-dismiss", "✕", "del", "no", row.requestId, { "aria-label": "Put this away" }),
    );
  });
}

/** How many rows the queued-message editor opens with: one per line of the text, at least 1, at most 6. */
export function queuedEditRows(text: string): number {
  return Math.min(6, Math.max(1, text.split("\n").length));
}

export function renderQueue(items: QueuedMessage[], editingId: string | null): VNode[] {
  return items.map((m, i) => {
    const label = h("span", { class: "t" }, `queued ${i + 1}`);
    if (m.id === editingId) {
      return h(
        "div",
        { class: "q", "data-queue-edit": m.id },
        label,
        // A textarea, not an input: an input drops the line breaks of a multi-line message on save.
        // Its text is a child text node (a textarea's starting value), never parsed as HTML.
        h("textarea", { class: "qe", rows: String(queuedEditRows(m.text)), "aria-label": "Edit queued message" }, m.text),
        button("save-queued", "Save", "↵", "", m.id),
        button("cancel-edit", "Cancel", "esc", "no", m.id),
      );
    }
    return h(
      "div",
      { class: `q${m.error ? " err" : ""}`, "data-queued": m.id, tabindex: "0" },
      label,
      h("span", { class: "qt" }, m.text),
      m.attachments !== undefined &&
        m.attachments.length > 0 &&
        h("span", { class: "dim qa", "data-queued-attachments": String(m.attachments.length), title: m.attachments.map((a) => shownName(a.name)).join(", ") }, `+${m.attachments.length} attached`),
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
    h("span", { class: "chip", "data-client": "", title: status.clientId }, status.clientId),
    h("span", { class: `chip ${prod.length > 0 ? "envp" : status.environments.length > 0 ? "env" : ""}`, "data-env": prod.length > 0 ? "production" : "nonprod", title: names }, names),
  ];
  return { client, session: status.state === "open" ? `session ${status.sessionId.replace(/^s_/, "").slice(0, 4)}` : "" };
}

/** The top bar's model line, plain text: "gpt-6.2-sol · medium"; empty when the snapshot names no model. */
export function modelLabel(state: ViewState): string {
  return state.model ? `${state.model.modelId} · ${state.model.reasoning}` : "";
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
        auth.userCode ? h("span", { class: "dim" }, "code ", h("b", { class: "code", "data-user-code": "" }, auth.userCode)) : h("span", { class: "dim", "data-auth-prompt": "", title: "finish in your browser" }, "finish in your browser"),
        button("cancel-sign-in", "Cancel", "esc", "no"),
      ];
    case "signedIn":
      return [h("span", { class: "g", "data-signed-in": "", title: auth.accountLabel ? `● signed in as ${auth.accountLabel}` : "● signed in" }, "● signed in"), button("sign-out", "Sign out", "", "no")];
    case "unavailable":
      return [h("span", { class: "r", "data-auth-unavailable": "", title: `no secure storage on this machine: ${auth.reason}` }, "no secure storage on this machine")];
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
/**
 * What the stream pane shows: the chat once a client is open, else the gate. Nothing before the host's
 * first answer (`status` undefined, see host-status.ts): the gate is drawn from the host's status only,
 * so the first-run card always comes with the remembered folders.
 */
export function renderMain(status: HostStatus | undefined, state: ViewState, auth: AuthState): VNode[] {
  if (status?.state === "open") return renderStream(state, auth, status.changeSetDemo);
  const notices = state.items.flatMap((item) => item.kind === "notice" ? [noticeLine(item, auth)] : []);
  return status ? [...notices, ...renderGate(status)] : notices;
}

export function renderGate(status: HostStatus): VNode[] {
  if (status.state === "open") return [];
  if (status.state === "refused") {
    return [
      h(
        "div",
        { class: "card prod", "data-item": "refusal" },
        h("div", { class: "h" }, h("span", {}, status.reason === "no-nonprod" ? "NOT OPENED · no nonprod environment" : "NOT OPENED · production gate")),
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

export interface ArtifactsViewState extends ArtifactsPage {
  loading: boolean;
  lastLoaded: number | null;
  error?: { cursor: string | undefined; message: string };
  revealNotice?: { index: number; message: string };
}

/** A 24-hour timestamp in the window's local time zone. */
export function formatArtifactTime(at: string, now = new Date()): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return "unknown time";
  const pad = (value: number) => String(value).padStart(2, "0");
  const day = (value: Date) => `${String(value.getFullYear()).padStart(4, "0")}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const dateLabel = day(date);
  return dateLabel === day(now) ? time : `${dateLabel} ${time}`;
}

export function renderArtifacts(page: ArtifactsViewState, sessionId: string, now = new Date()): VNode[] {
  const groups = new Map<string, VNode[]>();
  for (const [index, row] of page.artifacts.entries()) {
    let rows = groups.get(row.sessionId);
    if (!rows) {
      rows = [];
      groups.set(row.sessionId, rows);
    }
    const id = String(index);
    rows.push(h("li", { class: "artifact-row" },
      h("code", { class: "artifact-path", title: row.path }, row.path),
      h("span", { class: "artifact-status", "data-status": row.status }, row.status),
      h("time", { datetime: row.at }, formatArtifactTime(row.at, now)),
      h("div", { class: "artifact-actions" },
        button("artifacts-copy", "Copy path", "", "", id, {
          "aria-label": `Copy path for ${row.path}`, "data-artifact-focus": `copy-${id}`,
        }),
        button("artifacts-reveal", "Show in folder", "", "", id, {
          "aria-label": `Show ${row.path} in folder`, "data-artifact-focus": `reveal-${id}`,
        }),
      ),
      page.revealNotice?.index === index && h("p", { class: "artifact-notice", role: "status" }, page.revealNotice.message),
    ));
  }
  const heading = page.lastLoaded === null ? "Artifacts" :
    `Artifacts — ${page.total} ${page.total === 1 ? "file" : "files"} coop wrote in this project`;
  const controls = page.loading ? { "aria-disabled": "true" } : {};
  return [h("div", { class: "artifacts" },
    h("div", { class: "artifacts-header" },
      h("h1", {}, heading),
      button("artifacts-refresh", "Refresh", "", "", undefined, { ...controls, "data-artifact-focus": "refresh" }),
    ),
    h("p", { class: "artifact-help" }, "Proposed files await review. Applied files were written to the project. Discarded proposals were set aside."),
    ...Array.from(groups, ([id, rows]) => h("div", { class: "artifact-group" },
      h("h2", { title: id }, id === sessionId ? "this session" : `session ${id.slice(0, 8)}`),
      h("ul", {}, ...rows),
    )),
    page.lastLoaded !== null && !page.error && !page.loading && page.artifacts.length === 0 &&
      h("p", { class: "artifact-feedback" }, "No files yet. coop hasn't written anything in this project."),
    page.error && h("div", { class: "artifact-feedback" },
      h("p", { class: "artifact-notice", role: "status" }, page.error.message),
      button("artifacts-retry", "Retry", "", "", undefined, { "data-artifact-focus": "retry" }),
    ),
    page.loading && h("p", { class: "artifact-feedback", role: "status" }, "Loading…"),
    page.nextCursor && button("artifacts-more", "Load more", "", "artifact-more", undefined, { ...controls, "data-artifact-focus": "more" }),
  )];
}
