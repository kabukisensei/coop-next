import fs from "node:fs/promises";
import path from "node:path";
import {
  formatProfilePromptSnippet,
  type ResolvedScope,
  type SkillEntry,
} from "@coop/config";
import { RESEARCH_AND_DECISION_GUIDANCE } from "@coop/tools-coop";
import { renderCharter } from "./charter.ts";

export interface PromptBuildInput {
  scope: ResolvedScope;
  activeFiles?: string[];
  resolvedSkills?: SkillEntry[];
  /** Optional override for reading files in tests. */
  readOptionalFile?: (filePath: string) => Promise<string | null>;
}

async function defaultReadOptional(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

/**
 * Progressive disclosure filter: returns only skills relevant to the active file types
 * (e.g., TMDL/DAX skills when editing semantic models; T-SQL/Fabric skills for SQL).
 */
export function selectRelevantSkills(
  skills: SkillEntry[],
  activeFiles: string[],
): SkillEntry[] {
  if (activeFiles.length === 0) return [];
  const exts = new Set(activeFiles.map((f) => path.extname(f).toLowerCase()));
  return skills.filter((s) => {
    const name = s.name.toLowerCase();
    if ((exts.has(".tmdl") || exts.has(".dax") || exts.has(".bim") || exts.has(".pbir")) && /(pbi|powerbi|tmdl|dax|semantic|report)/.test(name)) {
      return true;
    }
    if (exts.has(".sql") && /(sql|fabric|warehouse|medallion|lineage)/.test(name)) {
      return true;
    }
    return false;
  });
}

/**
 * Assembles the per-turn system prompt from:
 * 1. Core governance, the operating charter (with the pack's additions), Microsoft Learn / web_fetch rules
 * 2. Sanitized coop-profile snippet
 * 3. Always-loaded .coop/architecture.md & .coop/modeling-rules.md
 * 4. Client memory.md (approved learnings only)
 * 5. Progressively matched skills
 */
export async function buildSystemPrompt(input: PromptBuildInput): Promise<string> {
  const readOpt = input.readOptionalFile ?? defaultReadOptional;
  const sections: string[] = [
    "You are Coop, Cooptimize's analytics-engineering coding agent.",
    "Always follow the 6-phase workflow: Discover & Impact -> Plan -> Approve -> Backup & Execute -> Verify -> Handoff.",
    `## Operating charter\n${renderCharter(input.scope.charterAdditions ?? [])}`,
    RESEARCH_AND_DECISION_GUIDANCE,
  ];

  const profileSnippet = formatProfilePromptSnippet(input.scope.userProfile);
  if (profileSnippet) sections.push(profileSnippet);

  const arch = await readOpt(path.join(input.scope.paths.repoDir, "architecture.md"));
  if (arch?.trim()) {
    sections.push(`## Client Architecture (.coop/architecture.md)\n${arch.trim()}`);
  }

  const rules = await readOpt(path.join(input.scope.paths.repoDir, "modeling-rules.md"));
  if (rules?.trim()) {
    sections.push(`## Client Modeling Rules (.coop/modeling-rules.md)\n${rules.trim()}`);
  }

  const memory = await readOpt(path.join(input.scope.paths.clientDir, "memory.md"));
  if (memory?.trim()) {
    sections.push(`## Approved Client Memory\n${memory.trim()}`);
  }

  const matchedSkills = selectRelevantSkills(
    input.resolvedSkills ?? [],
    input.activeFiles ?? [],
  );
  for (const skill of matchedSkills) {
    const content = await readOpt(skill.filePath);
    if (content?.trim()) {
      sections.push(`## Active Skill: ${skill.name} (${skill.trustTier})\n${content.trim()}`);
    }
  }

  return sections.join("\n\n");
}
