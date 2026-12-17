import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { GuardedReadError, readGuardedText, replaceFile, type VerifiedRoot } from "@coop/config";
import { assertRootUnchanged, GuardedEnvError, isPathInside } from "@coop/policy";
import { CLIENT_FILE_CHAR_LIMIT } from "./client-material.ts";
import { SECRET_CONTENT_RULES } from "./secret-content-rules.ts";

/**
 * Learning from corrections. After a session, a reflector model reads what the person said and
 * proposes changes to the client's modeling rules (`.coop/modeling-rules.md`) or approved memory
 * (`memory.md`): a line to add, change or remove, each tied to the person's own words. The proposals
 * are checked deterministically, queued in `proposed-learnings.jsonl`, and applied only when a person
 * approves one. Nothing here writes a rules file on its own. Without a model, a cue-word heuristic
 * finds candidate corrections instead.
 */

export type LearningTarget = "memory.md" | ".coop/modeling-rules.md";
export type LearningAction = "add" | "replace" | "remove";

export interface ProposedLearning {
  id: string;
  ts: string;
  sessionId: string;
  targetFile: LearningTarget;
  /** Canonical repository key for repo-local learning. Client memory has no repo key. */
  repoKey?: string;
  /** The line to add, or the new text of a replaced line, as it would be written (`- ...`). Empty for a removal. */
  proposedAddition: string;
  rationale: string;
  status: "pending" | "approved" | "rejected";
  /** Default `add` (entries queued before actions existed). */
  action?: LearningAction | undefined;
  /** For `replace` and `remove`: the current line, verbatim. */
  replaces?: string | undefined;
  /** The person's own words the proposal rests on, verbatim from the session. */
  evidence?: string | undefined;
  /** Who proposed it: the reflector model, or the cue-word heuristic. */
  source?: "model" | "heuristic" | undefined;
  /** The change as a small diff against the file as it was when proposed. */
  diff?: string | undefined;
  /** When it was approved or rejected. */
  decidedAt?: string | undefined;
}

export interface ReflectionTurn {
  role: "user" | "assistant";
  text: string;
}

// "no," is a cue only with its comma: a word boundary cannot follow the comma, so it stands apart.
const CORRECTION_CUE =
  /\b(?:actually|don't use|never use|always use|at this client|we prefix|we name|remember that)\b|\bno,/i;

const MODELING_WORDS = /\b(prefix|naming|surrogate|grain|schema|view|vw_|dim_|fact_|dax|tmdl|sql)\b/i;

/** Cue-word fallback for the reflector. Candidates pass the same checks as model output. */
function heuristicProposals(turns: ReflectionTurn[]): RawProposal[] {
  return turns
    .filter((turn) => turn.role === "user" && CORRECTION_CUE.test(turn.text))
    .map(({ text }) => ({
      target: MODELING_WORDS.test(text) ? "modeling-rules" : "memory",
      text,
      rationale: "Extracted from explicit user correction during session.",
      evidence: text,
    }));
}

export function extractCandidateLearnings(sessionId: string, turns: ReflectionTurn[]): ProposedLearning[] {
  return validateProposals(heuristicProposals(turns), { sessionId, turns, rules: "", memory: "" }, "heuristic").learnings;
}

// --- the reflector model ----------------------------------------------------------------------

/** A model call: system and user text in, the answer's text out. */
export type ReflectorComplete = (prompt: { system: string; user: string }) => Promise<string>;

/** Most transcript characters the reflector reads (the newest are kept). */
export const REFLECTION_MAX_TRANSCRIPT_CHARS = 60_000;
/** Most proposals kept from one reflection. */
export const REFLECTION_MAX_PROPOSALS = 8;
/** Longest rule line. */
export const LEARNING_MAX_CHARS = 400;
const MAX_EVIDENCE_CHARS = 1_000;
const LEARNING_HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Co}\p{Default_Ignorable_Code_Point}\p{Variation_Selector}\u{2800}\u{115F}\u{1160}\u{3164}\u{FFA0}]/u;

export const REFLECTOR_SYSTEM_PROMPT = [
  "You review one working session between a data engineer and a modeling agent, and propose changes to two files the agent reads at the start of every session:",
  "- `.coop/modeling-rules.md`: the client's modeling rules (naming, layers, keys, joins, DAX and model conventions, how this client's sources behave).",
  "- `memory.md`: other durable facts about this client's work (who decides what, where things live, how the team likes work handed back).",
  "",
  "Propose a change only where the person corrected the agent or stated a rule, standard or fact that should hold in later sessions. Do not propose what the agent concluded on its own, one-off instructions for this task, or anything already in the files. Prefer changing an existing line over adding a near-duplicate, and propose removing a line the person said is wrong.",
  "Every proposal quotes the person's own words it rests on, copied exactly from one of their messages. Quote at least three words and twelve characters on a single line. Never put credentials, keys, connection strings, IDs or personal data in a rule.",
  "",
  "Answer with one JSON object and nothing else:",
  '{"proposals":[{"target":"modeling-rules"|"memory","action":"add"|"replace"|"remove","text":"the new line, one line, no leading dash (omit for remove)","replaces":"the current line, copied exactly (replace and remove only)","evidence":"the person\'s exact words","rationale":"why, in one sentence"}]}',
  'With nothing worth keeping, answer {"proposals":[]}.',
].join("\n");

export function renderReflectionPrompt(input: { turns: ReflectionTurn[]; rules: string; memory: string }): { system: string; user: string } {
  const lines: string[] = [];
  let size = 0;
  for (const turn of [...input.turns].reverse()) {
    const line = `[${turn.role === "user" ? "person" : "agent"}] ${turn.text.trim()}`;
    if (size + line.length > REFLECTION_MAX_TRANSCRIPT_CHARS) break;
    lines.unshift(line);
    size += line.length + 1;
  }
  const omitted = input.turns.length - lines.length;
  return {
    system: REFLECTOR_SYSTEM_PROMPT,
    user: [
      "## .coop/modeling-rules.md (current)",
      input.rules.trim() || "(empty)",
      "",
      "## memory.md (current)",
      input.memory.trim() || "(empty)",
      "",
      "## The session",
      ...(omitted > 0 ? [`(${omitted} earlier messages left out)`] : []),
      ...lines,
    ].join("\n"),
  };
}

export interface RawProposal {
  target?: unknown;
  action?: unknown;
  text?: unknown;
  replaces?: unknown;
  evidence?: unknown;
  rationale?: unknown;
}

/** The proposals in a reflector's answer: the last JSON object holding `proposals`, fenced or bare. */
export function parseReflection(answer: string): RawProposal[] {
  const candidates = [...answer.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].map((m) => m[1]!);
  const first = answer.indexOf("{");
  const last = answer.lastIndexOf("}");
  if (first >= 0 && last > first) candidates.push(answer.slice(first, last + 1));
  for (const text of candidates.reverse()) {
    try {
      const parsed = JSON.parse(text) as { proposals?: unknown };
      if (parsed && Array.isArray(parsed.proposals)) return parsed.proposals.filter((p): p is RawProposal => !!p && typeof p === "object");
    } catch {
      // try the next candidate
    }
  }
  throw new Error("The reflector's answer held no JSON object with a proposals list.");
}

const LEARNING_PRIVATE_DATA: readonly RegExp[] = [
  // A learning has no use for a password assignment, even outside a full connection string.
  /\b(?:password|pwd|api[_-]?key|accountkey|client[_-]?secret|sharedaccesssignature)["']?[ \t]{0,16}[:=][ \t]{0,16}(?![ \t])["']?[^\s"']{4}/i,
  /\bbearer[ \t]{1,16}[A-Za-z0-9._~+/-]{20}/i,
  /\b(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32})\b/i,
  /(?<![\w.+%-])[\w.+%-]{1,64}@[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63}){0,8}\.[a-z]{2,63}\b/i,
];

function holdsPrivateData(value: string): boolean {
  const text = value.normalize("NFKC").replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}\u{2800}\u{115F}\u{1160}\u{3164}\u{FFA0}]/gu, "");
  return SECRET_CONTENT_RULES.some((rule) => rule.pattern.test(text)) ||
    LEARNING_PRIVATE_DATA.some((pattern) => pattern.test(text));
}

/** Lowercase, single spaces, straight quotes: how rules are compared for duplicates. */
function fold(text: string): string {
  return text.normalize("NFKC").replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, " ").trim().toLowerCase();
}

const ruleText = (line: string) => line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "").trim();

function linesOf(file: string): string[] {
  return file.split(/\r?\n/);
}

export interface RejectedProposal {
  index: number;
  reason: string;
}

/**
 * Checks each raw proposal: a known target and action, one line within the length limit, no secret
 * shapes, evidence that is the person's own words, a `replaces` line that exists in the file, and no
 * duplicate of a line already there or of another proposal. What passes becomes a pending learning.
 */
export function validateProposals(
  raw: RawProposal[],
  input: { sessionId: string; turns: ReflectionTurn[]; rules: string; memory: string; now?: string; repoKey?: string },
  source: "model" | "heuristic" = "model",
): { learnings: ProposedLearning[]; rejected: RejectedProposal[] } {
  const said = input.turns.filter((t) => t.role === "user").map((t) => t.text);
  const files: Record<LearningTarget, string> = { ".coop/modeling-rules.md": input.rules, "memory.md": input.memory };
  const learnings: ProposedLearning[] = [];
  const rejected: RejectedProposal[] = [];
  const seen = new Set<string>();
  const ts = input.now ?? new Date().toISOString();
  raw.slice(0, REFLECTION_MAX_PROPOSALS).forEach((p, index) => {
    const reject = (reason: string) => rejected.push({ index, reason });
    const target: LearningTarget | undefined = p.target === "modeling-rules" ? ".coop/modeling-rules.md" : p.target === "memory" ? "memory.md" : undefined;
    if (!target) return reject("target must be modeling-rules or memory");
    const action = p.action ?? "add";
    if (action !== "add" && action !== "replace" && action !== "remove") return reject("action must be add, replace or remove");
    const rawText = typeof p.text === "string" ? p.text : "";
    const text = ruleText(rawText);
    if (action !== "remove") {
      if (!text) return reject("text is empty");
      if (/[\r\n]/.test(rawText)) return reject("text must be one line");
      if (text.length > LEARNING_MAX_CHARS) return reject(`text is longer than ${LEARNING_MAX_CHARS} characters`);
    }
    const quote = typeof p.evidence === "string" ? p.evidence : "";
    if (quote.length > MAX_EVIDENCE_CHARS) return reject(`evidence is longer than ${MAX_EVIDENCE_CHARS} characters`);
    const evidence = quote.trim();
    const rawRationale = typeof p.rationale === "string" ? p.rationale : "";
    if (rawRationale.length > MAX_EVIDENCE_CHARS) return reject(`rationale is longer than ${MAX_EVIDENCE_CHARS} characters`);
    if (rawText.length > MAX_EVIDENCE_CHARS) return reject("text is too long");
    if ([text, evidence, rawRationale].some(holdsPrivateData)) return reject("holds something shaped like a credential or an ID");
    if ([rawText, quote, rawRationale].some((field) => LEARNING_HIDDEN.test(field))) {
      return reject("holds a control, invisible or direction character");
    }
    const words = evidence.split(/\s+/u).filter((word) => /[\p{L}\p{N}]/u.test(word));
    if (evidence.length < 12 || words.length < 3 || !said.some((turn) => turn.includes(evidence))) {
      return reject("evidence is not the person's own words from this session");
    }
    const fileLines = linesOf(files[target]);
    let replaces: string | undefined;
    if (action !== "add") {
      const want = typeof p.replaces === "string" ? fold(ruleText(p.replaces)) : "";
      replaces = fileLines.find((l) => want !== "" && fold(ruleText(l)) === want);
      if (replaces === undefined) return reject("replaces is not a line in the file");
      if (holdsPrivateData(replaces)) return reject("holds something shaped like a credential or an ID");
      if (LEARNING_HIDDEN.test(replaces)) return reject("holds a control, invisible or direction character");
    }
    if (action !== "remove" && fileLines.some((l) => fold(ruleText(l)) === fold(text))) return reject("the file already says this");
    const key = `${target}|${action}|${fold(text)}|${replaces ?? ""}`;
    if (seen.has(key)) return reject("repeats another proposal");
    seen.add(key);
    const line = action === "remove" ? "" : `- ${text}`;
    learnings.push({
      id: `learn_${crypto.randomUUID().slice(0, 8)}`,
      ts,
      sessionId: input.sessionId,
      targetFile: target,
      ...(target === ".coop/modeling-rules.md" && input.repoKey !== undefined ? { repoKey: input.repoKey } : {}),
      proposedAddition: line,
      rationale: rawRationale.trim().slice(0, LEARNING_MAX_CHARS) || "Proposed from the person's correction.",
      status: "pending",
      action,
      ...(replaces !== undefined ? { replaces } : {}),
      evidence,
      source,
      diff: learningDiff(target, action, line, replaces),
    });
  });
  return { learnings, rejected };
}

/** The change as a small diff a person reads before approving. */
export function learningDiff(target: LearningTarget, action: LearningAction, line: string, replaces?: string): string {
  return [`--- ${target}`, `+++ ${target}`, ...(replaces !== undefined ? [`-${replaces}`] : []), ...(action !== "remove" ? [`+${line}`] : [])].join("\n");
}

export interface ReflectionResult {
  learnings: ProposedLearning[];
  rejected: RejectedProposal[];
  source: "model" | "heuristic";
  /** Why the model was not used, when the heuristic ran instead. */
  fallbackReason?: string | undefined;
}

/**
 * One reflection over a session: the reflector model when `complete` is given and answers with
 * proposals it can parse, otherwise the cue-word heuristic. Writes nothing.
 */
export async function reflectSession(input: {
  sessionId: string;
  turns: ReflectionTurn[];
  rules: string;
  memory: string;
  complete?: ReflectorComplete | undefined;
  repoKey?: string;
}): Promise<ReflectionResult> {
  const heuristic = (fallbackReason: string): ReflectionResult => ({
    ...validateProposals(heuristicProposals(input.turns), input, "heuristic"),
    source: "heuristic",
    fallbackReason,
  });
  if (!input.turns.some((t) => t.role === "user")) return { learnings: [], rejected: [], source: input.complete ? "model" : "heuristic" };
  if (!input.complete) return heuristic("no reflector model");
  let raw: RawProposal[];
  try {
    raw = parseReflection(await input.complete(renderReflectionPrompt(input)));
  } catch (error) {
    return heuristic(error instanceof Error ? error.message : String(error));
  }
  return { ...validateProposals(raw, input), source: "model" };
}

// --- the queue and the decision -------------------------------------------------------------

export async function queueProposedLearnings(proposedLearningsPath: string, candidates: ProposedLearning[]): Promise<number> {
  if (candidates.length === 0) return 0;
  await fs.mkdir(path.dirname(proposedLearningsPath), { recursive: true });
  const lines = candidates.map((c) => JSON.stringify(c)).join("\n") + "\n";
  await fs.appendFile(proposedLearningsPath, lines, "utf8");
  return candidates.length;
}

async function readQueue(proposedLearningsPath: string): Promise<ProposedLearning[]> {
  let raw: string;
  try {
    raw = await fs.readFile(proposedLearningsPath, "utf8");
  } catch {
    return [];
  }
  return raw
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as ProposedLearning);
}

export async function listPendingLearnings(proposedLearningsPath: string): Promise<ProposedLearning[]> {
  return (await readQueue(proposedLearningsPath)).filter((item) => item.status === "pending");
}

export class LearningConflictError extends Error {}

export interface LearningFiles {
  proposedLearningsPath: string;
  /** The pack directory (`.coop`) that holds `modeling-rules.md`. */
  repoDir: string;
  /** The client directory that holds `memory.md`. */
  clientDir: string;
  repoAuthority?: VerifiedRoot;
  clientAuthority?: VerifiedRoot;
  backupsDir?: string;
  repoKey?: string;
  sessionId?: string;
}

export function learningMatchesRepo(learning: ProposedLearning, files: LearningFiles): boolean {
  if (learning.targetFile === "memory.md") return true;
  if (learning.repoKey !== undefined) return learning.repoKey === files.repoKey;
  // Older queue entries can be decided by their original, repo-bound session.
  return files.repoKey === undefined || learning.sessionId === files.sessionId;
}

export function learningFilePath(files: LearningFiles, target: LearningTarget): string {
  return target === "memory.md" ? path.join(files.clientDir, "memory.md") : path.join(files.repoDir, "modeling-rules.md");
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

/** A direct child may be absent, but a link (including a dangling one) is never a missing child. */
async function inspectChild(parent: string, name: string, directory: boolean) {
  const file = path.join(parent, name);
  const stat = await fs.lstat(file).catch((error) => {
    if (missing(error)) return undefined;
    throw error;
  });
  if (stat && (!(directory ? stat.isDirectory() : stat.isFile()) || await fs.realpath(file) !== file)) {
    throw new LearningConflictError("A learning path is not a regular file or directory inside its allowed root.");
  }
  return stat;
}

async function learningDirectory(files: LearningFiles, target: LearningTarget): Promise<string> {
  const client = target === "memory.md";
  const dir = client ? files.clientDir : files.repoDir;
  const authority = client ? files.clientAuthority : files.repoAuthority;
  try {
    if (authority) await assertRootUnchanged(authority);
    const parent = await fs.realpath(path.dirname(dir));
    const real = path.join(parent, path.basename(dir));
    if (authority && (client ? real !== authority.path : parent !== await fs.realpath(authority.path))) {
      throw new LearningConflictError("The learning directory changed since the session opened.");
    }
    // lstat the original directory, before regarding it as a root in its own right.
    await inspectChild(parent, path.basename(dir), true);
    return real;
  } catch (error) {
    if (error instanceof GuardedEnvError) throw new LearningConflictError(error.message);
    throw error;
  }
}

export async function readLearningFile(files: LearningFiles, target: LearningTarget): Promise<string | undefined> {
  try {
    const dir = await learningDirectory(files, target);
    const name = path.basename(learningFilePath(files, target));
    await inspectChild(dir, name, false);
    const content = await readGuardedText(path.join(dir, name), [dir], CLIENT_FILE_CHAR_LIMIT);
    await learningDirectory(files, target);
    return content;
  } catch (error) {
    if (missing(error)) return undefined;
    if (error instanceof GuardedReadError) throw new LearningConflictError(error.message);
    throw error;
  }
}

async function atomicWrite(file: string, text: string, mode?: number, check?: () => Promise<void>): Promise<void> {
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  const handle = await fs.open(tmp, "wx", mode);
  try {
    try {
      await handle.writeFile(text, "utf8");
      if (mode !== undefined) await handle.chmod(mode);
    } finally {
      await handle.close();
    }
    await replaceFile(tmp, file, check ? {
      rename: async (from, to) => {
        await check();
        await fs.rename(from, to);
      },
    } : {});
  } finally {
    await fs.unlink(tmp).catch((error) => { if (!missing(error)) throw error; });
  }
}

async function writeLearningFile(files: LearningFiles, target: LearningTarget, text: string, existed: boolean): Promise<void> {
  const dir = await learningDirectory(files, target);
  await fs.mkdir(dir, { recursive: true });
  const name = path.basename(learningFilePath(files, target));
  const file = path.join(dir, name);
  const original = await inspectChild(dir, name, false);
  const check = async () => {
    if (await learningDirectory(files, target) !== dir) throw new LearningConflictError("The learning directory changed.");
    const current = await inspectChild(dir, name, false);
    if (current?.dev !== original?.dev || current?.ino !== original?.ino ||
        current?.mtimeMs !== original?.mtimeMs || current?.ctimeMs !== original?.ctimeMs) {
      throw new LearningConflictError("The learning file changed while the decision was being applied.");
    }
  };
  if (!!original !== existed) throw new LearningConflictError("The learning file changed while it was being read.");
  if (original && target === ".coop/modeling-rules.md") {
    const client = await learningDirectory(files, "memory.md");
    const backups = path.join(client, path.basename(files.backupsDir ?? "backups"));
    if (isPathInside(await fs.realpath(path.dirname(dir)), backups)) {
      throw new LearningConflictError("Learning backups must be outside the repository.");
    }
    await inspectChild(client, path.basename(backups), true);
    await fs.mkdir(backups, { recursive: true });
    await inspectChild(client, path.basename(backups), true);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backup = await fs.mkdtemp(path.join(backups, `${stamp}-`));
    const pack = path.join(backup, ".coop");
    await fs.mkdir(pack);
    await check();
    await fs.copyFile(file, path.join(pack, name));
  }
  await check();
  await atomicWrite(file, text, original && (original.mode & 0o777), check);
}

/**
 * A person's decision on one pending learning. Approved: the change is applied to its file (a line
 * appended, or the `replaces` line changed or removed, keeping the file's line endings); if that line
 * is gone the decision is refused and the learning stays pending. Rejected: nothing is written but the
 * queue. Either way the queue records the decision.
 */
export async function decideLearning(
  files: LearningFiles,
  id: string,
  decision: "approved" | "rejected",
  now = new Date().toISOString(),
): Promise<{ learning: ProposedLearning; file?: string | undefined }> {
  const queue = await readQueue(files.proposedLearningsPath);
  const learning = queue.find((l) => l.id === id);
  if (!learning) throw new Error(`No proposed learning ${id}.`);
  if (!learningMatchesRepo(learning, files)) throw new LearningConflictError("The learning belongs to another repository.");
  if (learning.status !== "pending") throw new LearningConflictError(`${id} was already ${learning.status}.`);
  let file: string | undefined;
  if (decision === "approved") {
    file = learningFilePath(files, learning.targetFile);
    const existing = await readLearningFile(files, learning.targetFile);
    const current = existing ?? "";
    const eol = current.includes("\r\n") ? "\r\n" : "\n";
    const lines = current === "" ? [] : current.replace(/\r?\n$/, "").split(/\r?\n/);
    const action = learning.action ?? "add";
    // A queue created by an older reflector may still contain an unchecked heuristic entry.
    if (action !== "remove" && (!ruleText(learning.proposedAddition) ||
        ruleText(learning.proposedAddition).length > LEARNING_MAX_CHARS ||
        LEARNING_HIDDEN.test(learning.proposedAddition) || holdsPrivateData(learning.proposedAddition))) {
      throw new LearningConflictError("The pending learning is no longer safe to apply; reject it and reflect again.");
    }
    if (action === "add") {
      if (lines.length === 0) lines.push(learning.targetFile === "memory.md" ? "# Approved client memory" : "# Modeling rules", "");
      lines.push(learning.proposedAddition);
    } else {
      const at = lines.indexOf(learning.replaces ?? "");
      if (learning.replaces === undefined || at < 0) {
        throw new LearningConflictError(`${learning.targetFile} no longer has the line ${id} changes; reject it and reflect again.`);
      }
      if (action === "replace") lines[at] = learning.proposedAddition;
      else lines.splice(at, 1);
    }
    const updated = lines.join(eol) + eol;
    if (Buffer.byteLength(updated) > CLIENT_FILE_CHAR_LIMIT) throw new LearningConflictError("The change would exceed the learning file's size limit.");
    await writeLearningFile(files, learning.targetFile, updated, existing !== undefined);
  }
  learning.status = decision;
  learning.decidedAt = now;
  await atomicWrite(files.proposedLearningsPath, queue.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return { learning, ...(file ? { file } : {}) };
}
