import type { AuthState } from "../shared/bridge.ts";

import type { ReviewDecision } from "./change-set-card.ts";

export interface KeyInput {
  key: string;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  /** An IME composition is in progress: the key belongs to it. */
  isComposing: boolean;
  /** The key is held down and this press is the OS's auto-repeat, not a new press. */
  repeat: boolean;
}

/** Where the focus is, which decides which shortcuts may fire. */
export type FocusZone =
  | { zone: "composer" | "review-comment" }
  | { zone: "queue-edit"; id: string }
  | { zone: "queued"; id: string }
  /** The model menu (it has the focus while it is open). */
  | { zone: "menu" }
  /** An attachment chip of the message being written (the chip or its remove button). */
  | { zone: "chip"; id: string }
  /** A refused or withdrawn steer's row in the running strip (the row itself, not one of its buttons). */
  | { zone: "steer"; id: string; canResend: boolean }
  | { zone: "page" };

export interface KeyContext {
  focus: FocusZone;
  /**
   * The active card as it is on screen (`ShownCard.current()`): the oldest pending, undismissed
   * approval of the state last painted, once it has been painted for a full frame. Never the live state.
   */
  card: ShownCardRef | null;
  /** A card was just drawn and has not been on screen for a full frame yet: no page key acts. */
  settling?: boolean;
  busy: boolean;
  /** No client is open: the window offers Open client. */
  canOpenClient: boolean;
  /** How many remembered client folders the first-run card offers (keys 1..n). */
  recent?: number;
  /**
   * The sign-in state's name (`keyAuth`): Ctrl+S signs in while signed out; Esc cancels a sign-in in
   * progress. `unreadable` is signed out with a stored sign-in that cannot be read: no Ctrl+S.
   */
  auth?: "signedOut" | "signingIn" | "signedIn" | "unavailable" | "unreadable";
  /** The model menu: absent while no session is open (Ctrl+M does nothing then). */
  modelMenu?: "open" | "closed";
  /** A dialog (the file or folder picker) is on top of the window: no key acts on the page. */
  dialog?: boolean;
  /** A session is open and its stream drawn: Ctrl+U attaches a file. */
  canAttach?: boolean;
}

/** The sign-in state as the keys see it: an unreadable stored sign-in is not "signed out". */
export function keyAuth(auth: AuthState): NonNullable<KeyContext["auth"]> {
  return auth.state === "signedOut" && auth.unreadable ? "unreadable" : auth.state;
}

export interface ShownCardRef {
  kind: "approval" | "prod" | "change-set";
  approvalId: string;
  /** Its request is cut short on the card: `y` does nothing, `a` shows all of it. */
  clipped?: true;
  incomplete?: true;
  hasRejected?: true;
}

export type Command =
  | { type: ReviewDecision; approvalId: string }
  | { type: "approve" | "deny" | "copy" | "decline" | "dismiss" | "expand"; approvalId: string }
  | { type: "stop" | "send" | "leave-composer" | "open-client" | "sign-in" | "cancel-sign-in" | "sign-out" }
  | { type: "open-recent"; index: number }
  /** Ctrl/Cmd+M or the chip: open or close the model menu. */
  | { type: "model-menu" }
  | { type: "menu-key"; key: "up" | "down" | "left" | "right" | "enter" | "escape" }
  /** Clicks on the menu's rows. */
  | { type: "pick-model" | "pick-level"; id: string }
  | { type: "edit-queued" | "remove-queued" | "save-queued" | "cancel-edit"; id: string }
  /** Attach files (`+`, Ctrl+U), and steer the running turn (Alt+Enter in the composer, while a turn runs). */
  | { type: "attach" | "steer" }
  | { type: "remove-chip"; id: string }
  /** A refused steer: send it as a new message, queue it, or put its row away. Never an approval. */
  | { type: "steer-send" | "steer-queue" | "steer-dismiss"; id: string };

const modified = (k: KeyInput) => k.ctrlKey || k.altKey || k.metaKey;

const MENU_KEYS: Record<string, "up" | "down" | "left" | "right" | "enter" | "escape"> = {
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowLeft: "left",
  ArrowRight: "right",
  Enter: "enter",
  Escape: "escape",
};

/**
 * The command a key press runs, or null to let it through. Typing is never taken: in the composer
 * only Enter (send or queue) and Esc (leave the composer) act. Card keys fire only outside the
 * composer, and only for the card they belong to: y/n for an ordinary approval, c/n/Esc for the
 * production card, and only when that card is the active one on screen; `a` shows all of a request cut
 * short, and `y` does nothing until it was. Keys with Ctrl, Alt or Cmd
 * are left to the system (copy, paste, ...), except the app's own Ctrl/Cmd+O (open a client) and
 * Ctrl/Cmd+S (sign in), which answer no card. An auto-repeated key does nothing: holding `y` must not
 * also answer the card that comes up next.
 *
 * The model menu: Ctrl/Cmd+M opens or closes it (the page refuses to open it over a card). Its keys
 * (arrows, Enter, Esc) act only while it is open and no card is on screen or settling: once a card is
 * drawn the menu is closed, and every key goes to the card as before. No menu key answers a card.
 */
export function commandForKey(k: KeyInput, ctx: KeyContext): Command | null {
  if (k.repeat || k.isComposing) return null;
  // A picker on top of the window has the keys; nothing on the page may act behind it.
  if (ctx.dialog) return null;
  // The app shortcuts with a modifier (Ctrl, or Cmd on macOS), from any focus: they type nothing.
  if ((k.ctrlKey || k.metaKey) && !k.altKey && !k.shiftKey) {
    const key = k.key.toLowerCase();
    if (key === "o" && ctx.canOpenClient) return { type: "open-client" };
    if (key === "s" && ctx.auth === "signedOut") return { type: "sign-in" };
    if (key === "m" && ctx.modelMenu !== undefined) return { type: "model-menu" };
    if (key === "u" && ctx.canAttach) return { type: "attach" };
  }
  const { focus, card } = ctx;
  // Alt+Enter (Option+Enter) in the composer steers the running turn; with no turn running it does nothing.
  if (focus.zone === "composer" && k.key === "Enter" && k.altKey && !k.ctrlKey && !k.metaKey && !k.shiftKey) {
    return ctx.busy ? { type: "steer" } : null;
  }
  if (modified(k)) return null;
  if (focus.zone === "composer") {
    if (k.key === "Enter" && !k.shiftKey) return { type: "send" };
    if (k.key === "Escape") return { type: "leave-composer" };
    return null;
  }
  if (focus.zone === "review-comment") return null;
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
  if (focus.zone === "menu" && ctx.modelMenu === "open" && card === null && !ctx.settling) {
    const menuKey = MENU_KEYS[k.key];
    return menuKey ? { type: "menu-key", key: menuKey } : null;
  }
  // A chip and a steer row take their own keys only; no card key reaches past them.
  if (focus.zone === "chip") return k.key === "Delete" ? { type: "remove-chip", id: focus.id } : null;
  if (focus.zone === "steer") {
    if (k.key === "Delete") return { type: "steer-dismiss", id: focus.id };
    if (!focus.canResend) return null;
    if (k.key === "Enter" && !k.shiftKey) return { type: "steer-send", id: focus.id };
    if (k.key === "q") return { type: "steer-queue", id: focus.id };
    return null;
  }
  if (ctx.settling) return null;
  if (card?.clipped && k.key === "a") return { type: "expand", approvalId: card.approvalId };
  if (card?.kind === "approval") {
    // A request cut short on the card cannot be approved until all of it was shown.
    if (k.key === "y") return card.clipped ? null : { type: "approve", approvalId: card.approvalId };
    if (k.key === "n") return { type: "deny", approvalId: card.approvalId };
  }
  if (card?.kind === "change-set") {
    if (k.key === "y" && !card.incomplete && !card.hasRejected) return { type: "review-all", approvalId: card.approvalId };
    if (k.key === "n") return { type: "review-reject", approvalId: card.approvalId };
  }
  if (card?.kind === "prod") {
    if (k.key === "c") return { type: "copy", approvalId: card.approvalId };
    if (k.key === "n") return { type: "decline", approvalId: card.approvalId };
    if (k.key === "Escape") return { type: "dismiss", approvalId: card.approvalId };
  }
  // An open menu takes Esc before Stop (no card is shown while it is open).
  if (k.key === "Escape" && ctx.modelMenu === "open" && card === null) return { type: "menu-key", key: "escape" };
  if (k.key === "Escape" && ctx.busy) return { type: "stop" };
  if (k.key === "Escape" && ctx.auth === "signingIn") return { type: "cancel-sign-in" };
  if (k.key === "o" && ctx.canOpenClient) return { type: "open-client" };
  if (ctx.canOpenClient && /^[1-5]$/.test(k.key) && Number(k.key) <= (ctx.recent ?? 0)) return { type: "open-recent", index: Number(k.key) - 1 };
  return null;
}

/**
 * Which card the keys may act on: the active card of the state last drawn, and only after the frame it
 * was drawn in has been painted. The page calls `drawn()` each time it draws (inside the animation
 * frame callback), and `painted(generation)` from the next frame's callback; a card that changed in
 * between starts over. So a card that just arrived, or was just promoted when the one above it was
 * answered, cannot be answered by a key pressed before a person could have seen it.
 */
export class ShownCard {
  private card: ShownCardRef | null = null;
  private armed = false;
  private gen = 0;

  /** The active card of the state just drawn. Returns the generation to pass to `painted`. */
  drawn(card: ShownCardRef | null): number {
    // A card shown whole after "Show all" is a new picture too: it waits a frame like a new card.
    if (card?.approvalId !== this.card?.approvalId || card?.kind !== this.card?.kind || card?.clipped !== this.card?.clipped || card?.incomplete !== this.card?.incomplete ||
        card?.hasRejected !== this.card?.hasRejected) {
      this.card = card ? { ...card } : null;
      this.armed = false;
      this.gen++;
    }
    return this.gen;
  }

  /** The frame after a draw: what that draw showed is on screen now. */
  painted(generation: number): void {
    if (generation === this.gen) this.armed = true;
  }

  /** The card the keys may answer, or null (none shown, or not on screen for a full frame yet). */
  current(): ShownCardRef | null {
    return this.armed ? this.card : null;
  }

  /** A card is drawn but not yet on screen for a full frame. */
  get settling(): boolean {
    return this.card !== null && !this.armed;
  }
}
