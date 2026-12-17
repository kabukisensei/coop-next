import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { GuardedReadError, readGuardedText } from "./guarded-read.ts";
import { isInside } from "./inside.ts";
import { localPathProblem } from "./project-file.ts";

/**
 * The team's standards library: the active articles of a coop-standards checkout (`coop sync` puts it
 * at `upstreamCheckoutDir(machineDir, "coop-standards")`). Read once when a session opens, so the
 * text the model sees stays the same for the whole session and the provider's prompt cache stays warm.
 */

/** Front matter every article must carry; an article missing one is skipped. */
export const STANDARDS_REQUIRED_FIELDS = ["id", "title", "domain", "layer", "artifact", "technology", "status"] as const;
const GIT_SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
/** Top-level folders of a coop-standards checkout that hold no articles for the agent. */
const SKIP_TOP_LEVEL = new Set(["deprecation", "standards", "scripts"]);
export const STANDARDS_MAX_ARTICLES = 500;
export const STANDARDS_MAX_ARTICLE_BYTES = 256 * 1024;
const MAX_DEPTH = 12;
const MAX_REF_BYTES = 1024;
const MAX_PACKED_REFS_BYTES = 1024 * 1024;
const DAX_ARTIFACTS = new Set(["dax_expression", "measure"]);
const DOMAIN_RE = /^[a-z][a-z0-9_]{0,63}$/;
const SOURCE_SYSTEM_RE = /^[a-z][a-z0-9_]{0,63}$/;

/** The domain that holds source-system articles (D365 tables, joins, exports). */
export const SOURCE_DOMAIN = "source";
/** The source systems a project serves when its pack names none. */
export const DEFAULT_SOURCE_SYSTEMS: readonly string[] = Object.freeze(["d365_fo", "d365_dataverse"]);

export interface StandardsArticle {
  /** Path inside the checkout, with `/` separators. */
  file: string;
  /** sha256 of the file with CRLF line endings normalised to LF. */
  sha256: string;
  id: string;
  title: string;
  /** The coop domain: `sql`, `dax`, `semantic_model`, `source`, or the article's own domain. */
  domain: string;
  /** The domain the article's front matter names (`powerbi` for both `dax` and `semantic_model`). */
  wikiDomain: string;
  layer: string;
  artifact: string;
  technology: string;
  /** The article text without its front matter. */
  body: string;
}

export interface StandardsLibrary {
  /** The checkout's directory. */
  root: string;
  /** The commit the checkout is at (`.git/HEAD`), when it can be read. */
  revision?: string | undefined;
  /** Active articles, sorted by path. Source articles the project does not use are left out. */
  articles: StandardsArticle[];
  /** The source systems source articles were chosen for. */
  sourceSystems: string[];
  /** Problems that switch nothing off: duplicate ids, skipped files. */
  warnings: string[];
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function scalar(after: string): string {
  const s = after.trim();
  if (!s || s[0] === "#") return "";
  if (s[0] === '"') {
    try {
      return JSON.parse(s.match(/^"(?:[^"\\]|\\.)*"/)?.[0] ?? '""') as string;
    } catch {
      return "";
    }
  }
  if (s[0] === "'") return (s.match(/^'((?:[^']|'')*)'/)?.[1] ?? "").replace(/''/g, "'");
  const marker = s.search(/[ \t]#/);
  return (marker < 0 ? s : s.slice(0, marker)).trim();
}

/** The flat `key: value` front matter of an article (one level, scalars only), and the text after it. */
export function parseFrontMatter(text: string): { fields: Record<string, string> | null; body: string } {
  const t = text.replace(/^﻿/, "");
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(t);
  if (!m) return { fields: null, body: t };
  const fields: Record<string, string> = {};
  for (const kv of m[1]!.matchAll(/(?:^|\n)([A-Za-z_][A-Za-z0-9_-]*):([^\n]*)/g)) {
    fields[kv[1]!] = scalar(kv[2]!);
  }
  return { fields, body: t.slice(m[0].length) };
}

/** The coop domain an article serves: `powerbi` splits into `dax` (expressions, measures) and `semantic_model`. */
export function coopDomainFor(fields: Record<string, string>): string {
  const domain = (fields.domain ?? "").toLowerCase();
  if (domain === "powerbi") return DAX_ARTIFACTS.has((fields.artifact ?? "").toLowerCase()) ? "dax" : "semantic_model";
  return domain;
}

/**
 * Whether a source article serves one of the project's source systems: its technology is one of them,
 * a prefix of one (`d365` serves `d365_fo` and `d365_dataverse`), or `agnostic`.
 */
export function sourceArticleFits(article: Pick<StandardsArticle, "technology">, systems: readonly string[]): boolean {
  const technology = article.technology.toLowerCase();
  return technology === "agnostic" || systems.some((system) => system === technology || system.startsWith(`${technology}_`));
}

/**
 * The source systems from a pack's `source_systems` value, as validated: lower case, de-duplicated,
 * `none` dropped. Absent: the D365 default.
 */
export function normalizeSourceSystems(systems: readonly string[] | undefined): string[] {
  if (systems === undefined) return [...DEFAULT_SOURCE_SYSTEMS];
  return [...new Set(systems.map((s) => s.trim().toLowerCase()).filter((s) => s !== "none" && SOURCE_SYSTEM_RE.test(s)))];
}

/** Whether a string is a valid source-system name (`d365_fo`, `salesforce`, ...) or `none`. */
export function isSourceSystemName(value: string): boolean {
  const s = value.trim().toLowerCase();
  return s === "none" || SOURCE_SYSTEM_RE.test(s);
}

async function readRevision(root: string): Promise<string | undefined> {
  const gitDir = path.join(root, ".git");
  try {
    const head = (await readGuardedText(path.join(gitDir, "HEAD"), [root], MAX_REF_BYTES)).trim();
    if (GIT_SHA.test(head)) return head;
    const ref = /^ref: (refs\/[A-Za-z0-9._/-]+)$/.exec(head)?.[1];
    if (!ref || ref.includes("..")) return undefined;
    const loose = await readGuardedText(path.join(gitDir, ref), [root], MAX_REF_BYTES).then((s) => s.trim(), () => undefined);
    if (loose !== undefined) return GIT_SHA.test(loose) ? loose : undefined;
    const packed = await readGuardedText(path.join(gitDir, "packed-refs"), [root], MAX_PACKED_REFS_BYTES).catch(() => "");
    for (const line of packed.split(/\r?\n/)) {
      const [sha, name] = line.split(" ");
      if (name === ref && sha && GIT_SHA.test(sha)) return sha;
    }
  } catch {
    // Not a git checkout (a copied folder, a test fixture): no revision.
  }
  return undefined;
}

function promptField(value: string, limit: number): string {
  return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim().slice(0, limit);
}

/**
 * Reads the active articles of a standards checkout. Only regular `.md` files inside the root are
 * read; links, dotfiles and the top-level `deprecation/`, `standards/` and `scripts/` folders are
 * skipped. Line endings are normalised before hashing, so a Windows checkout hashes the same.
 * Answers `undefined` when `root` does not exist (nothing synced yet).
 */
export async function loadStandardsLibrary(
  root: string,
  options: { sourceSystems?: readonly string[] | undefined } = {},
): Promise<StandardsLibrary | undefined> {
  if (localPathProblem(root)) return undefined;
  let base: string;
  try {
    base = await fs.realpath(root);
    if (!(await fs.stat(base)).isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  const sourceSystems = normalizeSourceSystems(options.sourceSystems);
  const warnings: string[] = [];
  const all: StandardsArticle[] = [];

  const walk = async (dir: string, depth: number): Promise<void> => {
    const real = await fs.realpath(dir);
    if (!isInside(base, real)) return;
    const entries = (await fs.readdir(real, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth === 0 && SKIP_TOP_LEVEL.has(entry.name.toLowerCase())) continue;
        if (depth < MAX_DEPTH) await walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile() || !/\.md$/i.test(entry.name)) continue;
      const file = path.relative(base, full).split(path.sep).join("/");
      let text: string;
      try {
        text = (await readGuardedText(full, [base], STANDARDS_MAX_ARTICLE_BYTES)).replace(/\r\n/g, "\n");
      } catch (error) {
        if (!(error instanceof GuardedReadError)) throw error;
        warnings.push(`skipped ${file}: ${error.message}`);
        continue;
      }
      const { fields, body } = parseFrontMatter(text);
      if (!fields) continue;
      for (const key of STANDARDS_REQUIRED_FIELDS) {
        const value = fields[key];
        if (!value) continue;
        fields[key] = key === "id" ? promptField(value, 128) :
          key === "title" ? promptField(value, 200) : promptField(value.toLowerCase(), 64);
      }
      if (!STANDARDS_REQUIRED_FIELDS.every((key) => fields[key])) continue;
      if (fields.status!.toLowerCase() !== "active") continue;
      const domain = coopDomainFor(fields);
      if (!DOMAIN_RE.test(domain)) continue;
      if (all.length >= STANDARDS_MAX_ARTICLES) throw new Error(`the standards library has more than ${STANDARDS_MAX_ARTICLES} active articles`);
      all.push({
        file,
        sha256: sha256(text),
        id: fields.id!,
        title: fields.title!,
        domain,
        wikiDomain: fields.domain!.toLowerCase(),
        layer: fields.layer!.toLowerCase(),
        artifact: fields.artifact!.toLowerCase(),
        technology: fields.technology!.toLowerCase(),
        body: body.trim(),
      });
    }
  };
  await walk(base, 0);
  all.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));

  // Duplicate ids (an editor's "make a copy") keep both files: which one is the original is a guess.
  const firstById = new Map<string, StandardsArticle>();
  for (const a of all) {
    const first = firstById.get(a.id);
    if (first) warnings.push(`duplicate article id ${a.id}: ${first.file} and ${a.file}`);
    else firstById.set(a.id, a);
  }
  const articles = all.filter((a) => a.domain !== SOURCE_DOMAIN || sourceArticleFits(a, sourceSystems));
  return { root: base, revision: await readRevision(base), articles, sourceSystems, warnings };
}

/** Limits on what one lookup returns, so a lookup never floods the context. */
export const STANDARDS_LOOKUP_MAX_ARTICLES = 6;
export const STANDARDS_ARTICLE_CHAR_LIMIT = 16_000;
export const STANDARDS_TOTAL_CHAR_LIMIT = 48_000;

export interface StandardsQuery {
  ids?: string[] | undefined;
  domain?: string | undefined;
  layer?: string | undefined;
  artifact?: string | undefined;
  technology?: string | undefined;
}

export interface StandardsLookupArticle {
  id: string;
  title: string;
  file: string;
  sha256: string;
  domain: string;
  layer: string;
  artifact: string;
  technology: string;
  text: string;
  truncated: boolean;
}

export interface StandardsLookupResult {
  revision?: string | undefined;
  articles: StandardsLookupArticle[];
  /** Ids asked for that no active article has. */
  unknownIds: string[];
  /** Matches left out by the limits: ask again by id for them. */
  omitted: { id: string; title: string }[];
}

/** Articles matching a query: by id (in the order asked), else every article matching all given fields. */
export function lookupStandards(library: StandardsLibrary, query: StandardsQuery): StandardsLookupResult {
  const lower = (v: string | undefined) => (v === undefined ? undefined : v.trim().toLowerCase());
  const unknownIds: string[] = [];
  let matches: StandardsArticle[];
  if (query.ids && query.ids.length > 0) {
    matches = [];
    for (const id of query.ids) {
      const hit = library.articles.filter((a) => a.id === id);
      if (hit.length === 0) unknownIds.push(id);
      for (const a of hit) if (!matches.includes(a)) matches.push(a);
    }
  } else {
    const domain = lower(query.domain);
    const layer = lower(query.layer);
    const artifact = lower(query.artifact);
    const technology = lower(query.technology);
    matches = library.articles.filter(
      (a) =>
        (domain === undefined || a.domain === domain || a.wikiDomain === domain) &&
        (layer === undefined || a.layer === layer) &&
        (artifact === undefined || a.artifact === artifact) &&
        (technology === undefined || a.technology === technology),
    );
  }
  const articles: StandardsLookupArticle[] = [];
  const omitted: { id: string; title: string }[] = [];
  let total = 0;
  for (const a of matches) {
    const room = Math.min(STANDARDS_ARTICLE_CHAR_LIMIT, STANDARDS_TOTAL_CHAR_LIMIT - total);
    if (articles.length >= STANDARDS_LOOKUP_MAX_ARTICLES || room < 1_000) {
      omitted.push({ id: a.id, title: a.title });
      continue;
    }
    const truncated = a.body.length > room;
    const text = truncated ? `${a.body.slice(0, room)}\n...[truncated]` : a.body;
    total += Math.min(a.body.length, room);
    articles.push({ id: a.id, title: a.title, file: a.file, sha256: a.sha256, domain: a.domain, layer: a.layer, artifact: a.artifact, technology: a.technology, text, truncated });
  }
  return { ...(library.revision ? { revision: library.revision } : {}), articles, unknownIds, omitted };
}
