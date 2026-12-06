/**
 * The secret-file and secret-content rules attachments are checked against. Every fake secret is
 * assembled at run time from harmless pieces, so this file itself holds no string a secret scanner
 * would flag.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { SECRET_CONTENT_RULES, SECRET_NAME_RULES, secretContentRule, secretNameRule } from "../packages/daemon/src/index.ts";

const rep = (s: string, n: number) => s.repeat(n);
const join = (...parts: string[]) => parts.join("");

test("secret names: each secret-file pattern is refused, case-insensitively", () => {
  const cases: Array<[string, string]> = [
    [".env", "dotenv"],
    [".ENV.local", "dotenv"],
    [".env.production", "dotenv"],
    ["server.pem", "pem"],
    ["tls.KEY", "key"],
    ["cert.pfx", "pfx"],
    ["cert.p12", "pfx"],
    ["id_rsa", "ssh-key"],
    ["id_rsa.pub", "ssh-key"],
    ["id_ed25519", "ssh-key"],
    ["vault.kdbx", "kdbx"],
    ["credentials", "credentials"],
    ["credentials.json", "credentials"],
    ["github-token.txt", "token-name"],
    ["MyTokens.csv", "token-name"],
    ["client_secret.json", "secret-name"],
    ["secrets.yaml", "secret-name"],
    [".npmrc", "npmrc"],
    [".netrc", "netrc"],
    ["_netrc", "netrc"],
    ["kubeconfig", "kubeconfig"],
    ["kubeconfig.yaml", "kubeconfig"],
    ["auth.json", "auth-json"],
  ];
  for (const [name, id] of cases) assert.equal(secretNameRule(name)?.id, id, name);
  assert.equal(new Set(cases.map(([, id]) => id)).size, SECRET_NAME_RULES.length, "every name rule is exercised");
});

test("secret names: ordinary document and image names pass", () => {
  for (const name of [
    "orders.sql",
    "README.md",
    "notes.txt",
    "sales.csv",
    "model.json",
    "pipeline.yml",
    "screenshot.png",
    "environment-setup.md", // not a dotfile
    "keys-and-indexes.sql", // "key" only as an extension
    "monkey.txt",
    "auth.json.md", // another file about auth.json
  ]) {
    assert.equal(secretNameRule(name), undefined, name);
  }
});

/** One fake per content rule, built from pieces. */
const FAKES: Record<string, string> = {
  "private-key": join("-----BEGIN ", "RSA PRIVATE KEY-----\n", rep("A", 64), "\n-----END ", "RSA PRIVATE KEY-----"),
  bearer: join("Authorization: ", "Bearer ", rep("abcDEF123", 4)),
  jwt: join("token=", "eyJ", rep("a", 12), ".", "eyJ", rep("b", 12), ".", rep("c", 16)),
  "account-key": join("DefaultEndpointsProtocol=https;AccountName=acme;", "AccountKey=", rep("Zm9vYmFy", 4), "=="),
  "shared-access-signature": join("https://acme.blob.core.windows.net/c?sv=2024&", "sig=", rep("AbCd1234", 4)),
  "connection-password": join("Server=tcp:db.example.test;Database=dw;User Id=etl;", "Password=", "Hunter2-not-real;"),
  "url-credentials": join("postgres://", "etl:", "pass", "word@db.example.test/dw"),
  "client-secret": join('{"client_', 'secret": "', rep("x7Y", 6), '"}'),
  "aws-access-key": join("AK", "IA", rep("ABCD2345", 2)),
  "aws-secret-key": join("aws_secret_", "access_key = ", rep("aB3/", 10)),
  "google-api-key": join("AI", "za", rep("Ab3_", 8), "xyz"),
  "gcp-service-account": join('{"type": "service_', 'account", "project_id": "acme"}'),
  "github-token": join("gh", "p_", rep("a1B2", 9)),
  "slack-token": join("xo", "xb-", rep("1234-", 3), "abcdef"),
  "api-secret-key": join("s", "k-", rep("abcd1234", 3)),
  "stripe-key": join("sk", "_live_", rep("a1B2", 6)),
  "azure-client-secret": join("abc", "8Q~", rep("aB3_", 8), "x"),
  "npm-token": join("np", "m_", rep("a1B2", 9)),
};

test("secret content: each content rule refuses its fake, and the rule's label never quotes it", () => {
  for (const rule of SECRET_CONTENT_RULES) {
    const fake = FAKES[rule.id];
    assert.ok(fake, `a fake for ${rule.id}`);
    const hit = secretContentRule(`Some notes.\n${fake}\nMore notes.`);
    assert.equal(hit?.id, rule.id, `${rule.id}: ${hit?.id}`);
    assert.ok(!hit!.label.includes(fake), rule.id);
  }
});

const ORDINARY_SQL = `-- Orders fact, one row per order line.
-- See https://learn.microsoft.com/sql/t-sql/statements/create-table-transact-sql for the syntax.
CREATE TABLE gold.fact_orders (
  order_line_sk  BIGINT       NOT NULL,
  customer_sk    INT          NOT NULL,
  token_count    INT          NULL,     -- a column named token is not a token
  password_hash  VARBINARY(64) NULL,
  secret_flag    BIT          NOT NULL DEFAULT 0,
  CONSTRAINT pk_fact_orders PRIMARY KEY (order_line_sk)
);
GO
CREATE OR ALTER PROCEDURE silver.usp_load_orders @Password NVARCHAR(10) = NULL AS
BEGIN
  SET NOCOUNT ON;
  UPDATE dbo.users SET password_hash = HASHBYTES('SHA2_256', @Password) WHERE user_id = 1;
  SELECT o.order_id, c.customer_key, o.amount * 0.2 AS risk_adjusted
  FROM silver.orders AS o
  JOIN gold.dim_customer AS c ON c.customer_sk = o.customer_sk
  WHERE o.status <> 'VOID' AND o.email LIKE '%@%';
END;`;

const ORDINARY_MARKDOWN = `# Connecting to the warehouse

Use a managed identity. Never paste a key here.

- The storage connection string has the form \`AccountKey=<your key>\`; keep it in Key Vault.
- Set \`client_secret\` in Key Vault, not in this repo.
- A Bearer token is fetched by \`az account get-access-token\` at run time.
- Shared access signatures (SAS) expire after an hour.
- Passwords: rotate every 90 days. Password = see the vault.
- http://localhost:8080/docs and https://example.test/path?x=1
- JSON Web Tokens start with eyJ; ours are short-lived.
- The tokenizer splits text; sk-learn is a library name.

| table | grain |
| --- | --- |
| fact_orders | order line |
`;

test("secret content: ordinary SQL, Markdown, CSV, YAML and JSON pass (false-positive checks)", () => {
  for (const [label, text] of [
    ["sql", ORDINARY_SQL],
    ["markdown", ORDINARY_MARKDOWN],
    ["csv", "order_id,customer,amount,token\n1,Acme,10.50,abc\n2,Beta,20.00,def\n"],
    ["yaml", "schema_version: 1\nclient_id: acme\nfabric:\n  environments:\n    dev: { workspace: Acme-Dev, tier: nonprod }\n"],
    ["json", '{"name": "acme", "secret": false, "type": "warehouse", "password_policy": "vault"}'],
  ] as const) {
    const hit = secretContentRule(text);
    assert.equal(hit, undefined, `${label} flagged as ${hit?.id}`);
  }
});
