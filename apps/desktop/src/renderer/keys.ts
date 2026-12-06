export interface KeyInput {
  key: string;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  /** An IME composition is in progress: the key belongs to it. */
  isComposing: boolean;
}

/** Where the focus is, which decides which shortcuts may fire. */
export type FocusZone =
  | { zone: "composer" }
  | { zone: "queue-edit"; id: string }
  | { zone: "queued"; id: string }
  | { zone: "page" };

export interface KeyContext {
  focus: FocusZone;
  /** The oldest pending, undismissed approval card (`activeCard`), or none. */
  card: { kind: "approval" | "prod"; approvalId: string } | null;
  busy: boolean;
  /** No client is open: the window offers Open client. */
  canOpenClient: boolean;
}

export type Command =
  | { type: "approve" | "deny" | "copy" | "decline" | "dismiss"; approvalId: string }
  | { type: "stop" | "send" | "leave-composer" | "open-client" }
  | { type: "edit-queued" | "remove-queued" | "save-queued" | "cancel-edit"; id: string };

const modified = (k: KeyInput) => k.ctrlKey || k.altKey || k.metaKey;

/**
 * The command a key press runs, or null to let it through. Typing is never taken: in the composer
 * only Enter (send or queue) and Esc (leave the composer) act. Card keys fire only outside the
 * composer, and only for the card they belong to: y/n for an ordinary approval, c/n/Esc for the
 * production card, and only when that card is the active one. Keys with Ctrl, Alt or Cmd are left
 * to the system (copy, paste, ...).
 */
export function commandForKey(k: KeyInput, ctx: KeyContext): Command | null {
  if (k.isComposing || modified(k)) return null;
  const { focus, card } = ctx;
  if (focus.zone === "composer") {
    if (k.key === "Enter" && !k.shiftKey) return { type: "send" };
    if (k.key === "Escape") return { type: "leave-composer" };
    return null;
  }
  if (focus.zone === "queue-edit") {
    if (k.key === "Enter" && !k.shiftKey) return { type: "save-queued", id: focus.id };
    if (k.key === "Escape") return { type: "cancel-edit", id: focus.id };
    return null;
  }
  if (focus.zone === "queued") {
    if (k.key === "e") return { type: "edit-queued", id: focus.id };
    if (k.key === "Delete") return { type: "remove-queued", id: focus.id };
    return null;
  }
  if (card?.kind === "approval") {
    if (k.key === "y") return { type: "approve", approvalId: card.approvalId };
    if (k.key === "n") return { type: "deny", approvalId: card.approvalId };
  }
  if (card?.kind === "prod") {
    if (k.key === "c") return { type: "copy", approvalId: card.approvalId };
    if (k.key === "n") return { type: "decline", approvalId: card.approvalId };
    if (k.key === "Escape") return { type: "dismiss", approvalId: card.approvalId };
  }
  if (k.key === "Escape" && ctx.busy) return { type: "stop" };
  if (k.key === "o" && ctx.canOpenClient) return { type: "open-client" };
  return null;
}
