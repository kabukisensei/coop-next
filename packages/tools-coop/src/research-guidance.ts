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
   - Call \`ask_user\` whenever a business rule, data-modeling grain, naming convention, environment target, or trade-off is genuinely ambiguous and materially changes the implementation.
   - Always present 2–5 concrete options with brief trade-offs and mark your recommended option.
`.trim();
