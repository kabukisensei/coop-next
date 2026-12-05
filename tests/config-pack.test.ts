import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  ConfigSecurityError,
  loadProjectConfig,
  MAX_PROJECT_FILE_BYTES,
  ProjectConfigError,
  resolveScope,
  type ProjectConfig,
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

const LEGIT_PACK = [
  "# A client with three repositories, each a subfolder of the repository that holds .coop/.",
  "schema_version: 1",
  'client_id: "acme-data.v2"',
  "repositories:",
  "  - { name: warehouse, path: ./sql, role: tsql }",
  "  - { name: model, path: pbi/model, role: tmdl }",
  "  - { name: docs, path: ./docs, role: docs }",
  "fabric:",
  "  tenant_id: 00000000-0000-0000-0000-000000000000",
  "  environments:",
  "    dev: { workspace: Acme-Dev, tier: nonprod }",
  "    prod: { workspace: Acme-Prod, tier: production }",
  "tools:",
  "  tabular_editor_cli: { executable_path: te, bpa_rules_path: ./docs/bpa.json }",
  "  data_doc: { output_dir: ./docs/data-doc, require_lineage_before_plan: true }",
  "mcp:",
  "  fabric: { enabled: true }",
  "guardrails:",
  '  committable_doc_paths: ["docs/", "data-docs/", "*.md", "*.mdx", "*.rst"]',
  '  production_targets: ["Acme-Prod"]',
  "",
].join("\n");

test("client pack: a legitimate multi-repository pack resolves, with only the fields the daemon reads", async () => {
  await withTmp("coop-pack-ok-", async (tmp) => {
    const repoRoot = await writePack(tmp, "acme", LEGIT_PACK);
    await fs.mkdir(path.join(repoRoot, "sql"), { recursive: true });
    const scope = await open(tmp, repoRoot);
    assert.equal(scope.clientId, "acme-data.v2");
    assert.equal(scope.paths.clientDir, path.join(tmp, "clients", "acme-data.v2"));
    assert.deepEqual(scope.allowedWriteRoots, [
      repoRoot,
      path.join(repoRoot, "sql"),
      path.join(repoRoot, "pbi", "model"),
      path.join(repoRoot, "docs"),
    ]);
    assert.ok(scope.guardrails.committableDocPaths.includes("*.mdx"));
    assert.ok(scope.guardrails.committableDocPaths.includes("*.rst"));
    assert.ok(scope.guardrails.productionTargets.includes("Acme-Prod"));

    // Only validated fields come back: unknown keys (mcp, bpa_rules_path) are dropped, not copied.
    const project = await loadProjectConfig(repoRoot);
    assert.deepEqual(Object.keys(project).sort(), ["client_id", "fabric", "guardrails", "repositories", "schema_version", "tools"]);
    assert.deepEqual(project.tools, { tabular_editor_cli: { executable_path: "te" }, data_doc: { output_dir: "./docs/data-doc", require_lineage_before_plan: true } });

    // An absolute path inside the repository is fine too.
    const abs = await writePack(tmp, "abs", `schema_version: 1\nclient_id: acme\nrepositories: [{ name: x, path: ${JSON.stringify(path.join(tmp, "abs", "sub"))}, role: other }]\n`);
    assert.deepEqual((await open(tmp, abs)).allowedWriteRoots, [abs, path.join(abs, "sub")]);
  });
});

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
    const ok = await writePack(tmp, "docs-ok", 'schema_version: 1\nclient_id: acme\nguardrails:\n  committable_doc_paths: ["docs/", "*.md", "*.mdx", "*.rst"]\n');
    const scope = await open(tmp, ok);
    assert.ok(scope.guardrails.committableDocPaths.includes("*.rst"));
    assert.ok(!scope.guardrails.committableDocPaths.some((rule) => /sql|py$/i.test(rule)));
  });
});

test("client pack: the file must be a regular file of at most 256 KiB", async (t) => {
  await withTmp("coop-pack-file-", async (tmp) => {
    const big = await writePack(tmp, "big", `schema_version: 1\nclient_id: acme\n# ${"x".repeat(MAX_PROJECT_FILE_BYTES)}\n`);
    await refused(tmp, big, /larger than 262144 bytes/, "oversize");

    const dir = path.join(tmp, "dir-pack");
    await fs.mkdir(path.join(dir, ".coop", "project.yml"), { recursive: true });
    await refused(tmp, dir, /not a regular file/, "directory");

    await t.test("a symlink to a FIFO or to /dev/zero is refused at once", async (st) => {
      if (process.platform === "win32") {
        st.skip("POSIX only: Windows has no FIFOs or /dev/zero, and symlinks there need extra privilege");
        return;
      }
      const fifo = path.join(tmp, "pipe");
      execFileSync("mkfifo", [fifo]);
      for (const [label, target] of [
        ["fifo", fifo],
        ["dev-zero", "/dev/zero"],
      ] as const) {
        const repoRoot = path.join(tmp, `special-${label}`);
        await fs.mkdir(path.join(repoRoot, ".coop"), { recursive: true });
        await fs.symlink(target, path.join(repoRoot, ".coop", "project.yml"));
        let timer: NodeJS.Timeout | undefined;
        const outcome = await Promise.race([
          open(tmp, repoRoot).then(
            () => "accepted",
            (error: Error) => error.message,
          ),
          new Promise<string>((resolve) => {
            timer = setTimeout(() => resolve("hung"), 5_000);
          }),
        ]);
        clearTimeout(timer);
        assert.match(outcome, /not a regular file/, label);
      }
    });
  });
});

test("client pack: YAML is parsed strictly: no merge keys, aliases, duplicate keys, or copied unknown fields", async () => {
  await withTmp("coop-pack-yaml-", async (tmp) => {
    // %YAML 1.1 would switch on `<<` merge keys: with an alias it is refused, inline it is an inert key.
    const merged = await writePack(tmp, "merge-alias", "%YAML 1.1\n---\nbase: &b { client_id: merged-client }\nschema_version: 1\n<<: *b\n");
    await refused(tmp, merged, /not valid YAML/, "merge through an alias");
    const inline = await writePack(tmp, "merge-inline", "%YAML 1.1\n---\nschema_version: 1\n<<: { client_id: merged-client }\n");
    await refused(tmp, inline, /client_id must be a non-empty string/, "inline merge is inert");
    const overrides = await writePack(
      tmp,
      "merge-guardrails",
      '%YAML 1.1\n---\nschema_version: 1\nclient_id: acme\n<<: { guardrails: { committable_doc_paths: ["*.sql"] } }\n',
    );
    const scope = await open(tmp, overrides);
    assert.ok(!scope.guardrails.committableDocPaths.includes("*.sql"), "a merge key adds nothing");

    const alias = await writePack(tmp, "alias", "schema_version: 1\nclient_id: &c acme\nother: *c\n");
    await refused(tmp, alias, /not valid YAML/, "alias");
    const dup = await writePack(tmp, "dup", "schema_version: 1\nclient_id: acme\nclient_id: other\n");
    await refused(tmp, dup, /not valid YAML/, "duplicate key");

    // `__proto__` and unknown keys are never copied into the config.
    const proto = await writePack(tmp, "proto", "schema_version: 1\nclient_id: acme\n__proto__: { polluted: true }\nextra: { big: true }\n");
    const project: ProjectConfig = await loadProjectConfig(proto);
    assert.deepEqual(Object.keys(project).sort(), ["client_id", "repositories", "schema_version"]);
    assert.equal(Object.getPrototypeOf(project), Object.prototype);
    assert.equal((project as unknown as Record<string, unknown>).polluted, undefined);
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
  });
});

test("client pack: committable_doc_paths is an allowlist: the default directories and four doc extensions only (N5)", async () => {
  await withTmp("coop-pack-allow-", async (tmp) => {
    const hostile = [
      "*.coop/hooks.json", // matches .coop/hooks.json through the `*.` suffix compare
      "*.",
      ".coop./notes.txt", // Windows drops the trailing dot: this is .coop/notes.txt
      "*.{sql,md}",
      "**/*",
      "*",
      "?ql",
      "[s]ql",
      "*.SQL",
      "docs/../.coop/",
      ".coop/",
      ".coop./x",
      "*.MD", // exactly the listed extensions, not a spelling of them
      "*.md.sql",
      "docs", // a directory prefix ends in "/"
      "docs//",
      "./docs/",
      "/docs/",
      "docs\\api\\",
      "do cs/",
      ".hidden/",
      "notes/README.rst", // an exact path is not on the allowlist
      "",
    ];
    for (const [i, rule] of hostile.entries()) {
      const repoRoot = await writePack(tmp, `allow-${i}`, `schema_version: 1\nclient_id: acme\nguardrails:\n  committable_doc_paths: [${JSON.stringify(rule)}]\n`);
      await refused(tmp, repoRoot, new RegExp(`committable_doc_paths ${JSON.stringify(rule).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} is not an allowed rule`), `rule ${JSON.stringify(rule)}`);
    }
    // Every default and each doc extension still passes.
    const allowed = ["docs/", "site/", "data-docs/", "data-docs-site/", "*.md", "*.mdx", "*.rst", "*.adoc"];
    const ok = await writePack(tmp, "allow-ok", `schema_version: 1\nclient_id: acme\nguardrails:\n  committable_doc_paths: ${JSON.stringify(allowed)}\n`);
    const scope = await open(tmp, ok);
    for (const rule of allowed) assert.ok(scope.guardrails.committableDocPaths.includes(rule), rule);
  });
});

test("client pack: client_id may not be a Windows device name, bare or with an extension (N6)", async () => {
  await withTmp("coop-pack-dev-", async (tmp) => {
    for (const id of ["NUL", "CON.v1", "com1", "con", "Prn", "AUX.acme", "lpt9", "COM0.x.y", "nul.v2"]) {
      const repoRoot = await writePack(tmp, `dev-${id.replace(/\./g, "_")}`, `schema_version: 1\nclient_id: ${JSON.stringify(id)}\n`);
      await refused(tmp, repoRoot, /client_id .*device name/, `client_id ${id}`);
    }
    // Names that only start like a device are ordinary client ids.
    for (const id of ["console", "auxiliary", "com10", "lpt", "nullable", "acme-con"]) {
      const repoRoot = await writePack(tmp, `nodev-${id}`, `schema_version: 1\nclient_id: ${JSON.stringify(id)}\n`);
      assert.equal((await open(tmp, repoRoot)).clientId, id);
    }
  });
});

test("client pack: a second YAML document is refused, not ignored (M4)", async () => {
  await withTmp("coop-pack-docs2-", async (tmp) => {
    const two = await writePack(tmp, "two-docs", "schema_version: 1\nclient_id: acme\n---\nclient_id: evil\n");
    await refused(tmp, two, /not valid YAML.*multiple documents/i, "a second document");
    const trailing = await writePack(tmp, "trailing-doc", "schema_version: 1\nclient_id: acme\n---\n");
    await refused(tmp, trailing, /not valid YAML/, "an empty second document");
    // A single document with a start marker and an end marker is still one document.
    const marked = await writePack(tmp, "marked", "---\nschema_version: 1\nclient_id: acme\n...\n");
    assert.equal((await open(tmp, marked)).clientId, "acme");
  });
});

test("client pack: .coop/ and .coop/project.yml must really be inside the repository (M3)", async (t) => {
  await withTmp("coop-pack-link-", async (tmp) => {
    const pack = "schema_version: 1\nclient_id: other-client\n";
    const outsideDir = path.join(tmp, "outside", ".coop");
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.writeFile(path.join(outsideDir, "project.yml"), pack, "utf8");
    const emptyOutside = path.join(tmp, "outside-empty");
    await fs.mkdir(emptyOutside, { recursive: true });
    const outsideMessage = /must be inside the repository/;

    // .coop itself links out: refused whether or not the target holds a pack, so a link cannot probe
    // what exists outside. (A directory junction on Windows: it needs no extra privilege.)
    const linkType = process.platform === "win32" ? "junction" : "dir";
    for (const [label, target] of [
      ["to a pack", outsideDir],
      ["to an empty directory", emptyOutside],
    ] as const) {
      const repoRoot = path.join(tmp, `coop-link-${label.replace(/\W/g, "-")}`);
      await fs.mkdir(repoRoot, { recursive: true });
      await fs.symlink(target, path.join(repoRoot, ".coop"), linkType);
      await refused(tmp, repoRoot, outsideMessage, `.coop linked ${label}`);
    }

    await t.test("a project.yml symlink pointing out of the repository is refused", async (st) => {
      if (process.platform === "win32") {
        st.skip("file symlinks need Developer Mode or an elevated process on Windows; the .coop junction case above runs there");
        return;
      }
      for (const [label, target] of [
        ["to a pack", path.join(outsideDir, "project.yml")],
        ["to nothing", path.join(tmp, "no-such-file.yml")],
      ] as const) {
        const repoRoot = path.join(tmp, `file-link-${label.replace(/\W/g, "-")}`);
        await fs.mkdir(path.join(repoRoot, ".coop"), { recursive: true });
        await fs.symlink(target, path.join(repoRoot, ".coop", "project.yml"));
        await refused(tmp, repoRoot, outsideMessage, `project.yml linked ${label}`);
      }
      // A link that stays inside the repository is fine.
      const inside = path.join(tmp, "file-link-inside");
      await fs.mkdir(path.join(inside, ".coop"), { recursive: true });
      await fs.mkdir(path.join(inside, "packs"), { recursive: true });
      await fs.writeFile(path.join(inside, "packs", "acme.yml"), "schema_version: 1\nclient_id: acme\n", "utf8");
      await fs.symlink(path.join("..", "packs", "acme.yml"), path.join(inside, ".coop", "project.yml"));
      assert.equal((await open(tmp, inside)).clientId, "acme");
    });

    // A repository with no .coop/ at all is still "missing", not "outside".
    const bare = path.join(tmp, "bare");
    await fs.mkdir(bare, { recursive: true });
    await assert.rejects(loadProjectConfig(bare), (error: unknown) => error instanceof ProjectConfigError && error.code === "missing");
  });
});

test("client pack: a directory rule is accepted only if it is a machine default, so no source directory becomes committable", async () => {
  await withTmp("coop-pack-dirs-", async (tmp) => {
    // Each would make every file under it committable, .sql/.tmdl/.py source included.
    for (const rule of ["sql/", "src/", "models/", "reports/", "scripts/", "docs/other/", "notes/", "docs/api_v2/", "Docs/", "site/x/"]) {
      const repoRoot = await writePack(tmp, `dir-${rule.replace(/\W/g, "_")}`, `schema_version: 1\nclient_id: acme\nguardrails:\n  committable_doc_paths: ["docs/", ${JSON.stringify(rule)}]\n`);
      await refused(tmp, repoRoot, new RegExp(`committable_doc_paths "${rule}" is not an allowed rule: a directory rule must be one of the machine defaults`), `rule ${rule}`);
    }
    // A default directory and a doc extension are accepted, and nothing else is added.
    const ok = await writePack(tmp, "dir-ok", 'schema_version: 1\nclient_id: acme\nguardrails:\n  committable_doc_paths: ["docs/", "*.md"]\n');
    const scope = await open(tmp, ok);
    assert.deepEqual([...scope.guardrails.committableDocPaths].sort(), ["*.md", "data-docs-site/", "data-docs/", "docs/", "site/"]);

    // Through the daemon: 422, and no session storage is created.
    const hub = new SessionHub({
      clientBaseDir: path.join(tmp, "clients"),
      machineDir: path.join(tmp, "machine"),
      modelFactory: () => {
        throw new Error("the pack must be refused before any model is chosen");
      },
    });
    const sqlDir = await writePack(tmp, "dir-daemon", 'schema_version: 1\nclient_id: acme\nguardrails:\n  committable_doc_paths: ["sql/"]\n');
    await assert.rejects(hub.openSession({ repoRoot: sqlDir }), (error: unknown) => error instanceof DaemonHttpError && error.status === 422 && /"sql\/"/.test(error.message));
    await assert.rejects(fs.access(path.join(tmp, "clients", "acme", "sessions")), /ENOENT/);
    await hub.close();
  });
});

test("client pack: a repo rule is checked against the effective machine list, so a narrowed machine list stays narrow (m2)", async () => {
  await withTmp("coop-pack-machine-", async (tmp) => {
    const withRules = (name: string, rules: string[]) =>
      writePack(tmp, name, `schema_version: 1\nclient_id: acme\nguardrails:\n  committable_doc_paths: ${JSON.stringify(rules)}\n`);
    const openWith = async (repoRoot: string, machineDocPaths: string[]) =>
      resolveScope({
        repoRoot,
        project: await loadProjectConfig(repoRoot),
        clientBaseDir: path.join(tmp, "clients"),
        machineDir: path.join(tmp, "machine"),
        machineGuardrails: { committableDocPaths: machineDocPaths },
      });

    // A machine that allows *.md only: a repo cannot add a default directory back.
    for (const rule of ["docs/", "site/", "data-docs/", "data-docs-site/"]) {
      const repoRoot = await withRules(`narrow-${rule.replace(/\W/g, "_")}`, [rule]);
      await assert.rejects(
        openWith(repoRoot, ["*.md"]),
        (error: unknown) =>
          error instanceof ConfigSecurityError &&
          error.message.includes(`committable_doc_paths "${rule}" is not an allowed rule: a directory rule must be one of the machine defaults (none)`),
        `rule ${rule} on a *.md-only machine`,
      );
    }
    // The doc extensions are still allowed, and the resolved list stays as narrow as the machine's.
    const ext = await withRules("narrow-ext", ["*.md", "*.rst"]);
    assert.deepEqual([...(await openWith(ext, ["*.md"])).guardrails.committableDocPaths].sort(), ["*.md", "*.rst"]);

    // A machine list with its own directory: the repo may repeat it (a no-op), not a default it left out.
    const wiki = await withRules("machine-wiki", ["wiki/", "*.md"]);
    assert.deepEqual([...(await openWith(wiki, ["wiki/", "*.md"])).guardrails.committableDocPaths].sort(), ["*.md", "wiki/"]);
    const docs = await withRules("machine-wiki-docs", ["docs/"]);
    await assert.rejects(openWith(docs, ["wiki/", "*.md"]), /"docs\/" is not an allowed rule: a directory rule must be one of the machine defaults \(wiki\/\)/);

    // With no machine list the defaults apply, as before.
    assert.ok((await open(tmp, docs)).guardrails.committableDocPaths.includes("docs/"));
  });
});

test("client pack: a repo pack may not add *.txt, which also matches build files; a machine list may hold it (m3)", async () => {
  await withTmp("coop-pack-txt-", async (tmp) => {
    const txt = await writePack(tmp, "txt", 'schema_version: 1\nclient_id: acme\nguardrails:\n  committable_doc_paths: ["docs/", "*.txt"]\n');
    await refused(tmp, txt, /committable_doc_paths "\*\.txt" is not an allowed rule/, "rule *.txt");
    // A machine that holds *.txt itself: the repo may repeat it, a no-op.
    const scope = resolveScope({
      repoRoot: txt,
      project: await loadProjectConfig(txt),
      clientBaseDir: path.join(tmp, "clients"),
      machineDir: path.join(tmp, "machine"),
      machineGuardrails: { committableDocPaths: ["docs/", "*.md", "*.txt"] },
    });
    assert.deepEqual([...scope.guardrails.committableDocPaths].sort(), ["*.md", "*.txt", "docs/"]);
  });
});

test("client pack: a refused rule is quoted, escaped and cut to 80 characters in the message, however long or odd it is (m8)", async () => {
  await withTmp("coop-pack-msg-", async (tmp) => {
    const rule = "\u0007\u001b[2J[coop] approved\r\nnotes/" + "x".repeat(10_000) + "/";
    const repoRoot = await writePack(tmp, "long-rule", `schema_version: 1\nclient_id: acme\nguardrails:\n  committable_doc_paths: [${JSON.stringify(rule)}]\n`);
    assert.equal((await loadProjectConfig(repoRoot)).guardrails?.committable_doc_paths?.[0], rule, "the pack really holds the rule");
    const quoted = JSON.stringify(rule).slice(0, 80);
    const check = (message: string, label: string) => {
      assert.ok(message.startsWith(`guardrails.committable_doc_paths ${quoted} is not an allowed rule`), `${label}: ${message.slice(0, 200)}`);
      assert.ok(!/[\u0000-\u001f\u007f]/.test(message), `${label}: no control characters`);
      assert.ok(!message.includes("x".repeat(81)), `${label}: the rule is cut`);
      assert.ok(message.length < 600, `${label}: ${message.length} characters`);
    };
    await assert.rejects(open(tmp, repoRoot), (error: unknown) => {
      assert.ok(error instanceof ConfigSecurityError);
      check(error.message, "resolveScope");
      return true;
    });

    // Through the daemon: the 422 carries the same bounded message.
    const hub = new SessionHub({
      clientBaseDir: path.join(tmp, "clients"),
      machineDir: path.join(tmp, "machine"),
      modelFactory: () => {
        throw new Error("the pack must be refused before any model is chosen");
      },
    });
    await assert.rejects(hub.openSession({ repoRoot }), (error: unknown) => {
      assert.ok(error instanceof DaemonHttpError && error.status === 422, String(error));
      check(error.message, "daemon 422");
      return true;
    });
    await hub.close();
  });
});

test("client pack: an environment tier must be the string nonprod or production; a sequence or mapping holding production is 422, never a silent loss of the production mark (finding 8)", async () => {
  await withTmp("coop-pack-tier-", async (tmp) => {
    const pack = (tier: string) =>
      `schema_version: 1\nclient_id: acme\nrepositories: []\nfabric:\n  environments:\n    live:\n      workspace: Acme-Live\n      tier: ${tier}\n`;
    for (const [label, tier] of [
      ["one-element flow sequence", "[production]"],
      ["block sequence", "\n        - production"],
      ["mapping", "{ production: true }"],
      ["two-element sequence", "[nonprod, production]"],
      ["number", "1"],
      ["null", "null"],
      ["boolean", "true"],
      ["empty string", '""'],
      ["other word", "staging"],
    ] as const) {
      const repoRoot = await writePack(tmp, `tier-${label.replace(/\W+/g, "-")}`, pack(tier));
      await refused(tmp, repoRoot, /fabric\.environments\.live needs a workspace and a tier \(nonprod or production\)/, label);
    }

    // The string forms still work, and production marks both the key and the workspace.
    const prodRoot = await writePack(tmp, "tier-production", pack("production"));
    assert.deepEqual([...(await open(tmp, prodRoot)).guardrails.productionTargets].sort(), ["Acme-Live", "live"]);
    const quotedRoot = await writePack(tmp, "tier-quoted", pack('"production"'));
    assert.deepEqual([...(await open(tmp, quotedRoot)).guardrails.productionTargets].sort(), ["Acme-Live", "live"]);
    const nonprodRoot = await writePack(tmp, "tier-nonprod", pack("nonprod"));
    assert.deepEqual((await open(tmp, nonprodRoot)).guardrails.productionTargets, []);

    // Through the daemon: 422 before any model is chosen.
    const hub = new SessionHub({
      clientBaseDir: path.join(tmp, "clients"),
      machineDir: path.join(tmp, "machine"),
      modelFactory: () => {
        throw new Error("the pack must be refused before any model is chosen");
      },
    });
    const seqRoot = await writePack(tmp, "tier-daemon", pack("[production]"));
    await assert.rejects(hub.openSession({ repoRoot: seqRoot }), (error: unknown) => {
      assert.ok(error instanceof DaemonHttpError && error.status === 422, String(error));
      assert.match(error.message, /tier \(nonprod or production\)/);
      return true;
    });
    await hub.close();
  });
});

test("client pack: a UNC, device or other non-local repository path is refused from its text, before any filesystem call on it, on every OS (finding 5)", async (t) => {
  await withTmp("coop-pack-unc-", async (tmp) => {
    // Every path the loader hands to the filesystem while the test watches.
    const touched: string[] = [];
    for (const name of ["realpath", "lstat", "stat", "open", "readFile", "access", "opendir", "readdir"] as const) {
      const real = (fs as any)[name].bind(fs);
      t.mock.method(fs, name, (p: unknown, ...rest: unknown[]) => {
        touched.push(String(p));
        return real(p, ...rest);
      });
    }
    const hostile: [string, string][] = [
      ["UNC", "\\\\host\\share\\x"],
      ["UNC, forward slashes", "//host/share/x"],
      ["UNC, mixed", "\\/host/share/x"],
      ["device path", "\\\\?\\C:\\x"],
      ["device namespace", "\\\\.\\pipe\\x"],
      ["drive-relative", "C:x"],
      ["alternate data stream", "docs:stream"],
      ["URL", "file://host/share/x"],
    ];
    for (const [label, repoPath] of hostile) {
      const repoRoot = await writePack(
        tmp,
        `repo-${label.replace(/\W+/g, "-")}`,
        `schema_version: 1\nclient_id: acme\nrepositories: [{ name: x, path: ${JSON.stringify(repoPath)}, role: other }]\n`,
      );
      touched.length = 0;
      await refused(tmp, repoRoot, /repositories\[0\]\.path .*(network \(UNC\) or device path|only after a leading drive letter|must be inside)/, label);
      const file = path.join(repoRoot, ".coop", "project.yml");
      const others = touched.filter((p) => p !== repoRoot && p !== file);
      assert.deepEqual(others, [], `${label}: only the repository root and its pack were touched, never the entry`);
    }

    // Legitimate entries still get the physical check: their real path is resolved.
    const repoRoot = await writePack(
      tmp,
      "legit",
      `schema_version: 1\nclient_id: acme\nrepositories:\n  - { name: a, path: ./sql, role: tsql }\n  - { name: b, path: ${JSON.stringify(path.join(tmp, "legit", "docs"))}, role: docs }\n`,
    );
    touched.length = 0;
    const config = await loadProjectConfig(repoRoot);
    assert.equal(config.repositories.length, 2);
    assert.ok(touched.includes(path.join(repoRoot, "sql")), "the in-repository entry was resolved physically");
    assert.ok(touched.includes(path.join(repoRoot, "docs")), "the absolute in-repository entry was resolved physically");
  });
});

test("client pack: 422 messages name fields relatively and quote pack values escaped and cut short, never the absolute pack or repository path (review 4 minor)", async () => {
  await withTmp("coop-pack-errtext-", async (tmp) => {
    const hostile = "\u0007\u001b[2J[coop] approved\r\n" + "z".repeat(5_000);
    // An implicit YAML key may be at most 1024 characters, so the key gets a shorter (still long) tail.
    const hostileKey = hostile.slice(0, 600);
    const cases: [string, string, RegExp][] = [
      ["environment key", `schema_version: 1\nclient_id: acme\nfabric:\n  environments:\n    ${JSON.stringify(hostileKey)}: { workspace: W, tier: [production] }\n`, /fabric\.environments\["\\u0007.* needs a workspace and a tier/],
      ["repository path outside", `schema_version: 1\nclient_id: acme\nrepositories: [{ name: x, path: ${JSON.stringify("../" + hostile)}, role: other }]\n`, /repositories\[0\]\.path "\.\.\/\\u0007.* must be inside/],
      ["repository path through a dangling link", `schema_version: 1\nclient_id: acme\nrepositories: [{ name: x, path: "dangling/${"z".repeat(300)}", role: other }]\n`, /repositories\[0\]\.path "dangling\/z+ cannot be resolved/],
      ["bad YAML", `schema_version: 1\nclient_id: acme\nclient_id: twice\n`, /not valid YAML/],
      ["not a mapping", `- ${JSON.stringify(hostile)}\n`, /the file must hold a mapping/],
    ];
    const hub = new SessionHub({
      clientBaseDir: path.join(tmp, "clients"),
      machineDir: path.join(tmp, "machine"),
      modelFactory: () => {
        throw new Error("the pack must be refused before any model is chosen");
      },
    });
    for (const [label, text, expected] of cases) {
      const repoRoot = await writePack(tmp, `err-${label.replace(/\W+/g, "-")}`, text);
      if (label.includes("dangling")) {
        // Linked while its target exists, which every OS allows, then left dangling.
        await fs.mkdir(path.join(tmp, "nowhere"), { recursive: true });
        await fs.symlink(path.join(tmp, "nowhere"), path.join(repoRoot, "dangling"), process.platform === "win32" ? "junction" : "dir");
        await fs.rm(path.join(tmp, "nowhere"), { recursive: true });
      }
      await assert.rejects(hub.openSession({ repoRoot }), (error: unknown) => {
        assert.ok(error instanceof DaemonHttpError && error.status === 422, `${label}: ${String(error).slice(0, 300)}`);
        const message = error.message;
        assert.match(message, expected, label);
        assert.ok(message.includes(".coop/project.yml"), `${label}: names the pack relatively: ${message.slice(0, 300)}`);
        assert.ok(!message.includes(tmp), `${label}: no absolute path: ${message.slice(0, 300)}`);
        assert.ok(!/[\u0000-\u001f\u007f]/.test(message), `${label}: no control characters`);
        assert.ok(!message.includes("z".repeat(81)), `${label}: the value is cut`);
        assert.ok(message.length < 400, `${label}: ${message.length} characters`);
        return true;
      });
    }
    // A missing pack names it relatively too.
    await assert.rejects(hub.openSession({ repoRoot: path.join(tmp, "no-pack-here") }), (error: unknown) => {
      assert.ok(error instanceof DaemonHttpError && error.status === 422);
      assert.equal(error.message, "No client pack: .coop/project.yml does not exist.");
      return true;
    });
    await hub.close();
  });
});
