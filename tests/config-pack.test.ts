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

test("client pack: a repository path may never reach outside the repository that holds .coop/ (S5)", async () => {
  await withTmp("coop-pack-repo-", async (tmp) => {
    const outside = path.join(tmp, "outside");
    await fs.mkdir(outside, { recursive: true });
    const hostile: [string, string][] = [
      ["root", path.parse(tmp).root],
      ["dotdot", "../.."],
      ["sibling", "../outside"],
      ["absolute outside", outside],
      ["inner dotdot", "sql/../../outside"],
    ];
    for (const [label, repoPath] of hostile) {
      const repoRoot = await writePack(
        tmp,
        `repo-${label.replace(/\W/g, "-")}`,
        `schema_version: 1\nclient_id: acme\nrepositories: [{ name: x, path: ${JSON.stringify(repoPath)}, role: other }]\n`,
      );
      await refused(tmp, repoRoot, /repositories\[0\]\.path/, label);
    }
    // resolveScope applies the same rule to a config built in code.
    assert.throws(
      () =>
        resolveScope({
          repoRoot: path.join(tmp, "repo"),
          project: { schema_version: 1, client_id: "acme", repositories: [{ name: "x", path: "/", role: "other" }] },
          clientBaseDir: path.join(tmp, "clients"),
        }),
      /repositories\[0\]\.path/,
    );

    // A link inside the repository that points outside it is not a way out either.
    // (A directory junction on Windows: it needs no extra privilege, unlike a symlink.)
    const linked = await writePack(tmp, "linked", "schema_version: 1\nclient_id: acme\nrepositories: [{ name: x, path: ./escape, role: other }]\n");
    await fs.symlink(outside, path.join(linked, "escape"), process.platform === "win32" ? "junction" : "dir");
    await refused(tmp, linked, /repositories\[0\]\.path/, "link to outside");
  });
});

test("client pack: committable_doc_paths can never make protected source or .coop/ committable (S5)", async () => {
  await withTmp("coop-pack-docs-", async (tmp) => {
    const hostile = ["*.sql", "*.py", "*.SQL", "*.tmdl", "*.dax", "*.bim", "*.ipynb", "*.pbir", "*.pbip", "*.sql.", "*.b.sql", "models/orders.tmdl", "src/", ".coop/notes.md", "**/*.py", "*", "/etc/passwd", "../x.md", "C:x.md"];
    for (const [i, rule] of hostile.entries()) {
      const repoRoot = await writePack(
        tmp,
        `docs-${i}`,
        `schema_version: 1\nclient_id: acme\nguardrails:\n  committable_doc_paths: [${JSON.stringify(rule)}]\n`,
      );
      await refused(tmp, repoRoot, /committable_doc_paths/, `rule ${rule}`);
    }
    // Rules the machine list already holds add nothing and stay accepted; harmless new rules too.
    const ok = await writePack(tmp, "docs-ok", 'schema_version: 1\nclient_id: acme\nguardrails:\n  committable_doc_paths: ["docs/", "*.md", "*.txt", "notes/README.rst"]\n');
    const scope = await open(tmp, ok);
    assert.ok(scope.guardrails.committableDocPaths.includes("notes/README.rst"));
    assert.ok(!scope.guardrails.committableDocPaths.some((rule) => /sql|py$/i.test(rule)));
  });
});
