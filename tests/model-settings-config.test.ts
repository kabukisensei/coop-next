/**
 * The `models:` section of a client pack and of a person's own settings (`user-config.json` in the
 * client directory): read strictly, failing closed on anything unknown.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  loadProjectConfig,
  loadUserConfig,
  ProjectConfigError,
  resolveScope,
  saveUserModelChoice,
  USER_CONFIG_FILE,
  UserConfigError,
  validateProjectConfig,
} from "../packages/config/src/index.ts";

const BASE = ["schema_version: 1", "client_id: acme", "repositories: []"];

async function repoWithPack(lines: string[]): Promise<{ tmp: string; repoRoot: string }> {
  const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "coop-models-config-")));
  const repoRoot = path.join(tmp, "repo");
  await fs.mkdir(path.join(repoRoot, ".coop"), { recursive: true });
  await fs.writeFile(path.join(repoRoot, ".coop", "project.yml"), [...BASE, ...lines, ""].join("\n"), "utf8");
  return { tmp, repoRoot };
}

test("models config: a pack's models section is read, with every field, and reaches the resolved scope", async () => {
  const { tmp, repoRoot } = await repoWithPack([
    "models:",
    "  allow: [gpt-6.2-sol, gpt-6.1-sol, gpt-6.2-sol]",
    "  default: gpt-6.1-sol",
    "  reasoning_default: low",
    "  reasoning_max: high",
    "  roles:",
    "    main: { model: gpt-6.2-sol, reasoning: medium }",
    "    explorer: { model: gpt-6.1-sol, reasoning: low, enabled: true }",
    "    reviewer: { reasoning: high, enabled: false }",
    "    light: {}",
    "mcp:",
    "  fabric: { enabled: true }",
  ]);
  try {
    const config = await loadProjectConfig(repoRoot);
    assert.deepEqual(config.models, {
      allow: ["gpt-6.2-sol", "gpt-6.1-sol"],
      default: "gpt-6.1-sol",
      reasoning_default: "low",
      reasoning_max: "high",
      roles: {
        main: { model: "gpt-6.2-sol", reasoning: "medium" },
        explorer: { model: "gpt-6.1-sol", reasoning: "low", enabled: true },
        reviewer: { reasoning: "high", enabled: false },
        light: {},
      },
    });
    // Other unknown top-level keys are still dropped, as before.
    assert.equal("mcp" in config, false);
    const scope = resolveScope({ repoRoot, project: config, clientBaseDir: path.join(tmp, "clients") });
    assert.deepEqual(scope.models, config.models);
    // A pack without the section adds nothing to the scope.
    const plain = resolveScope({ repoRoot, project: { schema_version: 1, client_id: "acme", repositories: [] }, clientBaseDir: path.join(tmp, "clients") });
    assert.equal("models" in plain, false);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("models config: the pack's section fails closed on unknown keys, unknown roles, bad values and contradictions", () => {
  const load = (models: unknown) => validateProjectConfig({ schema_version: 1, client_id: "acme", repositories: [], models });
  const refused: [unknown, RegExp][] = [
    ["gpt-6.2-sol", /models must be a mapping/],
    [{ allowed: ["gpt-6.2-sol"] }, /models\.allowed is not a known setting \(allow, default, reasoning_default, reasoning_max, roles\)/],
    [{ roles: { planner: { model: "gpt-6.2-sol" } } }, /models\.roles\.planner is not a known role \(main, explorer, reviewer, light\)/],
    // A role holds a model, a level and enabled, nothing else: no key can grant anything.
    [{ roles: { reviewer: { can_approve: true } } }, /models\.roles\.reviewer\.can_approve is not a known role setting \(model, reasoning, enabled\)/],
    [{ roles: { explorer: { write: true } } }, /models\.roles\.explorer\.write is not a known role setting/],
    [{ reasoning_max: "ultra" }, /models\.reasoning_max must be one of off, minimal, low, medium, high, xhigh, max/],
    [{ default: 7 }, /models\.default must be a model id/],
    [{ default: "../../etc" }, /models\.default must be a model id/],
    [{ allow: "gpt-6.2-sol" }, /models\.allow must be a list of model ids/],
    [{ allow: ["gpt-6.2-sol", ""] }, /models\.allow\[1\] must be a model id/],
    [{ allow: ["gpt-6.1-sol"], default: "gpt-6.2-sol" }, /models\.default "gpt-6\.2-sol" is not in models\.allow/],
    [{ reasoning_default: "high", reasoning_max: "medium" }, /models\.reasoning_default high is above models\.reasoning_max medium/],
    [{ allow: ["gpt-6.1-sol"], roles: { explorer: { model: "gpt-6-luna" } } }, /models\.roles\.explorer\.model "gpt-6-luna" is not in models\.allow/],
    [{ reasoning_max: "low", roles: { reviewer: { reasoning: "high" } } }, /models\.roles\.reviewer\.reasoning high is above models\.reasoning_max low/],
    [{ roles: { main: { enabled: false } } }, /models\.roles\.main\.enabled cannot be false/],
    [{ roles: { light: { enabled: "yes" } } }, /models\.roles\.light\.enabled must be true or false/],
    [{ roles: ["main"] }, /models\.roles must be a mapping/],
  ];
  for (const [models, message] of refused) {
    assert.throws(
      () => load(models),
      (error: unknown) => error instanceof ProjectConfigError && error.code === "invalid" && message.test(error.message),
      JSON.stringify(models),
    );
  }
  // An empty allow list means every available model; an empty section is valid.
  assert.deepEqual(load({ allow: [] }).models, { allow: [] });
  assert.deepEqual(load({}).models, {});
});

test("models config: a person's own user-config.json is read strictly; absent is empty", async () => {
  const clientDir = await fs.mkdtemp(path.join(os.tmpdir(), "coop-user-config-"));
  const file = path.join(clientDir, USER_CONFIG_FILE);
  try {
    assert.deepEqual(await loadUserConfig(clientDir), {});
    await fs.writeFile(file, JSON.stringify({ models: { default: "gpt-6.1-sol", reasoning_max: "medium" } }));
    assert.deepEqual(await loadUserConfig(clientDir), { models: { default: "gpt-6.1-sol", reasoning_max: "medium" } });

    const bad: [string, RegExp][] = [
      ["{not json", /it is not valid JSON/],
      ["[]", /must hold a JSON object/],
      [JSON.stringify({ model: {} }), /model is not a known setting \(models\)/],
      [JSON.stringify({ models: { roles: { planner: {} } } }), /models\.roles\.planner is not a known role/],
      [JSON.stringify({ models: { reasoning_default: "loud" } }), /models\.reasoning_default must be one of/],
    ];
    for (const [text, message] of bad) {
      await fs.writeFile(file, text);
      await assert.rejects(loadUserConfig(clientDir), (e: unknown) => e instanceof UserConfigError && message.test(e.message), text);
    }
    await fs.rm(file);
    await fs.mkdir(file);
    await assert.rejects(loadUserConfig(clientDir), (e: unknown) => e instanceof UserConfigError && /not a regular file/.test(e.message));
  } finally {
    await fs.rm(clientDir, { recursive: true, force: true });
  }
});

test("models config: a pick is remembered in the person's own file, other settings kept, an invalid file left alone", async () => {
  const clientDir = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "coop-user-save-")), "acme");
  const file = path.join(clientDir, USER_CONFIG_FILE);
  try {
    // No file (nor directory) yet: created with the pick.
    await saveUserModelChoice(clientDir, { modelId: "gpt-6.1-sol", reasoning: "high" });
    assert.deepEqual(await loadUserConfig(clientDir), { models: { default: "gpt-6.1-sol", reasoning_default: "high" } });

    // A person's own limits stay as they wrote them; only the pick changes.
    await fs.writeFile(file, JSON.stringify({ models: { reasoning_max: "high", roles: { explorer: { reasoning: "low" } }, default: "gpt-6-sol" } }));
    await saveUserModelChoice(clientDir, { modelId: "gpt-6.2-sol", reasoning: "medium" });
    assert.deepEqual(await loadUserConfig(clientDir), {
      models: { reasoning_max: "high", roles: { explorer: { reasoning: "low" } }, default: "gpt-6.2-sol", reasoning_default: "medium" },
    });
    assert.deepEqual((await fs.readdir(clientDir)).sort(), [USER_CONFIG_FILE], "no temporary file is left");

    // An invalid file is never overwritten: the save fails and the file is as it was.
    await fs.writeFile(file, '{"models": {"oops": 1}}');
    await assert.rejects(saveUserModelChoice(clientDir, { modelId: "gpt-6.2-sol", reasoning: "medium" }), UserConfigError);
    assert.equal(await fs.readFile(file, "utf8"), '{"models": {"oops": 1}}');
  } finally {
    await fs.rm(path.dirname(clientDir), { recursive: true, force: true });
  }
});
