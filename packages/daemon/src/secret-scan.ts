/**
 * Deterministic secret checks for attachments, run by the daemon before anything is stored or sent
 * to a model. One list, one place: the names a secret file is usually stored under, and the shapes a
 * secret takes inside text. A match refuses the attachment; the reason names the rule, never the
 * matched text. Images are not scanned (their bytes are not text).
 *
 * The rules are deliberately conservative on names (`*token*` also refuses `tokenizer.md`) and
 * deliberately specific on content (a value must be present: prose that only names `client_secret`
 * or `AccountKey=` without a value passes), so ordinary SQL and Markdown are not refused.
 */

export interface SecretRule {
  /** Stable identifier, for tests and logs. */
  id: string;
  /** Shown to the person: what kind of secret this looks like. Never the matched text. */
  label: string;
  pattern: RegExp;
}

/** File names a secret is usually kept under. Matched against the whole name, case-insensitively. */
export const SECRET_NAME_RULES: readonly SecretRule[] = [
  { id: "dotenv", label: "an environment file (.env*)", pattern: /^\.env/i },
  { id: "pem", label: "a certificate or key file (*.pem)", pattern: /\.pem$/i },
  { id: "key", label: "a key file (*.key)", pattern: /\.key$/i },
  { id: "pfx", label: "a certificate store (*.pfx, *.p12)", pattern: /\.(?:pfx|p12)$/i },
  { id: "ssh-key", label: "an SSH key (id_rsa*, id_ed25519*, id_ecdsa*, id_dsa*)", pattern: /^id_(?:rsa|ed25519|ecdsa|dsa)/i },
  { id: "kdbx", label: "a password database (*.kdbx)", pattern: /\.kdbx$/i },
  { id: "credentials", label: "a credentials file (credentials*)", pattern: /^credentials/i },
  { id: "token-name", label: "a file named like a token (*token*)", pattern: /token/i },
  { id: "secret-name", label: "a file named like a secret (*secret*)", pattern: /secret/i },
  { id: "npmrc", label: "an npm config file (.npmrc)", pattern: /^\.npmrc$/i },
  { id: "netrc", label: "a netrc file (.netrc, _netrc)", pattern: /^[._]netrc$/i },
  { id: "kubeconfig", label: "a kubeconfig file", pattern: /^kubeconfig/i },
  { id: "auth-json", label: "an auth.json file", pattern: /^auth\.json$/i },
];

/** Shapes a secret takes inside text. Each needs a value, not just the word. */
export const SECRET_CONTENT_RULES: readonly SecretRule[] = [
  {
    id: "private-key",
    label: "a private key block",
    pattern: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/,
  },
  { id: "bearer", label: "a bearer token", pattern: /\bBearer\s+[A-Za-z0-9\-._~+/]{20,}=*/i },
  { id: "jwt", label: "a JSON Web Token", pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/ },
  { id: "account-key", label: "a storage account key (AccountKey=)", pattern: /\bAccountKey\s*=\s*[A-Za-z0-9+/]{16,}={0,2}/i },
  {
    id: "shared-access-signature",
    label: "a shared access signature",
    pattern: /\bSharedAccessSignature\s*[=:]\s*\S{12,}|[?&]sig=[A-Za-z0-9%+/=]{16,}/i,
  },
  {
    id: "connection-password",
    label: "a connection string with a password",
    pattern: /(?:^|;)\s*(?:Password|Pwd)\s*=\s*(?!['"]?\s*(?:;|$))[^;\r\n]+/im,
  },
  {
    id: "url-credentials",
    label: "a URL with a user name and password",
    pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@'"]+:[^\s/@'"]+@[^\s/'"]+/i,
  },
  {
    id: "client-secret",
    label: "a client secret (client_secret)",
    pattern: /\bclient[_-]?secret["']?\s*[:=]\s*["']?[A-Za-z0-9_~.\-+/=]{8,}/i,
  },
  { id: "aws-access-key", label: "an AWS access key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  {
    id: "aws-secret-key",
    label: "an AWS secret access key",
    pattern: /\baws_secret_access_key\s*[:=]\s*["']?[A-Za-z0-9/+=]{30,}/i,
  },
  { id: "google-api-key", label: "a Google API key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { id: "gcp-service-account", label: "a cloud service account key", pattern: /"type"\s*:\s*"service_account"/ },
  { id: "github-token", label: "a GitHub token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/ },
  { id: "slack-token", label: "a Slack token", pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}/ },
  { id: "api-secret-key", label: "an API secret key (sk-...)", pattern: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/ },
  { id: "stripe-key", label: "a payment provider live key", pattern: /\b[rs]k_live_[0-9A-Za-z]{20,}/ },
  { id: "azure-client-secret", label: "an Azure client secret", pattern: /\b[A-Za-z0-9_~.-]{3}\dQ~[A-Za-z0-9_~.-]{31,34}\b/ },
  { id: "npm-token", label: "an npm token", pattern: /\bnpm_[A-Za-z0-9]{36}\b/ },
];

/** The rule a file name matches, or undefined. */
export function secretNameRule(name: string): SecretRule | undefined {
  return SECRET_NAME_RULES.find((rule) => rule.pattern.test(name));
}

/** The first rule the text matches, or undefined. */
export function secretContentRule(text: string): SecretRule | undefined {
  return SECRET_CONTENT_RULES.find((rule) => rule.pattern.test(text));
}
