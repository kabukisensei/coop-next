import type { ResolvedScope } from "@coop/config";
import {
  classifySqlQuery,
  matchesProductionTarget,
  type CapabilityClass,
  type CoopToolContract,
} from "@coop/policy";

export type MicrosoftMcpServerId =
  | "powerbi-authoring"
  | "fabric"
  | "fabric-sqlendpoint"
  | "azure-devops"
  | "microsoft-learn";

export interface McpToolDescriptor {
  server: MicrosoftMcpServerId;
  toolName: string;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
  };
}

const PBI_DELETE_OR_DEPLOY_RE = /(delete|drop|remove|import|deploy|publish|refresh)/i;
const PBI_READ_RE = /^(get_|list_|read_|describe_|validate_|dax_query|evaluate_)/i;
const GENERIC_READ_RE = /^(get|list|read|search|find|describe|inspect|show|fetch)_?/i;
const GENERIC_DESTRUCTIVE_RE = /(delete|drop|remove|purge|destroy|deploy|publish)/i;

/**
 * Resolves the Power BI Authoring MCP transport mode for the current OS.
 * Microsoft's local powerbi-modeling-mcp server does not support macOS, so macOS
 * automatically routes to the hosted Fabric Power BI Authoring MCP server.
 */
export function resolvePowerBiAuthoringMode(
  requested: "auto" | "local" | "remote" = "auto",
  platform: NodeJS.Platform = process.platform,
): "local" | "remote" {
  if (requested === "remote") return "remote";
  if (platform === "darwin") return "remote";
  return requested === "local" ? "local" : "local";
}

/**
 * Converts any discovered Microsoft MCP tool into a policy-governed CoopToolContract.
 * Policy Kernel never trusts an external server's --readonly flag alone.
 */
export function buildMicrosoftMcpContract(
  desc: McpToolDescriptor,
): CoopToolContract<Record<string, unknown>> {
  const registeredName = `mcp__${desc.server}__${desc.toolName}`;

  if (desc.server === "microsoft-learn") {
    return {
      name: registeredName,
      capability: "read",
      replay: "safe",
    };
  }

  if (desc.server === "fabric-sqlendpoint") {
    return {
      name: registeredName,
      capability: "read",
      replay: "unsafe",
      classifyArgs(args, scope) {
        const sql = String(args.sql ?? args.query ?? "");
        const envText = `${String(args.workspace ?? "")} ${String(args.database ?? "")} ${String(args.environment ?? "")}`;
        const isProd = Boolean(matchesProductionTarget(envText, scope));
        // Where the query runs is named by these fields, never by the SQL text.
        return { ...classifySqlQuery(sql, isProd ? "production" : "nonprod"), ...(isProd ? { destinations: [envText] } : {}) };
      },
    };
  }

  if (desc.server === "powerbi-authoring") {
    const isReadOnly =
      desc.annotations?.readOnlyHint === true &&
      !PBI_DELETE_OR_DEPLOY_RE.test(desc.toolName) &&
      PBI_READ_RE.test(desc.toolName);

    const baseCapability: CapabilityClass = isReadOnly
      ? "read"
      : PBI_DELETE_OR_DEPLOY_RE.test(desc.toolName)
        ? "destructive"
        : "write_external";

    // A read-only tool gets no classifier: classifyArgs can escalate, so it rules out replay "safe".
    if (isReadOnly) {
      return { name: registeredName, capability: "read", replay: "safe" };
    }
    return {
      name: registeredName,
      capability: baseCapability,
      replay: "unsafe",
      requiresLineageCheck: true,
      classifyArgs(args, scope) {
        const targetText = JSON.stringify(args);
        const prodMatch = matchesProductionTarget(targetText, scope);
        if (!isReadOnly && prodMatch) {
          return {
            effectiveCapability: "prod_mutation",
            environment: "production",
            reason: `Power BI Authoring MCP "${desc.toolName}" targeting production (${prodMatch}) requires typed permit.`,
          };
        }
        return {
          effectiveCapability: baseCapability,
          environment: prodMatch ? "production" : "nonprod",
          reason: `Power BI Authoring MCP "${desc.toolName}" classified as ${baseCapability}.`,
        };
      },
    };
  }

  // fabric & azure-devops MCP servers
  const isRead =
    desc.annotations?.readOnlyHint === true ||
    (GENERIC_READ_RE.test(desc.toolName) && !GENERIC_DESTRUCTIVE_RE.test(desc.toolName));

  const baseCapability: CapabilityClass = isRead
    ? "read"
    : GENERIC_DESTRUCTIVE_RE.test(desc.toolName)
      ? "destructive"
      : "write_external";

  if (isRead) {
    return { name: registeredName, capability: "read", replay: "safe" };
  }
  return {
    name: registeredName,
    capability: baseCapability,
    replay: "unsafe",
    classifyArgs(args, scope: ResolvedScope) {
      const prodMatch = matchesProductionTarget(JSON.stringify(args), scope);
      if (!isRead && prodMatch) {
        return {
          effectiveCapability: "prod_mutation",
          environment: "production",
          reason: `${desc.server} MCP "${desc.toolName}" targeting production (${prodMatch}) requires typed permit.`,
        };
      }
      return {
        effectiveCapability: baseCapability,
        environment: prodMatch ? "production" : "nonprod",
        reason: `${desc.server} MCP "${desc.toolName}" classified as ${baseCapability}.`,
      };
    },
  };
}
