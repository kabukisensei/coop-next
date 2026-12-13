import { lookupStandards, type StandardsLibrary, type StandardsLookupResult } from "@coop/config";
import type { RegisteredCoopTool } from "./types.ts";

export interface StandardsLookupArgs {
  ids?: string[];
  domain?: string;
  layer?: string;
  artifact?: string;
  technology?: string;
}

export type StandardsLookupToolResult = StandardsLookupResult | { unavailable: true; message: string };

export const STANDARDS_LOOKUP_DESCRIPTION = [
  "Reads the team's standards articles (coop-standards). Ask by `ids` from the standards index in the",
  "system prompt, or by `domain` (sql, dax, semantic_model, source), `layer`, `artifact` and `technology`.",
  "Returns at most 6 articles per call, each with its id, file, sha256 and the library's revision: cite",
  "the ids you followed. Read the matching articles before you write or review SQL, DAX, TMDL or",
  "source-system work.",
].join(" ");

function stringList(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) throw new Error(`${field} must be a list of strings`);
  return (value as string[]).slice(0, 20);
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`${field} must be a string`);
  return value;
}

/**
 * The standards lookup, bound to the library read when the session opened (`undefined`: no
 * coop-standards checkout, so every call answers `unavailable` and the model can say so).
 */
export function createStandardsLookupTool(
  library: StandardsLibrary | undefined,
): RegisteredCoopTool<StandardsLookupArgs, StandardsLookupToolResult> {
  return {
    contract: { name: "standards_lookup", capability: "read", replay: "safe" },
    description: STANDARDS_LOOKUP_DESCRIPTION,
    async execute(args) {
      const raw = (args ?? {}) as Record<string, unknown>;
      const ids = stringList(raw.ids, "ids");
      const query = {
        ids,
        domain: optionalString(raw.domain, "domain"),
        layer: optionalString(raw.layer, "layer"),
        artifact: optionalString(raw.artifact, "artifact"),
        technology: optionalString(raw.technology, "technology"),
      };
      if (!library) {
        return {
          unavailable: true,
          message: "No standards library is synced on this machine (coop sync puts coop-standards there). Tell the person; do not guess the standards.",
        };
      }
      if (!ids?.length && !query.domain && !query.layer && !query.artifact && !query.technology) {
        throw new Error("Give ids, or at least one of domain, layer, artifact, technology.");
      }
      return lookupStandards(library, query);
    },
  };
}
