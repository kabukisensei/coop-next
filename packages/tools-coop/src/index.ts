import type { CoopToolRegistry } from "@coop/policy";
import { createAskUserTool } from "./ask-user.ts";
import { createDataDocTool, createLineageImpactTool } from "./data-doc.ts";
import { createPbiReportMutateTool, createPbiReportReadTool } from "./powerbi-report-author.ts";
import { createSchemaCompareTool } from "./schema-compare.ts";
import { createSqlscMutateTool, createSqlscReadTool } from "./sql-source-control.ts";
import {
  createTabularEditorBpaTool,
  createTabularEditorMutateTool,
  type TabularEditorToolOptions,
} from "./tabular-editor.ts";
import type { RegisteredCoopTool } from "./types.ts";
import { createWebFetchTool } from "./web-fetch.ts";
import { createStandardsLookupTool } from "./standards-lookup.ts";
import type { StandardsLibrary } from "@coop/config";

export * from "./types.ts";
export * from "./validate.ts";
export * from "./subprocess.ts";
export * from "./data-doc.ts";
export * from "./sql-source-control.ts";
export * from "./schema-compare.ts";
export * from "./tabular-editor.ts";
export * from "./powerbi-report-author.ts";
export * from "./microsoft-mcp.ts";
export * from "./web-fetch.ts";
export * from "./ask-user.ts";
export * from "./research-guidance.ts";
export * from "./catalog-tools.ts";
export * from "./sql-names.ts";
export * from "./join-check.ts";
export * from "./standards-lookup.ts";

/**
 * Registers all coop, Microsoft CLI, research, and decision tools into CoopToolRegistry
 * and returns a map of tool name -> executable handler.
 */
export function registerAllCoopCliTools(
  registry: CoopToolRegistry,
  options: {
    tabularEditor?: TabularEditorToolOptions;
    /**
     * The standards library read when the session opened. Given (even as `undefined`, nothing synced):
     * `standards_lookup` is registered. Left out: it is not.
     */
    standards?: StandardsLibrary | undefined;
  } = {},
): Map<string, RegisteredCoopTool<any, any>> {
  const tools: RegisteredCoopTool<any, any>[] = [
    createDataDocTool(),
    createLineageImpactTool(),
    createSqlscReadTool(),
    createSqlscMutateTool(),
    createSchemaCompareTool(),
    createTabularEditorBpaTool(options.tabularEditor),
    createTabularEditorMutateTool(options.tabularEditor),
    createPbiReportReadTool(),
    createPbiReportMutateTool(),
    createWebFetchTool(),
    createAskUserTool(),
    ...("standards" in options ? [createStandardsLookupTool(options.standards)] : []),
  ];

  const handlers = new Map<string, RegisteredCoopTool<any, any>>();
  for (const tool of tools) {
    registry.register(tool.contract);
    handlers.set(tool.contract.name, tool);
  }
  return handlers;
}
export * from "./spec-tools.ts";
