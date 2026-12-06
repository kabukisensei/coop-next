/**
 * Slice 1c fix round 1, Neon's minor attachment findings: names that are Windows device names, or hold
 * `:` or a Unicode line/paragraph separator, are refused; a list longer than the per-message limits is
 * refused before any entry is decoded; and an oversized turn body is dropped after a bounded drain,
 * however large the attachment allowance makes the cap.
 */
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { ATTACHMENT_BODY_ALLOWANCE, DaemonHttpError, MAX_IMAGES, MAX_TEXT_DOCUMENTS, prepareAttachments } from "../packages/daemon/src/index.ts";
import { cleanup, createSession, makeFixture, startDaemon, TOKEN } from "./daemon-helpers.ts";

const b64 = (s: string) => Buffer.from(s).toString("base64");

function refusal(raw: unknown): { status: number; code: string | undefined } {
  try {
    prepareAttachments(raw);
  } catch (error) {
    assert.ok(error instanceof DaemonHttpError, String(error));
    return { status: error.status, code: error.code };
  }
  return { status: 200, code: undefined };
}

test("attachment names: Windows device names (any extension), ':' and Unicode line or paragraph separators are refused", () => {
  for (const name of ["CON", "con.txt", "NUL.png", "aux.md", "prn.csv", "COM1.log", "lpt9.txt", "com¹.txt", "notes:stream.txt", "C:notes.txt", "a b.txt", "a b.md"]) {
    const mediaType = name.endsWith(".png") ? "image/png" : "text/plain";
    assert.deepEqual(Object.values(refusal([{ name, mediaType, data: b64("hello\n") }])), [400, "attachment_name_invalid"], JSON.stringify(name));
  }
  // Ordinary names that merely start like a device name pass.
  for (const name of ["console.md", "contact.txt", "com10.txt", "nullable-columns.sql", "auxiliary.csv", "printers.txt"]) {
    assert.equal(refusal([{ name, mediaType: "text/plain", data: b64("hello\n") }]).status, 200, name);
  }
});

test("attachments: a list longer than the per-message limits is refused before any entry is decoded or scanned", () => {
  // The first entry would be refused for its content; the list's length is refused first.
  const secret = ["-----BEGIN ", "RSA PRIVATE KEY-----\nAAAA\n-----END ", "RSA PRIVATE KEY-----"].join("");
  const list = [{ name: "notes.txt", mediaType: "text/plain", data: b64(secret) }];
  for (let i = 1; i <= MAX_IMAGES + MAX_TEXT_DOCUMENTS; i++) list.push({ name: `n${i}.txt`, mediaType: "text/plain", data: b64("x") });
  assert.deepEqual(Object.values(refusal(list)), [413, "attachment_too_many"]);
  assert.deepEqual(Object.values(refusal(list.slice(0, 1))), [422, "attachment_secret_content"], "the same entry alone is scanned");
});

test("turn body: a body far over the cap is dropped after a bounded drain, not drained up to sixteen times the attachment allowance", async () => {
  const fx = await makeFixture("coop-fix1-drain-");
  const d = await startDaemon(fx, { maxBodyBytes: 2048 });
  try {
    const sessionId = "s_fix1_drain";
    await createSession(d, fx, sessionId);
    const cap = 2048 + ATTACHMENT_BODY_ALLOWANCE;
    // 2 MB over the turn cap: within the old drain window (16 x the cap), far past a bounded one.
    const body = Buffer.alloc(cap + 2 * 1024 * 1024, 0x20);
    const url = new URL(`${d.url}/v1/sessions/${sessionId}/turns`);
    const outcome = await new Promise<string>((resolve) => {
      const req = http.request(
        { host: url.hostname, port: url.port, path: url.pathname, method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" } },
        (res) => {
          res.resume();
          res.on("end", () => resolve(`status ${res.statusCode}`));
          res.on("error", () => resolve("dropped"));
        },
      );
      req.on("error", () => resolve("dropped"));
      req.end(body);
    });
    assert.equal(outcome, "dropped", "the connection is dropped once the drain bound is passed");
    // The daemon still answers afterwards.
    const res = await fetch(`${d.url}/v1/sessions/${sessionId}/snapshot`, { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(res.status, 200);
  } finally {
    await cleanup(d, fx);
  }
});
