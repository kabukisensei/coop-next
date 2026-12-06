/**
 * Slice 1c fix round 1: the secret-content rules against a corpus. Ordinary SQL, Markdown, logs, JSON
 * and YAML pass; secrets in realistic shapes (JSON, YAML, quoted, ini, env-style, connection strings,
 * PEM, JWT, SAS) are refused, and the refusal never echoes any part of the secret. Every fake secret is
 * assembled at run time from harmless pieces, so this file holds no string a secret scanner would flag.
 * What the rules cannot catch (encoded or split secrets, say) is listed in docs/DESIGN.md 4.7.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { DaemonHttpError, prepareAttachments, secretContentRule, SECRET_CONTENT_RULES } from "../packages/daemon/src/index.ts";

const rep = (s: string, n: number) => s.repeat(n);
const join = (...parts: string[]) => parts.join("");

/** Ordinary documents that name passwords, tokens and keys without holding one. */
const ACCEPTED: Array<[string, string]> = [
  ["sql: multi-line UPDATE hashing a parameter", "UPDATE dbo.users\nSET\n  password = HASHBYTES('SHA2_256', @p)\nWHERE user_id = 1;"],
  ["sql: WHERE on its own line with a parameter", "SELECT user_id\nFROM dbo.users\nWHERE\n  password = @pwd;"],
  ["sql: empty quoted password", "UPDATE dbo.users SET\npassword = ''\nWHERE disabled = 1;"],
  ["sql: password set to NULL", "UPDATE dbo.users SET\n  password = NULL\nWHERE user_id = 7;"],
  ["sql: ALTER LOGIN with a parameter", "ALTER LOGIN etl WITH\nPASSWORD = @NewPassword;"],
  ["sql: CREATE TABLE with password columns", "CREATE TABLE dbo.users (\n  user_id INT,\n  password_hash VARBINARY(64),\n  password_salt VARBINARY(16)\n);"],
  ["log: pwd on its own line", "2026-12-01 10:00:01 INFO build started\npwd = /srv/app\n2026-12-01 10:00:02 INFO build done"],
  ["log: shell trace", "+ cd /srv/app\n+ pwd=$(pwd)\n+ echo $pwd\n/srv/app"],
  ["markdown: password pointer on its own line", "# Warehouse\n\nPassword = see Key Vault\n\nNever paste it here."],
  ["markdown: bearer prose (snake case)", "Configure the Bearer authentication_handler_class in settings.py."],
  ["markdown: bearer prose (rotation)", "Bearer tokens_must_be_rotated every day; see the runbook."],
  // Fix round 2: PascalCase or camelCase words after "Bearer", and a word on the next line, are prose.
  ["markdown: bearer prose (PascalCase)", "Configure the Bearer AuthenticationHandler in settings.py."],
  ["markdown: bearer prose (camelCase)", "Pass a Bearer accessTokenFromKeyVault."],
  ["markdown: bearer prose (next line)", "Supported schemes: Basic, Bearer\nMicrosoft.Identity.Web handles auth."],
  ["markdown: bearer placeholder", "Send `Authorization: Bearer <access-token>` with every request."],
  ["markdown: AccountKey placeholder", "The storage connection string has the form `AccountKey=<your key>`; keep it in Key Vault."],
  ["markdown: Entra secret shape described", "Entra client secrets look like abc8Q~... and expire after 6 months."],
  ["markdown: public key and certificate blocks", "-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkq\n-----END PUBLIC KEY-----\n-----BEGIN CERTIFICATE-----\nMIIC\n-----END CERTIFICATE-----"],
  ["json: empty aws secret", '{"aws_access_key_id": "", "aws_secret_access_key": ""}'],
  ["json: bearer scheme", '{"securitySchemes": {"bearerAuth": {"type": "http", "scheme": "bearer", "bearerFormat": "JWT"}}}'],
  ["json: env placeholder", '{"ConnectionStrings": {"Dw": "Server=db.example.test;Database=dw;User Id=etl;Password=${DW_PASSWORD}"}}'],
  ["connection string: no password (managed identity)", "Server=tcp:db.example.test,1433;Database=dw;Authentication=Active Directory Default;"],
  ["connection string: empty password", "Server=db.example.test;Database=dw;User Id=etl;Password=;"],
  ["connection string: empty quoted password", 'Server=db.example.test;Database=dw;User Id=etl;Password="";'],
  ["connection string: placeholder password", "Driver={ODBC Driver 18 for SQL Server};Server=db.example.test;Uid=etl;Pwd=<password>;"],
  ["yaml: env-var reference", "database:\n  host: db.example.test\n  password: ${DB_PASSWORD}\n"],
  ["python: password from the environment", 'import os\npassword = os.environ["DB_PASSWORD"]\nconnect(host="db", password=password)'],
  ["csv: password columns", "user_id,password_reset_count,last_password_change\n1,3,2026-11-01\n"],
  ["log: AccountKey rotation", "2026-12-01 WARN AccountKey rotation scheduled for storage account acme-dev"],
  ["url: short sig parameter", "https://example.test/path?sig=abc&x=1"],
  ["ini: no secrets", "[default]\nregion = westeurope\noutput = json\n"],
  ["markdown: client_secret named", "Set `client_secret` in Key Vault, not in this repo. Rotate `aws_secret_access_key` yearly."],
  ["sql: user and password parameters on one line", "EXEC dbo.usp_create_login @Server = N'db', @Password = @pw;"],
  // Fix round 2: empty values in their quoted, escaped and braced spellings are still not passwords.
  ["connection string: empty single-quoted password", "Server=db.example.test;Database=dw;User Id=etl;Password='';"],
  ["connection string: empty ODBC braces", "Driver={ODBC Driver 18 for SQL Server};Server=db;Uid=etl;Pwd={};"],
  ["json: empty escaped quotes", '{"Dw": "Server=db;Database=dw;User Id=etl;Password=\\"\\";"}'],
  ["json: value ends the JSON string", '{"Dw": "Server=db;Database=dw;User Id=etl;Password="}'],
  ["json: value ends the JSON string, more keys follow", '{"Dw": "Server=db;Database=dw;User Id=etl;Password=", "Timeout": 30}'],
  // Fix round 2 (Minor 4): one-line SQL with parameters or a function, Python keyword calls, key=value logs.
  ["sql: one-line UPDATE hashing a parameter", "UPDATE dbo.users SET username = @u, password = HASHBYTES('SHA2_256', @p) WHERE id = 1;"],
  ["sql: positional parameters", "SELECT * FROM users WHERE username = $1 AND password = $2;"],
  ["sql: question-mark parameters", "SELECT id FROM users WHERE username = ? AND password = ?;"],
  ["sql: named parameters", "SELECT id FROM users WHERE username = :user AND password = :pwd;"],
  ["python: keyword call with the environment", 'connect(port=5432, host="db", password=os.environ["DB_PASSWORD"])'],
  ["python: keyword call with variables", "psycopg2.connect(host=host, dbname=db, user=user, password=password)"],
  ["python: keyword call with getenv", 'pyodbc.connect(server=srv, uid=usr, pwd=os.getenv("DB_PWD"))'],
  ["js: password from process.env", "const dsn = `host=db dbname=dw user=etl password=` + process.env.PGPASSWORD;\nconst cfg = { host: 'db', password: process.env.PGPASSWORD };"],
  ["log: key=value line with pwd", "2026-12-01 INFO host=build-01 pwd=/srv/app status=ok"],
  ["connection string: empty quotes after a space", "Server=db.example.test;Database=dw;User Id=etl;Password= '';"],
  ["log: key=value line with a Windows pwd", "2026-12-01 INFO host=build-01 pwd=C:\\build\\app status=ok"],
  ["xml: empty password before the next attribute", '<add name="Dw" connectionString="Server=db;Database=dw;User Id=etl;Password=" providerName="System.Data.SqlClient" />'],
  ["python: empty connection-string password in single quotes", "conn = 'Server=db;Database=dw;User Id=etl;Password='\nconn += secret_from_vault()"],
];

/** [rule id, document, the secret value it holds]. */
const AWS_SECRET = rep("aB3/", 10);
const ACCOUNT_KEY = join(rep("Zm9vYmFy", 4), "==");
const PASSWORD = join("Hunter2", "-not-real");
const JWT = join("eyJ", rep("a", 12), ".", "eyJ", rep("b", 12), ".", rep("c", 16));
const AZURE_LEADING_TILDE = join("~bC", "8Q~", rep("aB3_", 7), "xy-");
const AZURE_TRAILING_DOT = join("abc", "8Q~", rep("Zx9-", 8), ".");
const REFUSED: Array<[string, string, string]> = [
  ["private-key", join("-----BEGIN ", "OPENSSH PRIVATE KEY-----\n", rep("b3Blbn", 10), "\n-----END ", "OPENSSH PRIVATE KEY-----"), rep("b3Blbn", 10)],
  ["private-key", join("-----BEGIN ", "EC PRIVATE KEY-----\n", rep("MHcCAQ", 8), "\n-----END ", "EC PRIVATE KEY-----"), rep("MHcCAQ", 8)],
  ["bearer", join('curl -H "Authorization: ', "Bearer ", "abc.DEF-123_xyz~987+/abc", '=" https://api.example.test'), "abc.DEF-123_xyz~987+/abc"],
  ["bearer", join("GET /v1/items HTTP/1.1\nauthorization: ", "bearer ", rep("7f3a9c2e", 4)), rep("7f3a9c2e", 4)],
  ["jwt", join('{"id_token": "', JWT, '"}'), JWT],
  ["account-key", join('{"AccountName": "acme", "', "AccountKey", '": "', ACCOUNT_KEY, '"}'), ACCOUNT_KEY],
  ["account-key", join("AccountKey", '="', ACCOUNT_KEY, '"'), ACCOUNT_KEY],
  ["account-key", join("DefaultEndpointsProtocol=https;AccountName=acme;", "AccountKey=", ACCOUNT_KEY, ";EndpointSuffix=core.windows.net"), ACCOUNT_KEY],
  ["shared-access-signature", join("https://acme.blob.core.windows.net/c/f.csv?sv=2024-01-01&ss=b&", "sig=", rep("AbCd1234", 4), "%3D"), rep("AbCd1234", 4)],
  ["shared-access-signature", join("BlobEndpoint=https://acme.blob.core.windows.net/;", "SharedAccessSignature=", "sv=2024&sig=", rep("Xy9z", 6)), rep("Xy9z", 6)],
  ["connection-password", join("Server=tcp:db.example.test,1433;Initial Catalog=dw;User ID=etl;", "Password=", PASSWORD, ";"), PASSWORD],
  ["connection-password", join('{"ConnectionStrings": {"Dw": "Data Source=db;Initial Catalog=dw;User Id=etl;', "Pwd=", PASSWORD, '"}}'), PASSWORD],
  ["connection-password", join("host=db.example.test port=5432 dbname=dw user=etl ", "password=", PASSWORD), PASSWORD],
  ["connection-password", join("dw:\n  connection: Server=db.example.test;Database=dw;Uid=etl;", "PWD=", PASSWORD, "\n"), PASSWORD],
  ["connection-password", join("Server=db.example.test;Database=dw;User Id=etl;", "Password='", PASSWORD, "';"), PASSWORD],
  // Fix round 2: double- and single-quoted values, ODBC braces and connection strings inside JSON.
  ["connection-password", join("Server=db.example.test;Database=dw;User Id=etl;", 'Password="', PASSWORD, '";'), PASSWORD],
  ["connection-password", join("Data Source=db;Initial Catalog=dw;User ID=etl;", 'password="', PASSWORD, '"'), PASSWORD],
  ["connection-password", join("Driver={ODBC Driver 18 for SQL Server};Server=db;Uid=etl;", 'Pwd="', PASSWORD, '";'), PASSWORD],
  ["connection-password", join("Driver={ODBC Driver 18 for SQL Server};Server=db;UID=etl;", "PWD={", PASSWORD, "};"), PASSWORD],
  ["connection-password", join("host=db.example.test port=5432 dbname=dw user=etl ", 'password="', PASSWORD, '"'), PASSWORD],
  ["connection-password", join("host=db.example.test dbname=dw user=etl ", "password='", PASSWORD, "' sslmode=require"), PASSWORD],
  ["connection-password", join('{"ConnectionStrings": {"Dw": "Server=db;Database=dw;User Id=etl;', 'Password=\\"', PASSWORD, '\\";"}}'), PASSWORD],
  ["connection-password", join('{\n  "dw": "Data Source=db;Initial Catalog=dw;User Id=etl;', "Password='", PASSWORD, "'\"\n}"), PASSWORD],
  ["connection-password", join('  <add name="Dw" connectionString="Server=db;Database=dw;User Id=etl;', "Password=", PASSWORD, '" />'), PASSWORD],
  // Fix round 2 (Minor 4): still refused next to the new exclusions.
  ["connection-password", join("Server=db.example.test; Database=dw; Uid=etl; ", "Pwd=", PASSWORD, ";"), PASSWORD],
  ["connection-password", join("Pwd=", PASSWORD, ";Server=db.example.test;Uid=etl;"), PASSWORD],
  ["connection-password", join("host=db.example.test dbname=dw user=etl ", "password=", PASSWORD, ", sslmode=require"), PASSWORD],
  ["url-credentials", join("mssql://", "etl:", PASSWORD, "@db.example.test:1433/dw"), PASSWORD],
  ["url-credentials", join('DATABASE_URL="postgres://', "etl:", PASSWORD, '@db.example.test/dw"'), PASSWORD],
  ["client-secret", join("auth:\n  client_id: acme\n  ", "client_", "secret: ", rep("x7Y", 8), "\n"), rep("x7Y", 8)],
  ["client-secret", join('{"client', "Secret", '": "', rep("Qw3", 8), '"}'), rep("Qw3", 8)],
  ["aws-access-key", join("[default]\naws_access_key_id = ", "AK", "IA", rep("ABCD2345", 2), "\n"), join("AK", "IA", rep("ABCD2345", 2))],
  ["aws-secret-key", join('{"aws_', "secret_access_key", '": "', AWS_SECRET, '"}'), AWS_SECRET],
  ["aws-secret-key", join("aws_", "secret_access_key: ", AWS_SECRET, "\n"), AWS_SECRET],
  ["aws-secret-key", join("[default]\nregion = eu-west-1\naws_", "secret_access_key = ", AWS_SECRET, "\n"), AWS_SECRET],
  ["aws-secret-key", join("export AWS-", "SECRET-ACCESS-KEY=", AWS_SECRET), AWS_SECRET],
  ["aws-secret-key", join("TF_VAR_aws", "SecretAccessKey = '", AWS_SECRET, "'"), AWS_SECRET],
  ["google-api-key", join('{"apiKey": "', "AI", "za", rep("Ab3_", 8), 'xyz"}'), join("AI", "za", rep("Ab3_", 8), "xyz")],
  ["gcp-service-account", join('{"type": "service_', 'account", "project_id": "acme", "private_key_id": "', rep("9f8e7d6c", 5), '"}'), rep("9f8e7d6c", 5)],
  ["github-token", join("//npm.pkg.github.com/:_authToken=", "gh", "p_", rep("a1B2", 9)), join("gh", "p_", rep("a1B2", 9))],
  ["slack-token", join("SLACK_BOT=", "xo", "xb-", rep("1234-", 3), "abcdef"), join("xo", "xb-", rep("1234-", 3), "abcdef")],
  ["api-secret-key", join("OPENAI_API_KEY=", "s", "k-proj-", rep("abcd1234", 3)), join("s", "k-proj-", rep("abcd1234", 3))],
  ["stripe-key", join("STRIPE_KEY=", "sk", "_live_", rep("a1B2", 6)), join("sk", "_live_", rep("a1B2", 6))],
  ["azure-client-secret", join('{"secretText": "', AZURE_LEADING_TILDE, '"}'), AZURE_LEADING_TILDE],
  ["azure-client-secret", join("AZURE_CLIENT_", "SECRET=", AZURE_TRAILING_DOT, "\n"), AZURE_TRAILING_DOT],
  ["npm-token", join("//registry.npmjs.org/:_authToken=", "np", "m_", rep("a1B2", 9)), join("np", "m_", rep("a1B2", 9))],
];

function refusal(text: string): { status: number; code: string | undefined; message: string } {
  try {
    prepareAttachments([{ name: "notes.txt", mediaType: "text/plain", data: Buffer.from(text).toString("base64") }]);
  } catch (error) {
    assert.ok(error instanceof DaemonHttpError, String(error));
    return { status: error.status, code: error.code, message: error.message };
  }
  return { status: 200, code: undefined, message: "" };
}

test("secret content corpus: at least 25 ordinary SQL, Markdown, log, JSON and YAML documents pass", () => {
  assert.ok(ACCEPTED.length >= 25, `${ACCEPTED.length} ordinary documents`);
  const flagged = ACCEPTED.filter(([, text]) => secretContentRule(text)).map(([label, text]) => `${label}: ${secretContentRule(text)!.id}`);
  assert.deepEqual(flagged, []);
  for (const [label, text] of ACCEPTED) assert.equal(refusal(text).status, 200, label);
});

test("secret content corpus: at least 25 secrets in realistic shapes are refused, each by its rule", () => {
  assert.ok(REFUSED.length >= 25, `${REFUSED.length} secrets`);
  const wrong = REFUSED.filter(([id, text]) => secretContentRule(text)?.id !== id).map(([id, text]) => `${id}: ${secretContentRule(text)?.id} for ${JSON.stringify(text.slice(0, 40))}`);
  assert.deepEqual(wrong, []);
  assert.deepEqual(
    SECRET_CONTENT_RULES.map((r) => r.id).filter((id) => !REFUSED.some(([used]) => used === id)),
    [],
    "every content rule has a corpus case",
  );
});

test("secret content corpus: the refusal never echoes any part of the secret", () => {
  for (const [id, text, secret] of REFUSED) {
    const r = refusal(`Notes.\n${text}\nMore notes.`);
    assert.deepEqual([r.status, r.code], [422, "attachment_secret_content"], id);
    const rule = SECRET_CONTENT_RULES.find((x) => x.id === id)!;
    assert.equal(r.message, `Attachment 1 was refused: it seems to hold ${rule.label}. Remove the secret and attach it again.`, id);
    // No six characters in a row of the secret appear in what the person (or a log) is shown.
    for (let i = 0; i + 6 <= secret.length; i++) {
      assert.ok(!r.message.includes(secret.slice(i, i + 6)), `${id}: the refusal holds ${JSON.stringify(secret.slice(i, i + 6))}`);
    }
  }
});

test("secret content: every rule scans a 200 KB single-line document in bounded time (no catastrophic backtracking)", () => {
  for (const line of [
    rep("Server=db;Password=;", 10_000),
    rep("Bearer abcdefghijklmnopqrstuvwxyz ", 6_000),
    rep("a", 200_000),
    rep("aws_secret_access_key: ", 8_000),
    rep("abc8Q~", 33_000),
    // Fix round 2: a token run with no digit after "Bearer" (quadratic before).
    "Bearer " + rep("a", 199_990),
    "Bearer " + rep("A", 199_990),
  ]) {
    const started = performance.now();
    for (const rule of SECRET_CONTENT_RULES) rule.pattern.test(line);
    assert.ok(performance.now() - started < 3_000, `${line.slice(0, 20)}...: ${Math.round(performance.now() - started)} ms`);
  }
});
