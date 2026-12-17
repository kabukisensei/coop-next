/**
 * The ONLY module that imports `@earendil-works/pi-durable` (marked Experimental upstream).
 * Everything pi-durable-shaped stays behind `openCoopHarness()` so an upstream API or storage
 * change touches this file alone.
 *
 * Two independent enforcement layers (docs/DESIGN.md §4):
 * - control plane: one extension, holding the tools and `hook(ToolTask, { beforeTool })`, that asks
 *   `PolicyKernel.evaluate()` and blocks on deny / require_approval / require_prod_permit;
 * - data plane: `env: () => GuardedDurableEnv`, which routes every file mutation through the
 *   coop `GuardedEnv` jail + out-of-repo backup and strips credentials from subprocesses.
 */
import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT, createContextKey, withContextValue, type Context } from "@earendil-works/chord/context";
import type { JsonObject as ModelToolArguments, Models, ModelThinkingLevel } from "@earendil-works/pi-ai";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import {
  ConversationBusy,
  ConversationIdle,
  createRegistry,
  defineExtension,
  InboxDoc,
  defineTool,
  Harness,
  hook,
  MemoryStorage,
  ROOT_CONVERSATION_ID,
  section,
  ToolTask,
  type Conversation,
  type EntryRecord,
  type JsonObject,
  type LiveState,
  type Report,
  type SettledSubmissionRecord,
  type ToolExecutionApi,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import {
  err,
  ExecutionError,
  FileError,
  getOrThrow,
  LineScanner,
  ok,
  type BinaryReader,
  type DirReader,
  type ExecutionEnv as DurableExecutionEnv,
  type FileChange,
  type FileInfo,
  type FileListing,
  type FileWatcher,
  type ListFilesOptions,
  type Result,
  type ShellExecOptions,
  type ShellExecResult,
  type TextLineReader,
  type WatchTarget,
} from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createCodingTools, type createEditTool, type createWriteTool } from "@earendil-works/pi-durable/tools";
import { arr, bool, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { buildClientMaterial, loadSessionStandards } from "./client-material.ts";
import { specVerifier, sqlCatalogVerifier, verifyChangeSet, type ChangeSetChecks, type ChangeSetVerifier } from "./verify.ts";
import { buildJoinMap, loadCatalog, localPathProblem, type Catalog, type ResolvedScope, type StandardsLibrary } from "@coop/config";
import { renderCharter } from "./charter.ts";
import type { ArtifactEvent, ArtifactKind, ArtifactLedger, ArtifactStatus } from "./artifacts.ts";
import { sanitizeChangeText } from "./change-text.ts";
import {
  changePathKey, changeSetHash, hashBytes, makeHop, MAX_CHANGE_SET_BYTES, MAX_CHANGE_SET_HOPS, MAX_FILE_BYTES,
  type ChangeSet, type Hop,
} from "./change-set.ts";
import {
  allowedCallers,
  appendAuditEntry,
  assertRootUnchanged,
  CoopToolRegistry,
  GuardedEnv,
  GuardedEnvError,
  isSecretFile,
  maxCapability,
  namesIgnoreCase,
  PolicyKernel,
  realPathAsOpened,
  realPathOfNearestAncestor,
  sanitizeExecEnv,
  type CapabilityClass,
  type CoopToolContract,
  type ExecutionEnv as CoopExecutionEnv,
  type PolicyDecision,
  type PolicyEvaluationContext,
  type WorkflowState,
} from "@coop/policy";
import {
  ASK_KINDS,
  DATA_DOC_READ_SUBCOMMANDS,
  LINEAGE_DIRECTIONS,
  PBI_REPORT_HOSTS,
  PBI_REPORT_MUTATE_SUBCOMMANDS,
  PBI_REPORT_READ_SUBCOMMANDS,
  createCatalogCheckTool,
  createCatalogDescribeTool,
  createProposeSpecTool,
  createStandardsLookupTool,
  registerAllCoopCliTools,
  SPEC_KINDS,
  SpecStore,
  SQLSC_MUTATE_SUBCOMMANDS,
  SQLSC_READ_SUBCOMMANDS,
  TE_MUTATE_MODES,
  type AskQuestion,
  type AskResult,
  type RegisteredCoopTool,
  type UserDecisionRequest,
  type UserDecisionResponse,
} from "@coop/tools-coop";

// ---------------------------------------------------------------------------------------------
// Workflow state (host-owned for Slice 1; Chord-document persistence is a later slice)
// ---------------------------------------------------------------------------------------------

/** Where the policy hook reads workflow state and where lineage checks are recorded. */
export interface CoopWorkflowSource {
  get(): WorkflowState;
  recordLineage(target: string): void;
}

/** Default in-memory workflow state. */
export class InMemoryWorkflow implements CoopWorkflowSource {
  private state: WorkflowState;

  constructor(isAtDeskSession = true) {
    this.state = {
      phase: "discover",
      lineageCheckedTargets: [],
      activeProdPermits: [],
      isAtDeskSession,
    };
  }

  get(): WorkflowState {
    return { ...this.state };
  }

  approvePlan(planId: string): void {
    this.state = { ...this.state, phase: "execute", approvedPlanId: planId };
  }

  recordLineage(target: string): void {
    if (!this.state.lineageCheckedTargets.includes(target)) {
      this.state = {
        ...this.state,
        lineageCheckedTargets: [...this.state.lineageCheckedTargets, target],
      };
    }
  }
}

// ---------------------------------------------------------------------------------------------
// One-shot human approvals for `require_approval` decisions
// ---------------------------------------------------------------------------------------------

function stableJson(value: unknown): string {
  // JSON.stringify writes `null` for undefined array elements; so does this (else `[undefined]` == `[]`).
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? "null" : stableJson(v))).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Where a grant applies. `conversationId` unset: the root (`ROOT_CONVERSATION_ID`). `cwd` unset: the ledger's default. */
export interface ApprovalScope {
  /** A pi-durable conversation ID (`Conversation.id`). */
  conversationId?: number;
  cwd?: string;
  /**
   * The real files behind symlinked path arguments when the call was judged and shown to the person
   * (`CoopPolicyBlock.aliases`; default none). The grant holds only while a retry resolves to the same
   * files: a link changed meanwhile asks for a fresh decision.
   */
  aliases?: readonly string[];
  /**
   * The full physical path of each path argument, by argument name (`CoopPolicyBlock.realPaths`; default
   * none). The policy hook binds here every path argument not spelled below the working directory, even
   * when its physical path adds nothing to what the person is shown, and every one reached through a
   * link inside the repository. Compared exactly on a retry: a junction, or the checkout alias the path
   * is spelled through, moved between two directories asks again.
   */
  realPaths?: Readonly<Record<string, string>>;
}

export interface ApprovalLedgerOptions {
  /** Working directory grants bind to when none is given. */
  defaultCwd: string;
  /** How long an unused grant stays valid. Default 15 minutes. */
  ttlMs?: number;
  /** Clock, injectable for tests. Default `Date.now`. */
  now?: () => number;
}

const DEFAULT_APPROVAL_TTL_MS = 15 * 60_000;

/** One issued grant: `revoke()` withdraws this grant only, never another grant for the same call. */
export interface ApprovalGrant {
  revoke(): void;
}

/**
 * Approvals a person granted for one exact call: conversation + cwd + tool name + arguments.
 *
 * Grants key on NORMALISED arguments: `path` / `file_path` go through `normalizeToolPathArg`
 * against the grant's cwd, exactly as the policy hook normalises them before the kernel judges
 * them. So a grant made from the raw call (`{ path: ".env" }`), from `decision.targets`
 * (`/repo/.env`) or with `@.env` is the same grant, and `grant`, `consume` and `revoke` always
 * agree. A conversation left unset means the root conversation, `ROOT_CONVERSATION_ID`. Each
 * grant is consumed by the first matching call, expires after a TTL, and can be revoked. Nested
 * calls (a tool calling a tool) never consume a grant. Production permits are never satisfied by a
 * grant: the kernel only downgrades `require_prod_permit` to `require_approval` once a valid permit
 * is in workflow state.
 */
export class ApprovalLedger {
  /** key -> the unused grants for that exact call (each its own object, so one can be revoked alone). */
  private readonly grants = new Map<string, { expiresAt: number }[]>();
  private readonly defaultCwd: string;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(options: ApprovalLedgerOptions) {
    this.defaultCwd = path.resolve(options.defaultCwd);
    this.ttlMs = options.ttlMs ?? DEFAULT_APPROVAL_TTL_MS;
    this.now = options.now ?? Date.now;
  }

  private key(
    toolName: string,
    args: Record<string, unknown>,
    conversation: number,
    cwd: string | undefined,
    aliases: readonly string[] = [],
    realPaths: Readonly<Record<string, string>> = {},
  ): string {
    const fold = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
    const dir = path.resolve(cwd ?? this.defaultCwd);
    const normalized = normalizePathArgs(args, dir);
    const realTargets = [...new Set(aliases.map((a) => fold(path.resolve(a))))].sort();
    // Real paths compare exactly: realpath gives an existing name in its stored case, so folding would
    // only merge distinct files of a case-sensitive directory.
    return [String(conversation), fold(dir), toolName, stableJson(normalized), stableJson(realTargets), stableJson(realPaths)].join("\u0000");
  }

  /** Records one grant; the handle revokes exactly this grant (two identical approvals are two grants). */
  grant(toolName: string, args: Record<string, unknown>, scope: ApprovalScope = {}): ApprovalGrant {
    const k = this.key(toolName, args, scope.conversationId ?? ROOT_CONVERSATION_ID, scope.cwd, scope.aliases, scope.realPaths);
    const issued = { expiresAt: this.now() + this.ttlMs };
    this.grants.set(k, [...(this.grants.get(k) ?? []), issued]);
    return {
      revoke: () => {
        const left = (this.grants.get(k) ?? []).filter((g) => g !== issued);
        if (left.length === 0) this.grants.delete(k);
        else this.grants.set(k, left);
      },
    };
  }

  /** Withdraws every unused grant for this exact call. */
  revoke(toolName: string, args: Record<string, unknown>, scope: ApprovalScope = {}): void {
    this.grants.delete(this.key(toolName, args, scope.conversationId ?? ROOT_CONVERSATION_ID, scope.cwd, scope.aliases, scope.realPaths));
  }

  /** Withdraws every unused grant. */
  clear(): void {
    this.grants.clear();
  }

  /**
   * Uses up one live grant for this exact call, if there is one. A `nested` call never consumes.
   * `isRoot` is accepted for compatibility and no longer needed: root grants are keyed by
   * `ROOT_CONVERSATION_ID`, the root's real conversation ID.
   */
  consume(
    toolName: string,
    args: Record<string, unknown>,
    call: {
      conversationId: number;
      cwd: string;
      isRoot?: boolean;
      nested: boolean;
      aliases?: readonly string[];
      realPaths?: Readonly<Record<string, string>>;
    },
  ): boolean {
    if (call.nested) return false;
    const k = this.key(toolName, args, call.conversationId, call.cwd, call.aliases, call.realPaths);
    const live = (this.grants.get(k) ?? []).filter((g) => g.expiresAt > this.now());
    if (live.length === 0) {
      this.grants.delete(k);
      return false;
    }
    live.shift();
    if (live.length === 0) this.grants.delete(k);
    else this.grants.set(k, live);
    return true;
  }
}

// ---------------------------------------------------------------------------------------------
// Data plane: pi-durable ExecutionEnv routed through coop GuardedEnv
// ---------------------------------------------------------------------------------------------

/**
 * pi-durable `ExecutionEnv` whose every file mutation first passes `GuardedEnv.guardWrite()`
 * (repository jail + timestamped backup under `<client>/backups/`), and whose subprocesses never
 * inherit credential-looking variables. Reads delegate unchanged.
 */
export class GuardedDurableEnv implements DurableExecutionEnv {
  private readonly inner: DurableExecutionEnv;
  private readonly guard: GuardedEnv;

  constructor(inner: DurableExecutionEnv, guard: GuardedEnv) {
    this.inner = inner;
    this.guard = guard;
  }

  get id(): string {
    return this.inner.id;
  }

  get cwd(): string {
    return this.inner.cwd;
  }

  set cwd(value: string) {
    this.inner.cwd = value;
  }

  /** Jail check, then a backup of an existing file (`backup: false`: the jail check only). */
  private async gate(
    filePath: string,
    context: Context,
    backup = true,
  ): Promise<Result<string, FileError>> {
    const abs = await this.inner.absolutePath(filePath, context);
    if (!abs.ok) return abs;
    try {
      const resolved = backup
        ? (await this.guard.guardWrite(abs.value)).resolved
        : await this.guard.assertWithinAllowedRoots(abs.value);
      return ok(resolved);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code = error instanceof GuardedEnvError ? "permission_denied" : "unknown";
      return err(new FileError(code, message, abs.value, error instanceof Error ? error : undefined));
    }
  }

  /** Resolve the path for preview without invoking the backup or mutation path. */
  async resolveChangePath(p: string, c: Context): Promise<string> {
    const problem = localPathProblem(p);
    if (problem) throw new PathArgumentError(`path ${problem}; a file argument must be a local path`);
    const absolute = getOrThrow(await this.inner.absolutePath(p, c));
    const real = await realPathOfNearestAncestor(absolute);
    const secret = [absolute, real].find((name) => isSecretFile(name));
    if (secret) {
      throw new Error(`Secret file access requires explicit approval: ${secret === absolute ? absolute : `${absolute} -> ${secret}`}`);
    }
    getOrThrow(await this.gate(absolute, c, false));
    return real;
  }

  /** Whether names next to the target compare without case: Windows, or a case-folding volume. */
  async changePathsIgnoreCase(target: string): Promise<boolean> {
    return process.platform === "win32" || namesIgnoreCase(await nearestExisting(path.dirname(target)));
  }

  // --- mutations: gated --------------------------------------------------------------------
  async writeFile(p: string, content: string | Uint8Array, c: Context): Promise<Result<void, FileError>> {
    const replay = c.value(REPLAY_WRITE);
    if (replay) {
      const target = await this.resolveChangePath(p, c);
      if (!await sameChangePath(this, p, target)) throw new Error("Apply path changed since preflight");
      const { resolved, backupPath } = await this.guard.guardWrite(target);
      await replay(backupPath, async (original, rollback) => {
        // Restores the backed-up bytes without taking another backup of the replayed ones.
        if (!await sameChangePath(this, p, await this.resolveChangePath(p, rollback))) throw new Error("Restore path changed");
        getOrThrow(await this.inner.writeFile(p, original, rollback));
      });
      return this.inner.writeFile(resolved, content, c);
    }
    const g = await this.gate(p, c);
    return g.ok ? this.inner.writeFile(g.value, content, c) : g;
  }

  async appendFile(p: string, content: string | Uint8Array, c: Context): Promise<Result<void, FileError>> {
    const g = await this.gate(p, c);
    return g.ok ? this.inner.appendFile(g.value, content, c) : g;
  }

  async truncateFile(p: string, size: number, c: Context): Promise<Result<void, FileError>> {
    const g = await this.gate(p, c);
    return g.ok ? this.inner.truncateFile(g.value, size, c) : g;
  }

  async renameFile(src: string, dst: string, c: Context): Promise<Result<void, FileError>> {
    // Both ends must be inside the jail before either is backed up.
    const cd = await this.gate(dst, c, false);
    if (!cd.ok) return cd;
    const gs = await this.gate(src, c);
    if (!gs.ok) return gs;
    const gd = await this.gate(dst, c);
    return gd.ok ? this.inner.renameFile(gs.value, gd.value, c) : gd;
  }

  async remove(
    p: string,
    options: { recursive?: boolean; force?: boolean } | undefined,
    c: Context,
  ): Promise<Result<void, FileError>> {
    // Replay's rollback of a file it created: the jail check only, so the aborted bytes are not backed up.
    const created = c.value(REPLAY_REMOVE_CREATED);
    const unbacked = created !== undefined && !options?.recursive && await sameChangePath(this, created, p);
    const g = await this.gate(p, c, !unbacked);
    return g.ok ? this.inner.remove(g.value, options, c) : g;
  }

  async createDir(
    p: string,
    options: { recursive?: boolean } | undefined,
    c: Context,
  ): Promise<Result<void, FileError>> {
    const g = await this.gate(p, c);
    return g.ok ? this.inner.createDir(g.value, options, c) : g;
  }

  async flushFile(p: string, c: Context): Promise<Result<void, FileError>> {
    // Opens the file for writing: jail check, no backup (it changes no content).
    const g = await this.gate(p, c, false);
    return g.ok ? this.inner.flushFile(g.value, c) : g;
  }

  async flushDir(p: string, c: Context): Promise<Result<void, FileError>> {
    // Windows opens the directory for writing to flush it: jail check, no backup (it changes no content).
    const g = await this.gate(p, c, false);
    return g.ok ? this.inner.flushDir(g.value, c) : g;
  }

  // --- subprocesses: credentials stripped ---------------------------------------------------
  exec(
    command: string | readonly string[],
    options: ShellExecOptions | undefined,
    c: Context,
  ): Promise<Result<ShellExecResult, ExecutionError>> {
    const base = options?.inheritEnv === false ? {} : process.env;
    const merged = sanitizeExecEnv({ ...base, ...(options?.env ?? {}) });
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(merged)) if (v !== undefined) env[k] = v;
    return this.inner.exec(command, { ...options, env, inheritEnv: false }, c);
  }

  // --- reads and the rest: delegated ------------------------------------------------------
  absolutePath(p: string, c: Context): Promise<Result<string, FileError>> {
    return this.inner.absolutePath(p, c);
  }
  joinPath(parts: string[], c: Context): Promise<Result<string, FileError>> {
    return this.inner.joinPath(parts, c);
  }
  readTextFile(p: string, c: Context): Promise<Result<string, FileError>> {
    return this.inner.readTextFile(p, c);
  }
  openTextLineReader(p: string, c: Context): Promise<Result<TextLineReader, FileError>> {
    return this.inner.openTextLineReader(p, c);
  }
  readTextLines(
    p: string,
    options: { maxLines?: number } | undefined,
    c: Context,
  ): Promise<Result<string[], FileError>> {
    return this.inner.readTextLines(p, options, c);
  }
  readBinaryFile(p: string, c: Context): Promise<Result<Uint8Array, FileError>> {
    return this.inner.readBinaryFile(p, c);
  }
  openBinaryReader(
    p: string,
    options: { noFollow?: boolean } | undefined,
    c: Context,
  ): Promise<Result<BinaryReader, FileError>> {
    return this.inner.openBinaryReader(p, options, c);
  }
  fileInfo(p: string, c: Context): Promise<Result<FileInfo, FileError>> {
    return this.inner.fileInfo(p, c);
  }
  listDir(p: string, c: Context): Promise<Result<FileInfo[], FileError>> {
    return this.inner.listDir(p, c);
  }
  listFiles(
    p: string,
    options: ListFilesOptions | undefined,
    c: Context,
  ): Promise<Result<FileListing, FileError>> {
    if (!this.inner.listFiles) {
      return Promise.resolve(err(new FileError("not_supported", "listFiles not supported", p)));
    }
    return this.inner.listFiles(p, options, c);
  }
  openDirReader(p: string, c: Context): Promise<Result<DirReader, FileError>> {
    return this.inner.openDirReader(p, c);
  }
  watch(
    targets: readonly WatchTarget[],
    onChange: (change: FileChange) => void,
    c: Context,
  ): Promise<Result<FileWatcher, FileError>> {
    return this.inner.watch(targets, onChange, c);
  }
  canonicalPath(p: string, c: Context): Promise<Result<string, FileError>> {
    return this.inner.canonicalPath(p, c);
  }
  exists(p: string, c: Context): Promise<Result<boolean, FileError>> {
    return this.inner.exists(p, c);
  }
  createTempDir(prefix: string | undefined, c: Context): Promise<Result<string, FileError>> {
    const bad = badTempName(prefix);
    return bad ? Promise.resolve(err(bad)) : this.inner.createTempDir(prefix, c);
  }
  createTempFile(
    options: { prefix?: string; suffix?: string } | undefined,
    c: Context,
  ): Promise<Result<string, FileError>> {
    const bad = badTempName(options?.prefix) ?? badTempName(options?.suffix);
    return bad ? Promise.resolve(err(bad)) : this.inner.createTempFile(options, c);
  }
  cleanup(c: Context): Promise<void> {
    return this.inner.cleanup(c);
  }
}

/**
 * Replay's hook for one write: it sees the backup path before the write and receives a restore for
 * rollback. Only this module holds the key, so no caller outside it can reach either.
 */
type ReplayWrite = (
  backupPath: string | undefined,
  restore: (original: Uint8Array, c: Context) => Promise<void>,
) => Promise<void>;
const REPLAY_WRITE = createContextKey<ReplayWrite>("coop.replayWrite");
/** Rollback's removal of the file at this path, which the replay created: no backup of its bytes. */
const REPLAY_REMOVE_CREATED = createContextKey<string>("coop.replayRemoveCreated");

async function removeEmptyChangeDir(env: GuardedDurableEnv, p: string, c: Context): Promise<void> {
  const resolved = await env.resolveChangePath(p, c);
  if (!await sameChangePath(env, p, resolved)) throw new Error("Rollback directory path changed");
  // ExecutionEnv.remove uses rm(), which cannot remove a directory without recursion.
  await fsp.rmdir(resolved);
}

const stagingOnlyMessage = "staging supports edit and write only";
const stagingRefusal = async (): Promise<Result<never, FileError>> =>
  err(new FileError("not_supported", stagingOnlyMessage));

export interface StagedFile {
  base: Uint8Array | undefined;
  hop: Hop;
  artifactKind?: ArtifactKind;
}

function checkFileSize(size: number): void {
  if (size > MAX_FILE_BYTES) throw new Error("Staging limit: 2 MiB per file");
}

async function readChangeBase(
  env: GuardedDurableEnv,
  p: string,
  context: Context,
): Promise<Uint8Array | undefined> {
  const info = await env.fileInfo(p, context);
  if (!info.ok && info.error.code === "not_found") return undefined;
  const stat = getOrThrow(info);
  if (stat.kind !== "file") throw new FileError("is_directory", `Path is not a file: ${p}`, p);
  checkFileSize(stat.size);
  const bytes = getOrThrow(await env.readBinaryFile(p, context));
  checkFileSize(bytes.byteLength);
  return bytes;
}

/**
 * One file tool invocation. The session publishes a pending write only after the tool succeeds.
 * Exported so tests can call every method directly; it reads through the guarded env and never writes.
 */
export class StagingEnv implements DurableExecutionEnv {
  readonly cwd: string;
  readonly id: string;
  pending: StagedFile | undefined;
  private readonly virtualDirs = new Set<string>();

  private readonly real: GuardedDurableEnv;
  private readonly files: ReadonlyMap<string, StagedFile>;
  private readonly requested: string;
  private readonly target: string;
  private readonly ignoreCase: boolean;
  private readonly base: Uint8Array | undefined;
  private readonly tool: "edit" | "write" | "read";

  constructor(
    real: GuardedDurableEnv, files: ReadonlyMap<string, StagedFile>, requested: string,
    target: string, ignoreCase: boolean, base: Uint8Array | undefined, tool: "edit" | "write" | "read",
  ) {
    this.real = real;
    this.files = files;
    this.requested = requested;
    this.target = target;
    this.ignoreCase = ignoreCase;
    this.base = base;
    this.tool = tool;
    this.cwd = real.cwd;
    this.id = `staging:${real.id}`;
  }

  private key(p: string): string {
    return changePathKey(p, this.ignoreCase);
  }

  private isTarget(p: string): boolean {
    return this.key(p) === this.key(this.requested) || this.key(p) === this.key(this.target);
  }

  private stagedBytes(p: string): Uint8Array | undefined {
    if (this.isTarget(p)) return this.pending?.hop.afterBytes ?? this.files.get(this.key(this.target))?.hop.afterBytes ?? this.base;
    return this.files.get(this.key(p))?.hop.afterBytes;
  }

  private isVirtualDir(p: string): boolean {
    const key = this.key(p);
    const prefix = key.endsWith(path.sep) ? key : key + path.sep;
    return this.virtualDirs.has(key) || [...this.files.keys()].some((file) => file.startsWith(prefix));
  }

  async writeFile(p: string, content: string | Uint8Array, c: Context): Promise<Result<void, FileError>> {
    if (this.tool === "read" || !this.isTarget(p)) return stagingRefusal();
    const key = this.key(this.target);
    const prior = this.files.get(key);
    const size = typeof content === "string" ? Buffer.byteLength(content) : content.byteLength;
    checkFileSize(size);
    if (!prior && this.files.size >= MAX_CHANGE_SET_HOPS) throw new Error("Staging limit: 100 hops");
    let total = (this.base?.byteLength ?? 0) + size;
    for (const [other, { hop }] of this.files) {
      if (other !== key) total += hop.beforeSize + hop.afterSize;
    }
    if (total > MAX_CHANGE_SET_BYTES) throw new Error("Staging limit: 10 MiB per change set");

    if (this.isVirtualDir(this.target)) return err(new FileError("is_directory", `Path is not a file: ${p}`, p));
    const parent = await this.createDir(path.dirname(this.target), { recursive: true }, c);
    if (!parent.ok) return parent;

    const destination = prior?.hop.path ?? this.target;
    const kind = this.base === undefined ? "create" : this.tool === "write" ? "overwrite" : "edit";
    this.pending = {
      base: this.base,
      artifactKind: kind,
      hop: makeHop(destination, path.relative(this.cwd, destination), this.ignoreCase, kind, this.base, Buffer.from(content)),
    };
    return ok(undefined);
  }

  async createDir(p: string, options: { recursive?: boolean } | undefined, c: Context): Promise<Result<void, FileError>> {
    if (this.tool === "read") return stagingRefusal();
    // Start with the guarded physical target's ancestors. A file staged earlier can obstruct a parent.
    const dir = path.resolve(this.cwd, p);
    const relative = path.relative(this.key(dir), this.key(this.target));
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      return stagingRefusal();
    }
    for (let at = dir; ; at = path.dirname(at)) {
      if (this.stagedBytes(at) !== undefined) return err(new FileError("not_directory", `Path is not a directory: ${at}`, at));
      if (this.isVirtualDir(at)) break;
      const info = await this.real.fileInfo(at, c);
      if (info.ok) {
        if (info.value.kind !== "directory") return err(new FileError("not_directory", `Path is not a directory: ${at}`, at));
        if (at === dir && options?.recursive === false) return err(new FileError("invalid", `Directory already exists: ${at}`, at));
        break;
      }
      if (info.error.code !== "not_found" || path.dirname(at) === at) return info;
      if (at !== dir && options?.recursive === false) return info;
      this.virtualDirs.add(this.key(at));
    }
    return ok(undefined);
  }

  async canonicalPath(p: string, c: Context): Promise<Result<string, FileError>> {
    return this.isTarget(p) ? ok(this.target) : this.real.canonicalPath(p, c);
  }

  absolutePath(p: string, c: Context) { return this.real.absolutePath(p, c); }
  joinPath(parts: string[], c: Context) { return this.real.joinPath(parts, c); }

  async fileInfo(p: string, c: Context): Promise<Result<FileInfo, FileError>> {
    const bytes = this.stagedBytes(p);
    if (bytes !== undefined) return ok({ path: p, name: path.basename(p), kind: "file", size: bytes.byteLength, mtimeMs: 0 });
    if (this.isVirtualDir(p)) return ok({ path: p, name: path.basename(p), kind: "directory", size: 0, mtimeMs: 0 });
    return this.real.fileInfo(p, c);
  }

  async exists(p: string, c: Context): Promise<Result<boolean, FileError>> {
    const info = await this.fileInfo(p, c);
    if (info.ok) return ok(true);
    return info.error.code === "not_found" ? ok(false) : info;
  }

  async readBinaryFile(p: string, c: Context): Promise<Result<Uint8Array, FileError>> {
    const bytes = this.stagedBytes(p);
    return bytes === undefined ? this.real.readBinaryFile(p, c) : ok(Buffer.from(bytes));
  }

  async readTextFile(p: string, c: Context): Promise<Result<string, FileError>> {
    const bytes = this.stagedBytes(p);
    return bytes === undefined ? this.real.readTextFile(p, c) : ok(Buffer.from(bytes).toString("utf8"));
  }

  async openTextLineReader(p: string, c: Context): Promise<Result<TextLineReader, FileError>> {
    const bytes = this.stagedBytes(p);
    if (bytes === undefined) return this.real.openTextLineReader(p, c);
    const text = Buffer.from(bytes).toString("utf8").replace(/^\uFEFF/, "");
    const lines = (text.match(/[^\n]*\n|[^\n]+/g) ?? [])[Symbol.iterator]();
    return ok({
      async readLine() {
        const next = lines.next();
        if (next.done) return ok(undefined);
        const terminated = next.value.endsWith("\n");
        return ok({ text: terminated ? next.value.replace(/\r?\n$/, "") : next.value, terminated });
      },
      async close() {},
    });
  }

  async readTextLines(p: string, options: { maxLines?: number } | undefined, c: Context): Promise<Result<string[], FileError>> {
    const reader = await this.openTextLineReader(p, c);
    if (!reader.ok) return reader;
    const lines: string[] = [];
    try {
      while (lines.length < (options?.maxLines ?? Infinity)) {
        const line = await reader.value.readLine(c);
        if (!line.ok) return line;
        if (line.value === undefined) break;
        lines.push(line.value.text);
      }
      return ok(lines);
    } finally {
      await reader.value.close(c);
    }
  }

  appendFile = stagingRefusal;
  truncateFile = stagingRefusal;
  renameFile = stagingRefusal;
  remove = stagingRefusal;
  createTempDir = stagingRefusal;
  createTempFile = stagingRefusal;
  watch = stagingRefusal;
  listFiles = stagingRefusal;
  listDir = stagingRefusal;
  openDirReader = stagingRefusal;
  async openBinaryReader(p: string, _options: { noFollow?: boolean } | undefined, c: Context): Promise<Result<BinaryReader, FileError>> {
    const bytes = this.stagedBytes(p);
    if (this.tool !== "read" || bytes === undefined) return stagingRefusal();
    const info = await this.fileInfo(p, c);
    return ok({
      async info() { return info; },
      async read(offset, length) { return ok(Uint8Array.from(bytes.subarray(offset, offset + length))); },
      async scanLines({ startLine, endLine }) {
        const scanner = new LineScanner(startLine, endLine);
        scanner.push(bytes);
        return ok(scanner.finish());
      },
      async close() {},
    });
  }
  async flushFile(): Promise<Result<void, FileError>> { return ok(undefined); }
  async flushDir(): Promise<Result<void, FileError>> { return ok(undefined); }
  async cleanup(): Promise<void> {}
  async exec(): Promise<Result<ShellExecResult, ExecutionError>> {
    return err(new ExecutionError("spawn_error", stagingOnlyMessage));
  }
}

function stagingToolApi(env: StagingEnv): ToolExecutionApi {
  const unavailable = (): never => { throw new Error("Staged tools only have access to the overlay"); };
  return {
    env, conversationId: ROOT_CONVERSATION_ID, callId: "staging",
    wake: undefined, checkpoint: undefined, outputWindow: undefined,
    get taskId() { return unavailable(); },
    get registry() { return unavailable(); },
    get models() { return unavailable(); },
    agent: unavailable, now: unavailable, output: unavailable, retainedOutput: unavailable,
    diagnostic: unavailable, details: unavailable, commit: unavailable, memo: unavailable,
    readSignal: unavailable, createTask: unavailable, getTask: unavailable, waitForTask: unavailable,
    conversation: unavailable, executeTool: unavailable,
    watchDoc: unavailable, snapshot: unavailable, snapshotAsOf: unavailable,
  };
}

/**
 * Freeze what a staged hop shows (hunks, lines, formats) once, so every change set can share it
 * instead of cloning millions of lines per call. The replay bytes are copied per call instead.
 */
function freezeShown(hop: Hop): Hop {
  for (const hunk of hop.hunks) {
    for (const line of hunk.lines) Object.freeze(line);
    Object.freeze(hunk.lines);
    Object.freeze(hunk);
  }
  Object.freeze(hop.hunks);
  Object.freeze(hop.formatChange);
  if (hop.beforeFormat) Object.freeze(hop.beforeFormat);
  if (hop.afterFormat) Object.freeze(hop.afterFormat);
  return hop;
}

/** Run the real coding registrations over a private overlay. No registration is installed here. */
export function openStaging(
  env: GuardedDurableEnv,
  context: Context = BACKGROUND_CONTEXT,
  onArtifact?: (status: ArtifactStatus, hop: Hop, setHash: string, kind?: ArtifactKind) => Promise<void>,
) {
  const tools = createCodingTools().tools ?? [];
  const editTool = tools.find((tool): tool is ReturnType<typeof createEditTool> => tool.name === "edit");
  const writeTool = tools.find((tool): tool is ReturnType<typeof createWriteTool> => tool.name === "write");
  if (!editTool || !writeTool) throw new Error("Expected the edit and write coding registrations");
  const files = new Map<string, StagedFile>();
  let tail = Promise.resolve();
  let generation = 0;
  let discardedWrites = Promise.resolve();
  const recordDiscard = (hop: Hop, setHash: string, kind: ArtifactKind | undefined) => {
    // Enqueue the ledger write immediately so readers see it before taking the ledger tail.
    const write = (async () => onArtifact?.("discarded", hop, setHash, kind))().catch(() => undefined);
    discardedWrites = Promise.all([discardedWrites, write]).then(() => undefined);
  };
  const currentHash = () => changeSetHash([...files.values()].map(({ hop }) => hop));
  return {
    run(name: string, args: ModelToolArguments, expectedPath?: string) {
      const started = generation;
      const result = tail.then(async () => {
        if (started !== generation) throw new Error("Staging session was discarded");
        if (name !== "edit" && name !== "write") throw new Error(stagingOnlyMessage);
        const tool = name === "edit" ? editTool : writeTool;
        const call = { type: "toolCall" as const, name, id: "staging", arguments: tool.prepareArguments?.(args) ?? args };
        const arguments_: JsonObject = validateToolArguments(tool, call);
        const { args: resolved } = await resolvePathArgs(arguments_, env.cwd, PATH_ARG_KEYS);
        const requested = String(resolved.path);
        const target = await env.resolveChangePath(requested, context);
        if (expectedPath !== undefined && !await sameChangePath(env, expectedPath, target)) {
          throw new Error("File target changed after policy evaluation. Retry staging the edit.");
        }
        const ignoreCase = await env.changePathsIgnoreCase(target);
        const key = changePathKey(target, ignoreCase);
        const prior = files.get(key);
        const base = prior ? prior.base : await readChangeBase(env, target, context);
        const overlay = new StagingEnv(env, files, requested, target, ignoreCase, base, name);
        const api = stagingToolApi(overlay);
        const output = name === "edit"
          ? await editTool.execute({ path: requested, edits: arguments_.edits as Parameters<typeof editTool.execute>[0]["edits"] }, api, context)
          : await writeTool.execute({ path: requested, content: arguments_.content as string }, api, context);
        if ("kind" in output) throw new Error("A staged file tool cannot park");
        if (started !== generation) throw new Error("Staging session was discarded");
        if (!output.isError && overlay.pending) {
          // A file written back to its base is no change: it leaves the set and stops counting toward the limits.
          const pending = overlay.pending;
          if (pending.hop.baseHash === pending.hop.afterHash) {
            const oldHash = onArtifact && prior ? currentHash() : undefined;
            files.delete(key);
            if (prior && oldHash !== undefined) await onArtifact?.("discarded", prior.hop, oldHash, prior.artifactKind);
          } else {
            const hop = freezeShown(pending.hop);
            files.set(key, { ...pending, hop });
            if (onArtifact) await onArtifact("proposed", hop, currentHash(), pending.artifactKind);
          }
        }
        return output;
      });
      tail = result.then(() => undefined, () => undefined);
      return result;
    },
    async overlayForRead(p: string): Promise<StagingEnv | undefined> {
      await tail;
      if (!files.size) return undefined;
      const target = await env.resolveChangePath(p, context);
      const ignoreCase = await env.changePathsIgnoreCase(target);
      const prior = files.get(changePathKey(target, ignoreCase));
      // As in run(): the overlay matches the requested path in its absolute form, as a tool opens it.
      const requested = getOrThrow(await env.absolutePath(p, context));
      return prior && new StagingEnv(env, new Map(), requested, target, ignoreCase, prior.hop.afterBytes, "read");
    },
    retain(set: ChangeSet) {
      const kept = new Set(set.hops.map((hop) => changePathKey(hop.path, hop.ignorePathCase)));
      const oldHash = onArtifact && files.size ? currentHash() : undefined;
      for (const [key, file] of files) {
        if (kept.has(key)) continue;
        files.delete(key);
        if (oldHash !== undefined) recordDiscard(file.hop, oldHash, file.artifactKind);
      }
      return discardedWrites;
    },
    applied(setHash: string, hops: Hop[]) {
      return Promise.all(hops.map((hop) => {
        const key = changePathKey(hop.path, hop.ignorePathCase);
        const file = files.get(key);
        if (file?.hop.afterHash === hop.afterHash) files.delete(key);
        return onArtifact?.("applied", hop, setHash, file?.artifactKind);
      }));
    },
    /** Each call returns its own hops and bytes. Their hunks and formats are shared and frozen. */
    changeSet(): ChangeSet {
      // A file written back to its base was already removed from `files` when it was staged.
      const hops = [...files.values()].map(({ hop }) => ({ ...hop, afterBytes: Uint8Array.from(hop.afterBytes) }));
      return { hops, hash: changeSetHash(hops) };
    },
    discard() {
      generation++;
      if (onArtifact && files.size) {
        const oldHash = currentHash();
        for (const { hop, artifactKind } of files.values()) recordDiscard(hop, oldHash, artifactKind);
      }
      files.clear();
      return discardedWrites;
    },
  };
}

export type ApplyChangeSetResult =
  | { ok: true; hops: { path: string; afterHash: string }[] }
  | { ok: false; stage: "preflight"; failedHop: Hop | null; reason: string; additionalFailedHops?: Hop[] }
  | {
    ok: false; stage: "write"; failedHop: Hop; restored: string[];
    /** Each file or created directory rollback could not restore; also listed in `reason`. */
    rollbackFailures: { path: string; reason: string }[];
    reason: string;
  };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function sameChangePath(env: GuardedDurableEnv, requested: string, target: string): Promise<boolean> {
  if (requested === target) return true;
  return changePathKey(requested, true) === changePathKey(target, true) && await env.changePathsIgnoreCase(target);
}

async function missingChangeDirs(env: GuardedDurableEnv, target: string, context: Context): Promise<string[]> {
  const missing: string[] = [];
  for (let dir = path.dirname(target); ; dir = path.dirname(dir)) {
    const info = await env.fileInfo(dir, context);
    if (info.ok) {
      if (info.value.kind !== "directory") throw new Error(`Path is not a directory: ${dir}`);
      return missing.reverse();
    }
    if (info.error.code !== "not_found" || dir === path.dirname(dir)) throw info.error;
    // Windows and macOS report the stored case of an existing ancestor: keep the name the disk will hold.
    const resolved = await env.resolveChangePath(dir, context);
    if (!await sameChangePath(env, dir, resolved)) throw new Error(`Apply directory path changed: ${dir}`);
    missing.push(resolved);
  }
}

let applyTail = Promise.resolve();

/** Replay exactly the approved bytes, using the guarded env's out-of-repo backups. */
export function applyChangeSet(
  set: ChangeSet,
  env: GuardedDurableEnv,
  approvedHash: string,
  context: Context = BACKGROUND_CONTEXT,
): Promise<ApplyChangeSetResult> {
  // Snapshot what replay reads, with its own copy of the bytes. Hunks can hold millions of lines
  // and replay never reads them, so they are not cloned.
  const snapshot: ChangeSet = {
    hash: set.hash,
    hops: set.hops.map((hop) => ({ ...hop, afterBytes: Uint8Array.from(hop.afterBytes) })),
  };
  const result = applyTail.then(() => replayChangeSet(snapshot, env, approvedHash, context));
  applyTail = result.then(() => undefined, () => undefined);
  return result;
}

async function replayChangeSet(
  set: ChangeSet,
  env: GuardedDurableEnv,
  approvedHash: string,
  context: Context,
): Promise<ApplyChangeSetResult> {
  if (!set.hops.length || set.hops.length > MAX_CHANGE_SET_HOPS) {
    return { ok: false, stage: "preflight", failedHop: null, reason: "Invalid change set hop count" };
  }
  if (set.hash !== approvedHash || changeSetHash(set.hops) !== approvedHash) {
    return { ok: false, stage: "preflight", failedHop: null, reason: "Change set does not match the approval hash" };
  }

  const seen = new Set<string>();
  const failures: { hop: Hop; reason: string }[] = [];
  let total = 0;
  for (const hop of set.hops) {
    try {
      const target = await env.resolveChangePath(hop.path, context);
      const ignoreCase = await env.changePathsIgnoreCase(target);
      const key = changePathKey(target, ignoreCase);
      if (key !== changePathKey(hop.path, ignoreCase) || !path.isAbsolute(hop.path) ||
          Boolean(hop.ignorePathCase) !== ignoreCase || seen.has(key)) {
        throw new Error("Change set has a noncanonical or duplicate path");
      }
      seen.add(key);
      checkFileSize(hop.afterBytes.byteLength);
      if (hop.baseHash === hop.afterHash || hashBytes(hop.afterBytes) !== hop.afterHash) {
        throw new Error("Staged bytes do not match a changed after hash");
      }
      const current = await readChangeBase(env, target, context);
      if ((current === undefined ? null : hashBytes(current)) !== hop.baseHash) {
        throw new Error("File no longer matches the base hash");
      }
      const size = (current?.byteLength ?? 0) + hop.afterBytes.byteLength;
      if (total + size > MAX_CHANGE_SET_BYTES) throw new Error("Staging limit: 10 MiB per change set");
      await missingChangeDirs(env, target, context);
      total += size;
    } catch (error) {
      failures.push({ hop, reason: errorMessage(error) });
    }
  }

  const [firstFailure, ...otherFailures] = failures;
  if (firstFailure) {
    return {
      ok: false, stage: "preflight", failedHop: firstFailure.hop, reason: firstFailure.reason,
      ...(otherFailures.length ? { additionalFailedHops: otherFailures.map(({ hop }) => hop) } : {}),
    };
  }

  const attempted: {
    hop: Hop;
    original: Uint8Array | undefined;
    restore: (original: Uint8Array, c: Context) => Promise<void>;
  }[] = [];
  const createdDirs: string[] = [];
  for (const hop of set.hops) {
    try {
      for (const dir of await missingChangeDirs(env, hop.path, context)) {
        getOrThrow(await env.createDir(dir, { recursive: false }, context));
        createdDirs.push(dir);
      }
      getOrThrow(await env.writeFile(hop.path, hop.afterBytes, withContextValue(REPLAY_WRITE, async (backupPath, restore) => {
        const original = backupPath === undefined ? undefined : await fsp.readFile(backupPath);
        // The guarded backup is taken immediately before the write. Detect changes since preflight.
        const current = await readChangeBase(env, hop.path, context);
        if ((original === undefined ? null : hashBytes(original)) !== hop.baseHash ||
            (current === undefined ? null : hashBytes(current)) !== hop.baseHash) {
          throw new Error("File no longer matches the base hash");
        }
        // Include an attempted write that fails after landing some or all of its bytes.
        attempted.push({ hop, original, restore });
      }, context)));
      const written = await readChangeBase(env, hop.path, context);
      if (written === undefined || hashBytes(written) !== hop.afterHash) {
        throw new Error("Could not verify the after hash");
      }
    } catch (error) {
      const restored: string[] = [];
      const rollbackFailures: { path: string; reason: string }[] = [];
      for (const { hop: touched, original, restore } of attempted.reverse()) {
        try {
          const rollback = BACKGROUND_CONTEXT;
          if (touched !== hop) {
            // A completed hop still holds the approved bytes unless someone changed it since: keep theirs.
            const now = await readChangeBase(env, touched.path, rollback);
            if ((now === undefined ? null : hashBytes(now)) !== touched.afterHash) {
              throw new Error("File changed during apply; left as found");
            }
          }
          const target = await env.resolveChangePath(touched.path, rollback);
          if (!await sameChangePath(env, touched.path, target)) throw new Error("Restore path changed");
          if (original === undefined) {
            // The replay created this file: remove it without backing up the aborted payload.
            getOrThrow(await env.remove(touched.path, { force: true }, withContextValue(REPLAY_REMOVE_CREATED, touched.path, rollback)));
          } else {
            await restore(original, rollback);
          }
          const current = await readChangeBase(env, touched.path, rollback);
          if ((current === undefined ? null : hashBytes(current)) !== touched.baseHash) {
            throw new Error("Could not verify the restored base hash");
          }
          restored.push(touched.path);
        } catch (failure) {
          rollbackFailures.push({ path: touched.path, reason: errorMessage(failure) });
        }
      }
      for (const dir of createdDirs.reverse()) {
        try {
          await removeEmptyChangeDir(env, dir, BACKGROUND_CONTEXT);
        } catch (failure) {
          rollbackFailures.push({ path: dir, reason: errorMessage(failure) });
        }
      }
      const reason = [errorMessage(error), ...rollbackFailures.map((failure) =>
        `Rollback failed for ${failure.path}: ${failure.reason}`)].join("\n");
      return { ok: false, stage: "write", failedHop: hop, restored, rollbackFailures, reason };
    }
  }
  return { ok: true, hops: set.hops.map(({ path: p, afterHash }) => ({ path: p, afterHash })) };
}

/** Temp name parts are joined onto the temp dir, so they must not hold separators or `..`. */
function badTempName(part: string | undefined): FileError | undefined {
  if (part === undefined || (!/[\\/]/.test(part) && !part.includes(".."))) return undefined;
  return new FileError("permission_denied", `Temp name part may not contain a path: ${part}`, part);
}

/** Presents a pi-durable env through the minimal coop `ExecutionEnv` that coop CLI adapters use. */
function toCoopEnv(env: DurableExecutionEnv, context: Context): CoopExecutionEnv {
  return {
    readFile: async (p) => getOrThrow(await env.readTextFile(p, context)),
    writeFile: async (p, content) => {
      getOrThrow(await env.writeFile(p, content, context));
    },
    exec: async (command, options) => {
      let stdout = "";
      let stderr = "";
      const env2: Record<string, string> = {};
      for (const [k, v] of Object.entries(options?.env ?? {})) if (v !== undefined) env2[k] = v;
      const res = await env.exec(
        command,
        {
          ...(options?.cwd ? { cwd: options.cwd } : {}),
          ...(options?.env ? { env: env2, inheritEnv: false } : {}),
          onOutput: (text, _ctx, info) => {
            if (info.stream === "stdout") stdout += text;
            else stderr += text;
          },
        },
        context,
      );
      const { exitCode } = getOrThrow(res);
      return { exitCode, stdout, stderr };
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Coding tools (read / write / edit / bash) and their coop contracts
// ---------------------------------------------------------------------------------------------

/** Coop contracts for pi-durable's built-in coding tools (docs/DESIGN.md §5.1). */
export const CODING_TOOL_CONTRACTS: readonly CoopToolContract[] = [
  { name: "read", capability: "read", replay: "safe" },
  { name: "write", capability: "write_local", replay: "unsafe", requiresLineageCheck: true },
  { name: "edit", capability: "write_local", replay: "unsafe", requiresLineageCheck: true },
  // bash is classified per command by the kernel's shell/git classifiers.
  { name: "bash", capability: "read", replay: "unsafe" },
];

/**
 * Model-facing parameter schemas of the coop tools. The Harness validates every call against these
 * before `beforeTool` runs (closed objects, literal unions); each handler validates again at runtime.
 * No schema exposes a binary path: executables come from host configuration.
 */
export const COOP_TOOL_PARAMETERS: Readonly<Record<string, object>> = {
  data_doc: obj({
    subcommand: oneOf(DATA_DOC_READ_SUBCOMMANDS),
    target: opt(str()),
    outputDir: opt(str()),
  }),
  lineage_impact: obj({
    object: str(),
    direction: opt(oneOf(LINEAGE_DIRECTIONS)),
    maxDepth: opt(int({ minimum: 1, maximum: 50 })),
    outputDir: opt(str()),
    autoRefresh: opt(bool()),
  }),
  sqlsc_read: obj({ subcommand: oneOf(SQLSC_READ_SUBCOMMANDS), target: opt(str()) }),
  sqlsc_mutate: obj({
    subcommand: oneOf(SQLSC_MUTATE_SUBCOMMANDS),
    target: opt(str()),
    environment: opt(str()),
    message: opt(str()),
  }),
  schema_compare: obj({
    source: str(),
    target: str(),
    schemas: opt(arr(str())),
    includePromotionScript: opt(bool()),
  }),
  te_bpa_check: obj({ modelPath: str(), rulesPath: opt(str()) }),
  te_mutate: obj({
    mode: oneOf(TE_MUTATE_MODES),
    modelPath: str(),
    scriptPath: opt(str()),
    targetServer: opt(str()),
    targetDatabase: opt(str()),
  }),
  pbi_report_read: obj({ subcommand: oneOf(PBI_REPORT_READ_SUBCOMMANDS), reportPath: opt(str()) }),
  pbi_report_mutate: obj({
    subcommand: oneOf(PBI_REPORT_MUTATE_SUBCOMMANDS),
    reportPath: str(),
    host: opt(oneOf(PBI_REPORT_HOSTS)),
  }),
  web_fetch: obj({ url: str(), maxChars: opt(int()), timeoutMs: opt(int()) }),
  catalog_describe: obj({
    tables: opt(arr(str(), { description: "Table names, optionally schema-qualified (dbo.custtable)." })),
    search: opt(str({ description: "Part of a table or column name." })),
  }),
  catalog_check_sql: obj({
    sql: opt(str({ description: "The script's text." })),
    path: opt(str({ description: "A .sql file in the repository." })),
  }),
  propose_spec: obj({
    kind: oneOf(SPEC_KINDS),
    goal: str({ description: "One-sentence purpose" }),
    object: str({ description: "View/table/procedure built or changed, or measure home table" }),
    file: str({ description: "Target repo path" }),
    alsoTouches: opt(arr(str(), { description: "Other changed repo files (test query, model table file)" })),
    grain: opt(str({ description: "One row per what (dim/fact)" })),
    keys: opt(arr(str(), { description: "Business key columns (dim unique on)" })),
    sources: opt(arr(str(), { description: "Schema-qualified source tables" })),
    columns: opt(
      arr(
        obj({
          name: str(),
          from: opt(str({ description: "table.column or expression in words or SQL" })),
          type: opt(str()),
          description: opt(str()),
        }),
        { description: "All output columns in order" },
      ),
    ),
    joins: opt(
      arr(
        obj({
          left: str(),
          right: str(),
          on: arr(obj({ left: str(), right: str() }), { description: "Column pairs, left table column first" }),
          type: opt(oneOf(["inner", "left"] as const)),
        }),
      ),
    ),
    measures: opt(
      arr(
        obj({
          name: str(),
          expression: opt(str()),
          formatString: opt(str()),
          displayFolder: opt(str()),
          description: opt(str()),
        }),
      ),
    ),
    standards: opt(arr(str(), { description: "Standards article IDs followed" })),
    edgeCases: opt(arr(str())),
    doneWhen: arr(str(), { description: "Criteria proving it is done" }),
    tests: arr(str(), { description: "Test/validation queries or checks" }),
    assumptions: opt(arr(str())),
  }),
  standards_lookup: obj({
    ids: opt(arr(str(), { description: "Article ids from the standards index." })),
    domain: opt(str({ description: "sql, dax, semantic_model, source, or powerbi for both Power BI domains." })),
    layer: opt(str()),
    artifact: opt(str()),
    technology: opt(str()),
  }),
  // The charter form only (slice 1d, fix round 1): `kind` required; no first-form fields. A first-form
  // call fails here (invalid arguments) unless the harness opted into the legacy form
  // (`requestUserDecision`), which takes ASK_USER_LEGACY_PARAMETERS instead.
  ask_user: obj({
    kind: oneOf(ASK_KINDS, { description: "Required: conflict, ambiguity or decision." }),
    question: str({ description: "One question, one line, at most 300 characters." }),
    options: arr(
      obj({
        id: str(),
        label: str(),
        detail: opt(str({ description: "What choosing this option implies." })),
        recommended: opt(bool({ description: "Exactly one option is recommended; it is shown first." })),
      }),
      { description: "1-4 options." },
    ),
    allowFreeText: opt(bool()),
    multi: opt(bool()),
    context: opt(str()),
  }),
};

/**
 * `ask_user` with the legacy first form accepted too (`kind` optional, `tradeoff`, `recommendedOptionId`).
 * Used only by a harness opened with `requestUserDecision` (an explicit opt-in for old clients and
 * tests); the handler still validates either form strictly.
 */
export const ASK_USER_LEGACY_PARAMETERS: object = obj({
  kind: opt(oneOf(ASK_KINDS, { description: "Required: conflict, ambiguity or decision." })),
  question: str({ description: "One question, one line, at most 300 characters." }),
  options: arr(
    obj({
      id: str(),
      label: str(),
      detail: opt(str({ description: "What choosing this option implies." })),
      recommended: opt(bool({ description: "Exactly one option is recommended; it is shown first." })),
      tradeoff: opt(str()),
    }),
    { description: "1-4 options." },
  ),
  allowFreeText: opt(bool()),
  multi: opt(bool()),
  context: opt(str()),
  recommendedOptionId: opt(str()),
});

/** Tools without a schema of their own take no arguments. */
const NO_ARGS = obj({});

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/**
 * The path a pi-durable coding tool actually touches for argument `p`, by the same rules: the tools
 * normalise Unicode spaces and strip a leading `@`, then `NodeExecutionEnv` expands `~`, decodes a
 * `file://` URL, and resolves against `cwd`. The policy hook judges (and passes on) this path, so the
 * kernel's secret-file and lineage checks see the file the tool will open.
 */
export function normalizeToolPathArg(p: string, cwd: string): string {
  const n = decodeToolPathArg(p);
  return path.isAbsolute(n) ? path.resolve(n) : path.resolve(cwd, n);
}

/** `normalizeToolPathArg` before resolving against `cwd`: the path as the tool will spell it to the OS. */
function decodeToolPathArg(p: string): string {
  let n = p.replace(UNICODE_SPACES, " ");
  if (n.startsWith("@")) n = n.slice(1);
  if (n === "~") n = os.homedir();
  else if (n.startsWith("~/") || (process.platform === "win32" && n.startsWith("~\\"))) {
    n = path.join(os.homedir(), n.slice(2));
  } else if (n.startsWith("file://")) {
    try {
      n = fileURLToPath(n);
    } catch {
      // Same as NodeExecutionEnv: a malformed URL stays an ordinary path.
    }
  }
  return n;
}

const PATH_ARG_KEYS = ["path", "file_path"] as const;

/** A path or declared file argument refused from its text, before any filesystem call (`realPathTargets`). */
export class PathArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathArgumentError";
  }
}

/** `args` with every path-style argument normalised; the same object when nothing changed. */
function normalizePathArgs(args: Record<string, unknown>, cwd: string): Record<string, unknown> {
  let out = args;
  for (const key of PATH_ARG_KEYS) {
    const v = args[key];
    if (typeof v !== "string") continue;
    const n = normalizeToolPathArg(v, cwd);
    if (n !== v) out = { ...out, [key]: n };
  }
  return out;
}

/**
 * Where each path argument really leads, for the person and for the grant. `realPaths`: the full real
 * path (parent directories included) of each argument whose real path differs from the path as spelled
 * below the working directory's own real path, so a link inside the repository is involved: the file
 * itself (`docs/readme.txt -> ../.env`) or a directory above it (`current -> d1`). `aliases`: those real
 * paths once each, which the kernel judges and shows as targets. Links above the working directory
 * (macOS `/var` -> `/private/var`, a link spelling of the repository) add nothing; the session's root is
 * verified on its own. A spelling that differs only in case adds nothing where the directory ignores
 * case. An absolute path through another spelling of the working directory (the alias the checkout was
 * opened through) is compared as its physical spelling, so links inside the repository still count.
 * `keys`: the arguments that name paths (default `path`, `file_path`; a tool's `pathArgs` add more);
 * a relative value is relative to `cwd`. Every such argument must be a plain local path by its text
 * (`localPathProblem`; `path` / `file_path` as decoded by `normalizeToolPathArg`, so a `file://host/`
 * URL is refused), checked for every argument before any filesystem call: PathArgumentError
 * otherwise. `path` / `file_path` are then normalised as the coding tools open them. A declared file
 * argument (any key other than `path` / `file_path`) is resolved as
 * the OS opens it from `cwd` (`realPathAsOpened`: on POSIX `dirlink/../x` follows the link before `..`),
 * not by `path.resolve`. Throws GuardedEnvError when a path cannot be resolved (loop, EACCES).
 */
export async function realPathTargets(
  args: Record<string, unknown>,
  cwd: string,
  keys: readonly string[] = PATH_ARG_KEYS,
): Promise<{ aliases: string[]; realPaths: Record<string, string> }> {
  const { aliases, realPaths } = await resolvePathArgs(args, cwd, keys);
  return { aliases, realPaths };
}

/**
 * `realPathTargets`, plus `args` with each declared file argument replaced by the one physical path
 * resolved for it, wherever the spelling would name another path: the policy hook judges, shows and
 * binds that path, and hands exactly it to the CLI, so the file approved is the file opened. `path` /
 * `file_path` become the absolute path the coding tool opens (`normalizePathArgs`). `bound`: what a grant binds, per argument, whether or not it adds anything to the
 * display (`aliases` is deduplicated; the binding never is). An argument spelled below the working
 * directory is identified by that spelling (the session's working directory is its physical, verified
 * root) plus its `realPaths` entry when a link inside the repository is involved. Any other spelling (an
 * alias of the checkout, any other absolute path) always has its physical path bound, so the alias
 * itself moved before the retry asks again.
 */
async function resolvePathArgs(
  args: Record<string, unknown>,
  cwd: string,
  keys: readonly string[],
): Promise<{ args: Record<string, unknown>; aliases: string[]; realPaths: Record<string, string>; resolved: Record<string, string>; bound: Record<string, string> }> {
  const isFileArg = (key: string) => !(PATH_ARG_KEYS as readonly string[]).includes(key);
  // Lexically first: on Windows, resolving a UNC path (`\\host\share`) opens an SMB connection, and
  // may send the person's credentials, before the kernel or a person has judged the call. `path` /
  // `file_path` are judged as the coding tool spells them to the OS (after `@`, `~` and `file://`
  // decoding, before resolving against `cwd`): `file://host/share/x` is `\\host\share\x` on Windows,
  // while a local `file:///C:/x` is `C:\x`.
  for (const key of keys) {
    const v = args[key];
    if (typeof v !== "string" || v === "") continue;
    const problem = localPathProblem(isFileArg(key) ? v : decodeToolPathArg(v));
    if (problem) throw new PathArgumentError(`${key} ${problem}; a file argument must be a local path`);
  }
  const input = normalizePathArgs(args, cwd);
  let out = input;
  const aliases: string[] = [];
  const realPaths: Record<string, string> = {};
  const resolved: Record<string, string> = {};
  const bound: Record<string, string> = {};
  let realCwd: string | undefined;
  for (const key of keys) {
    const v = input[key];
    if (typeof v !== "string" || v === "") continue;
    const p = path.resolve(cwd, v);
    realCwd ??= await realPathOfNearestAncestor(cwd);
    // Resolved once; for a declared file argument this is also the path the CLI is given, unless the
    // argument as spelled already names exactly it from the physical working directory (no link, no
    // `..` after a link): then the CLI opens the same file through the same directories either way.
    const real = isFileArg(key) ? await realPathAsOpened(v, cwd) : await realPathOfNearestAncestor(p);
    resolved[key] = real;
    if (isFileArg(key) && real !== path.resolve(realCwd, v)) out = { ...out, [key]: real };
    if (!isBelow(cwd, p)) bound[key] = real;
    const spelled = await physicalSpelling(p, cwd, realCwd);
    if (real === spelled) continue;
    if (real.toLowerCase() === spelled.toLowerCase() && (await namesIgnoreCase(await nearestExisting(path.dirname(real))))) continue;
    realPaths[key] = real;
    bound[key] = real;
    if (!aliases.includes(real)) aliases.push(real);
  }
  return { args: out, aliases, realPaths, resolved, bound };
}

/**
 * `p` as spelled below the working directory's real path, its links inside the repository left in
 * place. Below `cwd` lexically: `realCwd` + the rest. Otherwise the nearest ancestor that resolves to
 * the working directory itself (an alias of the checkout) is replaced by `realCwd`. Outside the
 * repository altogether only the last component's own link counts.
 */
async function physicalSpelling(p: string, cwd: string, realCwd: string): Promise<string> {
  const below = (from: string) => (isBelow(from, p) ? path.relative(from, p) : undefined);
  const rel = below(cwd);
  if (rel !== undefined) return path.join(realCwd, rel);
  for (let at = p; ; at = path.dirname(at)) {
    if ((await realPathOfNearestAncestor(at)) === realCwd) return path.join(realCwd, below(at)!);
    if (path.dirname(at) === at) break;
  }
  return path.join(await realPathOfNearestAncestor(path.dirname(p)), path.basename(p));
}

/** Whether `p` is spelled as `dir` or below it (lexically). */
function isBelow(dir: string, p: string): boolean {
  const rel = path.relative(dir, p);
  return rel === "" || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`));
}

/** `p` or its nearest existing ancestor (a directory, when `p` is one or does not exist). */
async function nearestExisting(p: string): Promise<string> {
  for (let at = p; ; at = path.dirname(at)) {
    if (await fsp.stat(at).then(() => true, () => false)) return at;
    if (path.dirname(at) === at) return at;
  }
}

/**
 * The policy hook's answer to a nested call (one a running tool made, `call.parent` set): a block
 * reason unless the tool's contract lets tools call it. Model calls (`parent` unset) pass.
 */
export function nestedCallBlock(
  toolName: string,
  contract: CoopToolContract | undefined,
  parent: { taskId: unknown; callId: string } | undefined,
): string | undefined {
  if (parent === undefined) return undefined;
  if (contract && allowedCallers(contract).includes("tools")) return undefined;
  return `[coop-policy:deny] Tool "${toolName}" may only be called by the model, not from another tool (parent call ${parent.callId}).`;
}

function resultText(result: unknown): string {
  if (typeof result === "string") return result;
  if (result === undefined) return "";
  return JSON.stringify(result);
}

// ---------------------------------------------------------------------------------------------
// openCoopHarness
// ---------------------------------------------------------------------------------------------


const DIRECT_ARTIFACT_TOOLS = new Set(["bash", "sqlsc_mutate", "te_mutate", "pbi_report_mutate"]);
const ARTIFACT_SNAPSHOT_LIMIT = 50_000;
const ARTIFACT_SKIP_NAMES = new Set([".git", "node_modules", ".coop"]);
type ArtifactSnapshot = Map<string, { size: number; mtimeMs: number }>;

function artifactRelativePath(root: string, target: string): string | undefined {
  const relative = path.relative(root, target);
  if (!relative || path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep)) return;
  return relative.split(path.sep).join("/");
}

function unavailableArtifactEntry(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "EACCES" || code === "EPERM";
}

async function artifactSnapshot(root: string, scope: ResolvedScope): Promise<ArtifactSnapshot> {
  if (scope.writeAuthority) await assertRootUnchanged(scope.writeAuthority);
  const files: ArtifactSnapshot = new Map();
  const dirs = [root];
  let visited = 0;
  while (dirs.length > 0) {
    const dir = dirs.pop()!;
    try {
      for await (const entry of await fsp.opendir(dir)) {
        if (++visited > ARTIFACT_SNAPSHOT_LIMIT) throw new Error("Artifact snapshot entry limit exceeded.");
        if (ARTIFACT_SKIP_NAMES.has(entry.name.toLowerCase())) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) dirs.push(full);
        if (entry.isFile()) {
          try {
            const stat = await fsp.lstat(full);
            if (stat.isFile()) files.set(artifactRelativePath(root, full)!, { size: stat.size, mtimeMs: stat.mtimeMs });
          } catch (error) {
            if (!unavailableArtifactEntry(error)) throw error;
          }
        }
      }
    } catch (error) {
      if (dir === root || !unavailableArtifactEntry(error)) throw error;
    }
  }
  return files;
}

async function directArtifactChanges(
  root: string,
  scope: ResolvedScope,
  before: ArtifactSnapshot,
): Promise<Omit<ArtifactEvent, "sessionId" | "at">[]> {
  const after = await artifactSnapshot(root, scope);
  const events: Omit<ArtifactEvent, "sessionId" | "at">[] = [];
  const realRoot = await fsp.realpath(root);
  for (const [relative, metadata] of after) {
    const prev = before.get(relative);
    if (prev && prev.size === metadata.size && prev.mtimeMs === metadata.mtimeMs) continue;
    try {
      const candidate = path.join(root, relative);
      const real = await fsp.realpath(candidate);
      if (artifactRelativePath(realRoot, real) === undefined) continue;
      const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
      const file = await fsp.open(real, flags);
      try {
        const stat = await file.stat();
        const { size, mtimeMs } = stat;
        if (!stat.isFile() || size !== metadata.size || mtimeMs !== metadata.mtimeMs) {
          throw new Error("Artifact changed during the snapshot.");
        }
        const hash = createHash("sha256");
        let bytes = 0;
        for await (const chunk of file.createReadStream({ autoClose: false })) {
          hash.update(chunk);
          bytes += chunk.length;
        }
        if (bytes !== size || (await file.stat()).mtimeMs !== mtimeMs) throw new Error("Artifact changed during hashing.");
        events.push({
          path: relative, kind: prev ? "overwrite" : "create", delivery: "direct", status: "applied",
          hash: `sha256:${hash.digest("hex")}`, size,
        });
      } finally {
        await file.close();
      }
    } catch {
      // An unreadable or changing file must not hide the other changes from this call.
      continue;
    }
  }
  if (scope.writeAuthority) await assertRootUnchanged(scope.writeAuthority);
  return events;
}

export interface OpenCoopHarnessOptions {
  sessionId: string;
  scope: ResolvedScope;
  /** Working directory of the root conversation and of tool environments. */
  cwd: string;
  /** pi-ai model collection (tests pass one holding the faux provider). */
  models: Models;
  /** Model of the root conversation when it is first created. */
  model?: { provider: string; modelId: string };
  /**
   * Reasoning level of the root conversation when it is first created (pi-durable's `thinkingLevel`,
   * sent as pi-ai's `reasoning` option of every model call). Default pi-durable's "off": none is sent.
   */
  reasoning?: ModelThinkingLevel;
  /** Default "sqlite" at `sqlitePath` (default `scope.paths.sqlitePath`); "memory" for unit tests. */
  storage?: "sqlite" | "memory";
  sqlitePath?: string;
  /** Workflow state the policy hook reads; default a fresh `InMemoryWorkflow`. */
  workflow?: CoopWorkflowSource;
  isAtDeskSession?: boolean;
  probes?: PolicyEvaluationContext["probes"];
  /** Coop tools to install; default every tool from `registerAllCoopCliTools()`. `standards_lookup` and the catalog tools are added when absent. */
  coopTools?: RegisteredCoopTool<any, any>[];
  /** Additional coop tools installed after `coopTools`. */
  extraTools?: RegisteredCoopTool<any, any>[];
  /** Install pi-durable's read/write/edit/bash under coop contracts. Default true. */
  codingTools?: boolean;
  /** Enable the overlay for a host that owns turn groups and reviews their change sets. */
  stageFileEdits?: boolean;
  /** Opt in to recording project file changes. */
  artifacts?: ArtifactLedger;
  /**
   * The checks `verifyChangeSet` runs on a staged change set. Default: the SQL names-and-joins check
   * (from the catalog and join map read at open). `extraVerifiers` are added after the defaults.
   */
  verifiers?: ChangeSetVerifier[];
  extraVerifiers?: ChangeSetVerifier[];
  /** Raw environment the guard wraps; default `NodeExecutionEnv`. */
  rawEnv?: (cwd: string) => DurableExecutionEnv;
  /**
   * Legacy opt-in: the first `ask_user` form (no `kind`) is offered and taken only when this is set. The
   * daemon sets it only with `SessionHubOptions.legacyAskUser`, which no daemon the product starts sets.
   */
  requestUserDecision?: (req: UserDecisionRequest) => Promise<UserDecisionResponse>;
  /**
   * Asks a person a charter question (`ask_user` with a `kind`). Absent: `ask_user` answers
   * `{ unavailable: true }` at once (an unattended run never blocks on a question).
   */
  askPerson?: (question: AskQuestion) => Promise<AskResult>;
  /**
   * The operating charter's text, shown to the model as the system prompt section `coop_charter`.
   * Default `renderCharter(scope.charterAdditions)`: the core rules plus the pack's additions.
   */
  charter?: string;
  /**
   * The client's metadata catalog, read once when the harness opens. Default: the snapshot in
   * `scope.paths.clientDir` (`coop catalog import`). `null`: none (the catalog tools answer unavailable).
   */
  catalog?: Catalog | null;
  /**
   * The team's standards library, read once when the harness opens. Default: the coop-standards
   * checkout `coop sync` keeps under `scope.paths.machineDir`, filtered by the pack's source systems.
   * `null`: no library (every `standards_lookup` answers unavailable).
   */
  standards?: StandardsLibrary | null;
  /**
   * The text of the system prompt section `coop_client_material` (team standards, the pack's
   * architecture and modeling rules, approved memory). Default `buildClientMaterial(scope, standards)`.
   * `null`: no such section.
   */
  clientMaterial?: string | null;
  /** Approval grants; default a ledger bound to `cwd` with a 15-minute TTL. */
  approvals?: ApprovalLedger;
  toolExecution?: "parallel" | "sequential";
  /**
   * What happens to inputs queued behind a run that fails (model error, crash, turn limit): pi-durable's
   * `settings.afterFailedRun`. Default pi-durable's "keep": they wait for the next input. "withdraw"
   * settles them unanswered (reason `run_failed`); "continue" starts the next run with them.
   */
  afterFailedRun?: "keep" | "continue" | "withdraw";
  /**
   * How many queued steers a boundary places: pi-durable's `settings.steeringMode`. Default pi-durable's
   * "one-at-a-time" (one per boundary); "all" places every steer queued so far at the next boundary.
   */
  steeringMode?: "all" | "one-at-a-time";
  onReport?: (report: Report) => void;
  /**
   * Called when the policy hook blocks a model-issued call with `require_approval` or
   * `require_prod_permit` and no grant covered it. Informational: the call is blocked either way.
   */
  onPolicyBlock?: (block: CoopPolicyBlock) => void;
}

/** A model-issued call the policy hook blocked pending a person (see `onPolicyBlock`). */
export interface CoopPolicyBlock {
  callId: string;
  toolName: string;
  /** The arguments as the hook judged them (path arguments normalised): what a grant must match. */
  args: Record<string, unknown>;
  decision: PolicyDecision;
  /** Where a grant for this call applies (`ApprovalLedger.grant(..., { conversationId, cwd, aliases })`). */
  conversationId: number;
  cwd: string;
  /** The real files behind linked path arguments, as the kernel judged (and the decision shows) them. */
  aliases: string[];
  /** The physical path of each path argument the grant binds, by argument (see `ApprovalScope.realPaths`). */
  realPaths: Record<string, string>;
}

/** Thrown by `CoopHarness.submit()` with `whenBusy: "reject"` while a run is working. */
export class CoopConversationBusyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CoopConversationBusyError";
  }
}

/** Thrown by `CoopHarness.submit()` with `whenIdle: "reject"` when no run is working: nothing was stored. */
export class CoopConversationIdleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CoopConversationIdleError";
  }
}

/** One part of a user input as the model receives it: text, or an image (base64 bytes and its type). */
export type CoopInputPart = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

/** User input: plain text, or parts (text first, then attachments). */
export type CoopInputContent = string | readonly CoopInputPart[];

/** How the transcript shows an attachment: display data only, never a path. */
export interface CoopAttachmentChip {
  name: string;
  mediaType: string;
  /** Decoded size in bytes. */
  size: number;
  kind: "image" | "text";
}

/** One completed transcript message, as hosts show it. Built only from stored entries. */
export interface CoopTranscriptMessage {
  /** Stable across restarts: an input's host-given ID, or `a<entry>` for an answer attempt (`entry`: the entry stored just before it). */
  id: string;
  ts: string;
  role: "user" | "assistant" | "system";
  text: string;
  /** The `requestId` a user input was submitted with. */
  requestId?: string;
  /** A user input sent as a steer into a running turn (placed between its tool calls and its next model call). */
  steer?: true;
  /** The attachments a user input carried, for display. */
  attachments?: CoopAttachmentChip[];
}

/** What `CoopHarness.follow()` reports, in commit order. */
export type CoopTurnEvent =
  | { kind: "message"; message: CoopTranscriptMessage }
  /** The whole text so far of an answer being streamed; `messageId` is the final message's ID. */
  | { kind: "assistant_partial"; messageId: string; text: string }
  | { kind: "tool_status"; callId: string; tool: string; status: "running" | "done" | "error"; summary: string };

/** How a submitted input's run ended. `reason` (for `unanswered`) is pi-durable's, e.g. `aborted`. */
export interface CoopRunOutcome {
  status: "done" | "unanswered";
  reason?: string;
  /** Set when the input settled unanswered without ever reaching the transcript (withdrawn while queued). */
  withdrawn?: true;
  /**
   * For a `model_error` run, pi-durable's stored text for it: the provider's own error message (a rate limit, a context overflow, an unsupported parameter). It is
   * outside text that can echo a credential back: a host sorts it into a category and never shows it.
   */
  detail?: string;
}

/**
 * What the root conversation stored for a request ID (`CoopHarness.findRequest`): how far the input
 * got, and the message ID it was submitted for display under when that is still stored.
 */
export interface CoopStoredRequest {
  status: "queued" | "placed" | "done" | "unanswered";
  reason?: string;
  /** Settled unanswered without ever reaching the transcript (withdrawn while queued). */
  withdrawn?: true;
  messageId?: string;
}

export interface CoopFollower {
  /** The stored transcript when `follow()` attached, oldest first. */
  readonly messages: CoopTranscriptMessage[];
  /** Report every entry stored so far that has not been reported yet. */
  flush(): Promise<void>;
  stop(): Promise<void>;
}

/**
 * A steer a previous process left queued in the durable inbox (`CoopHarness.unfinished().steers`), as
 * it was submitted for display. `settled()` waits for it like `submit().settled` (call it after
 * `adopt()`); `withdraw()` settles it unanswered if it is still queued.
 */
export interface CoopQueuedSteer {
  requestId?: string;
  messageId: string;
  text: string;
  attachments: CoopAttachmentChip[];
  settled(): Promise<CoopRunOutcome>;
  withdraw(): Promise<boolean>;
}

/** How an input is shown in the transcript; the model always sees the submitted content as a user message. */
export interface CoopInputDisplay {
  role: "user" | "system";
  messageId: string;
  /** Shown instead of the submitted text (system notes; a user input with attachments shows the typed text only). */
  text?: string;
  /** User inputs: shown as a steer (the transcript keeps the marker across restarts). */
  steer?: boolean;
  /** User inputs: attachment chips to show with the message. */
  attachments?: readonly CoopAttachmentChip[];
}

/** A conversation's model and reasoning level (`"off"`: no reasoning option is sent). */
export interface CoopModelInUse {
  provider: string;
  modelId: string;
  reasoning: ModelThinkingLevel;
}

export interface CoopHarness {
  readonly registry: CoopToolRegistry;
  readonly kernel: PolicyKernel;
  readonly workflow: CoopWorkflowSource;
  readonly approvals: ApprovalLedger;
  /** The last policy decision per tool call ID, for hosts and tests. */
  readonly decisions: ReadonlyMap<string, PolicyDecision>;
  /** Escape hatch to the underlying pi-durable Harness (Experimental API). */
  readonly harness: Harness;
  /** The Chord context the adapter passes to the Harness, for calls through `harness` / `root()`. */
  readonly context: Context;
  /** The guarded environment the Harness gives tools for `cwd` (default: the root cwd). */
  env(cwd?: string): DurableExecutionEnv;
  /** Staging is host-controlled and exists in memory for the current root turn group. */
  changeSet(): ChangeSet;
  discardChangeSet(): void;
  retainChangeSet(set: ChangeSet): void;
  reviewChangeSet(set: ChangeSet): PolicyDecision;
  /** The verify step: deterministic checks on a staged change set, for its review card. Writes nothing. */
  verifyChangeSet(set: ChangeSet, signal?: AbortSignal): Promise<ChangeSetChecks>;
  applyApprovedChangeSet(turnId: string, set: ChangeSet, approvedHash: string): Promise<ApplyChangeSetResult>;
  root(): Promise<Conversation>;
  /**
   * The working directory stored with the root conversation, or undefined when storage holds no root
   * yet. Reads only: unlike `root()` it never creates the root, and it reads no entries.
   */
  rootCwd(): Promise<string | undefined>;
  /**
   * The model and reasoning level the root conversation's calls use: those stored with it, or, before it
   * exists, those `root()` will create it with. Undefined when neither names a model. Reads only.
   */
  rootModel(): Promise<CoopModelInUse | undefined>;
  /**
   * Sets the root conversation's model and reasoning level for its next model calls (pi-durable's
   * `configure`, stored with the conversation in its own commit, so a restart resumes with them).
   * Creates the root if it does not exist yet. Hosts call it only while no run works: a run that is
   * working could pick the change up at its next model call.
   */
  configureRoot(model: { provider: string; modelId: string }, reasoning: ModelThinkingLevel): Promise<void>;
  /** Submit user input to the root conversation and wait for it to settle. */
  prompt(text: string, options?: { requestId?: string }): Promise<SettledSubmissionRecord>;
  /**
   * Durably admit input to the root conversation and return without waiting for the run; `settled`
   * resolves when it is answered or ends unanswered. `whenBusy: "reject"` throws
   * `CoopConversationBusyError` while a run is working (default: queue as a follow-up); `"steer"`
   * queues it for the running run's next boundary (after its tool calls, before its next model call;
   * or, if the run is answering, at its end, where it starts the next run). `whenIdle: "reject"` throws
   * `CoopConversationIdleError` when no run is working, and stores nothing.
   * `withdraw()` settles the input unanswered (reason `aborted`) if it is still queued, and resolves
   * true then; false when a run already placed it or it settled.
   */
  submit(
    content: CoopInputContent,
    options?: { requestId?: string; whenBusy?: "reject" | "steer"; whenIdle?: "reject"; display?: CoopInputDisplay },
  ): Promise<{ settled: Promise<CoopRunOutcome>; withdraw(): Promise<boolean> }>;
  /**
   * The submission the root conversation stored for `requestId` (pi-durable's `submissionByRequest`),
   * whatever its status, or undefined when the ID was never used (or no root exists yet). Reads only.
   * A known request ID is never admitted again: `submit()` would return the stored submission as is,
   * even one long settled, so a host asks here first to answer a retry as a duplicate.
   */
  findRequest(requestId: string): Promise<CoopStoredRequest | undefined>;
  /**
   * The root conversation's stored transcript, then its changes as `CoopTurnEvent`s: completed
   * messages, the streamed partial answer, and tool call status. Events come one at a time, in order.
   */
  follow(listener: (event: CoopTurnEvent) => void): Promise<CoopFollower>;
  /** Abort the root conversation's current work; resolves once it is idle. Idempotent. */
  abort(): Promise<void>;
  /**
   * Work a previous process left unfinished (live tasks or unsettled submissions), or undefined when
   * nothing is. Only inspects: no task runs until `adopt()` or `resume()`. `adopt()` starts waiting
   * for that work (pi-durable's waits resume tasks themselves) and resolves once the root
   * conversation is idle again, with the outcome of the newest unsettled submission when there was
   * one; it rejects if the harness closes first. Call it when the host is ready to see the work run.
   * Calling `adopt()` again returns the same promise. With `afterFailedRun: "withdraw"`, inputs still
   * queued once the conversation is idle (behind a run a scheduler fault ended, which withdraws
   * nothing) are withdrawn: no live run can place them. The newest one then ends `run_failed`.
   */
  unfinished(): Promise<{ adopt(): Promise<CoopRunOutcome>; steers: CoopQueuedSteer[] } | undefined>;
  /** Continue work a previous process left unfinished (crash recovery). */
  resume(): void;
  waitForIdle(): Promise<void>;
  close(): Promise<void>;
}

export async function openCoopHarness(opts: OpenCoopHarnessOptions): Promise<CoopHarness> {
  const context = BACKGROUND_CONTEXT;
  const { scope } = opts;
  // Rendered once, before anything opens: a refused pack addition fails the open (fail closed).
  const stagingRule = opts.stageFileEdits
    ? "File edits are staged and applied only after the person approves the change set. If review is refused, stage smaller sets of text files."
    : undefined;
  const charterText = opts.charter === undefined
    ? renderCharter(scope.charterAdditions, stagingRule)
    : [stagingRule, opts.charter].filter((line) => line !== undefined).join("\n");

  // Read once, before anything opens: the model sees the same standards for the whole session, so
  // the provider's prompt cache stays warm, and the lookup answers from the same library.
  const standards = opts.standards === undefined ? await loadSessionStandards(scope) : (opts.standards ?? undefined);
  const clientMaterialText = opts.clientMaterial === undefined ? await buildClientMaterial(scope, standards) : opts.clientMaterial;

  // --- coop tool registry + kernel ---------------------------------------------------------
  const registry = new CoopToolRegistry();
  // The catalog is read once per open, like the charter: every catalog answer in a session comes from
  // the same snapshot. A damaged snapshot does not stop the session; the catalog tools say why.
  let catalog: Catalog | undefined;
  let catalogProblem: string | undefined;
  if (opts.catalog === undefined) {
    try {
      catalog = await loadCatalog(scope.paths.clientDir);
    } catch (error) {
      catalogProblem = error instanceof Error ? error.message : String(error);
    }
  } else catalog = opts.catalog ?? undefined;
  // Known joins: the join-map articles of the pinned standards, plus the catalog's D365 lookups.
  const joinMap = buildJoinMap(standards, catalog?.lookups ?? []);
  // Specs this session proposed (`propose_spec`); the verify step holds each change set against the latest.
  const specs = new SpecStore();
  const verifiers = [
    ...(opts.verifiers ?? [sqlCatalogVerifier({ catalog, catalogProblem, joins: joinMap })]),
    specVerifier(specs),
    ...(opts.extraVerifiers ?? []),
  ];

  const coopTools = opts.coopTools ?? [...registerAllCoopCliTools(new CoopToolRegistry()).values()];
  const givenTools = [...coopTools, ...(opts.extraTools ?? [])];
  // Each answers from what was pinned above (the library the section indexes, the catalog snapshot),
  // whichever tool set the host passed.
  const has = (name: string) => givenTools.some((t) => t.contract.name === name);
  const allCoopTools: RegisteredCoopTool<any, any>[] = [
    ...givenTools,
    ...(has("standards_lookup") ? [] : [createStandardsLookupTool(standards)]),
    ...(has("catalog_describe") ? [] : [createCatalogDescribeTool(catalog, catalogProblem)]),
    ...(has("catalog_check_sql") ? [] : [createCatalogCheckTool(catalog, catalogProblem, joinMap)]),
    ...(has("propose_spec") ? [] : [createProposeSpecTool(specs, { catalog, catalogProblem, joins: joinMap, standards })]),
  ];
  const includeCoding = opts.codingTools ?? true;
  const stagedTools = new Set(opts.stageFileEdits && includeCoding
    ? ["edit", "write"].filter((name) => !allCoopTools.some((tool) => tool.contract.name === name))
    : []);
  if (includeCoding) {
    for (const c of CODING_TOOL_CONTRACTS) {
      if (!allCoopTools.some((t) => t.contract.name === c.name)) {
        registry.register(stagedTools.has(c.name) ? { ...c, capability: "write_staged" } : c);
      }
    }
  }
  for (const tool of allCoopTools) registry.register(tool.contract);
  const kernel = new PolicyKernel(registry);
  const workflow = opts.workflow ?? new InMemoryWorkflow(opts.isAtDeskSession ?? true);
  const approvals = opts.approvals ?? new ApprovalLedger({ defaultCwd: opts.cwd });
  const decisions = new Map<string, PolicyDecision>();

  // --- data plane ---------------------------------------------------------------------------
  const guard = new GuardedEnv(
    // GuardedDurableEnv only calls guardWrite(); the inner minimal env is never used for I/O.
    {
      readFile: () => Promise.reject(new Error("unused")),
      writeFile: () => Promise.reject(new Error("unused")),
      exec: () => Promise.reject(new Error("unused")),
    },
    scope,
  );
  const makeRaw = opts.rawEnv ?? ((cwd: string) => new NodeExecutionEnv({ cwd }));
  const envFor = (cwd: string | undefined): GuardedDurableEnv =>
    new GuardedDurableEnv(makeRaw(cwd ?? opts.cwd), guard);

  const stagedEnv = opts.stageFileEdits ? envFor(opts.cwd) : undefined;
  const requestedWriteRoot = scope.writeAuthority?.path ?? opts.cwd;
  const writeRoot = await fsp.realpath(requestedWriteRoot).catch(() => requestedWriteRoot);
  const artifacts = opts.artifacts;
  // Ledger I/O must not reinterpret an already-staged or already-applied change as a tool failure.
  const recordArtifact = artifacts && ((event: Omit<ArtifactEvent, "sessionId" | "at">) =>
    artifacts.record({ ...event, sessionId: opts.sessionId, at: new Date().toISOString() }).catch(() => undefined));
  const staging = stagedEnv && openStaging(stagedEnv, BACKGROUND_CONTEXT, recordArtifact && (
    async (status, hop, setHash, kind) => {
      const relative = artifactRelativePath(writeRoot, hop.path);
      if (relative === undefined) return;
      await recordArtifact({
        path: relative, kind: hop.kind === "binary" ? kind ?? (hop.baseHash === null ? "create" : "overwrite") : hop.kind,
        status, delivery: "staged", changeSetHash: setHash,
        // afterHash is the bare lowercase SHA-256 hex digest of afterBytes.
        hash: `sha256:${hop.afterHash}`, size: hop.afterBytes.byteLength,
      });
    }
  ));
  const stagedTargets = new Map<string, string>();
  const discardStaging = () => {
    stagedTargets.clear();
    return staging?.discard();
  };

  // --- tools ------------------------------------------------------------------------------
  const durableTools: ToolRegistration[] = [];
  if (includeCoding) {
    const coding = createCodingTools();
    for (const tool of coding.tools ?? []) {
      const contract = registry.get(tool.name);
      if (!contract || allCoopTools.some((t) => t.contract.name === tool.name)) continue;
      const registered = { ...tool, replay: contract.replay, callers: allowedCallers(contract) } as ToolRegistration;
      if (staging && stagedTools.has(tool.name)) {
        registered.execute = async (args, api) => {
          const target = stagedTargets.get(api.callId);
          stagedTargets.delete(api.callId);
          try {
            if (!target) throw new Error("No file target was authorized for the staged call.");
            if (api.conversationId !== ROOT_CONVERSATION_ID || api.env?.cwd !== opts.cwd) {
              throw new Error("Staging is available only in the root conversation's working directory.");
            }
            const result = await staging.run(tool.name, args as JsonObject, target);
            if (result.isError) {
              return {
                isError: true,
                output: result.output?.filter((block) => block.type === "text")
                  .map((block) => ({ type: "text", text: sanitizeChangeText(block.text).text })) ?? [],
              };
            }
            return { output: [{ type: "text", text: "File change staged in the review overlay." }] };
          } catch (error) {
            return { isError: true, diagnostics: [{ severity: "error", message: sanitizeChangeText(errorMessage(error)).text }] };
          }
        };
      }
      if (staging && tool.name === "read") {
        const execute = registered.execute;
        registered.execute = async (args, api, ctx) => {
          const { path: p } = args as JsonObject;
          if (typeof p !== "string" || api.conversationId !== ROOT_CONVERSATION_ID || api.env?.cwd !== opts.cwd) {
            return execute(args, api, ctx);
          }
          const overlay = await staging.overlayForRead(p).catch(() => undefined);
          const readApi: ToolExecutionApi = overlay ? Object.create(api, { env: { value: overlay } }) : api;
          return execute(args, readApi, ctx);
        };
      }
      durableTools.push(registered);
    }
  }
  for (const tool of allCoopTools) {
    const { contract } = tool;
    durableTools.push(
      defineTool({
        name: contract.name,
        description: tool.description ?? `Coop tool "${contract.name}" (capability: ${contract.capability}).`,
        parameters:
          tool.parameters ??
          (contract.name === "ask_user" && opts.requestUserDecision ? ASK_USER_LEGACY_PARAMETERS : undefined) ??
          COOP_TOOL_PARAMETERS[contract.name] ??
          NO_ARGS,
        replay: contract.replay,
        callers: allowedCallers(contract),
        execute: async (args, api, ctx) => {
          if (!api.env) throw new Error("No execution environment for coop tool.");
          const result = await tool.execute(args as Record<string, unknown>, {
            scope,
            env: toCoopEnv(api.env, ctx),
            cwd: api.env.cwd,
            ...(staging && contract.name === "catalog_check_sql" &&
              api.conversationId === ROOT_CONVERSATION_ID && api.env.cwd === opts.cwd ? {
                readStagedSql: async (file: string, maxBytes: number) => {
                  const overlay = await staging.overlayForRead(file);
                  if (!overlay) return undefined;
                  const info = getOrThrow(await overlay.fileInfo(file, ctx));
                  if (info.size > maxBytes) throw new Error(`The staged SQL file is larger than ${maxBytes} bytes.`);
                  return toCoopEnv(overlay, ctx).readFile(file);
                },
              } : {}),
            onLineageVerified: (target) => {
              // Coding-tool paths reach the kernel normalised; record both spellings.
              workflow.recordLineage(target);
              workflow.recordLineage(normalizeToolPathArg(target, api.env!.cwd));
            },
            ...(opts.requestUserDecision ? { requestUserDecision: opts.requestUserDecision } : {}),
            ...(opts.askPerson ? { askPerson: opts.askPerson } : {}),
          });
          return { output: [{ type: "text", text: resultText(result) }] };
        },
      }) as ToolRegistration,
    );
  }

  if (recordArtifact) {
    for (const tool of durableTools) {
      if (stagedTools.has(tool.name)) continue;
      const execute = tool.execute;
      tool.execute = async (args, api, ctx) => {
        const decision = decisions.get(api.callId);
        if (decision?.action !== "allow" ||
            (!DIRECT_ARTIFACT_TOOLS.has(tool.name) &&
              maxCapability(decision.effectiveCapability, "write_local") !== decision.effectiveCapability)) {
          return execute(args, api, ctx);
        }
        const before = await artifactSnapshot(writeRoot, scope).catch(() => undefined);
        const result = await execute(args, api, ctx);
        if (before && !("kind" in result) && !result.isError) {
          const events = await directArtifactChanges(writeRoot, scope, before).catch(() => []);
          await Promise.all(events.map(recordArtifact));
        }
        return result;
      };
    }
  }

  // --- control plane: the one policy hook ---------------------------------------------------
  // Tools and hook live in ONE extension: no selection (configure, child conversation) can enable
  // the tools without also enabling the hook that guards them.
  const coopExtension = defineExtension({
    name: "coop",
    tools: durableTools,
    // Same text on every request, so the provider's prompt cache stays warm.
    sections: [
      section("coop_charter", () => charterText),
      ...(clientMaterialText === null ? [] : [section("coop_client_material", () => clientMaterialText)]),
    ],
    hooks: [
      hook(ToolTask, {
        beforeTool: async (call, api) => {
          const raw = (call.arguments ?? {}) as Record<string, unknown>;
          const conversation = await harness.conversation(api.conversationId, context);
          const cwd = (conversation ? (await conversation.agent(context)).cwd : undefined) ?? opts.cwd;
          // A deny decided here, before the kernel: recorded and audited like one from the kernel.
          const denyBeforeKernel = async (effectiveCapability: CapabilityClass, reason: string) => {
            decisions.set(call.id, { action: "deny", effectiveCapability, replay: "unsafe", reason });
            await appendAuditEntry(scope.paths.auditLogPath, {
              ts: new Date().toISOString(),
              sessionId: opts.sessionId,
              turnId: call.id,
              tool: call.name,
              capability: effectiveCapability,
              replay: "unsafe",
              decision: "deny",
              reason,
            });
          };
          const nestedBlock = nestedCallBlock(call.name, registry.get(call.name), call.parent);
          if (nestedBlock) {
            await denyBeforeKernel(registry.get(call.name)?.capability ?? "destructive", nestedBlock);
            return { block: nestedBlock };
          }
          // Judge the paths the tool will really open, and run the tool on exactly those: `path` /
          // `file_path` normalised as the coding tools open them, a declared file argument replaced by
          // its physical path.
          let args: Record<string, unknown>;
          let pathAliases: string[];
          let realPaths: Record<string, string>;
          let resolvedPaths: Record<string, string>;
          try {
            // `path` / `file_path`, and the file arguments the tool declares (a CLI tool's modelPath, reportPath).
            const keys = [...PATH_ARG_KEYS, ...(registry.get(call.name)?.pathArgs ?? [])];
            // The grant binds `bound`, per argument, not the deduplicated display (`pathAliases`).
            // Each is first judged a local path by its text (before any lookup), then normalised and resolved.
            ({ args, aliases: pathAliases, resolved: resolvedPaths, bound: realPaths } = await resolvePathArgs(raw, cwd, keys));
          } catch (error) {
            const reason =
              error instanceof PathArgumentError
                ? `Refused a file argument before any lookup: ${error.message}`
                : `Cannot resolve the path argument (fail-closed): ${error instanceof Error ? error.message : String(error)}`;
            await denyBeforeKernel("destructive", reason);
            const message = `[coop-policy:deny] ${reason}`;
            return { block: stagedTools.has(call.name) ? sanitizeChangeText(message).text : message };
          }
          const isStaged = stagedTools.has(call.name);
          const rewritten = args === raw ? undefined : { arguments: args as JsonObject };
          const decision = await kernel.evaluate(call.name, args, {
            sessionId: opts.sessionId,
            turnId: call.id,
            scope,
            workflow: workflow.get(),
            ...(isStaged ? { executionEnv: "staging" } as const : {}),
            ...(pathAliases.length > 0 ? { pathAliases } : {}),
            ...(opts.probes ? { probes: opts.probes } : {}),
          });
          decisions.set(call.id, decision);
          if (decision.action === "allow") {
            if (isStaged && resolvedPaths.path) stagedTargets.set(call.id, resolvedPaths.path);
            return rewritten;
          }
          if (
            decision.action === "require_approval" &&
            approvals.consume(call.name, args, {
              conversationId: api.conversationId,
              cwd,
              nested: call.parent !== undefined,
              // The real files the person was shown must still be the ones this call reaches, per argument.
              aliases: pathAliases,
              realPaths,
            })
          ) {
            const approved: PolicyDecision = {
              ...decision,
              action: "allow",
              reason: `Approved by a person (one-shot grant): ${decision.reason}`,
            };
            decisions.set(call.id, approved);
            await appendAuditEntry(scope.paths.auditLogPath, {
              ts: new Date().toISOString(),
              sessionId: opts.sessionId,
              turnId: call.id,
              tool: call.name,
              capability: decision.effectiveCapability,
              replay: decision.replay,
              decision: "approved",
              reason: approved.reason,
              ...(workflow.get().approvedPlanId ? { planId: workflow.get().approvedPlanId! } : {}),
              ...(decision.environment ? { environment: decision.environment } : {}),
              ...(decision.targets ? { targets: decision.targets } : {}),
            });
            return rewritten;
          }
          if (
            opts.onPolicyBlock &&
            call.parent === undefined &&
            (decision.action === "require_approval" || decision.action === "require_prod_permit")
          ) {
            try {
              opts.onPolicyBlock({
                callId: call.id,
                toolName: call.name,
                args,
                decision,
                conversationId: api.conversationId,
                cwd,
                aliases: pathAliases,
                realPaths,
              });
            } catch {
              // A host error must never turn a block into anything else.
            }
          }
          const suffix =
            decision.action === "require_prod_permit" && decision.requiredPermitPhrase
              ? ` Typed permit required: ${decision.requiredPermitPhrase}`
              : decision.action === "require_approval"
                ? " Waiting for a person's approval of this exact call."
                : "";
          const message = `[coop-policy:${decision.action}] ${decision.reason}${suffix}`;
          return { block: isStaged ? sanitizeChangeText(message).text : message };
        },
      }),
    ],
  });

  const durableRegistry = createRegistry();
  durableRegistry.install(coopExtension);

  // --- storage + Harness ----------------------------------------------------------------------
  const storage =
    opts.storage === "memory"
      ? new MemoryStorage()
      : await openNodeSqliteStorage(opts.sqlitePath ?? scope.paths.sqlitePath);

  const harness = await Harness.open(
    storage,
    {
      models: opts.models,
      registry: durableRegistry,
      env: ({ cwd }) => envFor(cwd),
      ...(opts.toolExecution || opts.afterFailedRun || opts.steeringMode
        ? {
            settings: {
              ...(opts.toolExecution ? { toolExecution: opts.toolExecution } : {}),
              ...(opts.afterFailedRun ? { afterFailedRun: opts.afterFailedRun } : {}),
              ...(opts.steeringMode ? { steeringMode: opts.steeringMode } : {}),
            },
          }
        : {}),
      ...(opts.onReport ? { onReport: opts.onReport } : {}),
    },
    context,
  );

  const root = (): Promise<Conversation> =>
    harness.root(context, {
      agent: {
        cwd: opts.cwd,
        ...(opts.model ? { model: opts.model } : {}),
        ...(opts.reasoning ? { thinkingLevel: opts.reasoning } : {}),
      },
    });

  return {
    registry,
    kernel,
    workflow,
    approvals,
    decisions,
    harness,
    context,
    env: (cwd) => envFor(cwd),
    changeSet: () => staging?.changeSet() ?? { hops: [], hash: changeSetHash([]) },
    discardChangeSet: discardStaging,
    retainChangeSet: (set) => staging?.retain(set),
    reviewChangeSet: (set) => kernel.reviewChangeSet(set.hash, set.hops.map((hop) => hop.path), scope),
    verifyChangeSet: (set, signal) => verifyChangeSet(set, verifiers, { signal }),
    async applyApprovedChangeSet(turnId, set, approvedHash) {
      if (!stagedEnv) return { ok: false, stage: "preflight", failedHop: null, reason: "Staging is disabled." };
      const decision = await kernel.evaluateChangeSet(set.hash, set.hops.map((hop) => hop.path), {
        sessionId: opts.sessionId, turnId, scope, workflow: workflow.get(),
      }, kernel.grantChangeSet(approvedHash));
      if (decision.action !== "allow") {
        return { ok: false, stage: "preflight", failedHop: null, reason: decision.reason };
      }
      const result = await applyChangeSet(set, stagedEnv, approvedHash);
      if (result.ok && recordArtifact) {
        const byPath = new Map(set.hops.map((hop) => [hop.path, hop]));
        await staging?.applied(set.hash, result.hops.map((hop) => byPath.get(hop.path)!));
      }
      return result;
    },
    root,
    async rootCwd() {
      const conversation = await harness.conversation(ROOT_CONVERSATION_ID, context);
      return conversation ? (await conversation.agent(context)).cwd : undefined;
    },
    async rootModel() {
      const conversation = await harness.conversation(ROOT_CONVERSATION_ID, context);
      if (conversation) {
        const agent = await conversation.agent(context);
        return agent.model ? { provider: agent.model.provider, modelId: agent.model.modelId, reasoning: agent.thinkingLevel } : undefined;
      }
      return opts.model ? { provider: opts.model.provider, modelId: opts.model.modelId, reasoning: opts.reasoning ?? "off" } : undefined;
    },
    async configureRoot(model, reasoning) {
      const conversation = await root();
      await conversation.configure({ model: { provider: model.provider, modelId: model.modelId }, thinkingLevel: reasoning }, context);
    },
    async prompt(text, options) {
      const conversation = await root();
      const submission = await conversation.submit(
        { type: "input", content: text, ...(options?.requestId ? { requestId: options.requestId } : {}) },
        context,
      );
      return submission.wait(context);
    },
    async submit(content, options) {
      const conversation = await root();
      const display = options?.display;
      const plain = typeof content === "string" ? content : textOfContent(content);
      const entry = display
        ? display.role === "user"
          ? {
              kind: USER_INPUT_KIND,
              data: {
                messageId: display.messageId,
                ...(options?.requestId ? { requestId: options.requestId } : {}),
                ...(display.steer ? { steer: true } : {}),
                ...(display.attachments && display.attachments.length > 0
                  ? { attachments: display.attachments.map((a) => ({ name: a.name, mediaType: a.mediaType, size: a.size, kind: a.kind })) }
                  : {}),
                ...(display.text !== undefined ? { text: display.text } : {}),
              },
            }
          : { kind: NOTE_INPUT_KIND, data: { messageId: display.messageId, text: display.text ?? plain } }
        : undefined;
      let submission;
      try {
        submission = await conversation.submit(
          {
            type: "input",
            content: typeof content === "string" ? content : content.map((part) => ({ ...part })),
            ...(options?.requestId ? { requestId: options.requestId } : {}),
            ...(options?.whenBusy ? { whenBusy: options.whenBusy } : {}),
            ...(options?.whenIdle ? { whenIdle: options.whenIdle } : {}),
            ...(entry ? { entry } : {}),
          },
          context,
        );
      } catch (error) {
        if (error instanceof ConversationBusy) throw new CoopConversationBusyError(error.message);
        if (error instanceof ConversationIdle) throw new CoopConversationIdleError(error.message);
        throw error;
      }
      const handle = submission;
      return {
        settled: handle.wait(context).then(runOutcome),
        withdraw: async () => (await handle.abort(context)) === "aborted",
      };
    },
    async findRequest(requestId) {
      const conversation = await harness.conversation(ROOT_CONVERSATION_ID, context);
      if (!conversation) return undefined;
      return conversation.commit(async (tx): Promise<CoopStoredRequest | undefined> => {
        const record = await tx.submissionByRequest(conversation.id, requestId);
        if (!record) return undefined;
        // The display data the input was submitted with: on its transcript entry once placed, on its
        // inbox item while queued; a withdrawn input has neither any more.
        let data: unknown;
        if (record.entry !== undefined) data = (await tx.entry(record.entry))?.data;
        else if (record.status === "queued") {
          const items = (await tx.doc(InboxDoc, conversation.id)).items as ReadonlyArray<{ id: unknown; entry?: { data?: unknown } }>;
          data = items.find((item) => item.id === record.id)?.entry?.data;
        }
        const messageId = (data as { messageId?: unknown } | undefined)?.messageId;
        const reason = (record as { reason?: unknown }).reason;
        return {
          status: record.status === "queued" || record.status === "placed" || record.status === "done" ? record.status : "unanswered",
          ...(typeof reason === "string" ? { reason } : {}),
          ...(record.status === "unanswered" && record.entry === undefined ? { withdrawn: true as const } : {}),
          ...(typeof messageId === "string" ? { messageId } : {}),
        };
      }, context);
    },
    follow: async (listener) => followConversation(await root(), context, listener),
    async abort() {
      await (await root()).abort(context);
    },
    async unfinished() {
      const inspection = await harness.inspect(context);
      if (inspection.tasks.length === 0 && inspection.submissions.length === 0) return undefined;
      const conversation = await root();
      const newest = inspection.submissions.at(-1);
      // Handles only: submission.wait() and waitForIdle() resume tasks, so neither is called here.
      const submission = newest ? await harness.submission(newest.id, context) : undefined;
      const unsettled = inspection.submissions.map((s) => s.id);
      // Steers still queued in the root's durable inbox, read (not changed) for the host to show.
      const items = await conversation.commit(
        async (tx) => JSON.parse(JSON.stringify((await tx.doc(InboxDoc, conversation.id)).items)) as Array<{
          id: (typeof unsettled)[number];
          mode: string;
          content?: unknown;
          entry?: { kind?: unknown; data?: unknown };
        }>,
        context,
      );
      const steers: CoopQueuedSteer[] = [];
      for (const item of items) {
        const data = item.entry?.data as Record<string, unknown> | undefined;
        if (item.mode !== "steer" || item.entry?.kind !== USER_INPUT_KIND || !data || data.steer !== true) continue;
        const id = item.id;
        steers.push({
          ...(typeof data.requestId === "string" ? { requestId: data.requestId } : {}),
          messageId: typeof data.messageId === "string" ? data.messageId : `q${String(id)}`,
          text: typeof data.text === "string" ? data.text : textOfContent(item.content),
          attachments: attachmentChips(data.attachments),
          settled: async () => {
            const handle = await harness.submission(id, context);
            return handle ? handle.wait(context).then(runOutcome) : { status: "unanswered", reason: "not_found", withdrawn: true };
          },
          withdraw: async () => (await harness.abortSubmission(id, context)) === "aborted",
        });
      }
      let adopted: Promise<CoopRunOutcome> | undefined;
      const adopt = async (): Promise<CoopRunOutcome> => {
        await conversation.waitForIdle(context);
        // Idle, yet an input is still queued: no live run can place it (a scheduler fault ended the run
        // it waited behind, which withdraws nothing). Withdrawn as a failed run's queued inputs are.
        let stranded = false;
        if (opts.afterFailedRun === "withdraw") {
          for (const id of unsettled) {
            const result = await harness.abortSubmission(id, context);
            if (id === newest?.id && result === "aborted") stranded = true;
          }
        }
        if (stranded) {
          await submission?.wait(context).catch(() => undefined);
          return { status: "unanswered", reason: "run_failed" };
        }
        return submission ? submission.wait(context).then(runOutcome) : { status: "done" };
      };
      return {
        // Memoised: a second call returns the same promise instead of starting a second, unobserved wait.
        adopt: () => (adopted ??= adopt()),
        steers,
      };
    },
    resume: () => harness.resume(),
    waitForIdle: () => harness.waitForIdle(context),
    async close() {
      const discarded = discardStaging();
      try {
        await harness.close(context);
      } finally {
        await discarded;
        await artifacts?.flush();
      }
    },
  };
}

function runOutcome(record: SettledSubmissionRecord): CoopRunOutcome {
  const reason = (record as { reason?: unknown }).reason;
  const detail = (record as { detail?: unknown }).detail;
  return {
    status: record.status,
    ...(typeof reason === "string" ? { reason } : {}),
    ...(record.status === "unanswered" && reason === "model_error" && typeof detail === "string" && detail.trim() !== "" ? { detail } : {}),
    ...(record.status === "unanswered" && record.entry === undefined ? { withdrawn: true as const } : {}),
  };
}

// ---------------------------------------------------------------------------------------------
// Host view of the root conversation: stored entries and `pi.live` mapped to coop shapes
// ---------------------------------------------------------------------------------------------

/** Entry kinds the adapter places inputs as, so their transcript IDs survive a restart. */
const USER_INPUT_KIND = "coop.user";
const NOTE_INPUT_KIND = "coop.note";
const ENTRY_PAGE = 200;
const SUMMARY_CHARS = 200;

type ModelMessageLike = {
  role?: string;
  content?: unknown;
  timestamp?: number;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
};

function textOfContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part && typeof part === "object" && (part as { type?: unknown }).type === "text" ? String((part as { text?: unknown }).text ?? "") : ""))
    .join("");
}

/** The attachment chips stored with a user input; anything malformed is left out. */
function attachmentChips(value: unknown): CoopAttachmentChip[] {
  if (!Array.isArray(value)) return [];
  const out: CoopAttachmentChip[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const { name, mediaType, size, kind } = item as Record<string, unknown>;
    if (typeof name !== "string" || typeof mediaType !== "string" || typeof size !== "number") continue;
    if (kind !== "image" && kind !== "text") continue;
    out.push({ name, mediaType, size, kind });
  }
  return out;
}

function dataField(entry: EntryRecord, key: string): string | undefined {
  const data = entry.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  const value = (data as Record<string, unknown>)[key];
  return typeof value === "string" ? value : undefined;
}

/**
 * The transcript ID of an answer attempt: `a<previous>`, where `previous` is the ID of the newest entry
 * stored before the attempt. A streamed partial takes it from the view that carries the partial (that
 * view's newest entry); the stored attempt from the entry before it. Both are durable and need no task:
 * an attempt the scheduler stores itself after a fault has no `byTaskId`, and still gets the ID its
 * partials streamed under. Every stored attempt (a failed one, its retry) has an ID of its own.
 */
function answerId(previous: unknown): string {
  return `a${String(previous ?? 0)}`;
}

/**
 * The message a stored entry shows as, if any (tool results, system prompts and the like show none).
 * `previous`: the ID of the entry stored just before it (it names an assistant entry's attempt).
 */
export function entryToTranscriptMessage(entry: EntryRecord, previous?: EntryRecord["id"]): CoopTranscriptMessage | undefined {
  const msg = entry.model?.[0] as ModelMessageLike | undefined;
  const ts = new Date(typeof msg?.timestamp === "number" ? msg.timestamp : Date.now()).toISOString();
  switch (entry.kind) {
    case USER_INPUT_KIND: {
      const requestId = dataField(entry, "requestId");
      const data = entry.data as Record<string, unknown> | undefined;
      const attachments = attachmentChips(data?.attachments);
      return {
        id: dataField(entry, "messageId") ?? `u${String(entry.id)}`,
        ts,
        role: "user",
        // With attachments the content also holds their parts; the transcript shows the typed text.
        text: dataField(entry, "text") ?? textOfContent(msg?.content),
        ...(requestId ? { requestId } : {}),
        ...(data?.steer === true ? { steer: true as const } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
      };
    }
    case "pi.user":
      return { id: `u${String(entry.id)}`, ts, role: "user", text: textOfContent(msg?.content) };
    case NOTE_INPUT_KIND:
      return {
        id: dataField(entry, "messageId") ?? `n${String(entry.id)}`,
        ts,
        role: "system",
        text: dataField(entry, "text") ?? textOfContent(msg?.content),
      };
    case "pi.assistant": {
      const text = textOfContent(msg?.content);
      if (!text) return undefined; // a tool-calling turn without prose
      return { id: answerId(previous), ts, role: "assistant", text };
    }
    default:
      return undefined;
  }
}

function toolResultOf(entry: EntryRecord): CoopTurnEvent | undefined {
  const msg = entry.model?.[0] as ModelMessageLike | undefined;
  if (msg?.role !== "toolResult" || typeof msg.toolCallId !== "string") return undefined;
  // A result the Harness wrote itself (blocked, interrupted, ...) carries its diagnostic in `data`;
  // its text wraps the same message in `<harness>` tags.
  const diagnostics = (entry.data as { diagnostics?: { message?: unknown }[] } | undefined)?.diagnostics;
  const diagnostic = Array.isArray(diagnostics) ? diagnostics.find((x) => typeof x?.message === "string")?.message : undefined;
  const firstLine =
    typeof diagnostic === "string"
      ? diagnostic
      : (textOfContent(msg.content)
          .split(/\r?\n/)
          .find((line) => line.trim() !== "" && !/^<\/?[a-z-]+>$/.test(line.trim())) ?? "");
  return {
    kind: "tool_status",
    callId: msg.toolCallId,
    tool: msg.toolName ?? "",
    status: msg.isError ? "error" : "done",
    summary: firstLine.length > SUMMARY_CHARS ? `${firstLine.slice(0, SUMMARY_CHARS - 1)}…` : firstLine,
  };
}

async function readEntriesAfter(
  conversation: Conversation,
  context: Context,
  after: EntryRecord["id"] | undefined,
): Promise<EntryRecord[]> {
  const out: EntryRecord[] = [];
  let cursor: Parameters<Conversation["entries"]>[2];
  do {
    const page = await conversation.entries(
      { order: "ascending", ...(after !== undefined ? { minEntryId: after } : {}) },
      ENTRY_PAGE,
      cursor,
      context,
    );
    for (const e of page.items) if (after === undefined || e.id > after) out.push(e);
    cursor = page.next;
  } while (cursor !== undefined);
  return out;
}

/**
 * Reads the whole stored transcript, then watches the conversation. Entries are reported once each,
 * in ID order, from storage or from the watch, whichever sees them first; a gap the watch window
 * skipped is read back from storage. Partials and tool slots come from `pi.live`. Exported for tests
 * and hosts that hold a pi-durable `Conversation`; `CoopHarness.follow()` is the usual entry point.
 */
export async function followConversation(
  conversation: Conversation,
  context: Context,
  listener: (event: CoopTurnEvent) => void,
): Promise<CoopFollower> {
  const watch = await conversation.watch(context);
  const stored = await readEntriesAfter(conversation, context, undefined);
  const messages: CoopTranscriptMessage[] = [];
  // The newest entry reported so far. Entries are taken in ID order with no gap, so it is also the
  // entry just before the next one taken, which names that entry's answer attempt (`answerId`).
  let last: EntryRecord["id"] | undefined;
  for (const e of stored) {
    const m = entryToTranscriptMessage(e, last);
    if (m) messages.push(m);
    last = e.id;
  }

  const finished = new Set<string>(); // answers (and tool calls) already reported complete (ids only)
  const partials = new Map<string, string>(); // answers still streaming: their latest partial text
  const running = new Set<string>(); // tool calls reported running and not finished yet
  const emit = (event: CoopTurnEvent) => {
    try {
      listener(event);
    } catch {
      // A listener error must not stop the follower.
    }
  };
  const take = (entries: readonly EntryRecord[]) => {
    for (const e of entries) {
      if (last !== undefined && e.id <= last) continue;
      const previous = last;
      last = e.id;
      const tool = toolResultOf(e);
      if (tool && tool.kind === "tool_status") {
        finished.add(`tool:${tool.callId}`);
        running.delete(`tool:${tool.callId}`);
        emit(tool);
        continue;
      }
      const message = entryToTranscriptMessage(e, previous);
      if (!message) continue;
      if (message.role === "assistant") {
        finished.add(message.id);
        partials.delete(message.id); // only answers still streaming keep their partial text
      }
      emit({ kind: "message", message });
    }
  };
  /** `head`: the newest entry of the view `state` came with; the attempt streaming in it comes right after. */
  const live = (state: LiveState | undefined, head: EntryRecord["id"] | undefined) => {
    // A view older than the entries already taken (a flush or gap read went past it) shows a partial
    // whose attempt may be stored by now: it is skipped, and a newer view follows with current state.
    if (head !== undefined && last !== undefined && head < last) return;
    const run = state?.run;
    const partial = textOfContent(state?.generation?.message?.content);
    if (run && partial) {
      const id = answerId(head);
      if (!finished.has(id) && partials.get(id) !== partial) {
        partials.set(id, partial);
        emit({ kind: "assistant_partial", messageId: id, text: partial });
      }
    }
    for (const slot of state?.tools ?? []) {
      const key = `tool:${slot.callId}`;
      if (slot.status === "running" && !finished.has(key) && !running.has(key)) {
        running.add(key);
        emit({ kind: "tool_status", callId: slot.callId, tool: slot.name, status: "running", summary: "" });
      }
    }
  };

  // Watch callbacks and flushes run one at a time, in order.
  let chain: Promise<void> = Promise.resolve();
  const enqueue = (step: () => Promise<void> | void): Promise<void> => {
    chain = chain.then(step).catch(() => undefined);
    return chain;
  };
  watch.start(async (call) => {
    if (call.kind !== "value") return;
    const view = call.value;
    await enqueue(async () => {
      if (view.before !== undefined && (last === undefined || view.before > last)) {
        take(await readEntriesAfter(conversation, context, last));
      }
      take(view.entries);
      live(view.docs["pi.live"] as unknown as LiveState | undefined, view.entries.at(-1)?.id ?? view.before);
    });
  });

  return {
    messages,
    flush: () => enqueue(async () => take(await readEntriesAfter(conversation, context, last))),
    stop: async () => {
      await watch.stop();
    },
  };
}
