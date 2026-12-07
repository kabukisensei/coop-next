import crypto from "node:crypto";
import type { AnswerQuestionRequest, SessionQuestion, StreamFrame } from "@coop/daemon";

/**
 * Terminal and headless rendering of a charter question (slice 1d): numbered options, the recommended
 * one marked, answered by number or text over `POST /v1/sessions/:id/answers`. A question is not an
 * approval, and is never drawn or worded as one. Its text is model output: every character a person
 * could not see is written out as `<U+XXXX>`, whatever the daemon already refused.
 */

/**
 * Characters written out, aligned with the window's request check (`apps/desktop/src/renderer/request.ts`):
 * controls (line feed kept only where multiline), format characters, separators, surrogates, private
 * use, every space but the ASCII space, default-ignorables (variation selectors including
 * U+E0100-U+E01EF, the combining grapheme joiner, Hangul fillers) and the Braille blank.
 */
const HIDDEN =
  /(?! )[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Co}\p{Zs}\p{Default_Ignorable_Code_Point}\p{Variation_Selector}\u{2800}\u{115F}\u{1160}\u{3164}\u{FFA0}]/gu;

/** `text` with hidden characters written out (`<U+202E>`); line feeds stay only where `multiline`. */
export function escapeShown(text: string, multiline = false): string {
  return text.replace(HIDDEN, (ch) =>
    multiline && ch === "\n" ? ch : `<U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}>`,
  );
}

/** The question as terminal lines: a header that is not approval wording, the text, numbered options. */
export function formatQuestion(q: SessionQuestion): string {
  const lines = [`--- QUESTION (${escapeShown(q.kind)}) - not an approval; your answer is given to the agent as information ---`, escapeShown(q.text)];
  // Every context line is indented, so model text can never start a line of its own (a fake header).
  if (q.context) lines.push(`Context: ${escapeShown(q.context, true).replace(/\n/g, "\n         ")}`);
  q.options.forEach((o, i) => {
    lines.push(`  ${i + 1}. ${escapeShown(o.label)}${o.recommended ? "  (recommended, Enter)" : ""}`);
    if (o.detail) lines.push(`       ${escapeShown(o.detail, true).replace(/\n/g, "\n       ")}`);
  });
  const how = [
    q.multi ? `numbers separated by commas (1-${q.options.length})` : `a number (1-${q.options.length})`,
    "Enter for the recommended option",
    ...(q.allowFreeText ? ["or type your own answer"] : []),
  ];
  lines.push(`Answer with ${how.join(", ")}.`);
  return lines.join("\n");
}

export type ParsedAnswer =
  | { ok: true; answer: Pick<AnswerQuestionRequest, "optionIds" | "text"> }
  | { ok: false; error: string };

/**
 * A typed answer: empty is the recommended option (the person chose it); numbers pick options (several,
 * comma- or space-separated, only for a `multi` question); anything else is free text where allowed.
 */
export function parseQuestionAnswer(q: SessionQuestion, raw: string): ParsedAnswer {
  const typed = raw.trim();
  if (typed === "") return { ok: true, answer: { optionIds: [q.options[0]!.id] } };
  if (/^\d+(?:\s*[, ]\s*\d+)*$/.test(typed)) {
    const numbers = [...new Set(typed.split(/[\s,]+/).map((n) => Number.parseInt(n, 10)))];
    if (numbers.some((n) => n < 1 || n > q.options.length)) {
      return { ok: false, error: `Choose a number from 1 to ${q.options.length}.` };
    }
    if (!q.multi && numbers.length !== 1) return { ok: false, error: "This question takes one option." };
    return { ok: true, answer: { optionIds: numbers.map((n) => q.options[n - 1]!.id) } };
  }
  if (!q.allowFreeText) return { ok: false, error: `Answer with a number from 1 to ${q.options.length}.` };
  return { ok: true, answer: { text: typed } };
}

/** Reads one typed line; `signal` aborts the prompt (the question was withdrawn, or the client closed). */
export type AskLine = (prompt: string, signal?: AbortSignal) => Promise<string>;

/** Asks until the typed answer is valid; returns the request body (a fresh `requestId`). */
export async function promptCharterQuestion(
  q: SessionQuestion,
  ask: AskLine,
  print: (line: string) => void = console.log,
  signal?: AbortSignal,
): Promise<AnswerQuestionRequest> {
  print(formatQuestion(q));
  for (;;) {
    const parsed = parseQuestionAnswer(q, await ask("> ", signal));
    if (parsed.ok) return { questionId: q.questionId, requestId: `ans_${crypto.randomUUID()}`, ...parsed.answer };
    print(parsed.error);
  }
}

/**
 * Answer refusals after which the daemon keeps the question open (fix round 2): invalid (400), too
 * large (413), holding a secret (422). The client says why and asks again.
 */
const ASKED_AGAIN = new Set([400, 413, 422]);

export interface QuestionClientOptions {
  daemonUrl: string;
  bearerToken: string;
  sessionId: string;
  /**
   * Reads one typed line (a terminal prompt, or a script in a headless run). The signal aborts it when
   * the question is withdrawn or answered elsewhere, or the client closes.
   */
  ask: AskLine;
  /**
   * The terminal's exclusive turn (fix round 2): each question's card, its retries and its post run as
   * one turn, so no other prompt prints or reads in between. Default: none (a headless reader).
   */
  turn?: PromptTurn;
  print?: (line: string) => void;
}

/**
 * Attaches to a session's stream (so the session counts as attached: the agent may ask) and answers
 * every charter question it shows, one at a time, until `close()`. Withdrawn questions are dropped.
 */
export async function attachQuestionClient(opts: QuestionClientOptions): Promise<{ close(): void; done: Promise<void> }> {
  const base = `${opts.daemonUrl}/v1/sessions/${encodeURIComponent(opts.sessionId)}`;
  const headers = { Authorization: `Bearer ${opts.bearerToken}`, "Content-Type": "application/json" };
  const controller = new AbortController();
  const res = await fetch(`${base}/stream`, { headers, signal: controller.signal });
  if (!res.ok || !res.body) throw new Error(`Failed to attach to the daemon stream (${res.status})`);
  const print = opts.print ?? console.log;
  const turn: PromptTurn = opts.turn ?? ((fn) => fn(opts.ask));
  const queue: SessionQuestion[] = [];
  const closed = new Set<string>();
  /** The question being prompted, and the controller that aborts its prompt. */
  let current: { questionId: string; controller: AbortController } | undefined;
  let wake: (() => void) | undefined;
  const push = (q: SessionQuestion) => {
    if (closed.has(q.questionId) || queue.some((x) => x.questionId === q.questionId)) return;
    queue.push(q);
    wake?.();
  };
  /** The seq of the last snapshot or delta taken: a delta at or below it is stale or replayed (fix round 1). */
  let seq = -1;
  const onFrame = (frame: StreamFrame) => {
    if (frame.type === "snapshot") {
      seq = frame.snapshot.seq;
      for (const q of frame.snapshot.questions ?? []) push(q);
    }
    if (frame.type !== "delta" || frame.seq <= seq) return;
    seq = frame.seq;
    if (frame.op.kind === "question") push(frame.op.question);
    if (frame.op.kind === "question_answered" || frame.op.kind === "question_withdrawn") {
      closed.add(frame.op.questionId);
      if (current?.questionId === frame.op.questionId) current.controller.abort();
      if (frame.op.kind === "question_withdrawn") print(`Question withdrawn: ${escapeShown(frame.op.message)}`);
    }
  };
  let stopped = false;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  void (async () => {
    let buffer = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let cut: number;
        while ((cut = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, cut);
          buffer = buffer.slice(cut + 2);
          for (const line of block.split("\n")) if (line.startsWith("data: ")) onFrame(JSON.parse(line.slice(6)) as StreamFrame);
        }
      }
    } catch {
      // closed
    }
    // The stream ended (closed, or cut without a withdrawn frame): a prompt still waiting is aborted.
    stopped = true;
    current?.controller.abort();
    wake?.();
    if (!controller.signal.aborted) print("The daemon question stream ended.");
  })();
  const done = (async () => {
    while (!stopped) {
      const q = queue.shift();
      if (!q) {
        await new Promise<void>((r) => (wake = r));
        wake = undefined;
        continue;
      }
      if (closed.has(q.questionId)) continue;
      const prompt = new AbortController();
      current = { questionId: q.questionId, controller: prompt };
      try {
        // The card, every retry and the post in one turn: no other prompt prints or reads in between.
        await turn(async (ask) => {
          for (;;) {
            const body = await promptCharterQuestion(q, ask, print, prompt.signal);
            if (closed.has(q.questionId) || stopped) return;
            const answer = await fetch(`${base}/answers`, { method: "POST", headers, body: JSON.stringify(body), signal: prompt.signal });
            if (answer.ok || closed.has(q.questionId) || stopped) return;
            const refusal = (await answer.json().catch(() => ({}))) as { error?: string };
            if (closed.has(q.questionId) || stopped) return;
            print(`The answer was not taken (${answer.status}): ${escapeShown(refusal.error ?? "")}`);
            // Refused but still open (fix round 2): ask again rather than drop a question that blocks the turn.
            if (!ASKED_AGAIN.has(answer.status)) return;
          }
        }, prompt.signal);
      } catch (error) {
        // A withdrawn question or a closed client aborts its prompt: move on. Anything else is said once.
        if (!prompt.signal.aborted && !stopped) print(`The question could not be answered here: ${escapeShown((error as Error).message ?? String(error))}`);
      } finally {
        current = undefined;
      }
      closed.add(q.questionId);
    }
  })();
  return {
    close() {
      stopped = true;
      current?.controller.abort();
      controller.abort();
      wake?.();
    },
    done,
  };
}

/** A terminal line reader: `readline/promises`' Interface, or a fake in tests. */
export interface LineReader {
  question(prompt: string, options?: { signal?: AbortSignal }): Promise<string>;
}

function abortError(): Error {
  const error = new Error("The prompt was aborted.");
  error.name = "AbortError";
  return error;
}

/** One exclusive turn on the terminal: `fn` prints its card and reads its lines with `ask` (fix round 2). */
export type PromptTurn = <T>(fn: (ask: AskLine) => Promise<T>, signal?: AbortSignal) => Promise<T>;

/** The terminal's prompts, one turn at a time (`createPromptQueue`). */
export interface PromptQueue {
  /** One line in a turn of its own. */
  ask: AskLine;
  question(prompt: string): Promise<string>;
  /** A whole prompt (card, option lines, every retry, the post) in one exclusive turn. */
  exclusive: PromptTurn;
  /** Aborts every turn, running or waiting (Ctrl+D). */
  close(): void;
}

/** A promise that rejects with an AbortError when `signal` aborts (handled, so never unhandled). */
function abortedBy(signal: AbortSignal): Promise<never> {
  const aborted = new Promise<never>((_, reject) => {
    if (signal.aborted) reject(abortError());
    else signal.addEventListener("abort", () => reject(abortError()), { once: true });
  });
  aborted.catch(() => undefined);
  return aborted;
}

/**
 * One prompt at a time on one terminal. Fix round 1 queued single reads; fix round 2 queues whole
 * prompts: `exclusive(fn, signal)` runs all of `fn` (the card it prints, its option lines, every retry
 * of an invalid answer, and the post) as one turn, so at most one card is on screen and waiting, and a
 * line typed for one card is never read by another. The next turn starts only when `fn` settles or
 * the turn is aborted: by its signal (a withdrawn question) or by `close()` (Ctrl+D). A turn aborted
 * while it waits never prints. `readline/promises` leaves a shown `question()` pending when the
 * interface closes (Node 22), so every read also races the turn's abort: no waiter hangs.
 */
export function createPromptQueue(reader: LineReader): PromptQueue {
  const stop = new AbortController();
  let tail: Promise<unknown> = Promise.resolve();
  const exclusive: PromptTurn = (fn, own) => {
    const turn = own ? AbortSignal.any([own, stop.signal]) : stop.signal;
    const aborted = abortedBy(turn);
    const run = tail.then(() => {
      if (turn.aborted) throw abortError();
      const read: AskLine = (prompt, signal) => {
        const lineSignal = signal ? AbortSignal.any([signal, turn]) : turn;
        if (lineSignal.aborted) return Promise.reject(abortError());
        return Promise.race([reader.question(prompt, { signal: lineSignal }), abortedBy(lineSignal)]);
      };
      return Promise.race([fn(read), aborted]);
    });
    tail = run.catch(() => undefined);
    return Promise.race([run, aborted]);
  };
  const ask: AskLine = (prompt, own) => exclusive((read) => read(prompt), own);
  return { ask, question: (prompt) => ask(prompt), exclusive, close: () => stop.abort() };
}
