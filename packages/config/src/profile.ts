import type { CommunicationPreset, UserProfile } from "./types.ts";

const CONTROL_CHARS = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/g;
const VALID_PRESETS = new Set<CommunicationPreset>([
  "concise",
  "balanced",
  "teaching",
  "custom",
]);

const PRESET_STYLE: Record<Exclude<CommunicationPreset, "custom">, string> = {
  concise: "Prefer brief, direct answers with minimal filler.",
  balanced: "Balance concise execution with clear explanations of key trade-offs.",
  teaching: "Explain underlying mechanics and why each change is made.",
};

export function sanitizeField(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(CONTROL_CHARS, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return undefined;
  return cleaned.slice(0, maxLength);
}

/**
 * Merges client-level user.json over machine-level user.json field-by-field,
 * preserving coop-profile's sanitization caps (100 chars name, 1000 chars custom).
 */
export function resolveUserProfile(
  machineRaw: Record<string, unknown> | null,
  clientRaw: Record<string, unknown> | null,
): UserProfile | null {
  const merged = { ...(machineRaw ?? {}), ...(clientRaw ?? {}) };
  const name = sanitizeField(merged.name, 100);
  const rawPreset = merged.communication_preset;
  const preset =
    typeof rawPreset === "string" && VALID_PRESETS.has(rawPreset as CommunicationPreset)
      ? (rawPreset as CommunicationPreset)
      : undefined;
  const customInstructions = sanitizeField(merged.custom_instructions, 1000);

  if (!name && !preset && !customInstructions) return null;
  return {
    ...(name ? { name } : {}),
    ...(preset ? { communication_preset: preset } : {}),
    ...(customInstructions ? { custom_instructions: customInstructions } : {}),
  };
}

export function formatProfilePromptSnippet(profile: UserProfile | null): string | null {
  if (!profile) return null;
  const lines: string[] = ["COOP user profile:"];
  if (profile.name) {
    lines.push(`- Call the user ${profile.name}.`);
  }
  if (profile.communication_preset) {
    const style =
      profile.communication_preset === "custom"
        ? profile.custom_instructions ?? ""
        : PRESET_STYLE[profile.communication_preset];
    lines.push(
      `- Communication: ${profile.communication_preset}.${style ? ` ${style}` : ""}`,
    );
  }
  return lines.length > 1 ? lines.join("\n") : null;
}
