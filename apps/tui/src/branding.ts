export const HONEYCOMB_SPINNER = ["⬡", "⬢", "⬡", "◇"] as const;

export const KNOWN_SLASH_COMMANDS = [
  "/start",
  "/router",
  "/model",
  "/reasoning",
  "/schema-compare",
  "/deploy-brief",
  "/runbook",
  "/learn",
  "/spec",
  "/new-dimension",
  "/new-fact",
  "/dax-measure",
  "/coop-vibe",
  "/exit",
] as const;

export interface FooterFields {
  version: string;
  sessionName: string;
  branch?: string;
  model: string;
  phase: string;
  contextPct: number;
}

/** Formats the Cooptimize powerline footer using plain Unicode (no Nerd Fonts required). */
export function formatCoopFooter(f: FooterFields): string {
  const left = [
    `⬡ Cooptimize v${f.version}`,
    f.sessionName,
    ...(f.branch ? [f.branch] : []),
  ].join(" · ");
  const right = [`${f.model}`, `phase:${f.phase}`, `ctx ${Math.round(f.contextPct)}%`].join(
    " · ",
  );
  return `${left}   |   ${right}`;
}

/** Slash-command prefix safety filter ported from coop-powerline. */
export function filterSlashAutocomplete(input: string): string[] {
  if (!input.startsWith("/")) return [];
  const prefix = input.split(/\s+/)[0]?.toLowerCase() ?? "";
  return KNOWN_SLASH_COMMANDS.filter((cmd) => cmd.startsWith(prefix));
}
