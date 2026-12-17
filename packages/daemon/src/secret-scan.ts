import { SECRET_CONTENT_RULES, type SecretRule } from "@coop/runtime";

export { SECRET_CONTENT_RULES };
export type { SecretRule };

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

/** The rule a file name matches, or undefined. */
export function secretNameRule(name: string): SecretRule | undefined {
  const comparable = comparableName(name);
  return SECRET_NAME_RULES.find((rule) => rule.pattern.test(comparable));
}

/** The first rule the text matches, or undefined. */
export function secretContentRule(text: string): SecretRule | undefined {
  return SECRET_CONTENT_RULES.find((rule) => rule.pattern.test(text));
}
