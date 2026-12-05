/**
 * A pack value echoed in a message: JSON-quoted, with every control character escaped (JSON.stringify
 * leaves DEL, the C1 controls and the line/paragraph separators raw), and cut to 80 characters.
 */
export function shownValue(value: string): string {
  return JSON.stringify(value)
    .replace(/[\u007f-\u009f\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)
    .slice(0, 80);
}
