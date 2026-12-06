/**
 * Core system-prompt instruction block injected by @coop/runtime so the agent
 * verifies unknowns via Microsoft Learn / web_fetch and escalates real decisions via ask_user.
 */
export const RESEARCH_AND_DECISION_GUIDANCE = `
Research & Decision Rules:
1. Never guess Microsoft Fabric, T-SQL, DAX, TMDL, Power BI, Azure CLI, or D365 syntax or limits.
   - For Microsoft products and APIs, query the \`microsoft-learn\` MCP tools first.
   - For public repositories, release notes, or third-party docs, use \`web_fetch\` on the exact HTTPS URL.
2. Separate technical lookups from user decisions:
   - Look up factual or technical unknowns yourself before asking.
   - Call \`ask_user\` only as the operating charter allows: a conflict, an outcome-changing ambiguity inspection cannot resolve, or a decision that belongs to the person. Give a \`kind\`, one question, 1-4 options with exactly one recommended (first), each saying what it implies.
`.trim();
