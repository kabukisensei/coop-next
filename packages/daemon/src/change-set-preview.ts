import { changeSetHash, partsOf, sanitizeChangeText, type ChangeSet, type ChangeSetChecks, type Hop } from "@coop/runtime";
import type { ChangeSetCheckPreview, ChangeSetPreview } from "./protocol.ts";

// Total hunk lines per approval, including context.
export const MAX_CHANGE_FRAME_LINES = 3_000;
// Leave room for approval metadata and the rest of a reconnect snapshot.
export const MAX_CHANGE_FRAME_BYTES = 1_500_000;
export const CHANGE_PART_SOFT_LINES = 200;
export const CHANGE_PART_HARD_LINES = 400;

/** Build a bounded wire object before splitting presentation parts or escaping text. */
export function previewChangeSet(set: ChangeSet, checks?: ChangeSetChecks): ChangeSetPreview {
  let remaining = MAX_CHANGE_FRAME_LINES;
  let omittedLines = 0;
  let hasGap = false;
  let truncatedText = false;
  function wireText(value: string, preserveTabs = false) {
    const text = sanitizeChangeText(value, preserveTabs);
    if (text.truncated) truncatedText = true;
    return text;
  }
  const bounded = {
    hash: set.hash,
    hops: set.hops.map((hop) => {
      const hunks = [];
      for (const hunk of hop.hunks) {
        const lines = Math.min(hunk.lines.length, remaining);
        if (hunk.omitted?.length) hasGap = true;
        omittedLines += hunk.lines.length - lines + (hunk.omitted ?? []).reduce((sum, gap) => sum + gap.count, 0);
        if (!lines) continue;
        remaining -= lines;
        const omitted = hunk.omitted?.filter((gap) => gap.at < lines || (lines === hunk.lines.length && gap.at === lines));
        hunks.push({ ...hunk, lines: hunk.lines.slice(0, lines), ...(omitted ? { omitted } : {}) });
      }
      return { ...hop, hunks };
    }),
  };
  const hops: ChangeSetPreview["hops"] = set.hops.map((hop) => {
    const { text: path, truncated } = wireText(hop.display);
    return {
      id: hopId(hop),
      path,
      ...(truncated ? { truncated } : {}),
      kind: hop.baseHash === null ? "create" : "modify",
      added: hop.added,
      removed: hop.removed,
      approximate: hop.hunks.some((hunk) => hunk.approximate),
      omitted: hop.hunks.reduce((sum, hunk) => sum + (hunk.omitted ?? []).reduce((count, gap) => count + gap.count, 0), 0),
      formatChange: hop.formatChange.map((value) => wireText(value)),
    };
  });
  const parts: ChangeSetPreview["parts"] = partsOf(bounded, CHANGE_PART_SOFT_LINES, CHANGE_PART_HARD_LINES).map((part) => ({
    hopIds: part.hopIndexes.map((index) => hopId(set.hops[index]!)),
    ...(part.continued ? { continued: true } : {}),
    hunks: part.hunks.map(({ hopIndex, hunk }) => ({
      hopId: hopId(set.hops[hopIndex]!),
      ...hunk,
      lines: hunk.lines.map((line) => ({ ...line, ...wireText(line.text, true) })),
    })),
  }));
  // Checks of another set (a stale result) are never shown on this one.
  const wireChecks = checks && checks.hash === set.hash && checks.checks.length ? checks.checks.map(checkPreview) : undefined;
  const preview = {
    hash: set.hash, omittedLines,
    ...(wireChecks ? { checks: wireChecks } : {}),
    complete: omittedLines === 0 && !hasGap && !truncatedText && set.hops.every((hop) => hop.kind !== "binary"),
    hops, parts,
  };
  if (preview.complete && Buffer.byteLength(JSON.stringify(preview), "utf8") > MAX_CHANGE_FRAME_BYTES) {
    preview.complete = false;
  }
  return preview;
}

function checkPreview(check: ChangeSetChecks["checks"][number]): ChangeSetCheckPreview {
  return {
    id: sanitizeChangeText(check.id).text,
    label: sanitizeChangeText(check.label).text,
    status: check.status,
    summary: sanitizeChangeText(check.summary),
    findings: check.findings.map((f) => ({
      path: sanitizeChangeText(f.path),
      ...(f.line !== undefined ? { line: f.line } : {}),
      severity: f.severity,
      message: sanitizeChangeText(f.message),
    })),
    ...(check.omittedFindings ? { omittedFindings: check.omittedFindings } : {}),
  };
}

export function hopId(hop: Hop): string {
  return changeSetHash([hop]);
}
