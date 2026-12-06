import type { PendingApproval } from "@coop/daemon";
import { writeOutHidden } from "../shared/hidden-chars.ts";

/**
 * The request as it will run: a call whose only argument is a string `command` shows that command
 * verbatim; any other call shows all its arguments, exactly (so a `command` never hides a sibling such
 * as a target or an environment).
 */
export function requestText(approval: PendingApproval): string {
  const keys = Object.keys(approval.args);
  const command = approval.args.command;
  return keys.length === 1 && keys[0] === "command" && typeof command === "string" ? command : JSON.stringify(approval.args, null, 2);
}

/**
 * A request as the card shows it: every hidden character written out as `<U+XXXX>`, and how many there
 * were. The character classes are in `../shared/hidden-chars.ts` (attachment names use the same list).
 */
export function shownRequest(text: string): { text: string; hidden: number } {
  return writeOutHidden(text);
}

/** Above either, the card says how long the request is, so a person knows there is more to read. */
export const NOTICE_LINES = 12;
export const NOTICE_CHARS = 800;
/**
 * Up to both, a request is shown whole, in a box that never scrolls. Above either, the card shows its
 * first lines with a "Show all" control, and Approve waits until the person has shown it all.
 */
export const CLIP_LINES = 20;
export const CLIP_CHARS = 2000;
/** A run of this many blank lines, or more, is marked where it is. */
export const BLANK_RUN = 3;

export interface RequestSize {
  /** Lines, counting the last even when empty. */
  lines: number;
  /** Characters (code points) of the request as it runs. */
  chars: number;
  /** Over `NOTICE_LINES` or `NOTICE_CHARS`: the card says so above its buttons. */
  long: boolean;
  /** Over `CLIP_LINES` or `CLIP_CHARS`: the card shows the start, and Approve waits for "Show all". */
  clips: boolean;
}

export function requestSize(text: string): RequestSize {
  const lines = text.split("\n").length;
  const chars = [...text].length;
  return { lines, chars, long: lines > NOTICE_LINES || chars > NOTICE_CHARS, clips: lines > CLIP_LINES || chars > CLIP_CHARS };
}

/** Whether an approval's request is too long to show whole until the person asks for it. */
export function requestClips(approval: PendingApproval): boolean {
  return requestSize(requestText(approval)).clips;
}

/**
 * The shown text with a marker before every run of `BLANK_RUN` or more blank lines (empty, or only
 * spaces and tabs): text pieces and, between them, how many blank lines the run that follows holds.
 * The text pieces joined are the text exactly: nothing is collapsed.
 */
export function markBlankRuns(text: string): (string | number)[] {
  const lines = text.split("\n");
  const starts: number[] = [];
  lines.reduce((at, line) => (starts.push(at), at + line.length + 1), 0);
  const blank = (i: number) => /^[ \t]*$/.test(lines[i]!);
  const out: (string | number)[] = [];
  let from = 0;
  for (let i = 0; i < lines.length; ) {
    if (!blank(i)) {
      i++;
      continue;
    }
    let end = i;
    while (end < lines.length && blank(end)) end++;
    // The empty "line" after a final line feed is not a line anyone sees.
    const count = end - i - (end === lines.length && lines[end - 1] === "" ? 1 : 0);
    if (count >= BLANK_RUN) {
      if (starts[i]! > from) out.push(text.slice(from, starts[i]));
      out.push(count);
      from = starts[i]!;
    }
    i = end;
  }
  if (from < text.length) out.push(text.slice(from));
  return out;
}
