/**
 * Slice 1c fix round 1: the secret-file name rules against a corpus. Names a secret file is stored or
 * copied under (variants, renamed copies, padded or full-width spellings) are refused; ordinary
 * document and image names pass. Borderline decisions are pinned here and listed in docs/DESIGN.md 4.7:
 * a name holding "token" or "secret" anywhere is refused (design docs about tokens are the accepted
 * cost), and a Markdown file named after a secret file (`auth.json.md`) is a document about it.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { DaemonHttpError, prepareAttachments, secretNameRule } from "../packages/daemon/src/index.ts";

/** [name, the rule that refuses it]. */
const REFUSED: Array<[string, string]> = [
  [".env", "dotenv"],
  [".env.local", "dotenv"],
  [".ENV.production", "dotenv"],
  [".env.example", "dotenv"],
  ["env", "dotenv"],
  ["env.txt", "dotenv"],
  ["prod.env", "dotenv"],
  ["prod-env.txt", "dotenv"],
  ["staging_env.json", "dotenv"],
  ["app.env.yaml", "dotenv"],
  // Fix round 2: any name that starts with ".env" (".env*"), whatever follows.
  [".envrc", "dotenv"],
  [".envrc.txt", "dotenv"],
  [".env-prod.txt", "dotenv"],
  [".env_local.txt", "dotenv"],
  [".env_local.yaml", "dotenv"],
  [".env2.txt", "dotenv"],
  [".ENV-STAGING.log", "dotenv"],
  ["server.pem", "pem"],
  ["CA.PEM", "pem"],
  ["server.pem.txt", "pem"],
  ["tls.key", "key"],
  ["tls.key.txt", "key"],
  ["private.key.bak", "key"],
  ["cert.pfx", "pfx"],
  ["cert.p12", "pfx"],
  ["cert.p12.txt", "pfx"],
  ["store.pfx.log", "pfx"],
  ["id_rsa", "ssh-key"],
  ["id_rsa.pub", "ssh-key"],
  ["id_ed25519", "ssh-key"],
  ["id_ecdsa.txt", "ssh-key"],
  ["backup-id_rsa.txt", "ssh-key"],
  ["my_id_dsa", "ssh-key"],
  ["vault.kdbx", "kdbx"],
  ["vault.kdbx.txt", "kdbx"],
  ["credentials", "credentials"],
  ["credentials.json", "credentials"],
  ["aws_credentials.json", "credentials"],
  ["my-credentials.txt", "credentials"],
  ["gcp.credentials.yaml", "credentials"],
  ["github-token.txt", "token-name"],
  ["token-bucket-design.md", "token-name"],
  ["tokenizer.md", "token-name"],
  ["client_secret.json", "secret-name"],
  ["secrets.yaml", "secret-name"],
  ["Secret-Santa.csv", "secret-name"],
  [".npmrc", "npmrc"],
  ["npmrc.txt", "npmrc"],
  [".npmrc.bak", "npmrc"],
  ["project.npmrc", "npmrc"],
  [".netrc", "netrc"],
  ["_netrc", "netrc"],
  ["netrc.txt", "netrc"],
  ["kubeconfig", "kubeconfig"],
  ["prod-kubeconfig.yml", "kubeconfig"],
  ["kube-config.yaml", "kubeconfig"],
  ["dev.kubeconfig", "kubeconfig"],
  ["auth.json", "auth-json"],
  ["auth.json.txt", "auth-json"],
  ["docker-auth.json", "auth-json"],
  ["AUTH.JSON.bak", "auth-json"],
  // Fix round 2 (Minor 5): a space as the separator, and up to three more extensions after the secret one.
  ["my auth.json", "auth-json"],
  ["copy npmrc.txt", "npmrc"],
  ["old netrc", "netrc"],
  ["my kube config.yaml", "kubeconfig"],
  ["server.pem.bak.txt", "pem"],
  ["tls.key.old.bak", "key"],
  ["cert.pfx.2026.bak.txt", "pfx"],
  ["vault.kdbx.bak.txt", "kdbx"],
  ["auth.json.bak.txt", "auth-json"],
  [".npmrc.old.txt", "npmrc"],
];

const ORDINARY: string[] = [
  "README.md",
  "environment-setup.md",
  "development-environment.md",
  "env-vars-guide.md",
  "dotenv-guide.md",
  "venv-setup.md",
  "envoy.yaml",
  // Fix round 2: "env" inside a word, not at the start of a dotfile, still passes.
  "envelope.txt",
  "inventory.csv",
  "environment.yaml",
  "prevent-outage.md",
  "seven-envs.md",
  "event-log.log",
  "seven.txt",
  "release-notes.txt",
  "changelog.txt",
  "orders.sql",
  "fact_orders.sql",
  "dim_customer.sql",
  "warehouse.sql",
  "keys-and-indexes.sql",
  "primary-keys.sql",
  "foreign_keys.sql",
  "keyboard-shortcuts.md",
  "key-vault-setup.md",
  "monkey.txt",
  "pemberton-report.txt",
  "certificate-rotation-plan.md",
  "p12-format.md",
  "ssh-setup.md",
  "rsa-explained.md",
  "id_card_scan.png",
  "idea.txt",
  "oauth-flow.md",
  "author.json",
  "authors.json",
  "auth.json.md",
  "server.pem.md",
  "netrc-explained.md",
  "npm-install-guide.md",
  "kubernetes-notes.md",
  "notes.txt",
  "sales.csv",
  "customers.tsv",
  "q3-review.csv",
  "model.json",
  "pipeline.yml",
  "schema.yaml",
  "data.xml",
  "index.md",
  "standup-notes.md",
  "screenshot.png",
  "photo.jpg",
  "diagram.webp",
  "anim.gif",
  "network-diagram.png",
  "budget.xlsx",
  // Fix round 2 (Minor 5): a Markdown document about a renamed copy, and near misses with spaces.
  "server.pem.bak.md",
  "auth.json.bak.md",
  "npm install notes.md",
  "kube notes config.md",
  "author notes.json",
];

const b64 = (s: string) => Buffer.from(s).toString("base64");

function refusal(name: string): { status: number; code: string | undefined; message: string } {
  try {
    prepareAttachments([{ name, mediaType: "text/plain", data: b64("hello\n") }]);
  } catch (error) {
    assert.ok(error instanceof DaemonHttpError, String(error));
    return { status: error.status, code: error.code, message: error.message };
  }
  return { status: 200, code: undefined, message: "" };
}

test("secret names corpus: at least 40 secret-file names are refused, each by its rule, and the refusal never echoes the name", () => {
  assert.ok(REFUSED.length >= 40, `${REFUSED.length} refused names`);
  const wrong = REFUSED.filter(([name, id]) => secretNameRule(name)?.id !== id).map(([name, id]) => `${name}: ${secretNameRule(name)?.id} (want ${id})`);
  assert.deepEqual(wrong, []);
  for (const [name] of REFUSED) {
    const r = refusal(name);
    assert.deepEqual([r.status, r.code], [422, "attachment_secret_name"], name);
    // Fixed text from the position and the rule's label only: nothing of the name itself.
    assert.equal(r.message, `Attachment 1 was refused: its name looks like ${secretNameRule(name)!.label}. Secret files are never attached.`, name);
  }
});

test("secret names corpus: at least 40 ordinary document and image names pass", () => {
  assert.ok(ORDINARY.length >= 40, `${ORDINARY.length} ordinary names`);
  const flagged = ORDINARY.filter((name) => secretNameRule(name) !== undefined).map((name) => `${name}: ${secretNameRule(name)!.id}`);
  assert.deepEqual(flagged, []);
});

test("secret names: leading or trailing whitespace and trailing dots are refused as invalid names, before any rule could be dodged", () => {
  for (const name of [" .env.txt", " credentials.json", " auth.json", " kubeconfig.yaml", " id_rsa.txt", "server.pem ", "auth.json.", "notes.txt ", "notes.txt.", " credentials.json", "　id_rsa.txt", "env.txt ", "report.md..."]) {
    const r = refusal(name);
    assert.deepEqual([r.status, r.code], [400, "attachment_name_invalid"], JSON.stringify(name));
  }
  // The rules themselves also match the trimmed name (Windows drops trailing dots and spaces).
  for (const name of [" .env", "server.pem ", "auth.json.", "tls.key. ."]) assert.ok(secretNameRule(name), JSON.stringify(name));
});

test("secret names: full-width and other compatibility spellings are normalised (NFKC) before matching", () => {
  for (const [name, id] of [
    ["．ｅｎｖ", "dotenv"], // ．ｅｎｖ
    ["ｃｒｅｄｅｎｔｉａｌｓ.txt", "credentials"], // ｃｒｅｄｅｎｔｉａｌｓ.txt
    ["server．pem", "pem"], // server．pem
    ["ｉｄ_rsa.txt", "ssh-key"], // ｉｄ_rsa.txt
    ["my‐token.md", "token-name"], // a hyphen variant does not hide the word
  ] as const) {
    assert.equal(secretNameRule(name)?.id, id, JSON.stringify(name));
    assert.deepEqual([refusal(name).status, refusal(name).code], [422, "attachment_secret_name"], JSON.stringify(name));
  }
});

test("secret names: any invisible format character (Unicode Cf), such as a soft hyphen, makes a name invalid", () => {
  for (const name of [".\u00adenv.txt", "cred\u00adentials.json", "notes\u00ad.txt", "a\u180eb.txt", "a\ufff9b.txt", "a\u{e0001}b.txt", "\u0600notes.txt", "id\u200d_rsa.txt"]) {
    const r = refusal(name);
    assert.deepEqual([r.status, r.code], [400, "attachment_name_invalid"], JSON.stringify(name));
  }
  // Letters, accents and emoji are not format characters.
  for (const name of ["café-notes.txt", "Größe.csv", "日本語メモ.md", "notes-🙂.txt", "résumé.md"]) assert.equal(refusal(name).status, 200, name);
});
