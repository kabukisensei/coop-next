import type { CapabilityClass, CoopToolContract } from "./types.ts";

export class ToolContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolContractError";
  }
}

const CAPABILITY_RANK: Record<CapabilityClass, number> = {
  read: 0,
  write_local: 1,
  write_external: 2,
  destructive: 3,
  prod_mutation: 4,
};

export function maxCapability(a: CapabilityClass, b: CapabilityClass): CapabilityClass {
  return CAPABILITY_RANK[a] >= CAPABILITY_RANK[b] ? a : b;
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
    this.contracts.set(contract.name, contract as CoopToolContract);
  }

  get(name: string): CoopToolContract | undefined {
    return this.contracts.get(name);
  }

  list(): CoopToolContract[] {
    return Array.from(this.contracts.values());
  }
}
