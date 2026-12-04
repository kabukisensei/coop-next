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
 * `git` followed by any global options before the subcommand: `-C <dir>`, `-c k=v`,
 * `--git-dir <d>` / `--git-dir=<d>`, `--work-tree`, `-P`, `--no-pager`, … A value may be quoted.
 * Without this, `git -C . commit` would not be recognised as a commit.
 */
const GIT_OPT_VALUE = String.raw`(?:"[^"]*"|'[^']*'|\S+)`;
const GIT_PREFIX = String.raw`\bgit(?:\s+(?:(?:-C|-c|--git-dir|--work-tree|--namespace|--config-env|--super-prefix|--exec-path)\s+${GIT_OPT_VALUE}|-\S+))*\s+`;

/** Regex for `git [global options] <subcommand><rest>`. */
export function gitSubcommandRe(subcommand: string, rest = ""): RegExp {
  return new RegExp(`${GIT_PREFIX}${subcommand}\\b${rest}`, "i");
}

/** Whether `command` runs `git commit` (with or without global options before `commit`). */
export function isGitCommitCommand(command: string): boolean {
  return gitSubcommandRe("commit").test(command);
}

const DESTRUCTIVE_SHELL_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f\b|\brm\s+-[a-zA-Z]*f[a-zA-Z]*r\b/i, label: "rm -rf" },
  { re: gitSubcommandRe("push", String.raw`[^\n]*(--force\b|-f\b|--force-with-lease\b)`), label: "git push --force" },
  { re: gitSubcommandRe("reset", String.raw`\s+--hard\b`), label: "git reset --hard" },
  { re: gitSubcommandRe("clean", String.raw`\s+-[a-zA-Z]*f`), label: "git clean -f" },
  { re: /\b(DROP|TRUNCATE)\s+(TABLE|VIEW|DATABASE|SCHEMA|PROCEDURE|FUNCTION)\b/i, label: "SQL DROP/TRUNCATE" },
];

const FABRIC_CICD_MUTATIONS =
  /\b(publish_all_items|unpublish_all_orphan_items|deploy_with_config)\b/i;

const NON_GET_AZ_OR_FAB =
  /\b(az\s+rest\b[^\n]*(-m|--method)\s+(post|put|patch|delete)\b|fab\s+api\b[^\n]*-X\s+(post|put|patch|delete)\b)/i;

const PBI_DESKTOP_RELOAD =
  /\b(powerbi-desktop\s+reload|powerbi-report-author\s+preview)\b/i;

export function isSecretFile(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  return SECRET_PATTERNS.some((re) => re.test(normalized));
}

export function requiresLineageTarget(filePath: string): boolean {
  return LINEAGE_EXTENSIONS.has(path.extname(filePath).toLowerCase());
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
