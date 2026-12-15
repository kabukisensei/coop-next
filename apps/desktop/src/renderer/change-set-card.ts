import type { ApprovalDecisionBody, ChangeSetDecisionResult, ChangeSetPreview } from "@coop/daemon";

export const REVIEW_COMMENT_MAX = 2_000;
export const INCOMPLETE_REVIEW = "The full change set is unavailable. It cannot be approved.";

export type ReviewDecision = "review-approve" | "review-all" | "review-reject";

function selectedIds(set: ChangeSetPreview, rejected: readonly string[]): string[] {
  return set.hops.filter((hop) => rejected.includes(hop.id)).map((hop) => hop.id);
}

function diffLineEndings(hunks: ChangeSetPreview["parts"][number]["hunks"]): string {
  const old = new Set<string>();
  const next = new Set<string>();
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (!line.eol || line.op === "ctx") continue;
      (line.op === "del" ? old : next).add(line.eol === "none" ? "no newline" : line.eol.toUpperCase());
    }
  }
  const before = [...old].sort().join(", ");
  const after = [...next].sort().join(", ");
  if (before && after && before !== after) return `Line endings: ${before} → ${after}`;
  return before || after;
}

const CHECK_STATUS: Record<NonNullable<ChangeSetPreview["checks"]>[number]["status"], string> = {
  pass: "passed",
  warn: "warnings",
  fail: "failed",
  skipped: "not run",
  error: "could not run",
};

/** The verify step's checks as card rows: a heading line, its summary, then each finding. */
export function checkRows(set: ChangeSetPreview) {
  return (set.checks ?? []).map((check) => ({
    id: check.id,
    status: check.status,
    heading: `${check.label}: ${CHECK_STATUS[check.status]}`,
    summary: check.summary.text,
    findings: check.findings.map((f) => ({
      severity: f.severity,
      where: f.line !== undefined ? `${f.path.text}:${f.line}` : f.path.text,
      message: f.message.text,
    })),
    more: check.omittedFindings ? `${check.omittedFindings} more not shown` : "",
  }));
}

export function changeSetCard(set: ChangeSetPreview, rejected: readonly string[] = [], expanded: readonly string[] = []) {
  const rejectedHopIds = selectedIds(set, rejected);
  const files = set.hops.length;
  const kept = files - rejectedHopIds.length;
  return {
    files,
    added: set.hops.reduce((count, hop) => count + hop.added, 0),
    removed: set.hops.reduce((count, hop) => count + hop.removed, 0),
    label: kept === 0 ? "Reject all" : kept === files ? "Approve all" : `Approve ${kept} of ${files}`,
    kept,
    rejectedHopIds,
    checks: checkRows(set),
    hops: set.hops.map((hop) => {
      const hunks = set.parts.flatMap((part) => part.hunks.filter((hunk) => hunk.hopId === hop.id));
      return {
        ...hop, hunks,
        lineEndings: diffLineEndings(hunks),
        rejected: rejectedHopIds.includes(hop.id),
        folded: hop.added + hop.removed > 60 && !expanded.includes(hop.id),
      };
    }),
  };
}

export function reviewDecisionBody(
  set: ChangeSetPreview, decision: ReviewDecision, rejected: readonly string[], comment: string,
): ApprovalDecisionBody | undefined {
  const rejectedHopIds = decision === "review-approve" ? selectedIds(set, rejected) : [];
  const approved = decision !== "review-reject" && rejectedHopIds.length < set.hops.length;
  if (approved && !set.complete) return undefined;
  return {
    approved,
    changeSetHash: set.hash,
    ...(approved && rejectedHopIds.length ? { rejectedHopIds } : {}),
    ...(comment ? { comment: comment.slice(0, REVIEW_COMMENT_MAX) } : {}),
  };
}

export function reviewOutcome(set: ChangeSetPreview, result: ChangeSetDecisionResult): string {
  const path = (id: string) => set.hops.find((hop) => hop.id === id)?.path ?? id;
  const files = set.hops.length;
  switch (result.outcome) {
    case "applied":
      return `applied ${files} ${files === 1 ? "file" : "files"}`;
    case "rejected":
      return "rejected";
    case "revised":
      return `${files - (result.rejectedHopIds?.length ?? 0)} of ${files} files kept; coop was told what you changed`;
    case "preflight_failed": {
      const detail = [result.failedHopId && path(result.failedHopId), result.reason?.text].filter(Boolean).join(" · ");
      return `not applied: ${detail || "preflight failed"}; coop was told to restage them; nothing was written`;
    }
    case "write_failed": {
      const restored = result.restoredHopIds?.map(path).join(", ");
      const failures = result.rollbackFailures?.map(({ path, reason }) => `${path.text}: ${reason.text}`).join("; ");
      const detail = result.failedHopId ? ` · failed file: ${path(result.failedHopId)}` : "";
      const reason = result.reason ? ` · ${result.reason.text}` : "";
      const omitted = result.omittedRollbackFailures ? ` · ${result.omittedRollbackFailures} more rollback failures` : "";
      if (failures || result.omittedRollbackFailures) {
        return `write failed; rollback had errors: ${failures || "details omitted"}${omitted} · ${restored ? `restored: ${restored}` : "no files restored"}${detail}${reason}`;
      }
      return `write failed and was rolled back: ${restored || "no files restored"}${detail}${reason}`;
    }
  }
}
