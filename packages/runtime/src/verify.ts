import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { localPathProblem, type Catalog, type JoinMap } from "@coop/config";
import { isPathInside, isSecretFile, realPathOfNearestAncestor } from "@coop/policy";
import { checkSqlAgainstCatalog, checkSqlJoins, extractSqlNames, normalizeRepoPath, type SpecStore } from "@coop/tools-coop";
import { MAX_FILE_BYTES, type ChangeSet, type Hop } from "./change-set.ts";

/**
 * The verify step: deterministic checks that run on every staged change set before the person
 * sees its review card, so the card shows what passed and what did not. A check never writes
 * to the repository and never decides for the person; a check that cannot run says so.
 */

export type CheckStatus = "pass" | "warn" | "fail" | "skipped" | "error";

export interface CheckFinding {
  /** The hop's display path. */
  path: string;
  line?: number | undefined;
  severity: "error" | "warning" | "info";
  message: string;
}

export interface ChangeSetCheck {
  id: string;
  label: string;
  status: CheckStatus;
  /** One line for the card. */
  summary: string;
  findings: CheckFinding[];
  /** Findings left out past `MAX_CHECK_FINDINGS`. */
  omittedFindings?: number | undefined;
}

export interface ChangeSetChecks {
  /** The change set the checks ran on. */
  hash: string;
  checks: ChangeSetCheck[];
}

export interface ChangeSetVerifier {
  id: string;
  label: string;
  /** Whether a hop is this check's business (by extension, say). */
  applies(hop: Hop): boolean;
  /** Runs on the hops it applies to; never on an empty list. */
  run(hops: Hop[], set: ChangeSet, signal: AbortSignal): Promise<{ status?: CheckStatus | undefined; summary: string; findings: CheckFinding[] }>;
}

const MAX_CHANGE_SET_CHECKS = 16;
export const MAX_CHECK_FINDINGS = 100;
export const VERIFY_TIMEOUT_MS = 60_000;

function statusOf(findings: readonly CheckFinding[]): CheckStatus {
  if (findings.some((f) => f.severity === "error")) return "fail";
  if (findings.some((f) => f.severity === "warning")) return "warn";
  return "pass";
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Runs each verifier that applies to the set, side by side, each bounded by a timeout. */
export async function verifyChangeSet(
  set: ChangeSet,
  verifiers: readonly ChangeSetVerifier[],
  options: { timeoutMs?: number; signal?: AbortSignal | undefined } = {},
): Promise<ChangeSetChecks> {
  const timeoutMs = options.timeoutMs ?? VERIFY_TIMEOUT_MS;
  const limited = verifiers.length > MAX_CHANGE_SET_CHECKS;
  const selected = limited ? verifiers.slice(0, MAX_CHANGE_SET_CHECKS - 1) : verifiers;
  const checks = await Promise.all(
    selected.map(async (v): Promise<ChangeSetCheck | undefined> => {
      const hops = set.hops.filter((hop) => hop.kind !== "binary" && v.applies(hop));
      if (hops.length === 0) return undefined;
      if (hops.some((hop) => hop.afterBytes.byteLength > MAX_FILE_BYTES)) {
        return { id: v.id, label: v.label, status: "error", summary: "The check exceeded the staging file size limit.", findings: [] };
      }
      let timer: NodeJS.Timeout | undefined;
      const timeout = new AbortController();
      const signal = options.signal ? AbortSignal.any([options.signal, timeout.signal]) : timeout.signal;
      try {
        signal.throwIfAborted();
        const result = await Promise.race([
          v.run(hops, set, signal),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              const error = new Error(`did not finish within ${Math.round(timeoutMs / 1000)} seconds`);
              reject(error);
              timeout.abort(error);
            }, timeoutMs);
          }),
        ]);
        const findings = result.findings.slice(0, MAX_CHECK_FINDINGS);
        return {
          id: v.id,
          label: v.label,
          status: result.status ?? statusOf(result.findings),
          summary: result.summary,
          findings,
          ...(result.findings.length > findings.length ? { omittedFindings: result.findings.length - findings.length } : {}),
        };
      } catch (error) {
        return { id: v.id, label: v.label, status: "error", summary: `The check could not run: ${error instanceof Error ? error.message : String(error)}`, findings: [] };
      } finally {
        if (timer) clearTimeout(timer);
      }
    }),
  );
  if (limited) checks.push({
    id: "verify_limit", label: "Checks", status: "error",
    summary: `${verifiers.length - selected.length} checks were omitted because too many verifiers were configured.`,
    findings: [],
  });
  return { hash: set.hash, checks: checks.filter((c): c is ChangeSetCheck => !!c) };
}

function afterText(hop: Hop): string {
  return hop.after ?? new TextDecoder().decode(hop.afterBytes);
}

/**
 * Names and joins in staged `.sql` files: every source table and column against the client's
 * metadata catalog, and every join against the team's join map. Either half runs alone.
 */
export function sqlCatalogVerifier(input: { catalog?: Catalog | undefined; catalogProblem?: string | undefined; joins?: JoinMap | undefined }): ChangeSetVerifier {
  const { catalog, catalogProblem, joins } = input;
  const hasJoins = !!joins && joins.relations.length > 0;
  return {
    id: "sql_catalog",
    label: "SQL names and joins",
    applies: (hop) => /\.sql$/i.test(hop.path),
    async run(hops) {
      if (catalogProblem !== undefined) {
        return { status: "error", summary: `The metadata catalog could not be read (${catalogProblem}).`, findings: [] };
      }
      if (!catalog && !hasJoins) {
        return {
          status: "skipped",
          summary: "No metadata catalog for this client and no join map on this machine.",
          findings: [],
        };
      }
      const findings: CheckFinding[] = [];
      let tables = 0;
      let columns = 0;
      let joined = 0;
      let unchecked = 0;
      let uncheckedJoins = 0;
      let dynamic = 0;
      for (const hop of hops) {
        const sql = afterText(hop);
        if (/\bexec(?:ute)?(?:\s*\(|\s+(?:sys\.)?sp_executesql\b)/i.test(sql)) dynamic++;
        if (catalog) {
          const r = checkSqlAgainstCatalog(sql, catalog);
          tables += r.checkedTables;
          columns += r.checkedColumns;
          unchecked += r.unchecked;
          for (const p of r.problems) {
            const hint = p.didYouMean?.length ? ` (did you mean ${p.didYouMean.join(", ")}?)` : "";
            findings.push({ path: hop.display, line: p.line, severity: p.severity, message: `${p.kind.replace(/_/g, " ")}: ${p.name}${hint}` });
          }
        }
        if (hasJoins) {
          const r = checkSqlJoins(sql, joins!, catalog);
          joined += r.checkedJoins;
          uncheckedJoins += r.uncheckedJoins;
          for (const p of r.problems) {
            const detail = p.missing?.length ? `; missing ${p.missing.join(" and ")}` : p.expected?.length ? `; the map lists ${p.expected.join(" or ")}` : "";
            findings.push({ path: hop.display, line: p.line, severity: p.severity, message: `${p.kind.replace(/_/g, " ")}: ${p.name}${detail}` });
          }
        }
      }
      findings.sort((a, b) => (a.path === b.path ? (a.line ?? 0) - (b.line ?? 0) : a.path < b.path ? -1 : 1));
      const errors = findings.filter((f) => f.severity === "error").length;
      const warnings = findings.filter((f) => f.severity === "warning").length;
      const checked = [catalog && `${plural(tables, "table")}, ${plural(columns, "column")}`, hasJoins && plural(joined, "join")].filter(Boolean).join(" and ");
      const counts = errors || warnings ? `${plural(errors, "error")}, ${plural(warnings, "warning")}` : "no problems";
      const missing = !catalog ? "; no metadata catalog, so names were not checked" : !hasJoins ? "; no join map, so joins were not checked" : "";
      const limits = [
        unchecked > 0 && `${plural(unchecked, "name reference")} left unchecked`,
        uncheckedJoins > 0 && `${plural(uncheckedJoins, "join")} left unchecked`,
        dynamic > 0 && `dynamic SQL in ${plural(dynamic, "file")} left unchecked`,
      ].filter(Boolean);
      let status = statusOf(findings);
      if (status === "pass") {
        if (dynamic > 0) status = "warn";
        else if (tables + columns + joined === 0) status = "skipped";
        else if (missing || limits.length > 0) status = "warn";
      }
      return { status, summary: `${plural(hops.length, "file")}: ${counts}; ${checked} checked${missing}${limits.length ? `; ${limits.join("; ")}` : ""}.`, findings };
    },
  };
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Keep only requested names, including bracketed or double-quoted SQL identifiers. */
function sqlOutputNames(text: string, wanted: ReadonlySet<string>): { aliases: Set<string>; mentioned: Set<string> } {
  const aliases = new Set<string>();
  const mentioned = new Set<string>();
  let afterAs = -1;
  // Consume an unclosed quoted identifier to the end of its line in one match.
  for (const match of text.matchAll(/\[((?:[^\]\r\n]|\]\])*)(\]|(?=[\r\n]|$))|"((?:[^"\r\n]|"")*)("|(?=[\r\n]|$))|([\w$]+)|\S/g)) {
    const plain = match[5]?.toLowerCase();
    const name = plain ?? (match[2] ? match[1]!.replaceAll("]]", "]").toLowerCase()
      : match[4] ? match[3]!.replaceAll('""', '"').toLowerCase() : undefined);
    if (name !== undefined && wanted.has(name)) {
      mentioned.add(name);
      if (afterAs >= 0 && match.index > afterAs) aliases.add(name);
    }
    afterAs = plain === "as" ? match.index + match[0].length : -1;
  }
  return { aliases, mentioned };
}

/** Whether a hop is the repository file `file` (repository-relative, any slash). */
function hopIs(hop: Hop, file: string): boolean {
  const fold = (p: string) => (hop.ignorePathCase ? p.toLowerCase() : p);
  const want = fold(normalizeRepoPath(file));
  const have = fold(normalizeRepoPath(hop.display));
  return have === want;
}

/** The names a TMDL file declares as measures. */
function tmdlMeasures(text: string): Set<string> {
  const names = new Set<string>();
  for (const m of text.matchAll(/^[\t ]*measure[\t ]+('(?:[^'\r\n]|'')+'|[^'\s=][^\s=]*)/gim)) {
    const raw = m[1]!;
    names.add((raw.startsWith("'") ? raw.slice(1, -1).replace(/''/g, "'") : raw).toLowerCase());
  }
  return names;
}

/**
 * The staged change set held against the spec the person approved (the session's latest
 * `propose_spec`): the spec's file is in the set, it outputs every column (`AS name`) or declares
 * every measure the spec lists, it reads the spec's sources, and nothing outside the spec's files
 * changes unseen. Applies only once a spec is recorded.
 */
export function specVerifier(store: SpecStore): ChangeSetVerifier {
  return {
    id: "spec",
    label: "Matches the spec",
    applies: () => store.latest() !== undefined,
    async run(hops) {
      const entry = store.latest();
      if (!entry) return { status: "skipped", summary: "No spec was proposed in this session.", findings: [] };
      const spec = entry.spec;
      const findings: CheckFinding[] = [];
      const main = hops.find((hop) => hopIs(hop, spec.file));
      if (!main) {
        findings.push({ path: spec.file, severity: "error", message: `${entry.id} builds ${spec.object} in ${spec.file}, which this change set does not touch.` });
      } else {
        const text = afterText(main);
        if (/\.sql$/i.test(main.path)) {
          const cols = spec.columns ?? [];
          const output = cols.length ? sqlOutputNames(text, new Set(cols.map((col) => col.name.toLowerCase()))) : undefined;
          for (const col of cols) {
            const name = col.name.toLowerCase();
            if (output!.aliases.has(name)) continue;
            const mentioned = output!.mentioned.has(name);
            findings.push({
              path: main.display,
              severity: mentioned ? "warning" : "error",
              message: mentioned ? `column ${col.name} is not output with an explicit AS ${col.name}` : `the spec's column ${col.name} is not in the script`,
            });
          }
          const objectName = spec.object.split(".").at(-1)!.replace(/[[\]"]/g, "");
          if (spec.kind !== "measure" && !new RegExp(`(?<![\\w$])\\[?${escapeRe(objectName)}\\]?(?![\\w$])`, "i").test(text)) {
            findings.push({ path: main.display, severity: "warning", message: `the script does not name ${spec.object}` });
          }
          if (spec.sources?.length) {
            const names = extractSqlNames(text);
            const read = new Set(names.tables.map((t) => t.parts.at(-1)!.toLowerCase()).filter((t) => !names.local.has(t)));
            const listed = new Set(spec.sources.map((s) => s.split(".").at(-1)!.replace(/[[\]"]/g, "").toLowerCase()));
            for (const s of spec.sources) {
              if (!read.has(s.split(".").at(-1)!.replace(/[[\]"]/g, "").toLowerCase())) findings.push({ path: main.display, severity: "warning", message: `the spec lists ${s} as a source; the script does not read it` });
            }
            for (const t of names.tables) {
              const n = t.parts.at(-1)!.toLowerCase();
              if (names.local.has(n) || listed.has(n) || n === objectName.toLowerCase()) continue;
              listed.add(n); // say it once
              findings.push({ path: main.display, line: t.line, severity: "warning", message: `the script reads ${t.parts.join(".")}, which the spec does not list` });
            }
          }
        }
        if (spec.measures?.length) {
          const declared = tmdlMeasures(text);
          for (const m of spec.measures) {
            if (!declared.has(m.name.toLowerCase())) findings.push({ path: main.display, severity: "error", message: `the spec's measure ${m.name} is not declared in this file` });
          }
        }
      }
      const allowed = [spec.file, ...(spec.alsoTouches ?? [])];
      for (const hop of hops) {
        if (!allowed.some((f) => hopIs(hop, f))) findings.push({ path: hop.display, severity: "warning", message: `outside ${entry.id}: the spec does not name this file` });
      }
      const errors = findings.filter((f) => f.severity === "error").length;
      const warnings = findings.length - errors;
      return {
        summary: `${entry.id} (${spec.kind} ${spec.object}): ${errors || warnings ? `${plural(errors, "error")}, ${plural(warnings, "warning")}` : "the change set matches"}.`,
        findings,
      };
    },
  };
}

export interface BpaRunner {
  (bin: string, args: string[], cwd: string, signal: AbortSignal): Promise<{ stdout: string }>;
}

const execRunner: BpaRunner = (bin, args, cwd, signal) =>
  new Promise((resolve, reject) => {
    execFile(bin, args, { cwd, signal, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      // The analyzer exits non-zero when it finds errors; its JSON on stdout is still the answer.
      if (signal.aborted) reject(signal.reason);
      else if (error && !stdout.trim()) reject(new Error(String(stderr || error.message).trim().slice(0, 500)));
      else resolve({ stdout });
    });
  });

/** Most files and bytes copied into the scratch copy of one semantic model. */
export const BPA_MAX_MODEL_FILES = 5_000;
export const BPA_MAX_MODEL_BYTES = 64 * 1024 * 1024;

const BPA_MAX_MODEL_DEPTH = 32;
const BPA_EXCLUDED = new Set([".git", ".coop", "node_modules"]);

function excludedModelPath(relative: string): boolean {
  return relative.split(path.sep).some((name) => BPA_EXCLUDED.has(name.toLowerCase()) || isSecretFile(name));
}

function localModelPath(file: string): boolean {
  return path.isAbsolute(file) && !localPathProblem(file) && !/[\x00-\x1f\x7f-\x9f]/.test(file) &&
    !file.slice(path.parse(file).root.length).split(process.platform === "win32" ? /[\\/]/ : "/").some((part) => part === ".." || (part !== "." && /[. ]$/.test(part)));
}

/** The semantic model folder a TMDL file belongs to: the nearest `*.SemanticModel` or `definition.pbism` folder. */
async function modelRootOf(file: string, stop: string): Promise<string | undefined> {
  let dir = path.dirname(file);
  while (isPathInside(stop, dir)) {
    if (/\.SemanticModel$/i.test(dir)) return dir;
    const marker = path.join(dir, "definition.pbism");
    const type = await fs.lstat(marker).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    });
    if (type?.isFile() && isPathInside(stop, await fs.realpath(marker))) return dir;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return undefined;
}

function spendModelBudget(budget: { files: number; bytes: number }, size: number): void {
  budget.files -= 1;
  budget.bytes -= size;
  if (budget.files < 0 || budget.bytes < 0) throw new Error("the semantic model folder is too large to copy for the check");
}

async function copyTree(
  from: string, to: string, budget: { files: number; bytes: number }, signal: AbortSignal, root = from, depth = 0,
): Promise<void> {
  if (depth > BPA_MAX_MODEL_DEPTH) throw new Error("the semantic model folder is too deeply nested for the check");
  await fs.mkdir(to, { recursive: true });
  for await (const entry of await fs.opendir(from)) {
    signal.throwIfAborted();
    if (excludedModelPath(entry.name)) continue;
    const src = path.join(from, entry.name);
    if (!localModelPath(src)) continue;
    const dst = path.join(to, entry.name);
    const type = await fs.lstat(src);
    if (type.isSymbolicLink() || (!type.isDirectory() && !type.isFile())) continue;
    const real = await fs.realpath(src);
    if (!isPathInside(root, real) || excludedModelPath(path.relative(root, real))) continue;
    if (type.isDirectory()) await copyTree(real, dst, budget, signal, root, depth + 1);
    else {
      spendModelBudget(budget, type.size);
      await fs.copyFile(real, dst);
    }
  }
}

async function localBpaRules(repo: string, file: string): Promise<string> {
  // Preserve the supplied components until after rejecting aliases such as "link/../file".
  const candidate = path.isAbsolute(file) ? file : repo + path.sep + file;
  if (localPathProblem(file) || !localModelPath(candidate) || !isPathInside(repo, candidate)) {
    throw new Error("the analyzer's rules file is outside the repository");
  }
  const real = await fs.realpath(candidate);
  if (!isPathInside(repo, real) || excludedModelPath(path.relative(repo, real))) {
    throw new Error("the analyzer's rules file is outside the repository or is excluded");
  }
  const type = await fs.lstat(candidate);
  if (!type.isFile() || type.size > BPA_MAX_MODEL_BYTES) {
    throw new Error("the analyzer's rules file must be a bounded regular file");
  }
  return real;
}

/**
 * Tabular Editor's Best Practice Analyzer on each semantic model a change set touches. The model
 * folder is copied to a scratch directory with the staged files laid over it, so the analyzer
 * sees the model as it will be; the repository is never written. Called the same way as
 * `te_bpa_check`. Not wired by default: a host passes it with the analyzer's path from machine
 * configuration.
 */
export function tabularEditorBpaVerifier(options: { executablePath: string; repoRoot: string; rulesPath?: string | undefined; run?: BpaRunner | undefined }): ChangeSetVerifier {
  const run = options.run ?? execRunner;
  return {
    id: "tabular_editor_bpa",
    label: "Best Practice Analyzer",
    applies: (hop) => /\.(tmdl|bim)$/i.test(hop.path),
    async run(hops, _set, signal) {
      const byRoot = new Map<string, { hop: Hop; file: string }[]>();
      const findings: CheckFinding[] = [];
      if (!localModelPath(options.repoRoot)) throw new Error("the repository root is not a local path");
      const repo = await fs.realpath(options.repoRoot);
      for (const hop of hops) {
        signal.throwIfAborted();
        const lexical = localModelPath(hop.path) && isPathInside(options.repoRoot, hop.path);
        const file = lexical ? await realPathOfNearestAncestor(hop.path) : undefined;
        const inRepo = file && isPathInside(repo, file) &&
          !excludedModelPath(path.relative(options.repoRoot, hop.path)) && !excludedModelPath(path.relative(repo, file));
        const root = !file || !inRepo ? undefined : /\.bim$/i.test(file) ? file : await modelRootOf(file, repo);
        if (!root || !file) {
          findings.push({ path: hop.display, severity: "info", message: "not inside a semantic model folder, so it was not analyzed" });
          continue;
        }
        const group = byRoot.get(root) ?? [];
        group.push({ hop, file });
        byRoot.set(root, group);
      }
      const partial = findings.length > 0;
      const rules = byRoot.size && options.rulesPath ? await localBpaRules(repo, options.rulesPath) : undefined;
      let models = 0;
      for (const [root, rootHops] of byRoot) {
        const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "coop-bpa-"));
        try {
          const bim = /\.bim$/i.test(root);
          const copy = path.join(scratch, path.basename(root));
          const budget = { files: BPA_MAX_MODEL_FILES, bytes: BPA_MAX_MODEL_BYTES };
          if (!bim) {
            const stat = await fs.lstat(root).catch((error: NodeJS.ErrnoException) => {
              if (error.code !== "ENOENT") throw error;
            });
            if (!stat) await fs.mkdir(copy, { recursive: true }); // a newly staged model
            else if (stat.isDirectory() && isPathInside(repo, await fs.realpath(root))) await copyTree(root, copy, budget, signal);
            else throw new Error("the semantic model is not a local directory inside the repository");
          }
          for (const { hop, file } of rootHops) {
            signal.throwIfAborted();
            const relative = path.relative(root, file);
            if (!bim && relative.split(path.sep).length > BPA_MAX_MODEL_DEPTH + 1) {
              throw new Error("the semantic model folder is too deeply nested for the check");
            }
            const target = bim ? copy : path.join(copy, relative);
            spendModelBudget(budget, hop.afterBytes.byteLength);
            await fs.mkdir(path.dirname(target), { recursive: true });
            await fs.writeFile(target, hop.afterBytes);
          }
          const definition = path.join(copy, "definition");
          const modelPath = !bim && await fs.lstat(definition).then((s) => s.isDirectory(), () => false) ? definition : copy;
          const args = [modelPath, "-A", ...(rules ? [rules] : []), "--json"];
          signal.throwIfAborted();
          const { stdout } = await run(options.executablePath, args, scratch, signal);
          let parsed: { findings?: { rule?: string; severity?: string; object?: string; message?: string }[] };
          try {
            parsed = JSON.parse(stdout);
          } catch {
            throw new Error("the analyzer's output was not JSON");
          }
          models++;
          const display = path.relative(repo, root).split(path.sep).join("/") || path.basename(root);
          for (const f of parsed.findings ?? []) {
            const sev = (f.severity ?? "").toLowerCase();
            findings.push({
              path: display,
              severity: sev === "error" ? "error" : sev === "warning" ? "warning" : "info",
              message: [f.rule, f.object, f.message].filter(Boolean).join(": "),
            });
          }
        } finally {
          await fs.rm(scratch, { recursive: true, force: true });
        }
      }
      const errors = findings.filter((f) => f.severity === "error").length;
      const warnings = findings.filter((f) => f.severity === "warning").length;
      const status = models === 0 ? "skipped" : partial && !errors ? "warn" : statusOf(findings);
      return { status, summary: `${plural(models, "model")} analyzed: ${plural(errors, "error")}, ${plural(warnings, "warning")}.`, findings };
    },
  };
}
