/**
 * Characters that change how text looks without being seen, by Unicode property rather than a
 * hand-kept list: controls (Cc, other than tab and line feed), format characters (Cf: direction marks,
 * embeddings, overrides, isolates, zero-width characters, tags, shorthand format controls), line and
 * paragraph separators (Zl, Zp), lone surrogates (Cs), every space other than the ASCII space (Zs:
 * no-break, en, em, thin, ideographic ...), default-ignorable characters (variation selectors, the
 * combining grapheme joiner, Hangul fillers, Mongolian selectors, ...), and the Braille blank.
 * Shared by the approval cards (renderer) and the attachment names (main and renderer).
 */
export const HIDDEN_CHARS =
  /(?![\t\n ])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Zs}\p{Default_Ignorable_Code_Point}\p{Variation_Selector}\u{2800}\u{115F}\u{1160}\u{3164}\u{FFA0}]/gu;

/** `text` with every hidden character written out as `<U+XXXX>`, and how many there were. */
export function writeOutHidden(text: string): { text: string; hidden: number } {
  let hidden = 0;
  const shown = text.replace(HIDDEN_CHARS, (c) => {
    hidden++;
    return `<U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}>`;
  });
  return { text: shown, hidden };
}

/** Longest attachment name shown, in characters (the daemon refuses names over 128). */
export const SHOWN_NAME_MAX = 160;

/**
 * An attachment's name as the window shows it: display text only, never a path. Tab and line feed are
 * written out too (a name is one line), as is every other hidden or direction-changing character, so a
 * name cannot pretend to end in another extension (`photo<U+202E>gnp.exe`). Cut to `SHOWN_NAME_MAX`.
 */
export function shownName(name: string): string {
  const flat = writeOutHidden(String(name)).text.replace(/[\t\n]/g, (c) => (c === "\t" ? "<U+0009>" : "<U+000A>"));
  const chars = [...flat];
  return chars.length > SHOWN_NAME_MAX ? `${chars.slice(0, SHOWN_NAME_MAX - 1).join("")}…` : flat;
}
