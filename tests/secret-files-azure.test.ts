import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { classifyShellCommand, isSecretFile } from "../packages/policy/src/index.ts";
import { resolveScope } from "../packages/config/src/index.ts";

const SECRET = [
  "certs/client.pfx",
  "keys/deploy.ppk",
  "Properties/PublishProfiles/Acme.pubxml.user",
  "Acme.PublishSettings",
  "/home/u/.ssh/id_ecdsa",
  "/home/u/.ssh/id_ecdsa.pub",
  "/home/u/.ssh/id_dsa",
  "/home/u/.git-credentials",
  "/home/u/.netrc",
  "C:\\Users\\u\\_netrc",
  "/home/u/.pgpass",
  "functions/local.settings.json",
  "/home/u/.azure/msal_token_cache.json",
  "/home/u/.azure/msal_token_cache.bin",
  "/home/u/.azure/accessTokens.json",
  "/home/u/.azure/service_principal_entries.json",
  "/home/u/.kube/config",
  "C:\\Users\\u\\.docker\\config.json",
];

const NOT_SECRET = ["docs/config.json", "src/netrc.ts", "local.settings.example.json", "kube/config", "warehouse/gold/vw_dim_pfx.sql"];

test("certificate bundles, other SSH keys, stored credentials and Azure token caches are secret files", () => {
  for (const file of SECRET) assert.equal(isSecretFile(file), true, file);
  for (const file of SECRET.filter((f) => f.includes("\\"))) assert.equal(isSecretFile(file, path.win32), true, `win32 ${file}`);
});

test("ordinary files with similar names are not secret files", () => {
  for (const file of NOT_SECRET) assert.equal(isSecretFile(file), false, file);
});

test("reading one of them is no longer an unprompted read", () => {
  const scope = resolveScope({ repoRoot: "/tmp/r", project: { schema_version: 1, client_id: "acme", repositories: [] }, clientBaseDir: "/tmp/c", machineDir: "/tmp/m" });
  for (const command of ["cat /home/u/.git-credentials", "cat cert.pfx", "head ~/.kube/config", "cat .azure/msal_token_cache.json"]) {
    assert.notEqual(classifyShellCommand(command, scope).effectiveCapability, "read", command);
  }
  assert.equal(classifyShellCommand("cat docs/readme.md", scope).effectiveCapability, "read");
});
