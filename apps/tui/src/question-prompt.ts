import crypto from "node:crypto";
import type { AnswerQuestionRequest, SessionQuestion, StreamFrame } from "@coop/daemon";

/**
 * Terminal and headless rendering of a charter question (slice 1d): numbered options, the recommended
 * one marked, answered by number or text over `POST /v1/sessions/:id/answers`. A question is not an
 * approval, and is never drawn or worded as one. Its text is model output: every character a person
 * could not see is written out as `<U+XXXX>`, whatever the daemon already refused.
 */

const HIDDEN =
  /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Co}   -   　͏ᅟᅠㅤﾠ⠀︀-️]/gu;

/** `text` with hidden characters written out (`<U+202E>`); line feeds stay only where `multiline`. */
export function escapeShown(text: string, multiline = false): string {
  return text.replace(HIDDEN, (ch) =>
    multiline && ch === "\n" ? ch : `<U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}>`,
  );
}

/** The question as terminal lines: a header that is not approval wording, the text, numbered options. */
export function formatQuestion(q: SessionQuestion): string {
  const lines = [`--- QUESTION (${q.kind}) - not an approval; your answer is given to the agent as information ---`, escapeShown(q.text)];
  if (q.context) lines.push(`Context: ${escapeShown(q.context, true)}`);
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

/** Asks until the typed answer is valid; returns the request body (a fresh `requestId`). */
export async function promptCharterQuestion(
  q: SessionQuestion,
  ask: (prompt: string) => Promise<string>,
  print: (line: string) => void = console.log,
): Promise<AnswerQuestionRequest> {
  print(formatQuestion(q));
  for (;;) {
    const parsed = parseQuestionAnswer(q, await ask("> "));
    if (parsed.ok) return { questionId: q.questionId, requestId: `ans_${crypto.randomUUID()}`, ...parsed.answer };
    print(parsed.error);
  }
}

export interface QuestionClientOptions {
  daemonUrl: string;
  bearerToken: string;
  sessionId: string;
  /** Reads one typed line (a terminal prompt, or a script in a headless run). */
  ask: (prompt: string) => Promise<string>;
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
  const queue: SessionQuestion[] = [];
  const closed = new Set<string>();
  let wake: (() => void) | undefined;
  const push = (q: SessionQuestion) => {
    if (closed.has(q.questionId) || queue.some((x) => x.questionId === q.questionId)) return;
    queue.push(q);
    wake?.();
  };
  const onFrame = (frame: StreamFrame) => {
    if (frame.type === "snapshot") for (const q of frame.snapshot.questions ?? []) push(q);
    if (frame.type !== "delta") return;
    if (frame.op.kind === "question") push(frame.op.question);
    if (frame.op.kind === "question_answered" || frame.op.kind === "question_withdrawn") {
      closed.add(frame.op.questionId);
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
    stopped = true;
    wake?.();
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
      const body = await promptCharterQuestion(q, opts.ask, print);
      if (closed.has(q.questionId) || stopped) continue;
      const answer = await fetch(`${base}/answers`, { method: "POST", headers, body: JSON.stringify(body) });
      if (!answer.ok) print(`The answer was not taken (${answer.status}): ${escapeShown(((await answer.json().catch(() => ({}))) as { error?: string }).error ?? "")}`);
      closed.add(q.questionId);
    }
  })();
  return {
    close() {
      stopped = true;
      controller.abort();
      wake?.();
    },
    done,
  };
}
