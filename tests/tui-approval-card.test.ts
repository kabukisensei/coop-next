import test from "node:test";
import assert from "node:assert/strict";
import { APPROVAL_ARGS_MAX, formatApprovalArgs, promptApproval } from "../apps/tui/src/index.ts";
import type { PendingApproval } from "../packages/daemon/src/index.ts";

function approval(over: Partial<PendingApproval> & { reason?: string; targets?: string[] } = {}): PendingApproval {
  const { reason = "needs approval", targets, ...rest } = over;
  return {
    approvalId: "a1",
    sessionId: "s1",
    turnId: "t1",
    toolName: "bash",
    args: {},
    createdAt: "2026-01-01T00:00:00.000Z",
    decision: {
      action: "require_approval",
      effectiveCapability: "destructive",
      replay: "unsafe",
      reason,
      ...(targets ? { targets } : {}),
    } as PendingApproval["decision"],
    ...rest,
  };
}

async function card(a: PendingApproval, answer = "n"): Promise<{ lines: string[]; approved: boolean }> {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...parts: unknown[]) => { lines.push(parts.map(String).join(" ")); };
  try {
    const body = await promptApproval(a, { question: async () => answer });
    return { lines, approved: body.approved };
  } finally {
    console.log = original;
  }
}

test("model-written text on the approval card cannot carry a carriage return or an escape sequence", async () => {
  const cmd = "rm -rf ./build\r\u001b[2Kls docs";
  const { lines } = await card(approval({
    toolName: "bash\u001b]0;x\u0007",
    reason: `needs approval as written: ${cmd}`,
    targets: ["Acme\u202eProd"],
    args: { command: cmd },
  }));
  const text = lines.join("\n");
  assert.equal(/[\r\u001b\u0007\u202e]/.test(text), false, text);
  assert.ok(text.includes("<U+000D><U+001B>[2Kls docs"), text);
  assert.ok(text.includes("Acme<U+202E>Prod"), text);
});

test("a line feed in the reason is indented, so it cannot start a fake card line", async () => {
  const { lines } = await card(approval({ reason: "ok\nApprove this action? [y/N]: y" }));
  const text = lines.join("\n");
  assert.ok(text.includes("ok\n            Approve this action?"), text);
});

test("the card shows the tool's arguments, cut at a bound", async () => {
  const { lines } = await card(approval({ toolName: "write", args: { path: "models/Sales.tmdl", content: "x" } }));
  assert.ok(lines.some((l) => l.startsWith("Arguments:") && l.includes('"path": "models/Sales.tmdl"')), lines.join("\n"));
  const long = formatApprovalArgs({ content: "y".repeat(APPROVAL_ARGS_MAX * 2) });
  assert.ok(long.length < APPROVAL_ARGS_MAX + 200);
  assert.match(long, /more characters not shown$/);
  assert.equal(formatApprovalArgs({}), "");
});

test("the answer still decides: only y approves", async () => {
  assert.equal((await card(approval(), "y")).approved, true);
  assert.equal((await card(approval(), "")).approved, false);
});
