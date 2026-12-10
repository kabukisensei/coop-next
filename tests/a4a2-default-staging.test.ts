import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { CoopDaemonServer, SessionHub } from "../packages/daemon/src/index.ts";
import { call, cleanup, createSession, makeFixture, openStream, opsOf, TOKEN, waitFor } from "./daemon-helpers.ts";

test("the daemon stages edits by default when no staging option is supplied", async (t) => {
  const fx = await makeFixture("coop-default-staging-", 100_000);
  const hub = new SessionHub({
    clientBaseDir: fx.clientBaseDir,
    machineDir: path.join(fx.tmp, "machine"),
    modelFactory: () => ({ models: fx.models, model: fx.model }),
  });
  const server = new CoopDaemonServer({ hub, bearerToken: TOKEN });
  const { url } = await server.start();
  const d = { hub, server, url, stop: async () => { await server.stop(); await hub.close(); } };
  t.after(() => cleanup(d, fx));
  const { sessionId } = await createSession(d, fx, "default-staging");
  const stream = await openStream(d, sessionId);
  t.after(() => stream.close());
  const file = path.join(fx.repoRoot, "docs", "default.txt");
  await fs.writeFile(file, "before\n");
  fx.faux.setResponses([
    fauxAssistantMessage(fauxToolCall("edit", {
      path: "docs/default.txt", edits: [{ oldText: "before", newText: "after" }],
    }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxText("Proposed.")),
  ]);
  assert.equal((await call(d, "POST", `/v1/sessions/${sessionId}/turns`, { requestId: "default", text: "Prepare an edit." })).status, 200);
  const seen = await waitFor("approval or turn end", () =>
    opsOf(stream, "approval_requested")[0]?.approval ?? (opsOf(stream, "turn_ended").length ? "ended" : undefined));
  assert.ok(seen !== "ended" && seen.changeSet?.complete, "The default must hold a complete change-set card");
  assert.equal(hub.getSnapshot(sessionId)?.busy, true);
  assert.equal(await fs.readFile(file, "utf8"), "before\n");
});
