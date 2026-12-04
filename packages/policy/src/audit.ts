import fs from "node:fs/promises";
import path from "node:path";
import type { AuditEntry } from "./types.ts";

/**
 * Appends one structured JSON line to guardrails-audit.jsonl.
 * Best-effort: logging errors never crash an already-decided enforcement path.
 */
export async function appendAuditEntry(auditLogPath: string, entry: AuditEntry): Promise<void> {
  try {
    await fs.mkdir(path.dirname(auditLogPath), { recursive: true });
    await fs.appendFile(auditLogPath, `${JSON.stringify(entry)}\n`, "utf8");
  } catch {
    // Best-effort audit logging per coop-guardrails design
  }
}
