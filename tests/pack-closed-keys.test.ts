import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { ProjectConfigError, validateProjectConfig } from "../packages/config/src/index.ts";

const base = { schema_version: 1, client_id: "acme" };

function refusedWith(raw: unknown, pattern: RegExp): void {
  assert.throws(() => validateProjectConfig(raw), (error: unknown) => {
    assert.ok(error instanceof ProjectConfigError, String(error));
    assert.match((error as Error).message, pattern);
    return true;
  });
}

test("a misspelt guardrails key is refused, not dropped with its production targets", () => {
  refusedWith({ ...base, guardrails: { prodution_targets: ["Acme-Prod"] } }, /guardrails\.prodution_targets is not a known key; did you mean production_targets\?/);
  refusedWith({ ...base, guardrails: { block_source_comits: true } }, /did you mean block_source_commits/);
});

test("misspelt keys in fabric, its environments, tools and repositories are refused", () => {
  refusedWith({ ...base, fabric: { enviroments: { prod: { workspace: "Acme-Prod", tier: "production" } } } }, /fabric\.enviroments .*did you mean environments/);
  refusedWith({ ...base, fabric: { environments: { prod: { workspace: "Acme-Prod", tier: "production", teir: "nonprod" } } } }, /fabric\.environments\.prod\.teir/);
  refusedWith({ ...base, tools: { data_docs: {} } }, /tools\.data_docs .*did you mean data_doc/);
  refusedWith({ ...base, tools: { data_doc: { require_lineage_befor_plan: false } } }, /require_lineage_before_plan/);
  refusedWith({ ...base, repositories: [{ name: "w", path: "./sql", role: "tsql", rol: "docs" }] }, /repositories\[0\]\.rol/);
  refusedWith({ ...base, guardrails: { something_else: 1 } }, /known keys: committable_doc_paths, production_targets/);
});

test("known keys still validate, and unknown top-level sections such as mcp still pass through", () => {
  const config = validateProjectConfig({
    ...base,
    mcp: { fabric: { enabled: true } },
    guardrails: { production_targets: ["Acme-Prod"], block_source_commits: true },
    fabric: { tenant_id: "00000000-0000-0000-0000-000000000000", environments: { prod: { workspace: "Acme-Prod", tier: "production" } } },
    tools: { tabular_editor_cli: { executable_path: "te", bpa_rules_path: "./docs/bpa.json" }, data_doc: { output_dir: "./docs/data-doc" } },
  });
  assert.deepEqual(config.guardrails?.production_targets, ["Acme-Prod"]);
  assert.equal(config.fabric?.environments?.prod?.tier, "production");
});

test("the starter template's keys are all known", async () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const text = await fs.readFile(path.join(here, "..", "templates", "client-repo", ".coop", "project.yml"), "utf8");
  assert.doesNotThrow(() => validateProjectConfig(parseYaml(text)));
});
