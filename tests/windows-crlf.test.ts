/**
 * Fix round 1, finding 5: Windows. A multiline answer or question pasted on Windows carries `\r\n`;
 * it is taken as a line feed (and kept as one), while a bare `\r` is still refused. The charter eval's
 * "run as a script" guard matches a path that differs only in drive-letter or directory case on
 * win32, follows links, and fails loudly (exit 2) when it was run but cannot tell.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";

import { AskUserValidationError, validateAskUserCharterArgs } from "../packages/tools-coop/src/index.ts";
import { scriptEntry } from "../evals/run-charter.ts";
import {
  CHARTER_ASK,
  call,
  cleanup,
  createSession,
  makeFixture,
  openStream,
  opsOf,
  requestLines,
  startDaemon,
  waitFor,
  type Daemon,
} from "./daemon-helpers.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("windows: a CRLF free-text answer is taken as line feeds; a bare carriage return is still refused", async () => {
  const fx = await makeFixture("coop-q-crlf-");
  let d: Daemon | undefined;
  try {
    d = await startDaemon(fx);
    const sid = "s_q_crlf";
    await createSession(d, fx, sid);
    const stream = await openStream(d, sid);
    const seen: string[][] = [];
    fx.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("ask_user", CHARTER_ASK), { stopReason: "toolUse" }),
      (context) => {
        seen.push(requestLines(context));
        return fauxAssistantMessage(fauxText("Dev first, then prod."));
      },
    ]);
    assert.equal((await call(d, "POST", `/v1/sessions/${sid}/turns`, { requestId: "t1", text: "Ship it" })).status, 200);
    const q = await waitFor("question", () => opsOf(stream, "question")[0]?.question);
    const bare = await call(d, "POST", `/v1/sessions/${sid}/answers`, { questionId: q.questionId, requestId: "a0", text: "Dev first\rthen prod" });
    assert.equal(bare.status, 400, JSON.stringify(bare.json));
    const crlf = await call(d, "POST", `/v1/sessions/${sid}/answers`, { questionId: q.questionId, requestId: "a1", text: "Dev first\r\nthen prod\r\n" });
    assert.equal(crlf.status, 200, JSON.stringify(crlf.json));
    const answered = await waitFor("question_answered", () => opsOf(stream, "question_answered")[0]);
    assert.equal(answered.answer.text, "Dev first\nthen prod");
    await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);
    assert.ok(seen.flat().some((l) => l.includes("Dev first\\nthen prod") || l.includes("Dev first\nthen prod")), "the model got the line feed");
    assert.ok(!seen.flat().some((l) => l.includes("\r")), "no carriage return reaches the model");
  } finally {
    await cleanup(d, fx);
  }
});

test("windows: CRLF in a question's context and option detail is taken as a line feed; a bare carriage return is refused", () => {
  const base = { ...CHARTER_ASK, context: "Two targets.\r\nProd needs a separate go-ahead." };
  const q = validateAskUserCharterArgs({
    ...base,
    options: [{ ...CHARTER_ASK.options[0]!, detail: "Safe.\r\nOne more day." }, CHARTER_ASK.options[1]!],
  });
  assert.equal(q.context, "Two targets.\nProd needs a separate go-ahead.");
  assert.ok(q.options.some((o) => o.detail === "Safe.\nOne more day."), JSON.stringify(q.options));
  for (const args of [
    { ...CHARTER_ASK, context: "Two targets.\rProd." },
    { ...CHARTER_ASK, options: [{ ...CHARTER_ASK.options[0]!, detail: "Safe.\rMore." }, CHARTER_ASK.options[1]!] },
    // A single-line field takes no line break of either kind.
    { ...CHARTER_ASK, question: "Dev first\r\nor prod?" },
  ]) {
    assert.throws(() => validateAskUserCharterArgs(args), AskUserValidationError, JSON.stringify(args));
  }
});

test("windows: the charter eval runs as a script when its path differs only in drive or directory case (win32)", () => {
  const url = "file:///C:/Work/coop-next/evals/run-charter.ts";
  assert.equal(scriptEntry("c:\\work\\Coop-Next\\evals\\RUN-charter.ts", url, "win32"), "run");
  assert.equal(scriptEntry("C:\\Work\\coop-next\\evals\\run-charter.ts", url, "win32"), "run");
  // Case matters where the file system keeps it.
  assert.equal(scriptEntry("/work/Coop-Next/evals/run-charter.ts", "file:///work/coop-next/evals/run-charter.ts", "linux"), "unrecognised");
  // Imported by another script (a test): not run, and not an error.
  assert.equal(scriptEntry("C:\\Work\\coop-next\\tests\\charter-eval.test.ts", url, "win32"), "imported");
  assert.equal(scriptEntry(undefined, url, "win32"), "imported");
});

test("windows: run through a link (its path differs from the module's), the charter eval still runs instead of exiting 0 with nothing run", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "coop-eval-link-"));
  try {
    const link = path.join(dir, "run-charter.ts");
    try {
      await fs.symlink(path.join(ROOT, "evals", "run-charter.ts"), link);
    } catch (error) {
      // Windows without the symlink privilege: the win32 case is covered by the test above.
      t.skip(`no symlink here (${(error as NodeJS.ErrnoException).code})`);
      return;
    }
    const run = spawnSync(process.execPath, ["--experimental-strip-types", link], { cwd: ROOT, encoding: "utf8", timeout: 60_000 });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /PASS/, "the scenarios ran");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
