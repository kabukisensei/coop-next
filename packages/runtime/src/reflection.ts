import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

export interface ProposedLearning {
  id: string;
  ts: string;
  sessionId: string;
  targetFile: "memory.md" | ".coop/modeling-rules.md";
  proposedAddition: string;
  rationale: string;
  status: "pending" | "approved" | "rejected";
}

export interface ReflectionTurn {
  role: "user" | "assistant";
  text: string;
}

const CORRECTION_CUE =
  /\b(actually|no,|don't use|never use|always use|at this client|we prefix|we name|remember that)\b/i;

/**
 * Lightweight post-session heuristic/hook (designed to run with the local MLX reflector role)
 * that extracts candidate user corrections and queues them for human approval.
 * Never mutates .coop/modeling-rules.md directly.
 */
export function extractCandidateLearnings(
  sessionId: string,
  turns: ReflectionTurn[],
): ProposedLearning[] {
  const results: ProposedLearning[] = [];
  const now = new Date().toISOString();

  for (const turn of turns) {
    if (turn.role !== "user") continue;
    if (!CORRECTION_CUE.test(turn.text)) continue;

    const isModelingRule = /\b(prefix|naming|surrogate|grain|schema|view|vw_|dim_|fact_|dax|tmdl|sql)\b/i.test(
      turn.text,
    );

    results.push({
      id: `learn_${crypto.randomUUID().slice(0, 8)}`,
      ts: now,
      sessionId,
      targetFile: isModelingRule ? ".coop/modeling-rules.md" : "memory.md",
      proposedAddition: `- ${turn.text.trim()}`,
      rationale: "Extracted from explicit user correction during session.",
      status: "pending",
    });
  }

  return results;
}

export async function queueProposedLearnings(
  proposedLearningsPath: string,
  candidates: ProposedLearning[],
): Promise<number> {
  if (candidates.length === 0) return 0;
  await fs.mkdir(path.dirname(proposedLearningsPath), { recursive: true });
  const lines = candidates.map((c) => JSON.stringify(c)).join("\n") + "\n";
  await fs.appendFile(proposedLearningsPath, lines, "utf8");
  return candidates.length;
}

export async function listPendingLearnings(
  proposedLearningsPath: string,
): Promise<ProposedLearning[]> {
  try {
    const raw = await fs.readFile(proposedLearningsPath, "utf8");
    return raw
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as ProposedLearning)
      .filter((item) => item.status === "pending");
  } catch {
    return [];
  }
}
