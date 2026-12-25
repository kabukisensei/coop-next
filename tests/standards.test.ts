/**
 * Team standards reach the model: the coop-standards checkout `coop sync` keeps on the machine is read
 * when a session opens, shown as the `coop_client_material` section (an index plus the cross-cutting
 * articles, then the pack's own files), and read on demand with `standards_lookup`.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";

import {
  loadProjectConfig,
  loadStandardsLibrary,
  lookupStandards,
  resolveScope,
  STANDARDS_ARTICLE_CHAR_LIMIT,
  STANDARDS_LOOKUP_MAX_ARTICLES,
  upstreamCheckoutDir,
  validateProjectConfig,
} from "../packages/config/src/index.ts";
import { CoopToolRegistry } from "../packages/policy/src/index.ts";
import { createStandardsLookupTool, registerAllCoopCliTools } from "../packages/tools-coop/src/index.ts";
import { buildClientMaterial, CLIENT_MATERIAL_HEADER, STANDARDS_SOURCE_ID } from "../packages/runtime/src/index.ts";
import { call, cleanup, createSession, makeFixture, openStream, opsOf, startDaemon, waitFor, type Daemon } from "./daemon-helpers.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";

function article(fields: Record<string, string>, body: string): string {
  return `---\n${Object.entries(fields).map(([k, v]) => `${k}: ${v}`).join("\n")}\n---\n\n${body}\n`;
}

function fields(id: string, domain: string, layer: string, artifact: string, technology: string, status = "active"): Record<string, string> {
  return { id, title: `"${id} title"`, domain, layer, artifact, technology, status };
}

/** A small fake coop-standards checkout, detached at `SHA` like `coop sync` leaves it. */
async function writeLibrary(root: string): Promise<void> {
  const put = async (rel: string, text: string) => {
    await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await fs.writeFile(path.join(root, rel), text, "utf8");
  };
  await put(".git/HEAD", `${SHA}\n`);
  await put("README.md", "# Not an article\n");
  await put("SQL/Conventions.md", article(fields("sql_conventions", "sql", "agnostic", "conventions", "agnostic"), "Use the vw_ prefix for views. ACME-CONVENTION-MARKER"));
  await put("SQL/Gold/Views.md", article(fields("sql_gold_views", "sql", "gold", "view", "agnostic"), "Gold views select named columns. GOLD-VIEW-MARKER"));
  await put("SQL/Draft.md", article(fields("sql_draft", "sql", "agnostic", "database_user", "azure_sql", "draft"), "DRAFT-MARKER"));
  await put("Power BI/DAX.md", article(fields("pbi_dax", "powerbi", "semantic_model", "dax_expression", "power_bi"), "Use DIVIDE."));
  await put("Power BI/Relationships.md", article(fields("pbi_rel", "powerbi", "semantic_model", "relationship", "power_bi"), "Single direction."));
  await put("Source/FO Tables.md", article(fields("src_fo", "source", "agnostic", "source_table", "d365_fo"), "FO-MARKER"));
  await put("Source/Dataverse Tables.md", article(fields("src_dv", "source", "agnostic", "source_table", "d365_dataverse"), "DV-MARKER"));
  await put("Source/Exports.md", article(fields("src_exports", "source", "agnostic", "export", "d365"), "EXPORTS-MARKER"));
  await put("Source/Other.md", article(fields("src_other", "source", "agnostic", "source_table", "salesforce"), "OTHER-MARKER"));
  await put("deprecation/Old.md", article(fields("old", "sql", "agnostic", "conventions", "agnostic"), "OLD-MARKER"));
  await put(".obsidian/Hidden.md", article(fields("hidden", "sql", "agnostic", "conventions", "agnostic"), "HIDDEN-MARKER"));
  await put("SQL/No front matter.md", "Just text.\n");
}

async function tmpdir(prefix: string): Promise<string> {
  return fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
}

test("standards: loads active articles, splits powerbi into dax and semantic_model, skips drafts, dotfiles and deprecation/", async () => {
  const root = await tmpdir("coop-std-load-");
  try {
    await writeLibrary(root);
    const lib = await loadStandardsLibrary(root);
    assert.ok(lib);
    assert.equal(lib.revision, SHA);
    const ids = lib.articles.map((a) => a.id);
    assert.deepEqual(ids, ["pbi_dax", "pbi_rel", "sql_conventions", "sql_gold_views", "src_dv", "src_exports", "src_fo"]);
    assert.equal(lib.articles.find((a) => a.id === "pbi_dax")!.domain, "dax");
    assert.equal(lib.articles.find((a) => a.id === "pbi_rel")!.domain, "semantic_model");
    assert.equal(lib.articles.find((a) => a.id === "pbi_rel")!.wikiDomain, "powerbi");
    assert.equal(lib.articles.find((a) => a.id === "sql_conventions")!.title, "sql_conventions title");
    assert.ok(!lib.articles.some((a) => a.body.includes("---")), "front matter is stripped");
    assert.deepEqual(lib.sourceSystems, ["d365_fo", "d365_dataverse"]);
    assert.deepEqual(lib.warnings, []);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("standards: source articles follow the project's source systems; d365 serves both, none turns them off", async () => {
  const root = await tmpdir("coop-std-src-");
  try {
    await writeLibrary(root);
    const src = async (systems: string[] | undefined) =>
      (await loadStandardsLibrary(root, { sourceSystems: systems }))!.articles.filter((a) => a.domain === "source").map((a) => a.id);
    assert.deepEqual(await src(undefined), ["src_dv", "src_exports", "src_fo"]);
    assert.deepEqual(await src(["d365_fo"]), ["src_exports", "src_fo"]);
    assert.deepEqual(await src(["salesforce"]), ["src_other"]);
    assert.deepEqual(await src([]), []);
    assert.deepEqual(await src(["none"]), []);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("standards: CRLF hashes like LF, a duplicate id is a warning that keeps both, a branch HEAD resolves, no checkout is undefined", async () => {
  const a = await tmpdir("coop-std-lf-");
  const b = await tmpdir("coop-std-crlf-");
  try {
    const text = article(fields("one", "sql", "agnostic", "conventions", "agnostic"), "Line one.\nLine two.");
    await fs.writeFile(path.join(a, "One.md"), text, "utf8");
    await fs.writeFile(path.join(b, "One.md"), text.replace(/\n/g, "\r\n"), "utf8");
    await fs.writeFile(path.join(b, "One copy.md"), text, "utf8");
    await fs.mkdir(path.join(b, ".git", "refs", "heads"), { recursive: true });
    await fs.writeFile(path.join(b, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
    await fs.writeFile(path.join(b, ".git", "refs", "heads", "main"), `${SHA}\n`, "utf8");
    const la = (await loadStandardsLibrary(a))!;
    const lb = (await loadStandardsLibrary(b))!;
    assert.equal(la.revision, undefined, "no .git: no revision");
    assert.equal(lb.revision, SHA);
    assert.equal(lb.articles.find((x) => x.file === "One.md")!.sha256, la.articles[0]!.sha256);
    assert.equal(lb.articles.length, 2);
    assert.deepEqual(lb.warnings, ["duplicate article id one: One copy.md and One.md"]);
    assert.equal(await loadStandardsLibrary(path.join(a, "missing")), undefined);
  } finally {
    await fs.rm(a, { recursive: true, force: true });
    await fs.rm(b, { recursive: true, force: true });
  }
});

test("standards: a link inside the checkout is never followed", { skip: process.platform === "win32" }, async () => {
  const root = await tmpdir("coop-std-link-");
  const outside = await tmpdir("coop-std-outside-");
  try {
    await fs.writeFile(path.join(outside, "Secret.md"), article(fields("secret", "sql", "agnostic", "conventions", "agnostic"), "SECRET"), "utf8");
    await fs.symlink(path.join(outside, "Secret.md"), path.join(root, "Secret.md"));
    await fs.symlink(outside, path.join(root, "linked"), "dir");
    assert.deepEqual((await loadStandardsLibrary(root))!.articles, []);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  }
});

test("standards: the pack's source_systems is a list or none; anything else fails closed; the scope carries it", () => {
  const base = { schema_version: 1, client_id: "acme", repositories: [] };
  assert.deepEqual(validateProjectConfig({ ...base, source_systems: ["D365_FO", "d365_fo"] }).source_systems, ["d365_fo"]);
  assert.deepEqual(validateProjectConfig({ ...base, source_systems: "none" }).source_systems, []);
  assert.deepEqual(validateProjectConfig({ ...base, source_systems: [] }).source_systems, []);
  assert.equal(validateProjectConfig(base).source_systems, undefined);
  assert.throws(() => validateProjectConfig({ ...base, source_systems: "d365_fo" }), /source_systems must be a list/);
  assert.throws(() => validateProjectConfig({ ...base, source_systems: ["bad name!"] }), /source_systems must be a list/);
  assert.throws(() => validateProjectConfig({ ...base, source_systems: null }), /source_systems must be a list/);
  const project = validateProjectConfig({ ...base, source_systems: ["d365_fo"] });
  const scope = resolveScope({ repoRoot: path.join(os.tmpdir(), "acme-repo"), clientBaseDir: path.join(os.tmpdir(), "coop-clients"), project });
  assert.deepEqual(scope.sourceSystems, ["d365_fo"]);
});

test("standards_lookup: by id in the order asked, by fields, with limits, stamped with the revision", async () => {
  const root = await tmpdir("coop-std-lookup-");
  try {
    await writeLibrary(root);
    const lib = (await loadStandardsLibrary(root))!;
    const byId = lookupStandards(lib, { ids: ["sql_gold_views", "nope", "pbi_dax"] });
    assert.equal(byId.revision, SHA);
    assert.deepEqual(byId.articles.map((a) => a.id), ["sql_gold_views", "pbi_dax"]);
    assert.deepEqual(byId.unknownIds, ["nope"]);
    assert.match(byId.articles[0]!.text, /GOLD-VIEW-MARKER/);
    assert.equal(byId.articles[0]!.file, "SQL/Gold/Views.md");
    assert.match(byId.articles[0]!.sha256, /^[0-9a-f]{64}$/);
    assert.deepEqual(lookupStandards(lib, { domain: "powerbi" }).articles.map((a) => a.id), ["pbi_dax", "pbi_rel"]);
    assert.deepEqual(lookupStandards(lib, { domain: "SQL", layer: "gold" }).articles.map((a) => a.id), ["sql_gold_views"]);

    // Limits: at most six articles, each cut at the per-article limit.
    const many = { ...lib, articles: Array.from({ length: 8 }, (_, i) => ({ ...lib.articles[0]!, id: `a${i}`, body: "x".repeat(STANDARDS_ARTICLE_CHAR_LIMIT + 10) })) };
    const capped = lookupStandards(many, { domain: "dax" });
    assert.ok(capped.articles.length <= STANDARDS_LOOKUP_MAX_ARTICLES);
    assert.ok(capped.articles.every((a) => a.truncated && a.text.endsWith("...[truncated]")));
    assert.equal(capped.articles.length + capped.omitted.length, 8, "every match is returned or named as omitted");
    assert.ok(capped.articles.reduce((n, a) => n + a.text.length, 0) <= 48_000 + 6 * 20);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("standards_lookup tool: registered only when a library is passed; without a checkout it answers unavailable", async () => {
  assert.equal(registerAllCoopCliTools(new CoopToolRegistry()).has("standards_lookup"), false);
  const handlers = registerAllCoopCliTools(new CoopToolRegistry(), { standards: undefined });
  const tool = handlers.get("standards_lookup");
  assert.ok(tool);
  assert.equal(tool.contract.capability, "read");
  assert.equal(tool.contract.replay, "safe");
  const scope = resolveScope({ repoRoot: path.join(os.tmpdir(), "acme-repo"), clientBaseDir: path.join(os.tmpdir(), "coop-clients"), project: { schema_version: 1, client_id: "acme", repositories: [] } });
  const ctx = { scope, env: undefined as never, cwd: os.tmpdir() };
  const res = (await tool.execute({ ids: ["x"] }, ctx)) as { unavailable?: true };
  assert.equal(res.unavailable, true);
  const lib = { root: "/x", articles: [], sourceSystems: [], warnings: [] };
  await assert.rejects(() => createStandardsLookupTool(lib).execute({}, ctx), /Give ids/);
  await assert.rejects(() => createStandardsLookupTool(lib).execute({ ids: "x" } as never, ctx), /ids must be a list/);
});

test("client material: header first, then the standards index and cross-cutting articles, then the pack's files and memory", async () => {
  const fx = await makeFixture("coop-std-material-");
  try {
    const std = path.join(fx.tmp, "std");
    await writeLibrary(std);
    await fs.writeFile(path.join(fx.repoRoot, ".coop", "architecture.md"), "ARCH-MARKER\n", "utf8");
    await fs.writeFile(path.join(fx.repoRoot, ".coop", "modeling-rules.md"), "RULES-MARKER\n", "utf8");
    const scope = resolveScope({ repoRoot: fx.repoRoot, clientBaseDir: fx.clientBaseDir, project: await loadProjectConfig(fx.repoRoot) });
    await fs.mkdir(scope.paths.clientDir, { recursive: true });
    await fs.writeFile(path.join(scope.paths.clientDir, "memory.md"), "MEMORY-MARKER\n", "utf8");
    const text = await buildClientMaterial(scope, await loadStandardsLibrary(std));
    assert.ok(text.startsWith(CLIENT_MATERIAL_HEADER));
    assert.match(text, /Team standards \(coop-standards at 0123456789ab\)/);
    assert.match(text, /- sql_gold_views: sql_gold_views title \[sql \/ gold \/ view \/ agnostic\]\n/);
    assert.match(text, /- sql_conventions: .*\(shown below\)/);
    assert.ok(text.includes("ACME-CONVENTION-MARKER"), "the cross-cutting article is shown in full");
    assert.ok(!text.includes("GOLD-VIEW-MARKER"), "a layer article is read on demand, not shown");
    assert.ok(!text.includes("DRAFT-MARKER") && !text.includes("OLD-MARKER") && !text.includes("HIDDEN-MARKER"));
    const order = ["Team standards", "ARCH-MARKER", "RULES-MARKER", "MEMORY-MARKER"].map((m) => text.indexOf(m));
    assert.deepEqual([...order].sort((x, y) => x - y), order);
    assert.ok(order.every((i) => i > 0));

    const none = await buildClientMaterial(scope, undefined);
    assert.match(none, /No standards library is synced on this machine/);
  } finally {
    await cleanup(undefined, fx);
  }
});

test("daemon: every model request carries the standards section, and standards_lookup reads an article from the synced checkout", async () => {
  const fx = await makeFixture("coop-std-daemon-");
  let d: Daemon | undefined;
  try {
    await writeLibrary(upstreamCheckoutDir(path.join(fx.tmp, "machine"), STANDARDS_SOURCE_ID));
    await fs.appendFile(path.join(fx.repoRoot, ".coop", "project.yml"), "source_systems: [d365_fo]\n", "utf8");
    d = await startDaemon(fx);
    await createSession(d, fx, "s_std");
    const stream = await openStream(d, "s_std");
    const systems: string[] = [];
    let result = "";
    fx.faux.setResponses([
      (context) => {
        for (const m of context.messages) if ((m.role as string) === "system") systems.push(JSON.stringify(m));
        return fauxAssistantMessage(fauxToolCall("standards_lookup", { ids: ["sql_gold_views"] }), { stopReason: "toolUse" });
      },
      (context) => {
        for (const m of context.messages) if ((m.role as string) === "system") systems.push(JSON.stringify(m));
        result = JSON.stringify(context.messages.filter((m) => m.role === "toolResult").at(-1)?.content ?? null);
        return fauxAssistantMessage(fauxText("Done."));
      },
    ]);
    assert.equal((await call(d, "POST", "/v1/sessions/s_std/turns", { requestId: "t1", text: "Write a gold view" })).status, 200);
    await waitFor("turn_ended", () => opsOf(stream, "turn_ended")[0]);
    assert.equal(systems.length, 2);
    for (const system of systems) {
      assert.ok(system.includes("coop_client_material"), "the section is in the system layer of every request");
      assert.ok(system.includes("ACME-CONVENTION-MARKER"));
      assert.ok(system.includes("- src_fo:") && !system.includes("- src_dv:"), "source articles follow the pack's source_systems");
      assert.ok(system.indexOf("coop_charter") < system.indexOf("coop_client_material"), "the charter comes first");
    }
    assert.equal(systems[0], systems[1], "the same text on every request, so the prompt cache stays warm");
    assert.ok(result.includes("GOLD-VIEW-MARKER"), `the lookup returned the article: ${result.slice(0, 300)}`);
    assert.ok(result.includes(SHA), "stamped with the checkout's revision");
  } finally {
    await cleanup(d, fx);
  }
});

test("S-2: client material refuses outside links, inside links and oversized memory with section notes", async () => {
  const fx = await makeFixture("coop-material-guard-");
  try {
    const scope = resolveScope({ repoRoot: fx.repoRoot, clientBaseDir: fx.clientBaseDir, project: await loadProjectConfig(fx.repoRoot) });
    const outside = path.join(fx.tmp, "outside.md");
    const inside = path.join(fx.repoRoot, "inside.md");
    await fs.writeFile(outside, "OUTSIDE-MARKER");
    await fs.writeFile(inside, "INSIDE-MARKER");
    await fs.symlink(outside, path.join(scope.paths.repoDir, "architecture.md"), "file");
    await fs.symlink(inside, path.join(scope.paths.repoDir, "modeling-rules.md"), "file");
    await fs.mkdir(scope.paths.clientDir, { recursive: true });
    await fs.writeFile(path.join(scope.paths.clientDir, "memory.md"), "OVERSIZED-MARKER".padEnd(32_001, "x"));
    const text = await buildClientMaterial(scope, undefined);
    assert.match(text, /Client Architecture[^\n]*\n\[Omitted: file is not a regular file/);
    assert.match(text, /Client Modeling Rules[^\n]*\n\[Omitted: file is not a regular file/);
    assert.match(text, /Approved Client Memory\n\[Omitted: file is larger than 32000 bytes/);
    assert.doesNotMatch(text, /OUTSIDE-MARKER|INSIDE-MARKER|OVERSIZED-MARKER/);
  } finally {
    await cleanup(undefined, fx);
  }
});

test("S-2: client material refuses a FIFO before opening it", { skip: process.platform === "win32" }, async () => {
  const { execFileSync } = await import("node:child_process");
  const fx = await makeFixture("coop-material-fifo-");
  try {
    const scope = resolveScope({ repoRoot: fx.repoRoot, clientBaseDir: fx.clientBaseDir, project: await loadProjectConfig(fx.repoRoot) });
    execFileSync("mkfifo", [path.join(scope.paths.repoDir, "architecture.md")]);
    const text = await buildClientMaterial(scope, undefined);
    assert.match(text, /Client Architecture[^\n]*\n\[Omitted: file is not a regular file/);
  } finally {
    await cleanup(undefined, fx);
  }
});

test("S-2 disk sweep: standards refuses an outside Git directory and oversized revision metadata", async () => {
  const root = await tmpdir("coop-std-refs-");
  try {
    const checkout = path.join(root, "checkout");
    const other = path.join(root, "other");
    await fs.mkdir(checkout);
    await fs.mkdir(other);
    await fs.writeFile(path.join(other, "HEAD"), SHA);
    const git = path.join(checkout, ".git");
    await fs.symlink(other, git, "junction");
    assert.equal((await loadStandardsLibrary(checkout))?.revision, undefined);
    await fs.rm(git, { recursive: true });
    await fs.mkdir(path.join(git, "refs"), { recursive: true });
    await fs.writeFile(path.join(git, "HEAD"), `ref: refs/main\n`);
    await fs.writeFile(path.join(git, "refs", "main"), SHA.padEnd(1025, " "));
    await fs.writeFile(path.join(git, "packed-refs"), `${SHA} refs/main\n`.padEnd(1024 * 1024 + 1, " "));
    assert.equal((await loadStandardsLibrary(checkout))?.revision, undefined);
    await fs.writeFile(path.join(git, "HEAD"), SHA.padEnd(1025, " "));
    assert.equal((await loadStandardsLibrary(checkout))?.revision, undefined);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("S-4: unquoted front matter handles long runs without rescanning", async () => {
  const { parseFrontMatter } = await import("../packages/config/src/standards.ts");
  for (const gap of [" ", "\t"]) {
    const title = "a" + gap.repeat(100_000) + "b";
    const start = performance.now();
    const { fields } = parseFrontMatter(`---\ntitle: ${title}\ncomment: value${gap}# ignored\n---\n`);
    const elapsed = performance.now() - start;
    assert.equal(fields?.title, title);
    assert.equal(fields?.comment, "value");
    assert.ok(elapsed < 250, `front matter took ${elapsed.toFixed(1)} ms`);
  }
});

test("S-7: standards metadata is single-line and capped before entering the prompt", async () => {
  const root = await tmpdir("coop-std-metadata-");
  const fx = await makeFixture("coop-std-index-");
  try {
    const big = {
      ...fields("x", "sql", "gold", "view", "agnostic"),
      id: JSON.stringify("id\u0000\nid" + "x".repeat(200)),
      title: JSON.stringify("Title\n\n## Injected Section\n" + "x".repeat(200_000)),
      layer: JSON.stringify("gold\tview" + "x".repeat(100)),
      artifact: JSON.stringify("view\u2028type" + "x".repeat(100)),
      technology: JSON.stringify("sql\u0085dialect" + "İ".repeat(100)),
    };
    await fs.writeFile(path.join(root, "long.md"), article(big, "body"));
    const lib = (await loadStandardsLibrary(root))!;
    const [a] = lib.articles;
    assert.ok(a);
    assert.equal(a.id.length, 128);
    assert.equal(a.title.length, 200);
    assert.deepEqual([a.layer.length, a.artifact.length, a.technology.length], [64, 64, 64]);
    assert.match(a.title, /^Title ## Injected Section x/);
    assert.match(a.id, /^id id/);
    assert.match(a.layer, /^gold view/);
    assert.match(a.artifact, /^view type/);
    assert.match(a.technology, /^sql dialect/);
    const scope = resolveScope({ repoRoot: fx.repoRoot, clientBaseDir: fx.clientBaseDir, project: await loadProjectConfig(fx.repoRoot) });
    assert.doesNotMatch(await buildClientMaterial(scope, lib), /\n## Injected Section/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
    await cleanup(undefined, fx);
  }
});

test("S-7: standards index has independent row and character budgets, with an omission count", async () => {
  const fx = await makeFixture("coop-std-index-budget-");
  try {
    const root = path.join(fx.tmp, "standards");
    await writeLibrary(root);
    const lib = (await loadStandardsLibrary(root))!;
    const scope = resolveScope({ repoRoot: fx.repoRoot, clientBaseDir: fx.clientBaseDir, project: await loadProjectConfig(fx.repoRoot) });
    const template = lib.articles.find((a) => a.layer === "gold")!;
    const entries = Array.from({ length: 72 }, (_, i) => ({ ...template, id: `row-${i}`, title: "x" }));
    const short = await buildClientMaterial(scope, { ...lib, articles: entries });
    assert.equal(short.match(/^- row-/gm)?.length, 60);
    assert.match(short, /\(\+12 more, use standards_lookup\)/);
    const long = await buildClientMaterial(scope, { ...lib, articles: entries.map((a) => ({ ...a, title: "x".repeat(200) })) });
    const index = long.slice(long.indexOf("### Index"));
    const listed = index.match(/^- row-/gm)?.length ?? 0;
    assert.ok(index.length <= 12_000 && listed > 0 && listed < 60);
    assert.ok(index.includes(`(+${72 - listed} more, use standards_lookup)`));
  } finally {
    await cleanup(undefined, fx);
  }
});

test("S-17: standards skips mixed-case excluded folders and rejects trailing text in loose refs", async () => {
  const root = await tmpdir("coop-std-revision-sha-");
  try {
    const excluded = path.join(root, "Deprecation");
    const git = path.join(root, ".git");
    await fs.mkdir(excluded);
    await fs.mkdir(path.join(git, "refs"), { recursive: true });
    await fs.writeFile(path.join(excluded, "old.md"), article(fields("old", "sql", "gold", "view", "agnostic"), "old"));
    await fs.writeFile(path.join(git, "HEAD"), "ref: refs/main\n");
    await fs.writeFile(path.join(git, "refs", "main"), `${SHA}\nTRAILING-TEXT\n`);
    await fs.writeFile(path.join(git, "packed-refs"), `${SHA} refs/main\n`);
    const lib = await loadStandardsLibrary(root);
    assert.deepEqual(lib?.articles, []);
    assert.equal(lib?.revision, undefined);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("S-13: an article above the byte budget is omitted and reported", async () => {
  const root = await tmpdir("coop-std-article-budget-");
  try {
    await fs.writeFile(path.join(root, "large.md"), article(fields("large", "sql", "gold", "view", "agnostic"), "x".repeat(256 * 1024)));
    const lib = await loadStandardsLibrary(root);
    assert.deepEqual(lib?.articles, []);
    assert.match(lib?.warnings[0] ?? "", /larger than 262144 bytes/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("S-13: the always-shown budget applies to the sum of articles", async () => {
  const fx = await makeFixture("coop-std-always-budget-");
  try {
    const root = path.join(fx.tmp, "standards");
    await fs.mkdir(root);
    for (const id of ["first", "second"]) {
      await fs.writeFile(path.join(root, id + ".md"), article(fields(id, "sql", "agnostic", "view", "agnostic"), `BODY-${id}`.padEnd(13_000, "x")));
    }
    const scope = resolveScope({ repoRoot: fx.repoRoot, clientBaseDir: fx.clientBaseDir, project: await loadProjectConfig(fx.repoRoot) });
    const text = await buildClientMaterial(scope, await loadStandardsLibrary(root));
    assert.match(text, /BODY-first/);
    assert.doesNotMatch(text, /BODY-second/);
    assert.match(text, /^- second:/m);
  } finally {
    await cleanup(undefined, fx);
  }
});

test("S-2 disk sweep: a linked pack directory outside the repo gets a refusal note even for missing files", async () => {
  const fx = await makeFixture("coop-material-parent-");
  try {
    const scope = resolveScope({ repoRoot: fx.repoRoot, clientBaseDir: fx.clientBaseDir, project: await loadProjectConfig(fx.repoRoot) });
    const outside = path.join(fx.tmp, "outside-pack");
    await fs.mkdir(outside);
    await fs.rename(scope.paths.repoDir, scope.paths.repoDir + "-original");
    await fs.symlink(outside, scope.paths.repoDir, "junction");
    const text = await buildClientMaterial(scope, undefined);
    assert.match(text, /Client Architecture[^\n]*\n\[Omitted: file is outside the allowed roots/);
  } finally {
    await cleanup(undefined, fx);
  }
});

test("sweep: front matter with a 5 MiB run of blank lines avoids creating per-line arrays", async () => {
  const { parseFrontMatter } = await import("../packages/config/src/standards.ts");
  const text = "---\ntitle: Example\n" + "\n".repeat(5 * 1024 * 1024) + "---\nBody";
  const start = performance.now();
  assert.deepEqual(parseFrontMatter(text), { fields: { title: "Example" }, body: "Body" });
  assert.ok(performance.now() - start < 250);
});

test("S-2 disk sweep: a network spelling is refused even when it names a real local checkout on POSIX", { skip: process.platform === "win32" }, async () => {
  const root = await tmpdir("coop-std-local-");
  try {
    await writeLibrary(root);
    assert.equal(await loadStandardsLibrary("/" + root), undefined);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("client material: a client rule that contradicts a team standard wins for this client, never over the charter", async () => {
  const fx = await makeFixture("coop-std-precedence-");
  try {
    const std = path.join(fx.tmp, "std");
    await writeLibrary(std);
    await fs.writeFile(path.join(fx.repoRoot, ".coop", "modeling-rules.md"), "- Gold views use the v_ prefix (overrides sql_conventions).\n", "utf8");
    const scope = resolveScope({ repoRoot: fx.repoRoot, clientBaseDir: fx.clientBaseDir, project: await loadProjectConfig(fx.repoRoot) });
    const text = await buildClientMaterial(scope, await loadStandardsLibrary(std));
    const standards = text.slice(text.indexOf("## Team standards"), text.indexOf("### Index"));
    assert.doesNotMatch(standards, /conflict/i, "a client rule against a team standard is settled, not a question for the person");
    assert.match(standards, /\.coop\/architecture\.md, \.coop\/modeling-rules\.md and the approved client memory\) take precedence over a team standard they contradict/);
    assert.match(standards, /name the standard id you departed from/);
    assert.match(standards, /never take precedence over the operating charter, a safety line or the policy kernel/);
    assert.ok(text.startsWith(CLIENT_MATERIAL_HEADER), "the header that keeps all of it below the charter is unchanged");
  } finally {
    await cleanup(undefined, fx);
  }
});
