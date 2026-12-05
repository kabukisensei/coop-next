import test from "node:test";
import assert from "node:assert/strict";

import { resolveScope } from "../packages/config/src/index.ts";
import type { ExecutionEnv } from "../packages/policy/src/types.ts";
import { CoopSessionRuntime } from "../packages/runtime/src/index.ts";
import { CoopDaemonServer, SessionHub, type StreamFrame } from "../packages/daemon/src/index.ts";
import {
  applyStreamFrame,
  createInitialViewState,
  filterSlashAutocomplete,
  formatCoopFooter,
} from "../apps/tui/src/index.ts";

test("Daemon streams hello->snapshot->deltas, deduplicates requestId, enforces prod permits, and resolves ask_user", async () => {
  const scope = resolveScope({
    repoRoot: "/tmp/acme-repo",
    clientBaseDir: "/tmp/coop-clients",
    project: {
      schema_version: 1,
      client_id: "acme",
      repositories: [],
      fabric: {
        environments: {
          prod: { workspace: "Acme-Prod", tier: "production" },
        },
      },
    },
  });

  const fakeEnv: ExecutionEnv = {
    readFile: async () => "",
    writeFile: async () => {},
    exec: async () => ({ exitCode: 0, stdout: '{"ok":true}', stderr: "" }),
  };

  const hub = new SessionHub();
  const rt = new CoopSessionRuntime({
    sessionId: "sess_live",
    scope,
    rawEnv: fakeEnv,
    cwd: "/tmp/acme-repo",
    modelCandidates: [{ provider: "openai-codex", modelId: "sol-1", available: true }],
    requestUserDecision: hub.createQuestionHandler("sess_live"),
  });
  hub.attachRuntime(rt);

  const frames: StreamFrame[] = [];
  let viewState = createInitialViewState();
  const unsub = hub.watch("sess_live", (f) => {
    frames.push(f);
    viewState = applyStreamFrame(viewState, f);
  });

  assert.equal(frames[0]?.type, "hello");
  assert.equal(frames[1]?.type, "snapshot");
  assert.equal(viewState.connected, true);

  const server = new CoopDaemonServer({ hub, bearerToken: "secret-tok" });
  const { url } = await server.start();
  const headers = {
    Authorization: "Bearer secret-tok",
    "Content-Type": "application/json",
  };

  try {
    // 1. Auth required
    const unauth = await fetch(`${url}/v1/health`);
    assert.equal(unauth.status, 401);

    // 2. Idempotent turn submission
    const t1 = await (
      await fetch(`${url}/v1/sessions/sess_live/turns`, {
        method: "POST",
        headers,
        body: JSON.stringify({ requestId: "req-1", text: "Check lineage" }),
      })
    ).json();
    const t1Dup = await (
      await fetch(`${url}/v1/sessions/sess_live/turns`, {
        method: "POST",
        headers,
        body: JSON.stringify({ requestId: "req-1", text: "Check lineage" }),
      })
    ).json();
    assert.equal(t1.duplicate, false);
    assert.equal(t1Dup.duplicate, true);
    assert.equal(viewState.snapshot?.messages.length, 1);

    // 3. Prod deploy queues PendingApproval -> wrong permit rejected (403) -> exact permit succeeds (200)
    // Count every tool invocation from here: a refused permit must run nothing.
    let execCalls = 0;
    const realExec = fakeEnv.exec;
    fakeEnv.exec = async (...args) => {
      execCalls += 1;
      return realExec(...args);
    };
    const req = await hub.requestToolExecution("sess_live", "turn_2", "sqlsc_mutate", {
      subcommand: "deploy",
      environment: "Acme-Prod",
    });
    assert.equal(req.executed, false);
    assert.ok(req.approval);
    assert.equal(viewState.snapshot?.pendingApprovals.length, 1);

    const badPermit = await fetch(
      `${url}/v1/sessions/sess_live/approvals/${req.approval!.approvalId}`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ approved: true, typedPermit: "WRONG" }),
      },
    );
    assert.equal(badPermit.status, 403);

    const goodPermit = await fetch(
      `${url}/v1/sessions/sess_live/approvals/${req.approval!.approvalId}`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          approved: true,
          typedPermit: req.approval!.decision.requiredPermitPhrase,
        }),
      },
    );
    assert.equal(goodPermit.status, 403);
    // Even the exact phrase: a production permit is never given over HTTP, for any session kind.
    assert.match(((await goodPermit.json()) as { error: string }).error, /never given through the daemon.*outside this session/);
    assert.deepEqual(rt.getWorkflowState().activeProdPermits, [], "no permit was created");
    assert.equal(execCalls, 0, "the deploy was not invoked");
    assert.equal(viewState.snapshot?.pendingApprovals.length, 1, "still pending after the refusal");
    // Approving it without a permit is refused the same way; declining it is the only way to clear it.
    const bareApprove = await fetch(`${url}/v1/sessions/sess_live/approvals/${req.approval!.approvalId}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ approved: true }),
    });
    assert.equal(bareApprove.status, 403);
    assert.equal(execCalls, 0, "the deploy was not invoked");
    const decline = await fetch(`${url}/v1/sessions/sess_live/approvals/${req.approval!.approvalId}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ approved: false }),
    });
    assert.equal(decline.status, 200);
    assert.deepEqual(rt.getWorkflowState().activeProdPermits, [], "no permit was created");
    assert.equal(execCalls, 0, "the deploy was not invoked");
    assert.equal(viewState.snapshot?.pendingApprovals.length, 0);

    // 4. ask_user pauses cleanly and resolves over HTTP
    const askPromise = rt.invokeTool(
      "turn_3",
      "ask_user",
      {
        question: "Grain?",
        context: "Ambiguous table grain.",
        options: [
          { id: "line", label: "Order line" },
          { id: "header", label: "Order header" },
        ],
      },
      true,
    );

    for (let i = 0; i < 100 && !viewState.snapshot?.pendingQuestions.length; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const qId = viewState.snapshot?.pendingQuestions[0]?.questionId;
    assert.ok(qId);

    const ansRes = await fetch(`${url}/v1/sessions/sess_live/questions/${qId}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ selectedOptionId: "line" }),
    });
    assert.equal(ansRes.status, 200);

    const askOutcome = await askPromise;
    assert.equal(askOutcome.executed, true);
    assert.equal((askOutcome.result as any).selectedOptionId, "line");
    assert.equal(viewState.snapshot?.pendingQuestions.length, 0);
  } finally {
    unsub();
    await server.stop();
  }
});

test("TUI branding formats Cooptimize footer and filters slash autocomplete safely", () => {
  const footer = formatCoopFooter({
    version: "0.1.0",
    sessionName: "acme",
    branch: "main",
    model: "openai-codex/sol-1",
    phase: "discover",
    contextPct: 24,
  });
  assert.match(footer, /⬡ Cooptimize v0\.1\.0/);
  assert.match(footer, /ctx 24%/);

  assert.deepEqual(filterSlashAutocomplete("/dep"), ["/deploy-brief"]);
  assert.deepEqual(filterSlashAutocomplete("/unknown"), []);
});
