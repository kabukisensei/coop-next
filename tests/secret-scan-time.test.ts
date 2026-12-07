/**
 * Slice 1c fix round 2: the secret scan runs in the daemon's event loop, so no rule may be slow on any
 * input a request can carry. Every content rule and every name rule meets pathological inputs sized at
 * the document cap (200 KB): long token runs with no terminator, near-miss prefixes repeated, a key
 * prefix before 200 KB of its value class, one character repeated, `a=` pairs, one long line and many
 * short lines. Each (input, rule) must finish within RULE_BUDGET_MS; the measured worst case on the
 * development machine is a few milliseconds (see REPORT.md), so the budget leaves room for slow CI
 * runners while a super-linear rule (seconds to minutes at this size) still fails at once.
 *
 * The daemon also never scans more than one request's documents (5 x 200 KB), and only after every
 * entry has passed the cheap checks, and its scan yields to the event loop between rules.
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  DaemonHttpError,
  MAX_TEXT_DOCUMENT_BYTES,
  MAX_TEXT_DOCUMENTS,
  prepareAttachments,
  prepareAttachmentsAsync,
  SECRET_CONTENT_RULES,
  SECRET_NAME_RULES,
} from "../packages/daemon/src/index.ts";

/** Per (input, rule). Measured worst case here is a few ms; 250 ms is the margin for slow CI runners. */
const RULE_BUDGET_MS = 250;
/** A whole request of five 200 KB pathological documents through prepareAttachments. */
const REQUEST_BUDGET_MS = 2_000;

const CAP = MAX_TEXT_DOCUMENT_BYTES;
const fill = (unit: string) => unit.repeat(Math.ceil(CAP / unit.length)).slice(0, CAP);
const after = (prefix: string, unit: string) => prefix + fill(unit).slice(prefix.length);
const join = (...parts: string[]) => parts.join("");

const PATHOLOGICAL: Array<[string, string]> = [
  // One character, 200 KB of it.
  ...["a", "A", "0", " ", "\t", "=", "\n", "~", "-", ".", "/", ":", '"', "'", "<", "{", ";", "_", "+"].map(
    (c): [string, string] => [`one character ${JSON.stringify(c)}`, fill(c)],
  ),
  // Long runs of token characters with no terminator.
  ["token run: base64", fill("aB3+/")],
  ["token run: base64url", fill("aB3_-")],
  ["token run: a.a.a", fill("a.")],
  ["token run: a-a-a", fill("a-")],
  ["token run: a+a+a", fill("a+")],
  ["token run: lowercase after Bearer", after("Bearer ", "a")],
  ["token run: uppercase after Bearer", after("Bearer ", "A")],
  ["token run: mixed case after bearer", after("bearer ", "aB")],
  ["token run: eyJ-eyJ-", fill("eyJ-")],
  ["token run: eyJa.eyJa.", fill("eyJa.")],
  ["token run: JWT header, then a payload with no end", join("eyJ", "a".repeat(40), ".eyJ", fill("b").slice(47))],
  ["key prefix: AccountKey= and 200 KB of base64 without padding", after("AccountKey=", "Zm9v")],
  ["key prefix: AccountKey: and spaces", after("AccountKey:", " ")],
  ["key prefix: client_secret: and spaces", after(join("client_", "secret:"), " ")],
  ["key prefix: aws secret key and a run", after(join("aws_", "secret_access_key="), "aB3/")],
  ["key prefix: SharedAccessSignature= and spaces", after("SharedAccessSignature=", " ")],
  ["key prefix: ?sig= and a run", after("?sig=", "%")],
  ["key prefix: url with user:pass:pass:... and no @", after("a://", "b:")],
  ["key prefix: url with a long user and no :", after("a://", "b")],
  ["key prefix: PEM header and words", after("-----BEGIN ", "A ")],
  ["key prefix: PEM header and a run", after("-----BEGIN ", "A")],
  ["key prefix: ghp_ and a run", after("ghp_", "a")],
  ["key prefix: github_pat_ and a run", after("github_pat_", "a_")],
  ["key prefix: abc8Q~ and a run", after("abc8Q~", "a")],
  ["key prefix: Server line, Password=< and no >", after("Server=x;Password=<", "a")],
  // Near-miss prefixes, repeated.
  ...[
    "Bearer ",
    "Bearer\t",
    "bearer a ",
    "Bearer a-",
    "eyJ",
    "eyJ.",
    "AKIA",
    "ghp_",
    "github_pat_",
    "xoxb-",
    "sk-",
    "sk_live_",
    "npm_",
    "AIza",
    "-----BEGIN ",
    "-----BEGIN A ",
    "AccountKey=",
    "AccountKey=\"",
    join("client_", "secret="),
    join("aws_", "secret_access_key="),
    "?sig=",
    "&sig=a",
    "SharedAccessSignature=",
    "://",
    "a://",
    "a://b:",
    "a://b:c",
    "password=",
    "Password=<",
    "Password=\"",
    "Pwd={",
    "Server=x;Password=",
    "Server=x Password=",
    "host=x password=$",
    '"type": ',
    '"type": "service_',
    "abc8Q~",
    "1Q~",
    ".pem",
    ".pem.",
    ".pem.a",
    ".env",
    "env.",
    "id_rsa",
    "kube-",
    "credentials",
    "auth.json.",
    ".npmrc.",
  ].map((unit): [string, string] => [`near miss repeated: ${JSON.stringify(unit)}`, fill(unit)]),
  // Pairs and lines.
  ["pairs: a=", fill("a=")],
  ["pairs: a=b;", fill("a=b;")],
  ["pairs: a = b, ", fill("a = b, ")],
  ["one line: Server=x then Password= repeated", after("Server=x ", "Password=")],
  ["one line: Server=x then Password=< repeated", after("Server=x;", "Password=<")],
  ["one line: Server=x then Pwd=( repeated", after("Server=x ", "pwd=f(")],
  // Every candidate value is an excluded `<placeholder>` that only the line's last character closes.
  ["one line: ;Password=< repeated, closed by one > at the end", after("Server=x", ";Password=<").slice(0, CAP - 1) + ">"],
  ["many short lines", fill("a\n")],
  ["many short CRLF lines", fill("x=1\r\n")],
  ["many connection-string lines with empty passwords", fill("Server=x;Password=\n")],
  ["many lines of Server= with no password", fill("Server=x;Database=y\n")],
  ["many Bearer lines", fill("Bearer a\n")],
];

function timed(run: () => unknown): number {
  const started = performance.now();
  run();
  return performance.now() - started;
}

test("secret scan time: every content rule meets every pathological 200 KB input within the budget", () => {
  for (const [, text] of PATHOLOGICAL) assert.equal(text.length, CAP);
  const slow: string[] = [];
  let worst = 0;
  for (const [label, text] of PATHOLOGICAL) {
    for (const rule of SECRET_CONTENT_RULES) {
      const ms = timed(() => rule.pattern.test(text));
      worst = Math.max(worst, ms);
      if (ms > RULE_BUDGET_MS) slow.push(`${rule.id} on ${label}: ${Math.round(ms)} ms`);
    }
  }
  assert.deepEqual(slow, [], `worst ${worst.toFixed(1)} ms`);
});

test("secret scan time: every name rule meets every pathological 200 KB input within the budget", () => {
  const slow: string[] = [];
  for (const [label, text] of PATHOLOGICAL) {
    for (const rule of SECRET_NAME_RULES) {
      const ms = timed(() => rule.pattern.test(text));
      if (ms > RULE_BUDGET_MS) slow.push(`${rule.id} on ${label}: ${Math.round(ms)} ms`);
    }
  }
  assert.deepEqual(slow, []);
});

const doc = (text: string, name = "notes.txt") => ({ name, mediaType: "text/plain", data: Buffer.from(text).toString("base64") });

test("secret scan time: a request of five 200 KB pathological documents is scanned within the budget", () => {
  // Documents that pass, so every rule scans all of each.
  const heaviest = [after("Bearer ", "a"), fill("a."), fill("eyJ-"), fill("Server=x;Password=\n"), fill("a=")];
  assert.equal(heaviest.length, MAX_TEXT_DOCUMENTS);
  const ms = timed(() => assert.equal(prepareAttachments(heaviest.map((text) => doc(text))).chips.length, MAX_TEXT_DOCUMENTS));
  assert.ok(ms < REQUEST_BUDGET_MS, `${Math.round(ms)} ms`);
});

test("secret scan: no document is scanned before every entry passed its count and size checks", () => {
  const secret = join("AK", "IA", "ABCD2345ABCD2345");
  const refused = (raw: unknown) => {
    try {
      prepareAttachments(raw);
    } catch (error) {
      assert.ok(error instanceof DaemonHttpError, String(error));
      return [error.status, error.code];
    }
    return [200, undefined];
  };
  // A sixth document: the request can never pass, so the secret in the first is never scanned for.
  const six = [doc(secret), ...Array.from({ length: 5 }, () => doc("hello"))];
  assert.deepEqual(refused(six), [413, "attachment_too_many"]);
  // A later document over the size cap: the same.
  assert.deepEqual(refused([doc(secret), doc("x".repeat(CAP + 1))]), [413, "attachment_too_large"]);
  // A later entry with an invalid name: the same.
  assert.deepEqual(refused([doc(secret), doc("hello", "a/b.txt")]), [400, "attachment_name_invalid"]);
  // On its own, the secret is still found.
  assert.deepEqual(refused([doc(secret)]), [422, "attachment_secret_content"]);
});

test("secret scan: the daemon's scan yields to the event loop between rules and agrees with the synchronous one", async () => {
  const documents = Array.from({ length: MAX_TEXT_DOCUMENTS }, (_, i) => doc(fill(`line ${i} of an ordinary document\n`), `notes-${i}.txt`));
  let ticks = 0;
  let pending = true;
  const tick = () => {
    if (!pending) return;
    ticks++;
    setImmediate(tick);
  };
  setImmediate(tick);
  let prepared;
  try {
    prepared = await prepareAttachmentsAsync(documents);
  } finally {
    pending = false; // a failure must not leave the ticker running
  }
  // At least one turn of the event loop per rule per document: other requests run while it scans.
  assert.ok(ticks >= MAX_TEXT_DOCUMENTS * SECRET_CONTENT_RULES.length, `${ticks} event-loop turns during the scan`);
  assert.deepEqual(prepared.chips, prepareAttachments(documents).chips);

  // A refusal is the same refusal, as a rejection.
  const secret = join("AK", "IA", "ABCD2345ABCD2345");
  await assert.rejects(prepareAttachmentsAsync([doc("hello"), doc(secret)]), (error: unknown) => {
    assert.ok(error instanceof DaemonHttpError);
    assert.deepEqual([error.status, error.code], [422, "attachment_secret_content"]);
    assert.match(error.message, /^Attachment 2 was refused/);
    return true;
  });
  // No attachments: nothing to scan.
  assert.deepEqual(await prepareAttachmentsAsync(undefined), { chips: [], parts: [] });
});

// Fix round 1 (finding 2): answers and questions are scanned too. Their text is capped (an answer's free
// text at 2000 characters; a question's text, context, labels and details at 300, 1000, 80 and 300), and
// every pathological input above, cut to those caps, is scanned within the same per-rule budget.
test("secret scan time: questions and free-text answers at their caps are scanned within the budget", async () => {
  const { ANSWER_LIMITS, questionSecret, secretContentRule } = await import("../packages/daemon/src/index.ts");
  const { ASK_LIMITS } = await import("../packages/tools-coop/src/index.ts");
  const rules = SECRET_CONTENT_RULES.length;
  const slow: string[] = [];
  for (const [label, text] of PATHOLOGICAL) {
    const answerMs = timed(() => secretContentRule(text.slice(0, ANSWER_LIMITS.text)));
    if (answerMs > RULE_BUDGET_MS * rules) slow.push(`answer: ${label}: ${Math.round(answerMs)} ms`);
    const question = {
      question: text.slice(0, ASK_LIMITS.question),
      context: text.slice(0, ASK_LIMITS.context),
      options: Array.from({ length: ASK_LIMITS.options }, (_, i) => ({ id: `o${i}`, label: text.slice(0, ASK_LIMITS.label), detail: text.slice(0, ASK_LIMITS.detail) })),
    };
    const questionMs = timed(() => questionSecret(question));
    if (questionMs > RULE_BUDGET_MS * rules) slow.push(`question: ${label}: ${Math.round(questionMs)} ms`);
  }
  assert.deepEqual(slow, []);
});
