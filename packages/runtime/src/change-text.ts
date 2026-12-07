export const MAX_CHANGE_TEXT_CHARS = 2_000;

const invisible = /(?! )[\p{Zs}\u{2800}\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}]/gu;

export function sanitizeChangeText(input: string, preserveTabs = false): { text: string; truncated?: true } {
  const prefix = input.slice(0, MAX_CHANGE_TEXT_CHARS);
  const visible = prefix.replace(invisible, (char) => preserveTabs && char === "\t" ? char : `<U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}>`);
  if (input.length === prefix.length && visible.length <= MAX_CHANGE_TEXT_CHARS) return { text: visible };
  const end = MAX_CHANGE_TEXT_CHARS - 3;
  return { text: visible.slice(0, end).replace(/[\uD800-\uDBFF]$/, "") + "...", truncated: true };
}
