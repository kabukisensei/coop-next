import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  ConfigSecurityError,
  loadProjectConfig,
  ProjectConfigError,
  resolveScope,
} from "../packages/config/src/index.ts";
import { DaemonHttpError, SessionHub } from "../packages/daemon/src/index.ts";

/** A temp dir holding repos with packs, and a client base dir; removed with retries (Windows file locks). */
async function withTmp(prefix: string, fn: (tmp: string) => Promise<void>): Promise<void> {
  const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
  try {
    await fn(tmp);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

async function writePack(tmp: string, name: string, text: string): Promise<string> {
  const repoRoot = path.join(tmp, name);
  await fs.mkdir(path.join(repoRoot, ".coop"), { recursive: true });
  await fs.writeFile(path.join(repoRoot, ".coop", "project.yml"), text, "utf8");
  return repoRoot;
}

/** The daemon's path: load the pack, then resolve the scope. */
async function open(tmp: string, repoRoot: string) {
  const project = await loadProjectConfig(repoRoot);
  return resolveScope({ repoRoot, project, clientBaseDir: path.join(tmp, "clients"), machineDir: path.join(tmp, "machine") });
}

async function refused(tmp: string, repoRoot: string, pattern: RegExp, label: string): Promise<void> {
  await assert.rejects(
    open(tmp, repoRoot),
    (error: unknown) => {
      assert.ok(error instanceof ProjectConfigError || error instanceof ConfigSecurityError, `${label}: ${String(error)}`);
      assert.match((error as Error).message, pattern, label);
      return true;
    },
    label,
  );
}

test("client pack: client_id must name one directory inside the client base (S4)", async () => {
  await withTmp("coop-pack-cid-", async (tmp) => {
    for (const id of ["..", ".", "acme.", ".hidden", "a/b", "a\\\\b", "../escape", "x".repeat(65)]) {
      const repoRoot = await writePack(tmp, `r${Buffer.from(id).toString("hex").slice(0, 16)}`, `schema_version: 1\nclient_id: ${JSON.stringify(id)}\n`);
      await refused(tmp, repoRoot, /client_id/, `client_id ${JSON.stringify(id)}`);
    }
    // Same rule for callers that build the config themselves.
    assert.throws(
      () => resolveScope({ repoRoot: tmp, project: { schema_version: 1, client_id: "..", repositories: [] }, clientBaseDir: path.join(tmp, "clients") }),
      ConfigSecurityError,
    );

    // Through the daemon: 422, and nothing is created outside the client base.
    const hub = new SessionHub({
      clientBaseDir: path.join(tmp, "clients"),
      machineDir: path.join(tmp, "machine"),
      modelFactory: () => {
        throw new Error("the pack must be refused before any model is chosen");
      },
    });
    const repoRoot = await writePack(tmp, "dotdot", 'schema_version: 1\nclient_id: ".."\n');
    await assert.rejects(hub.openSession({ repoRoot }), (error: unknown) => error instanceof DaemonHttpError && error.status === 422);
    await assert.rejects(fs.access(path.join(tmp, "sessions")), /ENOENT/);
    await hub.close();
  });
});
