import type { PendingApproval } from "@coop/daemon";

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
 * Characters that change how a request looks without being seen, by Unicode property rather than a
 * hand-kept list: controls (Cc, other than tab and line feed), format characters (Cf: direction marks,
 * embeddings, overrides, isolates, zero-width characters, tags, shorthand format controls), line and
 * paragraph separators (Zl, Zp), lone surrogates (Cs), every space other than the ASCII space (Zs:
 * no-break, en, em, thin, ideographic ...), default-ignorable characters (variation selectors, the
 * combining grapheme joiner, Hangul fillers, Mongolian selectors, ...), and the Braille blank.
 */
const HIDDEN_CHARS =
  /(?![\t\n ])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Zs}\p{Default_Ignorable_Code_Point}\p{Variation_Selector}\u{2800}\u{115F}\u{1160}\u{3164}\u{FFA0}]/gu;

/** A request as the card shows it: every hidden character written out as `<U+XXXX>`, and how many there were. */
export function shownRequest(text: string): { text: string; hidden: number } {
  let hidden = 0;
  const shown = text.replace(HIDDEN_CHARS, (c) => {
    hidden++;
    return `<U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}>`;
  });
  return { text: shown, hidden };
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
