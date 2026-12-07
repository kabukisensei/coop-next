/**
 * Text from outside the window (a catalog's model id, a settings note or fallback naming one) as the
 * window draws it: on one line, every character a person cannot see written out as `<U+XXXX>`, at most
 * `max` characters. The same rule as `displayText` in `@coop/daemon`, which the terminal client uses; a
 * test pins the two to the same output for every code point. (This page loads only its own files, so it
 * cannot import the package.)
 */

/**
 * Characters that change how text looks without being seen, by Unicode property rather than a
 * hand-kept list: controls (Cc), format characters (Cf: direction marks, embeddings, overrides,
 * isolates, zero-width characters, tags), line and paragraph separators (Zl, Zp), lone surrogates (Cs),
 * spaces (Zs; the caller keeps the ASCII space), default-ignorable characters (variation selectors, the
 * combining grapheme joiner, Hangul fillers, Mongolian selectors, ...), and the Braille blank. The
 * approval card and the attachment names use the same characters from `../shared/hidden-chars.ts`; a
 * test pins the two lists to each other for every code point.
 */
export const HIDDEN_CLASS =
  "\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}\\p{Cs}\\p{Zs}\\p{Default_Ignorable_Code_Point}\\p{Variation_Selector}\\u{2800}\\u{115F}\\u{1160}\\u{3164}\\u{FFA0}";

/** On one line nothing but the ASCII space is kept: a tab or a line break is written out too. */
const HIDDEN_ON_ONE_LINE = new RegExp(`(?! )[${HIDDEN_CLASS}]`, "gu");

/** Longest text drawn for one value, in characters (code points). */
export const DISPLAY_TEXT_MAX = 300;
/** Longest note (a sentence that may list a setting's ids), in characters. */
export const NOTE_TEXT_MAX = 1000;

export function displayText(text: string, max = DISPLAY_TEXT_MAX): string {
  const shown = String(text).replace(HIDDEN_ON_ONE_LINE, (c) => `<U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}>`);
  const chars = [...shown];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : shown;
}
