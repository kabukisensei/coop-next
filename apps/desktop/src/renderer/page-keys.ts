import { commandForKey, ShownCard, type Command, type FocusZone, type KeyContext, type KeyInput } from "./keys.ts";
import { activeCard, approvalKind, pendingCard, shownWhole, type ViewState } from "./state.ts";

/**
 * The page's key and answer glue, kept out of app.ts (which binds to the DOM on import) so it is
 * tested as the page runs it: what was drawn, which card the keys may act on, the command a key
 * press runs, and whether an answer may be sent.
 */
export class PageKeys {
  private readonly shown = new ShownCard();
  private drawnState: ViewState | null = null;

  /**
   * The page drew `state` in this animation frame (`open`: a session's stream was drawn, not the
   * gate). Returns the generation to pass to `painted` from the next frame.
   */
  drew(state: ViewState, open: boolean): number {
    this.drawnState = open ? state : null;
    return this.shown.drawn(open ? activeCard(state) : null);
  }

  /** The frame after a draw: what that draw showed is on screen now. */
  painted(generation: number): void {
    this.shown.painted(generation);
  }

  /** A card was drawn and has not been on screen for a full frame yet. */
  get settling(): boolean {
    return this.shown.settling;
  }

  /** The id of the card the keys may answer now, or "" (the page's `data-keys-for`). */
  keysFor(): string {
    return this.shown.current()?.approvalId ?? "";
  }

  /**
   * The command a key press runs. The card is the one painted as active, never the live state's.
   * `more`: the remembered folders the first-run card offers, the sign-in state's name, whether a
   * dialog is on top, and whether files may be attached.
   */
  command(k: KeyInput, focus: FocusZone, live: ViewState, canOpenClient: boolean, more: Pick<KeyContext, "recent" | "auth" | "modelMenu" | "dialog" | "canAttach"> = {}): Command | null {
    return commandForKey(k, { focus, card: this.shown.current(), settling: this.shown.settling, busy: live.busy, canOpenClient, ...more });
  }

  /**
   * Whether an answer (a key's or a click's) may be sent: the card is drawn and still waiting, and an
   * approval also needs the card, as drawn, to have shown the whole request.
   */
  mayAnswer(cmd: Command, live: ViewState): boolean {
    switch (cmd.type) {
      case "approve":
      case "deny":
      case "decline":
      case "review-all":
      case "review-approve":
      case "review-reject": {
        const drawn = pendingCard(this.drawnState, cmd.approvalId);
        const current = pendingCard(live, cmd.approvalId);
        if (!drawn || !current) return false;
        const kind = approvalKind(drawn.approval);
        if (kind !== approvalKind(current.approval)) return false;
        if (cmd.type === "decline") return kind === "prod";
        if (cmd.type === "approve" || cmd.type === "deny") {
          return kind === "approval" && (cmd.type === "deny" || shownWhole(this.drawnState, cmd.approvalId));
        }
        if (kind !== "change-set" || drawn.approval.changeSet !== current.approval.changeSet) return false;
        if (cmd.type === "review-reject") return true;
        if (cmd.type === "review-all" && (drawn.review?.rejected?.length || current.review?.rejected?.length)) return false;
        if (cmd.type === "review-approve" && drawn.review?.rejected !== current.review?.rejected) return false;
        return drawn.approval.changeSet?.complete === true;
      }
      default:
        return true;
    }
  }
}
