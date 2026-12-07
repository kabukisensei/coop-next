import { changeSetHash, partsOf, sanitizeChangeText, type ChangeSet, type Hop } from "@coop/runtime";
import type { ChangeSetPreview } from "./protocol.ts";

export const MAX_CHANGE_FRAME_LINES = 400;
export const CHANGE_PART_SOFT_LINES = 200;
export const CHANGE_PART_HARD_LINES = 400;

/** Build a bounded wire object before splitting presentation parts or escaping text. */
export function previewChangeSet(set: ChangeSet): ChangeSetPreview {
  let remaining = MAX_CHANGE_FRAME_LINES;
  let omittedLines = 0;
  const bounded = {
    hash: set.hash,
    hops: set.hops.map((hop) => {
      const hunks = [];
      for (const hunk of hop.hunks) {
        const lines = Math.min(hunk.lines.length, remaining);
        omittedLines += hunk.lines.length - lines + (hunk.omitted ?? []).reduce((sum, gap) => sum + gap.count, 0);
        if (!lines) continue;
        remaining -= lines;
        const omitted = hunk.omitted?.filter((gap) => gap.at < lines || (lines === hunk.lines.length && gap.at === lines));
        hunks.push({ ...hunk, lines: hunk.lines.slice(0, lines), ...(omitted ? { omitted } : {}) });
      }
      return { ...hop, hunks };
    }),
  };
  return {
    hash: set.hash,
    omittedLines,
    hops: set.hops.map((hop) => {
      const { text: path, truncated } = sanitizeChangeText(hop.display);
      return {
        id: hopId(hop),
        path,
        ...(truncated ? { truncated } : {}),
        kind: hop.baseHash === null ? "create" : "modify",
        added: hop.added,
        removed: hop.removed,
        approximate: hop.hunks.some((hunk) => hunk.approximate),
        omitted: hop.hunks.reduce((sum, hunk) => sum + (hunk.omitted ?? []).reduce((count, gap) => count + gap.count, 0), 0),
        formatChange: hop.formatChange.map((value) => sanitizeChangeText(value)),
      };
    }),
    parts: partsOf(bounded, CHANGE_PART_SOFT_LINES, CHANGE_PART_HARD_LINES).map((part) => ({
      hopIds: part.hopIndexes.map((index) => hopId(set.hops[index]!)),
      ...(part.continued ? { continued: true } : {}),
      hunks: part.hunks.map(({ hopIndex, hunk }) => ({
        hopId: hopId(set.hops[hopIndex]!),
        ...hunk,
        lines: hunk.lines.map((line) => ({ ...line, ...sanitizeChangeText(line.text) })),
      })),
    })),
  };
}

export function hopId(hop: Hop): string {
  return changeSetHash([hop]);
}
