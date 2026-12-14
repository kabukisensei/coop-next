import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { Catalog, JoinMap } from "@coop/config";
import { checkSqlAgainstCatalog, checkSqlJoins } from "@coop/tools-coop";
import type { ChangeSet, Hop } from "./change-set.ts";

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
  run(hops: Hop[], set: ChangeSet): Promise<{ status?: CheckStatus | undefined; summary: string; findings: CheckFinding[] }>;
}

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
  options: { timeoutMs?: number } = {},
): Promise<ChangeSetChecks> {
  const timeoutMs = options.timeoutMs ?? VERIFY_TIMEOUT_MS;
  const checks = await Promise.all(
    verifiers.map(async (v): Promise<ChangeSetCheck | undefined> => {
      const hops = set.hops.filter((hop) => hop.kind !== "binary" && v.applies(hop));
      if (hops.length === 0) return undefined;
      let timer: NodeJS.Timeout | undefined;
      try {
        const result = await Promise.race([
          v.run(hops, set),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`did not finish within ${Math.round(timeoutMs / 1000)} seconds`)), timeoutMs);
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
      if (!catalog && !hasJoins) {
        return {
          status: "skipped",
          summary: catalogProblem
            ? `The metadata catalog could not be read (${catalogProblem}), and no join map is synced.`
            : "No metadata catalog for this client and no join map on this machine.",
          findings: [],
        };
      }
      const findings: CheckFinding[] = [];
      let tables = 0;
      let columns = 0;
      let joined = 0;
      for (const hop of hops) {
        const sql = afterText(hop);
        if (catalog) {
          const r = checkSqlAgainstCatalog(sql, catalog);
          tables += r.checkedTables;
          columns += r.checkedColumns;
          for (const p of r.problems) {
            const hint = p.didYouMean?.length ? ` (did you mean ${p.didYouMean.join(", ")}?)` : "";
            findings.push({ path: hop.display, line: p.line, severity: p.severity, message: `${p.kind.replace(/_/g, " ")}: ${p.name}${hint}` });
          }
        }
        if (hasJoins) {
          const r = checkSqlJoins(sql, joins!, catalog);
          joined += r.checkedJoins;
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
      return { summary: `${plural(hops.length, "file")}: ${counts}; ${checked} checked${missing}.`, findings };
    },
  };
}

export interface BpaRunner {
  (bin: string, args: string[], cwd: string): Promise<{ stdout: string }>;
}

const execRunner: BpaRunner = (bin, args, cwd) =>
  new Promise((resolve, reject) => {
    execFile(bin, args, { cwd, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      // The analyzer exits non-zero when it finds errors; its JSON on stdout is still the answer.
      if (error && !stdout.trim()) reject(new Error(String(stderr || error.message).trim().slice(0, 500)));
      else resolve({ stdout });
    });
  });

/** Most files and bytes copied into the scratch copy of one semantic model. */
export const BPA_MAX_MODEL_FILES = 5_000;
export const BPA_MAX_MODEL_BYTES = 64 * 1024 * 1024;

/** The semantic model folder a TMDL file belongs to: the nearest `*.SemanticModel` or `definition.pbism` folder. */
async function modelRootOf(file: string, stopAt: string): Promise<string | undefined> {
  let dir = path.dirname(file);
  const stop = path.resolve(stopAt);
  while (dir.startsWith(stop)) {
    if (/\.SemanticModel$/i.test(dir)) return dir;
    try {
      await fs.access(path.join(dir, "definition.pbism"));
      return dir;
    } catch {
      // keep walking up
    }
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return undefined;
}

async function copyTree(from: string, to: string, budget: { files: number; bytes: number }): Promise<void> {
  await fs.mkdir(to, { recursive: true });
  for (const entry of await fs.readdir(from, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);
    if (entry.isDirectory()) await copyTree(src, dst, budget);
    else if (entry.isFile()) {
      const { size } = await fs.stat(src);
      budget.files -= 1;
      budget.bytes -= size;
      if (budget.files < 0 || budget.bytes < 0) throw new Error("the semantic model folder is too large to copy for the check");
      await fs.copyFile(src, dst);
    }
  }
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
    async run(hops) {
      const byRoot = new Map<string, Hop[]>();
      const findings: CheckFinding[] = [];
      for (const hop of hops) {
        const root = /\.bim$/i.test(hop.path) ? path.dirname(hop.path) : await modelRootOf(hop.path, options.repoRoot);
        if (!root) {
          findings.push({ path: hop.display, severity: "info", message: "not inside a semantic model folder, so it was not analyzed" });
          continue;
        }
        byRoot.set(root, [...(byRoot.get(root) ?? []), hop]);
      }
      let models = 0;
      for (const [root, rootHops] of byRoot) {
        const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "coop-bpa-"));
        try {
          const copy = path.join(scratch, path.basename(root));
          await fs.access(root).then(
            () => copyTree(root, copy, { files: BPA_MAX_MODEL_FILES, bytes: BPA_MAX_MODEL_BYTES }),
            () => fs.mkdir(copy, { recursive: true }), // a model created by this change set
          );
          for (const hop of rootHops) {
            const target = path.join(copy, path.relative(root, hop.path));
            await fs.mkdir(path.dirname(target), { recursive: true });
            await fs.writeFile(target, hop.afterBytes);
          }
          const bim = rootHops.find((h) => /\.bim$/i.test(h.path));
          const definition = path.join(copy, "definition");
          const modelPath = bim ? path.join(copy, path.basename(bim.path)) : (await fs.stat(definition).then((s) => s.isDirectory(), () => false)) ? definition : copy;
          const args = [modelPath, "-A", ...(options.rulesPath ? [options.rulesPath] : []), "--json"];
          const { stdout } = await run(options.executablePath, args, scratch);
          let parsed: { findings?: { rule?: string; severity?: string; object?: string; message?: string }[] };
          try {
            parsed = JSON.parse(stdout);
          } catch {
            throw new Error("the analyzer's output was not JSON");
          }
          models++;
          const display = path.relative(options.repoRoot, root).split(path.sep).join("/") || path.basename(root);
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
      return { summary: `${plural(models, "model")} analyzed: ${plural(errors, "error")}, ${plural(warnings, "warning")}.`, findings };
    },
  };
}
