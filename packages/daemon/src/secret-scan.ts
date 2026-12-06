/**
 * Deterministic secret checks for attachments, run by the daemon before anything is stored or sent
 * to a model. One list, one place: the names a secret file is usually stored under, and the shapes a
 * secret takes inside text. A match refuses the attachment; the reason names the rule, never the
 * matched text. Images are not scanned (their bytes are not text).
 *
 * The rules are deliberately conservative on names (`*token*` also refuses `tokenizer.md`) and
 * deliberately specific on content (a value must be present: prose that only names `client_secret`
 * or `AccountKey=` without a value passes), so ordinary SQL and Markdown are not refused.
 *
 * Linear time by construction. The scan runs in the daemon's event loop on up to 200 KB per document,
 * so a rule must not backtrack super-linearly on any input. Every content rule keeps to these:
 * - A repeat is bounded (`{0,16}`, `{1,256}`), or it runs over a class that cannot hold the rule's own
 *   start, so attempts that begin at different places never rescan the same long stretch.
 * - A rule whose start is a character class (not a literal such as `Bearer` or `AccountKey`) begins
 *   with a negative lookbehind for that class, so there is one attempt per run, not one per character.
 * - Adjacent repeats use disjoint classes, and no repeat is nested in another unbounded one.
 * - A trailing "at least n" is written `{n}`: `test()` only needs to know a match exists.
 * `tests/secret-scan-time.test.ts` runs every rule against pathological 200 KB inputs.
 */

export interface SecretRule {
  /** Stable identifier, for tests and logs. */
  id: string;
  /** Shown to the person: what kind of secret this looks like. Never the matched text. */
  label: string;
  pattern: RegExp;
}

/**
 * A renamed copy of a secret file: up to three more extensions after the secret one (`server.pem.txt`,
 * `.npmrc.bak`, `server.pem.bak.txt`). Markdown last is the exception: `auth.json.md` and
 * `server.pem.bak.md` are taken as documents about the file (their content is still scanned).
 */
const COPY_EXT = String.raw`(?:(?:\.[a-z0-9]{1,16}){0,2}\.(?!md$)[a-z0-9]{1,16})?$`;

/**
 * File names a secret is usually kept under, case-insensitively. A name is matched after NFKC
 * normalisation (full-width letters and dots fold to plain ones) with surrounding spaces and trailing
 * dots removed (Windows drops those); the daemon refuses such padded names before this anyway.
 */
export const SECRET_NAME_RULES: readonly SecretRule[] = [
  // Any name starting `.env` (`.envrc`, `.env-prod.txt`, `.env_local.yaml`), and `env` as a name
  // segment (`prod.env`, `env.txt`); not `environment-setup.md` or `envelope.txt`.
  { id: "dotenv", label: "an environment file (.env*, *.env, env.*)", pattern: /^\.env|(?:^|[._-])env(?:\.|$)/i },
  { id: "pem", label: "a certificate or key file (*.pem)", pattern: new RegExp(String.raw`\.pem${COPY_EXT}`, "i") },
  { id: "key", label: "a key file (*.key)", pattern: new RegExp(String.raw`\.key${COPY_EXT}`, "i") },
  { id: "pfx", label: "a certificate store (*.pfx, *.p12)", pattern: new RegExp(String.raw`\.(?:pfx|p12)${COPY_EXT}`, "i") },
  {
    id: "ssh-key",
    label: "an SSH key (id_rsa*, id_ed25519*, id_ecdsa*, id_dsa*)",
    pattern: /(?:^|[^a-z0-9])id_(?:rsa|ed25519|ecdsa|dsa)/i,
  },
  { id: "kdbx", label: "a password database (*.kdbx)", pattern: new RegExp(String.raw`\.kdbx${COPY_EXT}`, "i") },
  { id: "credentials", label: "a credentials file (*credentials*)", pattern: /credentials/i },
  { id: "token-name", label: "a file named like a token (*token*)", pattern: /token/i },
  { id: "secret-name", label: "a file named like a secret (*secret*)", pattern: /secret/i },
  // A space separates as well as `.`, `_` and `-` (`copy npmrc.txt`, `my kube config.yaml`).
  { id: "npmrc", label: "an npm config file (.npmrc)", pattern: new RegExp(String.raw`(?:^|[._\s-])npmrc${COPY_EXT}`, "i") },
  { id: "netrc", label: "a netrc file (.netrc, _netrc)", pattern: new RegExp(String.raw`(?:^|[._\s-])netrc${COPY_EXT}`, "i") },
  { id: "kubeconfig", label: "a kubeconfig file", pattern: /kube[._\s-]?config/i },
  { id: "auth-json", label: "an auth.json file", pattern: new RegExp(String.raw`(?:^|[._\s-])auth\.json${COPY_EXT}`, "i") },
];

/** A name as the rules see it: NFKC-normalised, without surrounding spaces or trailing dots. */
function comparableName(name: string): string {
  return name.normalize("NFKC").trim().replace(/[.\s]+$/u, "");
}

/** Shapes a secret takes inside text. Each needs a value, not just the word. */
export const SECRET_CONTENT_RULES: readonly SecretRule[] = [
  {
    id: "private-key",
    label: "a private key block",
    pattern: /-----BEGIN (?:[A-Z0-9]{1,24} ){0,4}PRIVATE KEY(?: BLOCK)?-----/,
  },
  {
    id: "bearer",
    label: "a bearer token",
    // The token is on the same line, 20+ token characters, and holds a digit: prose such as
    // "Bearer authentication_handler_class", "Bearer AuthenticationHandler" or "Bearer" at the end of a
    // line passes. The digit lookahead's class has no digit, so it scans each token once.
    pattern: /\b[Bb][Ee][Aa][Rr][Ee][Rr][ \t]{1,16}(?=[A-Za-z._~+/-]{0,256}\d)[A-Za-z0-9._~+/-]{20}/,
  },
  {
    id: "jwt",
    label: "a JSON Web Token",
    // One attempt per run of segment characters (the lookbehind), and a segment's repeat stops at the
    // `.` it needs, so each segment is scanned at most twice. (`\b` let `eyJ-eyJ-...` start everywhere.)
    pattern: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8}/,
  },
  {
    id: "account-key",
    label: "a storage account key (AccountKey=)",
    pattern: /\bAccountKey["']?\s{0,16}[:=]\s{0,16}["']?[A-Za-z0-9+/]{16}/i,
  },
  {
    id: "shared-access-signature",
    label: "a shared access signature",
    pattern: /\bSharedAccessSignature\s{0,16}[=:]\s{0,16}\S{12}|[?&]sig=[A-Za-z0-9%+/=]{16}/i,
  },
  {
    id: "connection-password",
    label: "a connection string with a password",
    // Only on a line that is a connection string: it also names a server, database or user ID
    // (`Server=`, `Data Source=`, `Host=`, `Database=`, `Initial Catalog=`, `dbname=`, `User ID=`,
    // `Uid=`, `Username=`). `/m` scopes that to the line. The value must be one. Quoted values count
    // (`Password="..."`, `'...'`, `\"...\"` inside JSON, ODBC `{...}`). Not a password: an empty value,
    // empty quotes or braces, a quote that only closes the surrounding string (`...;Password="}` in
    // JSON, `Password=" providerName=` in XML), an SQL parameter (`@p`), NULL, a `<placeholder>` or a
    // `${VARIABLE}`. So `SET password = HASHBYTES(...)` and `pwd = /srv/app` on lines of their own pass.
    // Nor is code on one line: a bind parameter (`$1`, `?`, `:pwd`), a function call (`HASHBYTES(`,
    // `os.getenv(`), `os.environ` or `process.env`, or a keyword argument naming a variable
    // (`password=password)`). `Pwd=` counts only in a `;`-delimited string (ODBC, ADO.NET): libpq says
    // `password=`, and `pwd=/srv/app` in a key=value log line is a directory. `(?![ \t])` makes the
    // spaces after `=` all count, so the exclusions see the value, not a space before it.
    // Attempts start only at a line start (`^` with `/m`), and each scans its own line.
    pattern:
      /^(?=[^\r\n]*?(?:^|[;\s"'{])(?:Server|Data Source|Host|Address|Database|Initial Catalog|dbname|User ?ID|Uid|Username)[ \t]{0,16}=)[^\r\n]*?(?:(?:^|[;\s"'{])Password|(?:^|[;"'{])[ \t]{0,16}Pwd)[ \t]{0,16}=[ \t]{0,16}(?![ \t])(?!\\?['"][ \t]*\\?['"]|\{[ \t]*\}|\\?['"`](?=\s|[,;)}\]>/]|$)|;|$|@\w|NULL\b|<[^<>\r\n]{0,256}>|\$\{|\$\d|\?(?=[\s;,)]|$)|:[A-Za-z_]\w{0,63}(?=[\s;,)]|$)|(?:os\.environ|process\.env)\b|[A-Za-z_][\w.]{0,63}[ \t]{0,16}\(|[A-Za-z_]\w{0,63}[ \t]{0,16}[,)])[^;\r\n]/im,
  },
  {
    id: "url-credentials",
    label: "a URL with a user name and password",
    // One attempt per scheme run (the lookbehind; `\b` let `a.a.a...` start at every letter), a scheme
    // of at most 32 characters, and user and password of at most 256.
    pattern: /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{0,31}:\/\/[^\s/:@'"]{1,256}:[^\s/@'"]{1,256}@[^\s/'"]/i,
  },
  {
    id: "client-secret",
    label: "a client secret (client_secret)",
    pattern: /\bclient[_-]?secret["']?\s{0,16}[:=]\s{0,16}["']?[A-Za-z0-9_~.\-+/=]{8}/i,
  },
  { id: "aws-access-key", label: "an AWS access key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  {
    id: "aws-secret-key",
    label: "an AWS secret access key",
    // Any spelling of the key (`aws_secret_access_key`, `AWS-SECRET-ACCESS-KEY`, `awsSecretAccessKey`),
    // quoted or not, before `:` or `=` (JSON, YAML, ini, env).
    pattern: /(?<![A-Za-z0-9])aws[_-]?secret[_-]?access[_-]?key["']?\s{0,16}[:=]\s{0,16}["']?[A-Za-z0-9/+=]{30}/i,
  },
  { id: "google-api-key", label: "a Google API key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { id: "gcp-service-account", label: "a cloud service account key", pattern: /"type"\s{0,16}:\s{0,16}"service_account"/ },
  {
    id: "github-token",
    label: "a GitHub token",
    // The repeats end where the token's run ends (`_` or a non-word character), and another token's
    // start cannot sit inside that run, so each run is scanned once.
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/,
  },
  { id: "slack-token", label: "a Slack token", pattern: /\bxox[abposr]-[A-Za-z0-9-]{10}/ },
  { id: "api-secret-key", label: "an API secret key (sk-...)", pattern: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20}/ },
  { id: "stripe-key", label: "a payment provider live key", pattern: /\b[rs]k_live_[0-9A-Za-z]{20}/ },
  {
    id: "azure-client-secret",
    label: "an Azure client secret",
    // Explicit boundaries: a secret may start or end with `~`, `.` or `-`, where `\b` does not hold.
    pattern: /(?<![A-Za-z0-9_~.-])[A-Za-z0-9_~.-]{3}\dQ~[A-Za-z0-9_~.-]{31,34}(?![A-Za-z0-9_~.-])/,
  },
  { id: "npm-token", label: "an npm token", pattern: /\bnpm_[A-Za-z0-9]{36}\b/ },
];

/** The rule a file name matches, or undefined. */
export function secretNameRule(name: string): SecretRule | undefined {
  const comparable = comparableName(name);
  return SECRET_NAME_RULES.find((rule) => rule.pattern.test(comparable));
}

/** The first rule the text matches, or undefined. */
export function secretContentRule(text: string): SecretRule | undefined {
  return SECRET_CONTENT_RULES.find((rule) => rule.pattern.test(text));
}
