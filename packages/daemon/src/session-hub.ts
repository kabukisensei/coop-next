import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  ConfigSecurityError,
  defaultClientBaseDir,
  loadProjectConfig,
  ProjectConfigError,
  resolveScope,
  type ResolvedScope,
} from "@coop/config";
import type { ExecutionEnv } from "@coop/policy";
import {
  CoopConversationBusyError,
  CoopSessionRuntime,
  createConfiguredModels,
  type CoopFollower,
  type CoopPolicyBlock,
  type CoopRunOutcome,
  type CoopHarness,
  type CoopTurnEvent,
  type OpenCoopHarnessOptions,
} from "@coop/runtime";
import type { UserDecisionRequest, UserDecisionResponse } from "@coop/tools-coop";
import type {
  ApprovalDecisionBody,
  CreateSessionRequest,
  CreateSessionResponse,
  PendingApproval,
  QuestionAnswerBody,
  SessionSnapshot,
  StreamFrame,
  SubmitTurnRequest,
  TranscriptMessage,
} from "./protocol.ts";

/** An error with the HTTP status the server answers it with. */
export class DaemonHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "DaemonHttpError";
    this.status = status;
  }
}

/** The models a session's harness runs with. */
export interface SessionModelChoice {
  models: OpenCoopHarnessOptions["models"];
  model?: { provider: string; modelId: string };
}

/** Picks the models for a new or resumed session. Default: the configured provider (`createConfiguredModels`). */
export type SessionModelFactory = (session: {
  sessionId: string;
  scope: ResolvedScope;
}) => SessionModelChoice | Promise<SessionModelChoice>;

export interface SessionHubOptions {
  modelFactory?: SessionModelFactory;
  /** Where client directories (and their session storage) live. Default `~/.coop/clients`. */
  clientBaseDir?: string;
  machineDir?: string;
}

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

const PROD_PERMIT_MESSAGE =
  "A production permit is never given through the daemon. It is a person's separate go-ahead, given outside this session; nothing was run.";

const BUSY_MESSAGE =
  "Session is busy: a turn is running or waiting for an approval. Wait for it to end, or abort it, then submit again.";

/** The daemon's turn: from an accepted submitTurn until its runs settled and no approval waits. */
interface ActiveTurn {
  /** Runs of this turn not settled yet (the input, then approval notes). */
  inflight: number;
  aborted: boolean;
  settling: Set<Promise<void>>;
  last?: CoopRunOutcome | undefined;
}

/** Daemon sessions run tools only through the durable harness; the in-process tool path is closed. */
const NO_IN_PROCESS_ENV: ExecutionEnv = {
  readFile: () => Promise.reject(new Error("Daemon sessions run tools through the durable harness only.")),
  writeFile: () => Promise.reject(new Error("Daemon sessions run tools through the durable harness only.")),
  exec: () => Promise.reject(new Error("Daemon sessions run tools through the durable harness only.")),
};

interface ManagedSession {
  runtime: CoopSessionRuntime;
  /** Set for sessions the daemon opened on a durable harness (`openSession`). */
  coop?: CoopHarness | undefined;
  follower?: CoopFollower | undefined;
  repoRoot?: string;
  turn?: ActiveTurn | undefined;
  seq: number;
  messages: TranscriptMessage[];
  seenRequestIds: Set<string>;
  pendingApprovals: Map<string, PendingApproval>;
  /** Where the grant for a harness approval applies (conversation and cwd of the blocked call). */
  approvalScopes: Map<string, { conversationId: number; cwd: string }>;
  pendingQuestions: Map<
    string,
    {
      req: UserDecisionRequest;
      resolve: (res: UserDecisionResponse) => void;
      reject: (error: Error) => void;
    }
  >;
  subscribers: Set<(frame: StreamFrame) => void>;
}

/**
 * Owns active CoopSessionRuntime instances, enforces idempotent requestIds,
 * manages durable pending approvals / ask_user questions, and streams
 * hello -> snapshot -> delta frames to TUI, Desktop, and CI clients.
 */
export class SessionHub {
  private readonly sessions = new Map<string, ManagedSession>();
  private readonly opening = new Map<string, Promise<CreateSessionResponse>>();
  private readonly modelFactory: SessionModelFactory;
  private readonly clientBaseDir: string;
  private readonly machineDir: string | undefined;

  constructor(options: SessionHubOptions = {}) {
    this.modelFactory = options.modelFactory ?? (() => createConfiguredModels());
    this.clientBaseDir = options.clientBaseDir ?? defaultClientBaseDir();
    this.machineDir = options.machineDir;
  }

  /**
   * Opens a session on a durable harness: resolves the client pack under `repoRoot`, opens the
   * session's SQLite storage (resuming it when it exists) and attaches it. An attached session is
   * returned as it is.
   */
  async openSession(req: CreateSessionRequest): Promise<CreateSessionResponse> {
    if (!req || typeof req.repoRoot !== "string" || !path.isAbsolute(req.repoRoot)) {
      throw new DaemonHttpError(400, "repoRoot must be an absolute path.");
    }
    if (req.sessionId !== undefined && (typeof req.sessionId !== "string" || !SESSION_ID.test(req.sessionId))) {
      throw new DaemonHttpError(400, "sessionId must be 1-64 letters, digits, '_' or '-'.");
    }
    const sessionId = req.sessionId ?? `s_${crypto.randomUUID()}`;
    const attached = this.sessions.get(sessionId);
    if (attached) {
      if (attached.repoRoot !== path.resolve(req.repoRoot)) {
        throw new DaemonHttpError(409, `Session ${sessionId} is open for another repository.`);
      }
      return { sessionId, resumed: true, snapshot: this.buildSnapshot(attached) };
    }
    const inFlight = this.opening.get(sessionId);
    if (inFlight) return inFlight;
    const opening = this.openHarnessSession(sessionId, path.resolve(req.repoRoot)).finally(() =>
      this.opening.delete(sessionId),
    );
    this.opening.set(sessionId, opening);
    return opening;
  }

  private async openHarnessSession(sessionId: string, repoRoot: string): Promise<CreateSessionResponse> {
    let scope: ResolvedScope;
    try {
      scope = resolveScope({
        repoRoot,
        project: await loadProjectConfig(repoRoot),
        clientBaseDir: this.clientBaseDir,
        ...(this.machineDir ? { machineDir: this.machineDir } : {}),
      });
    } catch (error) {
      if (error instanceof ProjectConfigError || error instanceof ConfigSecurityError) {
        throw new DaemonHttpError(422, error.message);
      }
      throw error;
    }
    // One SQLite file per session under the client directory: a session is its root conversation.
    const sqlitePath = path.join(scope.paths.clientDir, "sessions", `${sessionId}.sqlite`);
    const resumed = await fs.stat(sqlitePath).then(
      () => true,
      () => false,
    );
    await fs.mkdir(path.dirname(sqlitePath), { recursive: true });
    const { models, model } = await this.modelFactory({ sessionId, scope });

    const runtime = new CoopSessionRuntime({
      sessionId,
      scope,
      rawEnv: NO_IN_PROCESS_ENV,
      cwd: repoRoot,
      modelCandidates: [],
      requestUserDecision: this.createQuestionHandler(sessionId),
    });
    const coop = await runtime.openDurableHarness({
      models,
      ...(model ? { model } : {}),
      sqlitePath,
      onPolicyBlock: (block) => this.onPolicyBlock(sessionId, block),
    });
    try {
      const managed = this.newManagedSession(runtime);
      managed.coop = coop;
      managed.repoRoot = repoRoot;
      managed.follower = await coop.follow((event) => this.onTurnEvent(managed, event));
      // The transcript and the requestIds already used come from the stored conversation, so a
      // restarted daemon shows every earlier message and still treats a retried request as a duplicate.
      for (const m of managed.follower.messages) {
        managed.messages.push({ id: m.id, ts: m.ts, role: m.role, text: m.text });
        if (m.requestId) managed.seenRequestIds.add(m.requestId);
      }
      this.sessions.set(sessionId, managed);
      coop.resume(); // continue work a previous daemon left unfinished
      return { sessionId, resumed, snapshot: this.buildSnapshot(managed) };
    } catch (error) {
      await coop.close().catch(() => undefined);
      throw error;
    }
  }

  /** Stops every session's harness (the daemon is shutting down). */
  async close(): Promise<void> {
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    for (const s of sessions) {
      // An open question holds its tool call, and the harness waits for running tools on close: fail
      // the call so the close can finish instead of waiting for a person forever. ask_user is
      // replay-unsafe, so the resumed run reports the call as interrupted.
      for (const entry of s.pendingQuestions.values()) {
        entry.reject(new Error("The daemon stopped before a person answered this question; ask again if it still matters."));
      }
      s.pendingQuestions.clear();
      await s.follower?.stop().catch(() => undefined);
      await s.coop?.close().catch(() => undefined);
    }
  }

  /** Harness events become frames: completed messages, the streamed answer, tool status. */
  private onTurnEvent(s: ManagedSession, event: CoopTurnEvent): void {
    switch (event.kind) {
      case "message": {
        const message: TranscriptMessage = {
          id: event.message.id,
          ts: event.message.ts,
          role: event.message.role,
          text: event.message.text,
        };
        if (message.role === "assistant") {
          this.emitDelta(s, { kind: "assistant_text", messageId: message.id, text: message.text, final: true });
        }
        s.messages.push(message);
        this.emitDelta(s, { kind: "message_added", message });
        return;
      }
      case "assistant_partial":
        this.emitDelta(s, { kind: "assistant_text", messageId: event.messageId, text: event.text, final: false });
        return;
      case "tool_status":
        this.emitDelta(s, {
          kind: "tool_status",
          callId: event.callId,
          tool: event.tool,
          status: event.status,
          summary: event.summary,
        });
        return;
    }
  }

  private newManagedSession(runtime: CoopSessionRuntime): ManagedSession {
    return {
      runtime,
      seq: 0,
      messages: [],
      seenRequestIds: new Set(),
      pendingApprovals: new Map(),
      approvalScopes: new Map(),
      pendingQuestions: new Map(),
      subscribers: new Set(),
    };
  }

  attachRuntime(runtime: CoopSessionRuntime): SessionSnapshot {
    const managed: ManagedSession = {
      runtime,
      seq: 0,
      messages: [],
      seenRequestIds: new Set(),
      pendingApprovals: new Map(),
      approvalScopes: new Map(),
      pendingQuestions: new Map(),
      subscribers: new Set(),
    };
    this.sessions.set(runtime.sessionId, managed);
    return this.buildSnapshot(managed);
  }

  getSnapshot(sessionId: string): SessionSnapshot | undefined {
    const s = this.sessions.get(sessionId);
    return s ? this.buildSnapshot(s) : undefined;
  }

  watch(sessionId: string, listener: (frame: StreamFrame) => void): () => void {
    const s = this.requireSession(sessionId);
    s.subscribers.add(listener);

    listener({
      type: "hello",
      protocolVersion: 1,
      sessionId,
      serverTime: new Date().toISOString(),
    });
    listener({
      type: "snapshot",
      snapshot: this.buildSnapshot(s),
    });

    return () => {
      s.subscribers.delete(listener);
    };
  }

  /**
   * Idempotent turn submission: duplicate requestIds are ignored cleanly. On a harness session the
   * user message is stored, then the model turn runs in the background; the call returns once the
   * input is admitted. One turn at a time: a second turn while one runs (or waits for an approval)
   * is refused with 409, not queued.
   */
  async submitTurn(
    sessionId: string,
    req: SubmitTurnRequest,
  ): Promise<{ accepted: boolean; duplicate: boolean; messageId?: string }> {
    const s = this.requireSession(sessionId);
    if (!req || typeof req.requestId !== "string" || req.requestId === "" || typeof req.text !== "string") {
      throw new DaemonHttpError(400, "requestId and text must be strings (requestId non-empty).");
    }
    if (s.seenRequestIds.has(req.requestId)) {
      return { accepted: true, duplicate: true };
    }
    const messageId = `msg_${crypto.randomUUID().slice(0, 8)}`;
    if (s.coop) {
      if (s.turn) throw new DaemonHttpError(409, BUSY_MESSAGE);
      s.seenRequestIds.add(req.requestId);
      const turn: ActiveTurn = { inflight: 0, aborted: false, settling: new Set() };
      s.turn = turn;
      let submitted: Awaited<ReturnType<CoopHarness["submit"]>>;
      try {
        submitted = await s.coop.submit(req.text, {
          requestId: req.requestId,
          whenBusy: "reject",
          display: { role: "user", messageId },
        });
      } catch (error) {
        s.turn = undefined;
        s.seenRequestIds.delete(req.requestId);
        if (error instanceof CoopConversationBusyError) throw new DaemonHttpError(409, BUSY_MESSAGE);
        throw error;
      }
      this.trackRun(s, turn, submitted.settled);
      await s.follower?.flush(); // the stored user message is in the snapshot before we answer
      return { accepted: true, duplicate: false, messageId };
    }
    s.seenRequestIds.add(req.requestId);

    const message: TranscriptMessage = {
      id: messageId,
      ts: new Date().toISOString(),
      role: "user",
      text: req.text,
    };
    s.messages.push(message);
    this.emitDelta(s, { kind: "message_added", message });
    return { accepted: true, duplicate: false, messageId: message.id };
  }

  /** Counts a run of the turn until it settles; the turn ends when nothing runs and nothing waits. */
  private trackRun(s: ManagedSession, turn: ActiveTurn, settled: Promise<CoopRunOutcome>): void {
    turn.inflight += 1;
    const done = settled
      .catch((): CoopRunOutcome => ({ status: "unanswered", reason: "faulted" }))
      .then(async (outcome) => {
        await s.follower?.flush(); // every stored message is out before the turn ends
        turn.inflight -= 1;
        turn.last = outcome;
        this.maybeEndTurn(s, turn);
      });
    turn.settling.add(done);
    void done.finally(() => turn.settling.delete(done));
  }

  private maybeEndTurn(s: ManagedSession, turn: ActiveTurn): void {
    if (s.turn !== turn || turn.inflight > 0 || s.pendingApprovals.size > 0) return;
    s.turn = undefined;
    const reason = turn.aborted
      ? "aborted"
      : turn.last?.status === "done"
        ? "answered"
        : (turn.last?.reason ?? "failed");
    this.emitDelta(s, { kind: "turn_ended", reason });
  }

  /** Queues a PolicyKernel-paused tool call as a durable PendingApproval. */
  async requestToolExecution(
    sessionId: string,
    turnId: string,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<{ executed: boolean; approval?: PendingApproval; result?: unknown }> {
    const s = this.requireSession(sessionId);
    const outcome = await s.runtime.invokeTool(turnId, toolName, args, false);
    if (outcome.executed) {
      this.emitDelta(s, { kind: "workflow_updated", workflow: s.runtime.getWorkflowState() });
      return { executed: true, result: outcome.result };
    }

    if (
      outcome.decision.action === "require_approval" ||
      outcome.decision.action === "require_prod_permit"
    ) {
      const approval: PendingApproval = {
        approvalId: `apr_${crypto.randomUUID().slice(0, 8)}`,
        sessionId,
        turnId,
        toolName,
        args,
        decision: outcome.decision,
        createdAt: new Date().toISOString(),
      };
      s.pendingApprovals.set(approval.approvalId, approval);
      this.emitDelta(s, { kind: "approval_requested", approval });
      return { executed: false, approval };
    }

    return { executed: false };
  }

  /**
   * Aborts the session's turn through pi-durable's abort: the running work stops, approvals and
   * questions that waited for a person are withdrawn, and `turn_ended` (reason `aborted`) follows. Idempotent: with
   * no turn running it changes nothing and reports `aborted: false`.
   */
  async abortTurn(sessionId: string): Promise<{ ok: true; aborted: boolean }> {
    const s = this.requireSession(sessionId);
    if (!s.coop) throw new DaemonHttpError(409, "This session has no durable harness; there is no turn to abort.");
    const turn = s.turn;
    if (turn) turn.aborted = true;
    for (const approvalId of [...s.pendingApprovals.keys()]) {
      s.pendingApprovals.delete(approvalId);
      s.approvalScopes.delete(approvalId);
      this.emitDelta(s, { kind: "approval_resolved", approvalId, approved: false });
    }
    // An open ask_user question holds its tool call, and pi-durable's abort waits for running tools:
    // close the question as unanswered first, or the abort would wait for a person forever.
    for (const [questionId, entry] of [...s.pendingQuestions]) {
      const response: UserDecisionResponse = {
        questionId,
        freeText: "[coop] The person aborted the turn; no answer was given.",
        answeredAt: new Date().toISOString(),
      };
      s.pendingQuestions.delete(questionId);
      this.emitDelta(s, { kind: "question_resolved", response });
      entry.resolve(response);
    }
    await s.coop.abort();
    if (!turn) return { ok: true, aborted: false };
    await Promise.allSettled([...turn.settling]);
    this.maybeEndTurn(s, turn);
    return { ok: true, aborted: true };
  }

  /** The policy hook held a model call for a person: show it as a pending approval. */
  private onPolicyBlock(sessionId: string, block: CoopPolicyBlock): void {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    const approval: PendingApproval = {
      approvalId: `apr_${crypto.randomUUID().slice(0, 8)}`,
      sessionId,
      turnId: block.callId,
      toolName: block.toolName,
      args: block.args,
      decision: block.decision,
      createdAt: new Date().toISOString(),
    };
    s.pendingApprovals.set(approval.approvalId, approval);
    s.approvalScopes.set(approval.approvalId, { conversationId: block.conversationId, cwd: block.cwd });
    this.emitDelta(s, { kind: "approval_requested", approval });
  }

  /**
   * Harness sessions: approval is block-then-retry. Approving records a one-shot grant for the exact
   * call in the ApprovalLedger and tells the model to retry that identical call; declining tells the
   * model it was declined. A production permit is never satisfied here (403, nothing runs).
   */
  private async resolveHarnessApproval(
    s: ManagedSession,
    coop: CoopHarness,
    approvalId: string,
    body: ApprovalDecisionBody,
  ): Promise<{ ok: boolean; status?: number; error?: string }> {
    const pending = s.pendingApprovals.get(approvalId);
    const scope = s.approvalScopes.get(approvalId);
    if (!pending || !scope) return { ok: false, status: 404, error: `Unknown approvalId: ${approvalId}` };
    if (body?.typedPermit !== undefined || (body?.approved === true && pending.decision.action === "require_prod_permit")) {
      return { ok: false, status: 403, error: PROD_PERMIT_MESSAGE };
    }
    if (typeof body?.approved !== "boolean") {
      return { ok: false, status: 400, error: "approved must be true or false." };
    }
    s.pendingApprovals.delete(approvalId);
    s.approvalScopes.delete(approvalId);
    if (body.approved) coop.approvals.grant(pending.toolName, pending.args, scope);
    this.emitDelta(s, { kind: "approval_resolved", approvalId, approved: body.approved });

    const call = `"${pending.toolName}" call (${pending.turnId})`;
    const note = body.approved
      ? {
          model: `[coop] A person approved your blocked ${call}. Retry exactly the same call now, with these arguments: ${JSON.stringify(pending.args)}. A call with any other arguments is blocked again.`,
          display: `Approved: ${pending.toolName}`,
        }
      : {
          model: `[coop] A person declined your blocked ${call}. Do not retry it; continue without it, or ask the person how to proceed.`,
          display: `Declined: ${pending.toolName}`,
        };
    let turn = s.turn;
    if (!turn) {
      turn = { inflight: 0, aborted: false, settling: new Set() };
      s.turn = turn;
    }
    try {
      const { settled } = await coop.submit(note.model, {
        display: { role: "system", messageId: `note_${crypto.randomUUID().slice(0, 8)}`, text: note.display },
      });
      this.trackRun(s, turn, settled);
      await s.follower?.flush();
    } catch (error) {
      this.maybeEndTurn(s, turn);
      throw error;
    }
    return { ok: true };
  }

  /** Resolves a pending approval (validating typedPermit for production mutations). */
  async resolveApproval(
    sessionId: string,
    approvalId: string,
    body: ApprovalDecisionBody,
  ): Promise<{ ok: boolean; status?: number; error?: string; result?: unknown }> {
    const s = this.requireSession(sessionId);
    if (s.coop) return this.resolveHarnessApproval(s, s.coop, approvalId, body);
    const pending = s.pendingApprovals.get(approvalId);
    if (!pending) {
      return { ok: false, error: `Unknown approvalId: ${approvalId}` };
    }

    if (!body.approved) {
      s.pendingApprovals.delete(approvalId);
      this.emitDelta(s, { kind: "approval_resolved", approvalId, approved: false });
      return { ok: true };
    }

    if (pending.decision.action === "require_prod_permit") {
      const expected = pending.decision.requiredPermitPhrase ?? "";
      if (!body.typedPermit || body.typedPermit.trim() !== expected) {
        return {
          ok: false,
          error: `Production permit mismatch. Expected exact phrase: "${expected}"`,
        };
      }
      const target = expected.replace(/^PERMIT PROD\s+/i, "").trim() || "production";
      s.runtime.grantProdPermit(target);
    }

    s.pendingApprovals.delete(approvalId);
    this.emitDelta(s, { kind: "approval_resolved", approvalId, approved: true });

    const outcome = await s.runtime.invokeTool(
      pending.turnId,
      pending.toolName,
      pending.args,
      true,
    );
    this.emitDelta(s, { kind: "workflow_updated", workflow: s.runtime.getWorkflowState() });
    return { ok: true, result: outcome.result };
  }

  /** Creates a durable pending question for ask_user and waits for client answer. */
  createQuestionHandler(sessionId: string) {
    return (req: UserDecisionRequest): Promise<UserDecisionResponse> => {
      const s = this.requireSession(sessionId);
      return new Promise<UserDecisionResponse>((resolve, reject) => {
        s.pendingQuestions.set(req.questionId, { req, resolve, reject });
        this.emitDelta(s, { kind: "question_requested", question: req });
      });
    };
  }

  answerQuestion(
    sessionId: string,
    questionId: string,
    body: QuestionAnswerBody,
  ): { ok: boolean; error?: string; response?: UserDecisionResponse } {
    const s = this.requireSession(sessionId);
    const entry = s.pendingQuestions.get(questionId);
    if (!entry) {
      return { ok: false, error: `Unknown questionId: ${questionId}` };
    }
    const response: UserDecisionResponse = {
      questionId,
      ...(body.selectedOptionId ? { selectedOptionId: body.selectedOptionId } : {}),
      ...(body.freeText ? { freeText: body.freeText } : {}),
      answeredAt: new Date().toISOString(),
    };
    s.pendingQuestions.delete(questionId);
    this.emitDelta(s, { kind: "question_resolved", response });
    entry.resolve(response);
    return { ok: true, response };
  }

  private requireSession(sessionId: string): ManagedSession {
    const s = this.sessions.get(sessionId);
    if (!s) throw new DaemonHttpError(404, `Session not found: ${sessionId}`);
    return s;
  }

  private buildSnapshot(s: ManagedSession): SessionSnapshot {
    return {
      sessionId: s.runtime.sessionId,
      clientId: s.runtime.scope.clientId,
      seq: s.seq,
      workflow: s.runtime.getWorkflowState(),
      messages: [...s.messages],
      busy: s.turn !== undefined,
      pendingApprovals: Array.from(s.pendingApprovals.values()),
      pendingQuestions: Array.from(s.pendingQuestions.values()).map((q) => q.req),
    };
  }

  private emitDelta(
    s: ManagedSession,
    op: Extract<StreamFrame, { type: "delta" }>["op"],
  ): void {
    s.seq += 1;
    const frame: StreamFrame = { type: "delta", seq: s.seq, op };
    for (const sub of s.subscribers) {
      sub(frame);
    }
  }
}
