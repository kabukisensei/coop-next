import path from "node:path";
import type { ResolvedScope } from "@coop/config";
import type { ClassificationResult } from "./types.ts";

/** Secret file patterns ported verbatim from coop-guardrails. */
const SECRET_PATTERNS: RegExp[] = [
  /(^|[\\/])\.env($|\.(?!example$).*$)/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /(^|[\\/])id_(rsa|ed25519)(\.pub)?$/i,
  /(^|[\\/])credentials(\.[^\\/]+)?$/i,
  /(^|[\\/])\.npmrc$/i,
  /(^|[\\/])secrets\.[^\\/]+$/i,
];

/** Source file extensions that require lineage check before edit and cannot be committed. */
const LINEAGE_EXTENSIONS = new Set([".sql", ".tmdl", ".dax", ".bim"]);

/**
 * Splits shell text into simple commands, each a list of words with quoting removed, in one
 * linear pass (no regex backtracking). Understands '…', "…" (with \ escapes), \ outside quotes,
 * the separators ; & | && || newline ( ), and $( … ) / `…` (also inside "…"), whose contents
 * become commands of their own. Redirections (`>out`, `2>&1`, `<in`) are dropped with their
 * target. A heuristic for classification, not a full shell parser: it errs towards finding more
 * commands, never fewer.
 */
export function shellCommands(text: string): string[][] {
  const commands: string[][] = [];
  let words: string[] = [];
  let word: string | undefined;
  let mode: "plain" | "single" | "double" = "plain";
  let dropNextWord = false;
  const suspended: Array<{ resume: "plain" | "double"; close: ")" | "`" }> = [];
  const endWord = () => {
    if (word === undefined) return;
    if (dropNextWord) dropNextWord = false;
    else words.push(word);
    word = undefined;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };
  const open = (resume: "plain" | "double", close: ")" | "`") => {
    suspended.push({ resume, close });
    endCommand();
    mode = "plain";
  };
  const closeIf = (close: ")" | "`"): boolean => {
    if (suspended.at(-1)?.close !== close) return false;
    endCommand();
    mode = suspended.pop()!.resume;
    return true;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (mode === "single") {
      if (ch === "'") mode = "plain";
      else word += ch;
      continue;
    }
    if (mode === "double") {
      if (ch === '"') mode = "plain";
      else if (ch === "\\" && next !== undefined && '"\\$`\n'.includes(next)) word += text[++i]!;
      else if (ch === "$" && next === "(") {
        i++;
        open("double", ")");
      } else if (ch === "`") open("double", "`");
      else word += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      mode = ch === "'" ? "single" : "double";
      word ??= "";
    } else if (ch === "\\") {
      if (next !== undefined && next !== "\n") word = (word ?? "") + next;
      i++;
    } else if (ch === "$" && next === "(") {
      i++;
      open("plain", ")");
    } else if (ch === "`") {
      if (!closeIf("`")) open("plain", "`");
    } else if (ch === "(") {
      open("plain", ")");
    } else if (ch === ")") {
      if (!closeIf(")")) endCommand();
    } else if (ch === ";" || ch === "&" || ch === "|" || ch === "\n") {
      endCommand();
    } else if (ch === "<" || ch === ">") {
      // A redirection: drop an fd number glued to it (`2>`) and the target word that follows.
      if (word !== undefined && /^\d+$/.test(word)) word = undefined;
      endWord();
      while (text[i + 1] === ">" || text[i + 1] === "<" || text[i + 1] === "&" || text[i + 1] === "|") i++;
      dropNextWord = true;
    } else if (ch === " " || ch === "\t" || ch === "\r") {
      endWord();
    } else {
      word = (word ?? "") + ch;
    }
  }
  endCommand();
  return commands;
}

/** One `git` invocation: its subcommand (lowercase), the words after it, and the overrides used. */
export interface GitInvocation {
  subcommand: string | undefined;
  rest: string[];
  /** Config keys set with `-c k=v` / `--config-env k=v` (lowercase). */
  configKeys: string[];
  /** `--exec-path=<dir>` or an environment prefix that reroutes git (GIT_EXEC_PATH, GIT_CONFIG_*). */
  reroutes: string[];
}

/** Global options whose value is the next word unless joined with `=`. */
const GIT_VALUE_OPTIONS = new Set(["--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix", "--attr-source"]);

/** Environment prefixes that change what git runs or which config it reads. */
const GIT_REROUTING_ENV = /^(GIT_EXEC_PATH|GIT_CONFIG_PARAMETERS|GIT_CONFIG_COUNT|GIT_CONFIG_KEY_\d+|GIT_CONFIG_VALUE_\d+|GIT_CONFIG|GIT_CONFIG_GLOBAL|GIT_CONFIG_SYSTEM|GIT_SSH|GIT_SSH_COMMAND|GIT_EDITOR|GIT_PAGER|GIT_ASKPASS)=/i;

function isGitWord(w: string): boolean {
  const base = w.slice(Math.max(w.lastIndexOf("/"), w.lastIndexOf("\\")) + 1).toLowerCase();
  return base === "git" || base === "git.exe";
}

/**
 * Every `git` invocation in `command`, wherever it appears (after `&&`, `sudo`, `env X=1`, inside
 * `$( … )`, `bash -c '…'`). The subcommand is the first word that is not a global option or an option's value, so
 * `git -C "/my repo" -c user.name="Jane Doe" commit` is a commit.
 */
export function gitInvocations(command: string, depth = 0): GitInvocation[] {
  const found: GitInvocation[] = [];
  for (const words of shellCommands(command)) {
    // A word that is itself shell text (`bash -c '…'`, `eval "…"`, `ssh host '…'`) is parsed too.
    if (depth < 3) {
      for (const w of words) if (/[\s;&|]/.test(w) && /git/i.test(w)) found.push(...gitInvocations(w, depth + 1));
    }
    for (let start = 0; start < words.length; start++) {
      if (!isGitWord(words[start]!)) continue;
      const inv: GitInvocation = { subcommand: undefined, rest: [], configKeys: [], reroutes: [] };
      for (const w of words.slice(0, start)) if (GIT_REROUTING_ENV.test(w)) inv.reroutes.push(w);
      let i = start + 1;
      for (; i < words.length; i++) {
        const w = words[i]!;
        if (!w.startsWith("-") || w === "-") break;
        let flag = w;
        let value: string | undefined;
        if (w.startsWith("--")) {
          const eq = w.indexOf("=");
          if (eq > 0) {
            flag = w.slice(0, eq);
            value = w.slice(eq + 1);
          } else if (GIT_VALUE_OPTIONS.has(w)) {
            value = words[++i] ?? "";
          }
        } else if (w === "-c" || w === "-C") {
          value = words[++i] ?? "";
        } else if (w.startsWith("-c") || w.startsWith("-C")) {
          flag = w.slice(0, 2);
          value = w.slice(2);
        }
        if (flag === "-c" || flag === "--config-env") {
          inv.configKeys.push((value ?? "").split("=")[0]!.trim().toLowerCase());
        } else if (flag === "--exec-path" && value !== undefined) {
          inv.reroutes.push(`--exec-path=${value}`);
        }
      }
      inv.subcommand = words[i]?.toLowerCase();
      inv.rest = words.slice(i + 1);
      found.push(inv);
    }
  }
  return found;
}

/** Whether `command` runs `git commit` (with or without global options before `commit`). */
export function isGitCommitCommand(command: string): boolean {
  return gitInvocations(command).some((g) => g.subcommand === "commit");
}

/**
 * Config keys whose value git runs as a command or uses to redefine a subcommand. Setting one with
 * `-c` makes the visible subcommand meaningless (`-c alias.ci=commit ci`, `-c alias.pf="push -f" pf`).
 */
function isCommandConfigKey(key: string): boolean {
  return (
    key.startsWith("alias.") ||
    key.startsWith("filter.") ||
    key.startsWith("pager.") ||
    [
      "core.hookspath",
      "core.fsmonitor",
      "core.sshcommand",
      "core.editor",
      "core.pager",
      "core.askpass",
      "core.gitproxy",
      "sequence.editor",
      "diff.external",
      "gpg.program",
      "uploadpack.packobjectshook",
    ].includes(key) ||
    /^credential\.(.+\.)?helper$/.test(key) ||
    /^diff\..+\.(textconv|command)$/.test(key) ||
    /^merge\..+\.driver$/.test(key) ||
    /^gpg\..+\.program$/.test(key)
  );
}

function isForcePush(g: GitInvocation): boolean {
  return (
    g.subcommand === "push" &&
    g.rest.some(
      (w) =>
        w === "--force" ||
        w.startsWith("--force-with-lease") ||
        w === "--force-if-includes" ||
        /^-[a-zA-Z]*f[a-zA-Z]*$/.test(w) ||
        (w.startsWith("+") && w.length > 1),
    )
  );
}

const GIT_DESTRUCTIVE: Array<{ test: (g: GitInvocation) => boolean; label: string }> = [
  { test: isForcePush, label: "git push --force" },
  { test: (g) => g.subcommand === "reset" && g.rest.includes("--hard"), label: "git reset --hard" },
  {
    test: (g) => g.subcommand === "clean" && g.rest.some((w) => /^-[a-zA-Z]*f/.test(w) || w === "--force"),
    label: "git clean -f",
  },
];

const DESTRUCTIVE_SHELL_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f\b|\brm\s+-[a-zA-Z]*f[a-zA-Z]*r\b/i, label: "rm -rf" },
  { re: /\b(DROP|TRUNCATE)\s+(TABLE|VIEW|DATABASE|SCHEMA|PROCEDURE|FUNCTION)\b/i, label: "SQL DROP/TRUNCATE" },
];

const FABRIC_CICD_MUTATIONS =
  /\b(publish_all_items|unpublish_all_orphan_items|deploy_with_config)\b/i;

const NON_GET_AZ_OR_FAB =
  /\b(az\s+rest\b[^\n]*(-m|--method)\s+(post|put|patch|delete)\b|fab\s+api\b[^\n]*-X\s+(post|put|patch|delete)\b)/i;

const PBI_DESKTOP_RELOAD =
  /\b(powerbi-desktop\s+reload|powerbi-report-author\s+preview)\b/i;

/**
 * On Windows, NTFS opens `name::$DATA` (any `name:stream`) on the file `name`, and the Win32 API
 * drops trailing dots and spaces from every name, so `.env `, `.npmrc.` and `orders.sql::$DATA`
 * are `.env`, `.npmrc` and `orders.sql`. Strip those before judging a win32 path; `.`/`..` and a
 * drive (`C:`) are left alone.
 */
export function ntfsBasePath(filePath: string): string {
  return filePath
    .split(/([\\/])/)
    .map((part, i) => {
      if (i % 2 === 1 || /^\.+$/.test(part) || /^[a-zA-Z]:$/.test(part)) return part;
      const colon = part.indexOf(":", /^[a-zA-Z]:/.test(part) && i === 0 ? 2 : 0);
      return (colon >= 0 ? part.slice(0, colon) : part).replace(/[. ]+$/, "");
    })
    .join("");
}

/** `p` is injectable so the win32 (NTFS) behaviour is testable on any OS. */
export function isSecretFile(filePath: string, p: path.PlatformPath = path): boolean {
  const normalized = (p.sep === "\\" ? ntfsBasePath(filePath) : filePath).replace(/\\/g, "/");
  return SECRET_PATTERNS.some((re) => re.test(normalized));
}

export function requiresLineageTarget(filePath: string, p: path.PlatformPath = path): boolean {
  const name = p.sep === "\\" ? ntfsBasePath(filePath) : filePath;
  return LINEAGE_EXTENSIONS.has(p.extname(name).toLowerCase());
}

export function matchesProductionTarget(text: string, scope: ResolvedScope): string | undefined {
  const lower = text.toLowerCase();
  for (const target of scope.guardrails.productionTargets) {
    if (target && lower.includes(target.toLowerCase())) {
      return target;
    }
  }
  if (/\b(prod|production)\b/i.test(text)) {
    return "production";
  }
  return undefined;
}

/**
 * Checks if a repo-relative path is allowed to be committed by the agent.
 * .coop/project.yml is NEVER agent-committable.
 */
export function isCommittableDocPath(relPath: string, scope: ResolvedScope): boolean {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (normalized === ".coop/project.yml" || normalized.endsWith("/.coop/project.yml")) {
    return false;
  }
  for (const rule of scope.guardrails.committableDocPaths) {
    const cleanRule = rule.replace(/\\/g, "/");
    if (cleanRule.endsWith("/")) {
      if (normalized.startsWith(cleanRule)) return true;
    } else if (cleanRule.startsWith("*.")) {
      if (normalized.toLowerCase().endsWith(cleanRule.slice(1).toLowerCase())) return true;
    } else if (normalized === cleanRule) {
      return true;
    }
  }
  return false;
}

/**
 * Classifies SQL text into read vs. write/destructive/prod_mutation.
 * Unclassifiable SQL fails closed as write_external (or prod_mutation on prod).
 */
export function classifySqlQuery(
  sql: string,
  targetEnvironment: "nonprod" | "production",
): ClassificationResult {
  // Strip single-line and block comments before classification
  const stripped = sql
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .trim();

  if (!stripped) {
    return {
      effectiveCapability: targetEnvironment === "production" ? "prod_mutation" : "write_external",
      environment: targetEnvironment,
      reason: "Empty or unclassifiable SQL query fails closed.",
    };
  }

  if (/\b(DROP|TRUNCATE)\b/i.test(stripped)) {
    return {
      effectiveCapability: targetEnvironment === "production" ? "prod_mutation" : "destructive",
      environment: targetEnvironment,
      reason: "SQL contains DROP or TRUNCATE statement.",
    };
  }

  const writeKeywords =
    /\b(INSERT|UPDATE|DELETE|MERGE|ALTER|CREATE|EXEC|EXECUTE|GRANT|REVOKE|DENY|COPY\s+INTO)\b/i;
  if (writeKeywords.test(stripped)) {
    return {
      effectiveCapability: targetEnvironment === "production" ? "prod_mutation" : "write_external",
      environment: targetEnvironment,
      reason: "SQL contains DML/DDL write or execution statement.",
    };
  }

  // Only pure SELECT / WITH ... SELECT / EXPLAIN / SHOW are treated as read-only
  if (/^(SELECT|WITH|EXPLAIN|SHOW)\b/i.test(stripped)) {
    return {
      effectiveCapability: "read",
      environment: targetEnvironment,
      reason: "Read-only SQL query.",
    };
  }

  return {
    effectiveCapability: targetEnvironment === "production" ? "prod_mutation" : "write_external",
    environment: targetEnvironment,
    reason: "Unclassifiable SQL statement fails closed as a write.",
  };
}

/**
 * Classifies shell commands (bash/PowerShell) porting coop-guardrails rules:
 * - destructive commands
 * - fabric-cicd deploys (prompt dev/test; block prod or unnamed targets)
 * - non-GET az rest / fab api calls
 * - Power BI Desktop reload / preview
 */
export function classifyShellCommand(
  command: string,
  scope: ResolvedScope,
): ClassificationResult {
  const prodMatch = matchesProductionTarget(command, scope);

  for (const { re, label } of DESTRUCTIVE_SHELL_PATTERNS) {
    if (re.test(command)) {
      return {
        effectiveCapability: prodMatch ? "prod_mutation" : "destructive",
        environment: prodMatch ? "production" : "nonprod",
        reason: `Destructive command detected: ${label}.`,
      };
    }
  }

  const gits = gitInvocations(command);
  for (const { test, label } of GIT_DESTRUCTIVE) {
    if (gits.some(test)) {
      return {
        effectiveCapability: prodMatch ? "prod_mutation" : "destructive",
        environment: prodMatch ? "production" : "nonprod",
        reason: `Destructive command detected: ${label}.`,
      };
    }
  }
  // An alias, hook path, editor, ssh command … set on the command line (or an environment prefix
  // that reroutes git) can turn any subcommand into a commit, a force push or arbitrary code.
  const override = gits.flatMap((g) => [...g.configKeys.filter(isCommandConfigKey), ...g.reroutes])[0];
  if (override !== undefined) {
    return {
      effectiveCapability: prodMatch ? "prod_mutation" : "destructive",
      environment: prodMatch ? "production" : "nonprod",
      reason: `git override that can redefine the subcommand or run commands (${override}) requires approval.`,
    };
  }

  if (FABRIC_CICD_MUTATIONS.test(command)) {
    if (prodMatch) {
      return {
        effectiveCapability: "prod_mutation",
        action: "deny",
        environment: "production",
        reason: `fabric-cicd mutation targeting production (${prodMatch}) is blocked.`,
      };
    }
    const hasExplicitNonProd = /\b(dev|test|qa|uat|sandbox|nonprod)\b/i.test(command);
    if (!hasExplicitNonProd) {
      return {
        effectiveCapability: "destructive",
        action: "deny",
        reason: "fabric-cicd mutation without an explicit non-prod target is blocked.",
      };
    }
    return {
      effectiveCapability: "write_external",
      environment: "nonprod",
      reason: "fabric-cicd mutation on non-prod target requires confirmation.",
    };
  }

  if (NON_GET_AZ_OR_FAB.test(command)) {
    return {
      effectiveCapability: prodMatch ? "prod_mutation" : "write_external",
      environment: prodMatch ? "production" : "nonprod",
      reason: "Non-GET Azure/Fabric REST API call requires confirmation.",
    };
  }

  if (PBI_DESKTOP_RELOAD.test(command)) {
    return {
      effectiveCapability: "write_local",
      reason: "Power BI Desktop reload/preview requires unsaved-changes status verification.",
    };
  }

  if (isGitCommitCommand(command)) {
    return {
      effectiveCapability: "write_local",
      reason: "git commit requires staged-file allowlist verification.",
    };
  }

  return {
    effectiveCapability: "read",
    reason: "Shell command classified as read-only.",
  };
}
