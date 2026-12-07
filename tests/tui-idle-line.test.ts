import assert from "node:assert/strict";
import readline from "node:readline/promises";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";

import { runTuiClient } from "../apps/tui/src/index.ts";
import {
  CHARTER_ASK, TOKEN, call, cleanup, createSession, makeFixture, openStream, opsOf, startDaemon, waitFor,
} from "./daemon-helpers.ts";

const sid = "s_tui_idle";

async function fixture(t: TestContext) {
  const fx = await makeFixture("coop-tui-idle-");
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  let terminal: readline.Interface | undefined;
  let client: Promise<void> | undefined;
  let observer: Awaited<ReturnType<typeof openStream>> | undefined;
  t.after(async () => {
    terminal?.close();
    observer?.close();
    await client;
    await daemon?.hub.abortTurn(sid).catch(() => undefined);
    await cleanup(daemon, fx);
  });
  const d = daemon = await startDaemon(fx);
  await createSession(d, fx, sid);

  const log: string[] = [];
  t.mock.method(console, "log", (line: string) => log.push(line));
  const input = new PassThrough();
  const output = new PassThrough();
  let shown = "";
  output.on("data", (chunk: Buffer) => { shown += chunk.toString("utf8"); });
  // Exercise the client's default readline options over in-memory streams.
  const createInterface = readline.createInterface;
  t.mock.method(readline, "createInterface", (options: readline.ReadLineOptions) => {
    terminal = createInterface({ ...options, input, output });
    return terminal;
  });

  const rawLines: string[] = [];
  let closed = false;
  let openQuestionsAtClose: number | undefined;
  function start() {
    client = runTuiClient({ daemonUrl: d.url, bearerToken: TOKEN, sessionId: sid });
    client.catch(() => undefined);
    terminal!.on("line", (line) => rawLines.push(line));
    terminal!.once("close", () => {
      closed = true;
      openQuestionsAtClose = d.hub.getSnapshot(sid)?.questions?.length ?? 0;
    });
    return client;
  }

  async function ask(requestId: string, question = CHARTER_ASK.question) {
    fx.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("ask_user", { ...CHARTER_ASK, question }), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("Done.")),
    ]);
    assert.equal((await call(d, "POST", `/v1/sessions/${sid}/turns`, { requestId, text: "Pick a target." })).status, 200);
  }

  return {
    d, fx, input, log, rawLines, start, ask,
    stopDaemon: async () => {
      await d.stop();
      daemon = undefined;
    },
    observe: async () => (observer = await openStream(d, sid)),
    shown: () => shown,
    closed: () => closed,
    openQuestionsAtClose: () => openQuestionsAtClose,
    attached: () => waitFor("the terminal to attach", () => log.some((line) => line.includes("Cooptimize"))),
  };
}

for (const idleBlank of [false, true]) {
  test(`tui idle lines: ${idleBlank ? "idle Enter" : "buffered double Enter"} leaves the client attached for a later question`, async (t) => {
    const f = await fixture(t);
    f.start();
    await f.attached();
    const observer = await f.observe();

    if (idleBlank) {
      f.input.write("\n");
      assert.equal(f.closed(), false, "idle Enter closed the terminal");
    } else {
      await f.ask("first");
      await waitFor("the first prompt", () => f.shown() === "> ");
      f.input.write("1\n\n");
      assert.equal(f.closed(), false, "buffered double Enter closed the terminal before the answer was posted");
      const first = await waitFor("the first answer", () => opsOf(observer, "question_answered")[0]);
      assert.deepEqual(first.answer.optionIds, ["prod"]);
      await waitFor("the first turn to end", () => opsOf(observer, "turn_ended")[0]);
    }
    await f.ask("later", "Which target should we use next?");
    await waitFor("the later card and prompt", () =>
      f.log.some((line) => line.includes("Which target should we use next?")) && f.shown() === (idleBlank ? "> " : "> > "));
    f.input.write("2\n");
    const answer = await waitFor("the later answer", () => opsOf(observer, "question_answered")[idleBlank ? 0 : 1]);
    assert.deepEqual(answer.answer.optionIds, ["dev"]);
  });
}

test("tui idle lines: buffered /exit closes only after the answer was posted", async (t) => {
  const f = await fixture(t);
  const client = f.start();
  const observer = await f.observe();
  await f.attached();
  await f.ask("exit");
  await waitFor("the question prompt", () => f.shown() === "> ");
  f.input.write("1\n/exit\n");
  await waitFor("the terminal to close", f.closed);
  assert.equal(f.openQuestionsAtClose(), 0, "/exit closed while the answered question was still open");
  const answer = await waitFor("the posted answer", () => opsOf(observer, "question_answered")[0]);
  assert.deepEqual(answer.answer.optionIds, ["prod"]);
  await client;
});

test("tui idle lines: CRLF split across chunks produces one line", async (t) => {
  const f = await fixture(t);
  f.start();
  await f.attached();
  f.input.write("hello\r");
  await delay(150);
  f.input.write("\n");
  assert.deepEqual(f.rawLines, ["hello"], "split CRLF produced an extra line");
});

test("tui question POST: withdrawal aborts the request and suppresses a late refusal", async (t) => {
  const f = await fixture(t);
  let postStarted = false;
  let postSignal: AbortSignal | null | undefined;
  const refusal = Promise.withResolvers<Response>();
  t.after(() => refusal.resolve(new Response(null, { status: 409 })));
  const fetchDaemon = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (url: string | URL | Request, init?: RequestInit) => {
    if (!postStarted && String(url).endsWith("/answers")) {
      postStarted = true;
      postSignal = init?.signal;
      // Let the refusal arrive even if the request was aborted, to cover the response race.
      return refusal.promise;
    }
    return fetchDaemon(url, init);
  });
  f.start();
  await f.attached();
  const observer = await f.observe();
  await f.ask("withdrawn", "Which target should we use first?");
  await waitFor("the first prompt", () => f.shown() === "> ");
  f.input.write("1\n");
  await waitFor("the answer POST to start", () => postStarted);

  await f.d.hub.abortTurn(sid);
  await waitFor("the withdrawn turn to end", () => opsOf(observer, "turn_ended")[0]);
  await f.ask("next", "Which target should we use next?");
  await waitFor("the second card", () => f.shown() === "> > ");
  const firstLogAfterSecond = f.log.length;

  refusal.resolve(Response.json({ error: "Fake stale refusal" }, { status: 409 }));
  f.input.write("2\n");
  await waitFor("the second answer", () => opsOf(observer, "question_answered")[0]);
  assert.deepEqual(
    { postAborted: postSignal?.aborted ?? false, lateMessages: f.log.slice(firstLogAfterSecond) },
    { postAborted: true, lateMessages: [] },
    "withdrawing the first question must abort its POST and keep late errors off the second card",
  );
});

test("tui close: EOF during stream attachment suppresses a pending approval card", async (t) => {
  const f = await fixture(t);
  f.fx.faux.setResponses([
    fauxAssistantMessage(fauxToolCall("write", { path: ".env", content: "A=1" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxText("Waiting.")),
  ]);
  assert.equal((await call(f.d, "POST", `/v1/sessions/${sid}/turns`, { requestId: "approval", text: "Write a file." })).status, 200);
  await waitFor("an approval in the initial snapshot", () => f.d.hub.getSnapshot(sid)?.pendingApprovals[0]);

  let streamConnected = false;
  const resume = Promise.withResolvers<void>();
  const fetchDaemon = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    const response = await fetchDaemon(url, init);
    if (String(url).endsWith("/stream")) {
      streamConnected = true;
      await resume.promise;
    }
    return response;
  });
  const client = f.start();
  try {
    await waitFor("the delayed stream to connect", () => streamConnected);
    f.input.end();
    await waitFor("terminal close during attachment", f.closed);
  } finally {
    resume.resolve();
  }
  await client;
  assert.deepEqual(f.log.filter((line) => line.includes("--- POLICY KERNEL APPROVAL REQUIRED ---")), [],
    "an approval card printed after stdin reached EOF");
  assert.equal(f.shown(), "");
});

for (const daemonEnded of [true, false]) {
  test(`tui close: ${daemonEnded ? "daemon stream loss reports once" : "Ctrl+D reports no stream loss"}`, async (t) => {
    const f = await fixture(t);
    const client = f.start();
    await f.attached();
    await f.ask("disconnect");
    await waitFor("a question on screen", () => f.shown() === "> ");
    const notices = () => f.log.filter((line) => line === "The daemon question stream ended.");
    if (daemonEnded) {
      await f.stopDaemon();
      // Once the active question is aborted, a typed line is back on the command path.
      await waitFor("the terminal to report the lost question stream", () => notices().length > 0, 1_000);
      f.input.write("hello\n");
      await waitFor("the terminal to handle an idle line", () =>
        f.log.includes("This terminal client runs /model, /reasoning and /exit for now."));
    }
    f.input.end();
    await client;
    assert.equal(notices().length, daemonEnded ? 1 : 0);
  });
}
