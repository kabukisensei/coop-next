import type { CapabilityClass, CoopToolContract, ToolCaller } from "./types.ts";

export class ToolContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolContractError";
  }
}

const CAPABILITY_RANK: Record<CapabilityClass, number> = {
  read: 0,
  write_staged: 1,
  write_local: 2,
  apply_change_set: 3,
  write_external: 4,
  destructive: 5,
  prod_mutation: 6,
};

export function maxCapability(a: CapabilityClass, b: CapabilityClass): CapabilityClass {
  return CAPABILITY_RANK[a] >= CAPABILITY_RANK[b] ? a : b;
}

/**
 * Who may call a tool. Unless the contract says otherwise, only a plain read (capability `read`,
 * replay `safe`, no classifier that could escalate it) may be called by other tools; everything
 * else is model-only, so a script or tool cannot reach a mutating tool behind the model's back.
 */
export function allowedCallers(contract: CoopToolContract<any>): readonly ToolCaller[] {
  if (contract.callers) return contract.callers;
  const plainRead = contract.capability === "read" && contract.replay === "safe" && !contract.classifyArgs;
  return plainRead ? ["model", "tools"] : ["model"];
}

export class CoopToolRegistry {
  private readonly contracts = new Map<string, CoopToolContract>();

  register<TArgs = Record<string, unknown>>(contract: CoopToolContract<TArgs>): void {
    if (!contract.name || !contract.name.trim()) {
      throw new ToolContractError("Tool contract must have a non-empty name.");
    }
    // Invariant: only read-only tools may declare replay: "safe"
    if (contract.capability !== "read" && contract.replay === "safe") {
      throw new ToolContractError(
        `Tool "${contract.name}" has capability "${contract.capability}" and MUST declare replay: "unsafe".`,
      );
    }
    // classifyArgs can escalate a call above "read", so such a tool is never replay-safe either.
    if (contract.classifyArgs && contract.replay === "safe") {
      throw new ToolContractError(
        `Tool "${contract.name}" defines classifyArgs and MUST declare replay: "unsafe".`,
      );
    }
    // A second contract under a name already taken would silently replace the first one's capability,
    // replay and classifier while its handler may still be the first tool's: refused instead.
    if (this.contracts.has(contract.name)) {
      throw new ToolContractError(`Tool "${contract.name}" is already registered; a second tool may not take its name.`);
    }
    this.contracts.set(contract.name, contract as CoopToolContract);
  }

  get(name: string): CoopToolContract | undefined {
    return this.contracts.get(name);
  }

  list(): CoopToolContract[] {
    return Array.from(this.contracts.values());
  }
}
