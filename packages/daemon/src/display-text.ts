/**
 * Text from outside (a catalog's model id, a settings note or fallback naming one) as a client draws it:
 * on one line, every character a person cannot see written out as `<U+XXXX>` (so a terminal never gets a
 * raw escape and a spoof shows), at most `max` characters. The desktop window has the same rule in its
 * own page (`apps/desktop/src/renderer/display-text.ts`, which cannot import a package); a test pins the
 * two to the same output for every code point.
 *
 * The hidden characters, by Unicode property: controls (Cc), format characters (Cf: direction marks,
 * overrides, isolates, zero-width characters, tags), line and paragraph separators (Zl, Zp), lone
 * surrogates (Cs), every space but the ASCII one (Zs), default-ignorables, variation selectors, Hangul
 * fillers and the Braille blank: the classes of the approval card.
 */
const HIDDEN_ON_ONE_LINE =
  /(?! )[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Zs}\p{Default_Ignorable_Code_Point}\p{Variation_Selector}\u{2800}\u{115F}\u{1160}\u{3164}\u{FFA0}]/gu;

/** Longest text drawn for one value, in characters (code points). */
export const DISPLAY_TEXT_MAX = 300;
/** Longest note (a sentence that may list a setting's ids), in characters. */
export const NOTE_TEXT_MAX = 1000;

export function displayText(text: string, max = DISPLAY_TEXT_MAX): string {
  const shown = String(text).replace(HIDDEN_ON_ONE_LINE, (c) => `<U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}>`);
  const chars = [...shown];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : shown;
}
