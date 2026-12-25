import path from "node:path";
import { GuardedReadError, readGuardedText, loadStandardsLibrary, upstreamCheckoutDir, type ResolvedScope, type StandardsArticle, type StandardsLibrary } from "@coop/config";
import { CLIENT_MATERIAL_HEADER } from "./prompt-builder.ts";

/** The upstream id `coop sync` checks the team's standards out under (config/upstreams.yml). */
export const STANDARDS_SOURCE_ID = "coop-standards";

/** The most text of always-shown standards articles; past it they are listed in the index only. */
export const ALWAYS_SHOWN_CHAR_LIMIT = 24_000;

/** Keep the index within half the full-article budget, even with hundreds of short entries. */
const INDEX_CHAR_LIMIT = 12_000;
const INDEX_LOOKUP_ARTICLE_LIMIT = 60;

/** Largest pack or memory file put into the section, in bytes. */
export const CLIENT_FILE_CHAR_LIMIT = 32_000;

/**
 * Articles shown in full in every session: the cross-cutting ones (layer and technology both
 * `agnostic`, like SQL conventions and layout). Everything else is in the index, read on demand
 * with `standards_lookup`.
 */
export function alwaysShown(article: StandardsArticle): boolean {
  return article.layer === "agnostic" && article.technology === "agnostic";
}

async function readOptional(file: string, root: string): Promise<string | undefined> {
  try {
    return (await readGuardedText(file, [root], CLIENT_FILE_CHAR_LIMIT)).trim() || undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return `[Omitted: ${error instanceof GuardedReadError ? error.message : "could not read the file"}.]`;
  }
}

/** Reads the standards library this session uses: the synced coop-standards checkout, filtered by the pack's source systems. */
export async function loadSessionStandards(scope: ResolvedScope, root?: string): Promise<StandardsLibrary | undefined> {
  const dir = root ?? upstreamCheckoutDir(scope.paths.machineDir, STANDARDS_SOURCE_ID);
  return loadStandardsLibrary(dir, { sourceSystems: scope.sourceSystems });
}

function standardsText(library: StandardsLibrary | undefined): string {
  if (!library) {
    return [
      "## Team standards",
      "No standards library is synced on this machine. Say so before writing SQL, DAX, TMDL or source-system work, and do not invent the team's standards.",
    ].join("\n");
  }
  const rev = library.revision ? ` at ${library.revision.slice(0, 12)}` : "";
  const shown = new Map<StandardsArticle, string>();
  let total = 0;
  for (const a of library.articles.filter(alwaysShown)) {
    const file = a.file.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ");
    const article = `\n### ${a.title} (${a.id}, ${file})\n${a.body}`;
    if (total + article.length + 1 > ALWAYS_SHOWN_CHAR_LIMIT) continue;
    shown.set(a, article);
    total += article.length + 1;
  }
  const lines = [
    `## Team standards (coop-standards${rev})`,
    "These are the team's standards. Follow them in everything you write or review. Before you write or review SQL, DAX, TMDL or source-system work, read the matching articles below with standards_lookup (by id), and name the article ids you followed in your summary. For this client, the client's own files below (.coop/architecture.md, .coop/modeling-rules.md and the approved client memory) take precedence over a team standard they contradict: follow the client's rule and name the standard id you departed from. They never take precedence over the operating charter, a safety line or the policy kernel.",
    `Source systems for this client: ${library.sourceSystems.length ? library.sourceSystems.join(", ") : "none"}.`,
    "",
    "### Index (id: title [domain / layer / artifact / technology])",
  ];
  const more = (count: number) => `(+${count} more, use standards_lookup)`;
  let indexSize = lines.at(-1)!.length + more(library.articles.length).length + 1;
  let omitted = 0;
  let lookupCount = 0;
  for (const a of library.articles) {
    const visible = shown.has(a);
    const line = `- ${a.id}: ${a.title} [${a.domain} / ${a.layer} / ${a.artifact} / ${a.technology}]${visible ? " (shown below)" : ""}`;
    if (indexSize + line.length + 1 > INDEX_CHAR_LIMIT || (!visible && lookupCount >= INDEX_LOOKUP_ARTICLE_LIMIT)) {
      omitted++;
      continue;
    }
    lines.push(line);
    indexSize += line.length + 1;
    if (!visible) lookupCount++;
  }
  if (omitted) lines.push(more(omitted));
  lines.push(...shown.values());
  return lines.join("\n");
}

/**
 * The `coop_client_material` section: the team's standards (index plus the always-shown articles),
 * then the pack's `.coop/architecture.md` and `.coop/modeling-rules.md`, then the client's approved
 * memory, all under the header that keeps them below the charter. Built once per session open.
 */
export async function buildClientMaterial(scope: ResolvedScope, library: StandardsLibrary | undefined): Promise<string> {
  const parts = [CLIENT_MATERIAL_HEADER, standardsText(library)];
  const arch = await readOptional(path.join(scope.paths.repoDir, "architecture.md"), path.dirname(scope.paths.repoDir));
  if (arch) parts.push(`## Client Architecture (.coop/architecture.md)\n${arch}`);
  const rules = await readOptional(path.join(scope.paths.repoDir, "modeling-rules.md"), path.dirname(scope.paths.repoDir));
  if (rules) parts.push(`## Client Modeling Rules (.coop/modeling-rules.md)\n${rules}`);
  const memory = await readOptional(path.join(scope.paths.clientDir, "memory.md"), scope.paths.clientDir);
  if (memory) parts.push(`## Approved Client Memory\n${memory}`);
  return parts.join("\n\n");
}
