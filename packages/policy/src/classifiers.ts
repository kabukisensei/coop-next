import path from "node:path";
import type { ResolvedScope } from "@coop/config";
import type { ClassificationResult } from "./types.ts";

/** Secret file patterns ported verbatim from coop-guardrails. */
const SECRET_PATTERNS: RegExp[] = [
  /(^|[\\/])\.env($|\.(?!example$).*$)/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /(^|[\\/])id_(rsa|ed25519)(\.pub)?$/i,
  /(^|[\\/])credentials(\.[^\\/]+)?$/i,
  /(^|[\\/])\.npmrc$/i,
  /(^|[\\/])secrets\.[^\\/]+$/i,
  // Additions for an Azure / Windows shop (not in coop-guardrails): certificate bundles, the other SSH
  // key types and PuTTY keys, stored git and HTTP credentials, publish profiles, Azure Functions local
  // settings, the Azure CLI / MSAL token caches, and kubectl and docker credentials.
  /\.(pfx|ppk|publishsettings|pubxml\.user)$/i,
  /(^|[\\/])id_(ecdsa|dsa|ecdsa_sk|ed25519_sk)(\.pub)?$/i,
  /(^|[\\/])(\.git-credentials|[._]netrc|\.pgpass|local\.settings\.json)$/i,
  /(^|[\\/])(msal_token_cache\.(json|bin)|accessTokens\.json|service_principal_entries\.json)$/i,
  /(^|[\\/])\.kube[\\/]config$/i,
  /(^|[\\/])\.docker[\\/]config\.json$/i,
];

/** Source file extensions that require lineage check before edit and cannot be committed. */
const LINEAGE_EXTENSIONS = new Set([".sql", ".tmdl", ".dax", ".bim"]);

/** Characters a plain shell word may contain: nothing the shell expands, splits on or redirects. */
const SAFE_WORD_CHAR = /^[A-Za-z0-9_.\/:=@%+,-]$/;

/**
 * The words of `command` if it is one simple command and nothing more: plain words of
 * SAFE_WORD_CHAR separated by spaces, plus '…' / "…" strings of the same characters and spaces.
 * Anything else (`$`, backticks, `\\`, `!`, `#`, `; & | < > ( ) { }`, globs, `~`, tabs, newlines,
 * an unterminated quote) gives `undefined`, and the caller must not treat the command as a read.
 */
export function simpleWords(command: string): string[] | undefined {
  const words: string[] = [];
  let word: string | undefined;
  let quote: string | undefined;
  for (const ch of command) {
    if (quote === undefined && (ch === "'" || ch === '"')) {
      quote = ch;
      word ??= "";
    } else if (ch === quote) {
      quote = undefined;
    } else if (ch === " " && quote === undefined) {
      if (word !== undefined) words.push(word);
      word = undefined;
    } else if (SAFE_WORD_CHAR.test(ch) || ch === " ") {
      word = (word ?? "") + ch;
    } else {
      return undefined;
    }
  }
  if (quote !== undefined) return undefined;
  if (word !== undefined) words.push(word);
  return words;
}

/** Programs that only read (no option of theirs runs a command or writes a file). */
const READ_PROGRAMS = new Set(["cat", "echo", "grep", "head", "ls", "pwd", "tail", "wc", "which"]);
const GIT_READ_SUBCOMMANDS = new Set(["status", "diff", "log", "show", "rev-parse", "ls-files"]);

/**
 * Long options of `git diff` / `log` / `show` that write a file, run an external diff or textconv
 * program, read paths outside the repository, or open a man page / browser (`--help`, `--web`). git
 * accepts any unambiguous prefix of a long option, so a word that abbreviates one of these
 * (`--outp`, `--ext`) counts as well.
 */
const GIT_UNSAFE_LONG_OPTIONS = ["output", "ext-diff", "no-index", "textconv", "help", "web", "man", "info"];
const isUnsafeGitOption = (w: string): boolean => {
  if (!w.startsWith("--")) return false;
  const name = w.slice(2).split("=")[0]!.toLowerCase();
  return name.startsWith("output") || (name !== "" && GIT_UNSAFE_LONG_OPTIONS.some((o) => o.startsWith(name)));
};

/**
 * A device path other than /dev/null (`/dev/zero`, `../../dev/stdin`, `-f/dev/tty`), and `tail -f` / `-F` / `--follow` / `+5f`: they never end.
 * A /proc/ path too: it reaches stdin (`/proc/self/fd/0`), devices (`/proc/self/root/dev/zero`) and other processes' environments.
 */
const DEVICE_PATH = /(^|[=:@.]|^-[A-Za-z0-9]+)\/+(?:dev\/(?!null$)|proc\/)/i;
const TAIL_FOLLOW = /^(-[^-]*|\+.*)f|^--f/i;

/**
 * Whether the words of a simple command are a read: a READ_PROGRAMS program, or
 * `git [-C .] [-c color.*=<v>] <read subcommand> …` (none of GIT_UNSAFE_LONG_OPTIONS), a
 * `git branch` listing, or a bare `git --exec-path`. `git push` is never a read: it writes to a
 * remote. `-C` is a read only for `.`: another directory's repository config (core.fsmonitor,
 * diff.external, a pager) can run a program.
 */
function isReadOnlyCommand(words: readonly string[]): boolean {
  const [program, ...args] = words;
  if (args.some((w) => DEVICE_PATH.test(w)) || (program === "tail" && args.some((w) => TAIL_FOLLOW.test(w)))) return false;
  if (program !== "git") return program !== undefined && READ_PROGRAMS.has(program);
  if (args.length === 1 && args[0] === "--exec-path") return true;
  let i = 0;
  while (i + 1 < args.length && ((args[i] === "-C" && args[i + 1] === ".") || (args[i] === "-c" && /^color\./i.test(args[i + 1]!)))) i += 2;
  const [sub, ...rest] = args.slice(i);
  if (sub === "branch") return rest.every((w) => ["--list", "-a", "-r", "-v"].includes(w));
  return sub !== undefined && GIT_READ_SUBCOMMANDS.has(sub) && !rest.some(isUnsafeGitOption);
}

/** GNU grep's long options: whether each takes a value in the next word when written without `=`. */
const GREP_LONG_OPTIONS: ReadonlyArray<readonly [string, boolean]> = [
  ...["after-context", "before-context", "binary-files", "devices", "directories", "exclude", "exclude-dir", "exclude-from", "file", "group-separator", "include", "label", "max-count", "regexp"].map((o) => [o, true] as const),
  // `--context` without `=` takes the next word on GNU grep but not on BSD grep (see recursiveGrepOperands).
  ...["basic-regexp", "binary", "byte-offset", "color", "colour", "context", "count", "dereference-recursive", "extended-regexp", "files-with-matches", "files-without-match", "fixed-regexp", "fixed-strings", "help", "ignore-case", "initial-tab", "invert-match", "line-buffered", "line-number", "line-regexp", "no-filename", "no-group-separator", "no-ignore-case", "no-messages", "null", "null-data", "only-matching", "perl-regexp", "quiet", "recursive", "silent", "text", "unix-byte-offsets", "version", "with-filename", "word-regexp"].map((o) => [o, false] as const),
];
/** Short options of grep that take a value: the rest of the word, or else the next word. */
const GREP_SHORT_WITH_VALUE = new Set(["A", "B", "C", "D", "d", "e", "f", "m", "X"]);
/** `-d` / `--directories` value: grep accepts any unambiguous abbreviation, so only a sure `read` / `skip` does not recurse. */
const recursesOn = (v: string | undefined): boolean =>
  v === undefined || v === "" || "recurse".startsWith(v) || !("read".startsWith(v) || "skip".startsWith(v));

/**
 * The file operands of a grep invocation that recurses (`-r`, `-R`, bundles such as `-Hrn`, `--recursive`,
 * `--dereference-recursive`, `-d recurse`, `--directories=recurse`, any unambiguous abbreviation, before
 * or after the pattern), or undefined when no option recurses. grep permutes options, so every word up to
 * `--` may be one. `"unsure"` when an option's parse differs between GNU and BSD grep or is unknown
 * (an unknown or ambiguous long option, `--context` without `=`), or when an option takes its value from
 * the next word after a positional word (a non-permuting grep reads that word as an operand): then which
 * word is the pattern, and whether any operand is left, cannot be told.
 */
function recursiveGrepOperands(args: readonly string[]): string[] | "unsure" | undefined {
  let recursive = false;
  let patternGiven = false;
  let unsure = false;
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const w = args[i]!;
    if (w === "--") {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (w.startsWith("--")) {
      const eq = w.indexOf("=");
      const name = w.slice(2, eq < 0 ? undefined : eq);
      const exact = GREP_LONG_OPTIONS.filter(([o]) => o === name);
      const matches = exact.length ? exact : GREP_LONG_OPTIONS.filter(([o]) => name !== "" && o.startsWith(name));
      // GNU grep refuses an ambiguous or unknown option, but BSD grep has others; one that may be a recursion counts as one.
      if (matches.length !== 1) {
        if (matches.some(([o]) => o === "recursive" || o === "dereference-recursive" || o === "directories")) recursive = true;
        unsure = true;
        continue;
      }
      const [option, takesValue] = matches[0]!;
      if (option === "context" && eq < 0) unsure = true;
      // A non-permuting grep (BusyBox, OpenBSD, POSIXLY_CORRECT) reads options only before the first
      // positional word, so there the next word is an operand, not this option's value.
      if (takesValue && eq < 0 && positional.length > 0) unsure = true;
      const value = eq >= 0 ? w.slice(eq + 1) : takesValue ? args[++i] : undefined;
      if (option === "recursive" || option === "dereference-recursive" || (option === "directories" && recursesOn(value))) recursive = true;
      if (option === "regexp" || option === "file") patternGiven = true;
    } else if (w.startsWith("-") && w !== "-") {
      for (let k = 1; k < w.length; k++) {
        const c = w[k]!;
        if (c === "r" || c === "R") recursive = true;
        if (GREP_SHORT_WITH_VALUE.has(c)) {
          if (k + 1 === w.length && positional.length > 0) unsure = true; // as for a long option above
          const value = k + 1 < w.length ? w.slice(k + 1) : args[++i];
          if (c === "d" && recursesOn(value)) recursive = true;
          if (c === "e" || c === "f") patternGiven = true;
          break;
        }
      }
    } else {
      positional.push(w);
    }
  }
  if (!recursive) return undefined;
  if (unsure) return "unsure";
  return patternGiven ? positional : positional.slice(1);
}

/** Directories inside a checkout that hold private state: the agent's own (`.coop`) and git's (`.git/config` may hold a token). */
const PRIVATE_DIR = /^\.(?:coop|git)$/i;

/**
 * Why a recursive grep's file operand is not provably a named subfolder or file inside the
 * repository and clear of secrets, judged by its text alone, or undefined. Refused: no operand or an
 * empty one, `-` (stdin), a glob or `~`, the root itself (`.`, `./`, an absolute path equal to it),
 * any `..` component (it can climb back to the root or out, and on POSIX `link/..` follows the link
 * first), a component of only dots and spaces (Win32 reads `. ` or `...` as `.` or `..`), an absolute
 * path outside the repository root (`roots[0]`) or with no root known, a UNC or
 * drive-relative spelling, a `:` (alternate stream), and a path that names or passes through a secret
 * (`isSecretFile` on every leading part) or a `.coop` / `.git` directory. Symlinks are not followed.
 */
function recursiveGrepOperandProblem(operand: string, roots: readonly string[]): string | undefined {
  if (operand === "" || operand === "-") return "has no explicit file or directory operand";
  if (/[*?[\]~]/.test(operand)) return "has a glob or `~` operand the classifier cannot resolve";
  if (operand.split(/[\\/]/).includes("..")) return "has a `..` operand that can climb back to the repository root or out of it";
  let rel = operand;
  const absolute = path.sep === "\\" ? /^[A-Za-z]:[\\/]/.test(operand) : operand.startsWith("/");
  if (absolute) {
    const root = roots[0];
    if (root === undefined) return "has an absolute operand and no repository root is known";
    rel = path.relative(path.resolve(root), path.resolve(operand));
    if (path.isAbsolute(rel) || rel.split(/[\\/]/)[0] === "..") return "searches outside the repository";
  } else if (/^[\\/]/.test(operand)) {
    return "has a rooted operand that is not a plain absolute path";
  }
  const parts = rel.split(/[\\/]+/).filter((c) => c !== "" && c !== ".");
  // Win32 path canonicalisation strips trailing dots and spaces, so a native Win32 grep reads `. `,
  // `.. `, `...` or ` ` as `.` or `..`: judged on every OS, since the text is all the classifier sees.
  if (parts.some((c) => /^[. ]+$/.test(c))) return "has a component of only dots and spaces, which Windows reads as `.` or `..`";
  if (parts.length === 0) return "searches the repository root";
  if (parts.some((c) => c.includes(":"))) return "has an operand with ':' (a drive-relative path or stream)";
  for (let i = 1; i <= parts.length; i++) {
    if (isSecretFile(parts.slice(0, i).join("/"))) return "names or passes through a secret path";
  }
  if (parts.some((c) => PRIVATE_DIR.test(path.sep === "\\" ? ntfsBasePath(c) : c))) return "searches a private .coop or .git directory";
  return undefined;
}

/**
 * For a simple `grep` command that recurses: why it is not a read, or undefined when every file
 * operand is a named subfolder or file inside the repository (see recursiveGrepOperandProblem).
 * A grep that does not recurse is not judged here.
 */
function recursiveGrepProblem(words: readonly string[], roots: readonly string[]): string | undefined {
  if (words[0] !== "grep") return undefined;
  const operands = recursiveGrepOperands(words.slice(1));
  if (operands === undefined) return undefined;
  if (operands === "unsure") return "has an option whose operands the classifier cannot tell for certain";
  if (operands.length === 0) return "has no explicit file or directory operand, so it searches the repository root";
  for (const operand of operands) {
    const problem = recursiveGrepOperandProblem(operand, roots);
    if (problem) return problem;
  }
  return undefined;
}

const isGitWord = (w: string | undefined): boolean => w !== undefined && /^(.*[\\/])?git(\.exe)?$/i.test(w);
const GIT_VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix", "--attr-source"]);

/** The subcommand of the git invocation whose program word is `words[at]`: global options and their values skipped. */
function gitSubcommand(words: readonly string[], at: number): string | undefined {
  for (let j = at + 1; j < words.length; j++) {
    if (GIT_VALUE_OPTIONS.has(words[j]!)) j++;
    else if (!words[j]!.startsWith("-")) return words[j]!.toLowerCase();
  }
  return undefined;
}

/** Index of the program word of a simple command: after any leading `NAME=value` assignments. */
const programIndex = (words: readonly string[]): number => {
  const i = words.findIndex((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w));
  return i < 0 ? words.length : i;
};

/**
 * Whether `command` may run `git commit`: a `git` program word whose subcommand word is `commit`.
 * - A simple command (see simpleWords) is parsed: any `git` word (so `sudo git commit` and
 *   `GIT_DIR=x git commit` count) whose first non-option word is `commit`; a word holding spaces
 *   (`bash -c '…'`) is judged the same way, depth ≤ 3.
 * - Anything with shell syntax is not parsed: quotes, backslashes and line continuations are
 *   dropped, the text is split at blanks and shell metacharacters, and a `git` word followed
 *   anywhere later by a whole `commit` word counts, so no quoting, nesting or substitution hides one.
 * A bare `commit` / `--commit` / `x=commit` word without a git program is not a commit. The kernel
 * asks this only for commands that are not reads; false positives only add the staged-file check.
 */
export function isGitCommitCommand(command: string, depth = 0): boolean {
  const words = simpleWords(command);
  if (!words) {
    const tokens = command.replace(/\\\r?\n|['"\\]/g, "").split(/[\s;&|()<>`${}]+/);
    const at = tokens.findIndex(isGitWord);
    return at >= 0 && tokens.slice(at + 1).some((t) => t.toLowerCase() === "commit");
  }
  return words.some(
    (w, i) =>
      (isGitWord(w) && gitSubcommand(words, i) === "commit") ||
      (depth < 3 && w.includes(" ") && isGitCommitCommand(w, depth + 1)),
  );
}

const DESTRUCTIVE_SHELL_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f\b|\brm\s+-[a-zA-Z]*f[a-zA-Z]*r\b/i, label: "rm -rf" },
  { re: /\b(DROP|TRUNCATE)\s+(TABLE|VIEW|DATABASE|SCHEMA|PROCEDURE|FUNCTION)\b/i, label: "SQL DROP/TRUNCATE" },
];

const FABRIC_CICD_MUTATIONS =
  /\b(publish_all_items|unpublish_all_orphan_items|deploy_with_config)\b/i;

const NON_GET_AZ_OR_FAB =
  /\b(az\s+rest\b[^\n]*(-m|--method)\s+(post|put|patch|delete)\b|fab\s+api\b[^\n]*-X\s+(post|put|patch|delete)\b)/i;

/**
 * Whether `command` is a Power BI Desktop reload / preview: a simple command whose program and
 * subcommand words are `powerbi-desktop reload` or `powerbi-report-author preview` (a bare `.exe`
 * program counts; a path or wrapper does not). Arguments never count, so a quoted
 * "powerbi-desktop reload" cannot relabel another command.
 */
export function isPbiReloadCommand(command: string): boolean {
  const [program, sub] = (simpleWords(command) ?? []).map((w) => w.toLowerCase().replace(/^(powerbi-[a-z-]+)\.exe$/, "$1"));
  return (program === "powerbi-desktop" && sub === "reload") || (program === "powerbi-report-author" && sub === "preview");
}

/** `--host service` / `--host=service`: the command reaches the live remote workspace. */
function targetsPbiService(words: readonly string[]): boolean {
  return words.some((w, i) => /^--host=service$/i.test(w) || (w.toLowerCase() === "--host" && words[i + 1]?.toLowerCase() === "service"));
}

/**
 * On Windows, NTFS opens `name::$DATA` (any `name:stream`) on the file `name`, and the Win32 API
 * drops trailing dots and spaces from every name, so `.env `, `.npmrc.` and `orders.sql::$DATA`
 * are `.env`, `.npmrc` and `orders.sql`. Strip those before judging a win32 path; `.`/`..` and a
 * drive (`C:`) are left alone.
 */
export function ntfsBasePath(filePath: string): string {
  return filePath
    .split(/([\\/])/)
    .map((part, i) => {
      if (i % 2 === 1 || /^\.+$/.test(part) || /^[a-zA-Z]:$/.test(part)) return part;
      const colon = part.indexOf(":", /^[a-zA-Z]:/.test(part) && i === 0 ? 2 : 0);
      return (colon >= 0 ? part.slice(0, colon) : part).replace(/[. ]+$/, "");
    })
    .join("");
}

/** `p` is injectable so the win32 (NTFS) behaviour is testable on any OS. */
export function isSecretFile(filePath: string, p: path.PlatformPath = path): boolean {
  const normalized = (p.sep === "\\" ? ntfsBasePath(filePath) : filePath).replace(/\\/g, "/");
  return SECRET_PATTERNS.some((re) => re.test(normalized));
}

export function requiresLineageTarget(filePath: string, p: path.PlatformPath = path): boolean {
  const name = p.sep === "\\" ? ntfsBasePath(filePath) : filePath;
  return LINEAGE_EXTENSIONS.has(p.extname(name).toLowerCase());
}

/**
 * The path of a `file:` URL, decoded the same way on every OS. `url.fileURLToPath` is not used: on
 * Windows it throws for a URL without a drive letter (`file:///repo/%2eenv`), which would leave the
 * word looking harmless. Undefined when a percent escape is malformed.
 */
export function decodeFileUrlPath(url: string): string | undefined {
  const rest = url.replace(/^file:/i, "").replace(/^\/\/[^/]*/, "");
  try {
    return decodeURIComponent(rest.split(/[?#]/)[0] ?? "");
  } catch {
    return undefined;
  }
}

/**
 * The first word of a simple command that names a secret file, judged like the file tools' path
 * argument: as written, without a leading `@`, decoded from a `file:` URL, and also the value after
 * `=` (`--file=.env`), after short options (`-f.env`, `-Ff.env`) or after a `:` (`git show HEAD:.env`). Only literal names are seen
 * (a recursive grep is judged by recursiveGrepProblem): a secret under a named subfolder that a
 * recursive grep searches, and a symlink to a secret, remain the known limits of an unsandboxed shell.
 */
function secretWord(words: readonly string[]): string | undefined {
  return words.find((w) => {
    const names = [w, w.replace(/^@/, "")];
    if (w.includes("=")) names.push(w.slice(w.indexOf("=") + 1));
    // Bundled short options (`-Ff.env`, `-oX.env`): the value may start after any option letter. A
    // bundle longer than 32 is not provably harmless (and bounds the work to linear time).
    const bundle = /^-[A-Za-z0-9]*/.exec(w)?.[0].length ?? 0;
    if (bundle > 32) return true;
    for (let k = 2; k <= bundle && k < w.length; k++) names.push(w.slice(k));
    if (w.includes(":")) names.push(w.slice(w.lastIndexOf(":") + 1));
    for (const n of [...names]) {
      if (/^file:/i.test(n)) {
        const decoded = decodeFileUrlPath(n);
        // A `file:` word that cannot be decoded is not provably harmless: treat it as naming a secret.
        if (decoded === undefined) return true;
        names.push(decoded);
      }
    }
    return names.some((n) => isSecretFile(n));
  });
}

function foldProductionName(text: string): string {
  return text.normalize("NFC").toLowerCase();
}

/** Characters a reader does not see: a name is read both with them dropped and with them as separators. */
const UNSEEN = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;

/**
 * The words of a text: compatibility forms folded and accents dropped, then split at anything that
 * is not a letter or digit, at camelCase humps and at letter-digit changes (both ways), lowercased.
 * `Acme_ProdSales2` is `acme prod sales 2`; `products` stays one word.
 */
function productionWords(text: string): string[] {
  return text
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2")
    .replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, "$1 $2")
    .replace(/(\p{L})(\p{N})/gu, "$1 $2")
    .replace(/(\p{N})(\p{L})/gu, "$1 $2")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/** Both readings of a text's words: unseen characters dropped (`p<ZWSP>rod` is `prod`) and as separators. */
function productionReadings(text: string): string[][] {
  const dropped = text.replace(UNSEEN, "");
  return dropped === text ? [productionWords(text)] : [productionWords(dropped), productionWords(text.replace(UNSEEN, " "))];
}

/**
 * Where `needle`'s words occur as whole consecutive words of `words`, as [start, end) word spans.
 * Words are compared joined, so where either side splits its words does not matter: a configured
 * `AcmeProd` (`acme prod`) is found in `acmeprod`, and a configured `acmeprod` in `AcmeProd`.
 * A span still starts and ends on word boundaries, so `prod` is never found in `products`.
 */
function wordSpans(words: readonly string[], needle: readonly string[]): { start: number; end: number }[] {
  const spans: { start: number; end: number }[] = [];
  const joined = needle.join("");
  if (!joined) return spans;
  for (let start = 0; start < words.length; start++) {
    let run = "";
    for (let end = start; end < words.length; end++) {
      run += words[end];
      if (run === joined) {
        spans.push({ start, end: end + 1 });
        break;
      }
      if (!joined.startsWith(run)) break;
    }
  }
  return spans;
}

type ProductionSpan = { start: number; end: number; target: string };

/**
 * The spans in `spans` that no longer span of another target contains (an environment key `east`
 * inside its workspace `Acme-East` counts as `Acme-East`), leftmost first, the longer first where two start
 * together, then in configured order.
 */
function outermost(spans: readonly ProductionSpan[], order: readonly string[]): ProductionSpan[] {
  return spans
    .filter((span) => !spans.some((other) =>
      other.end - other.start > span.end - span.start && other.start <= span.start && span.end <= other.end))
    .sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start) || order.indexOf(a.target) - order.indexOf(b.target));
}

/**
 * The configured production targets that `text` names, by one rule for every caller: whole words in
 * each reading of the text (a target with no letters or digits as written), an occurrence inside a
 * longer occurrence of another target counting as the longer one, in order of first occurrence.
 */
function productionTargetsIn(text: string, targets: readonly string[]): string[] {
  const found: string[] = [];
  const add = (spans: readonly ProductionSpan[]) => {
    for (const span of outermost(spans, targets)) if (!found.includes(span.target)) found.push(span.target);
  };
  for (const words of productionReadings(text)) {
    const spans: ProductionSpan[] = [];
    for (const target of targets) {
      if (!target) continue;
      for (const span of wordSpans(words, productionWords(target))) spans.push({ ...span, target });
    }
    add(spans);
  }
  // A target with no letters or digits has no words: it is found as written.
  const lower = foldProductionName(text);
  const spans: ProductionSpan[] = [];
  for (const target of targets) {
    const needle = foldProductionName(target);
    if (!needle || productionWords(target).length > 0) continue;
    for (let at = lower.indexOf(needle); at !== -1; at = lower.indexOf(needle, at + 1)) {
      spans.push({ start: at, end: at + needle.length, target });
    }
  }
  add(spans);
  return found;
}

/**
 * Whether `text` names a production destination: a configured target as whole words (`prod` names
 * `prod-sales`, `acme_prod`, `AcmeProd` and `prod01`, never `products` or `reproduce`), or the word
 * `prod` or `production` itself. A target with no letters or digits is matched as written. The
 * target returned is the first that `productionDestinationsIn` gives for the same text.
 */
export function matchesProductionTarget(text: string, scope: ResolvedScope): string | undefined {
  const [first] = productionTargetsIn(text, scope.guardrails.productionTargets);
  if (first !== undefined) return first;
  const words = productionReadings(text);
  if (words.some((w) => wordSpans(w, ["prod"]).length > 0 || wordSpans(w, ["production"]).length > 0)) {
    return "production";
  }
  return undefined;
}

/**
 * The configured production destinations that `texts` name as whole words, each once (case and
 * accents ignored, spelled as configured), in order of first occurrence. Within one reading of a
 * text, an occurrence that lies inside a longer occurrence of another destination counts as the
 * longer one: an environment key `east` inside its workspace `Acme-East` names `Acme-East` only.
 * More than one result means the texts name more than one destination.
 */
export function productionDestinationsIn(texts: readonly string[], scope: ResolvedScope): string[] {
  const named = new Map<string, string>();
  for (const text of texts) {
    for (const target of productionTargetsIn(text, scope.guardrails.productionTargets)) {
      const key = foldProductionName(target);
      if (!named.has(key)) named.set(key, target);
    }
  }
  return [...named.values()];
}

/**
 * Checks if a repo-relative path is allowed to be committed by the agent.
 * .coop/project.yml is NEVER agent-committable.
 */
export function isCommittableDocPath(relPath: string, scope: ResolvedScope): boolean {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (normalized === ".coop/project.yml" || normalized.endsWith("/.coop/project.yml")) {
    return false;
  }
  for (const rule of scope.guardrails.committableDocPaths) {
    const cleanRule = rule.replace(/\\/g, "/");
    if (cleanRule.endsWith("/")) {
      if (normalized.startsWith(cleanRule)) return true;
    } else if (cleanRule.startsWith("*.")) {
      if (normalized.toLowerCase().endsWith(cleanRule.slice(1).toLowerCase())) return true;
    } else if (normalized === cleanRule) {
      return true;
    }
  }
  return false;
}

/**
 * `sql` with every string literal ('…', N'…'), quoted identifier ("…", […]) and comment (-- to the
 * end of the line, and block comments, nested as T-SQL nests them) replaced by a neutral placeholder, so the
 * keyword checks below see only the statement's own words. A comment marker inside a string or a
 * bracket no longer hides the rest of the line, and a keyword inside a string is not a statement.
 * `undefined` when a string, identifier or comment is left open: the caller fails closed.
 */
export function maskSqlLiterals(sql: string): string | undefined {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i]!;
    const next = sql[i + 1];
    if (ch === "-" && next === "-") {
      const end = sql.indexOf("\n", i);
      out += " ";
      if (end === -1) break;
      i = end;
      continue;
    }
    if (ch === "/" && next === "*") {
      let depth = 1;
      let j = i + 2;
      while (j < sql.length && depth > 0) {
        if (sql[j] === "/" && sql[j + 1] === "*") { depth++; j += 2; }
        else if (sql[j] === "*" && sql[j + 1] === "/") { depth--; j += 2; }
        else j++;
      }
      if (depth > 0) return undefined;
      out += " ";
      i = j;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "[") {
      const close = ch === "[" ? "]" : ch;
      let j = i + 1;
      for (;;) {
        if (j >= sql.length) return undefined;
        if (sql[j] === close) {
          if (sql[j + 1] === close) { j += 2; continue; }
          break;
        }
        j++;
      }
      out += ch === "'" ? "''" : ch === "[" ? "[x]" : '"x"';
      i = j + 1;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/** Statements that read: the only ones a statement may start with for the whole text to be `read`. */
const READ_STATEMENT = /^(SELECT|WITH|EXPLAIN|SHOW)\b/i;

/**
 * Words that make any statement a write or an execution. INTO covers SELECT … INTO, which creates a
 * table; the server-level words cover statements that change state without DML or DDL.
 */
const SQL_WRITE_KEYWORDS =
  /\b(INSERT|UPDATE|DELETE|MERGE|ALTER|CREATE|EXEC|EXECUTE|GRANT|REVOKE|DENY|INTO|DBCC|BACKUP|RESTORE|KILL|SHUTDOWN|RECONFIGURE)\b/i;

/**
 * Classifies SQL text into read vs. write/destructive/prod_mutation.
 * Strings, quoted identifiers and comments are masked first (maskSqlLiterals). The text is `read`
 * only when every statement in it (split on `;` and on GO batch lines) starts as a read and none
 * contains a write keyword. Unclassifiable SQL fails closed as write_external (or prod_mutation on prod).
 */
export function classifySqlQuery(
  sql: string,
  targetEnvironment: "nonprod" | "production",
): ClassificationResult {
  const write = targetEnvironment === "production" ? "prod_mutation" : "write_external";
  const masked = maskSqlLiterals(sql);
  if (masked === undefined) {
    return {
      effectiveCapability: write,
      environment: targetEnvironment,
      reason: "SQL with an unterminated string, identifier or comment fails closed.",
    };
  }
  const stripped = masked.trim();

  if (!stripped) {
    return {
      effectiveCapability: write,
      environment: targetEnvironment,
      reason: "Empty or unclassifiable SQL query fails closed.",
    };
  }

  if (/\b(DROP|TRUNCATE)\b/i.test(stripped)) {
    return {
      effectiveCapability: targetEnvironment === "production" ? "prod_mutation" : "destructive",
      environment: targetEnvironment,
      reason: "SQL contains DROP or TRUNCATE statement.",
    };
  }

  if (SQL_WRITE_KEYWORDS.test(stripped)) {
    return {
      effectiveCapability: write,
      environment: targetEnvironment,
      reason: "SQL contains DML/DDL write or execution statement.",
    };
  }

  const statements = stripped
    .split(/;|^\s*GO\s*$/im)
    .map((part) => part?.trim() ?? "")
    .filter((part) => part.length > 0);
  if (statements.length > 0 && statements.every((part) => READ_STATEMENT.test(part))) {
    return {
      effectiveCapability: "read",
      environment: targetEnvironment,
      reason: "Read-only SQL query.",
    };
  }

  return {
    effectiveCapability: write,
    environment: targetEnvironment,
    reason: statements.length > 1
      ? "A batch with a statement that is not a read fails closed as a write."
      : "Unclassifiable SQL statement fails closed as a write.",
  };
}

/**
 * Classifies shell commands (bash/PowerShell). An allowlist: only a single simple command (see
 * simpleWords) whose program is a known read is `read`. Before that, the coop-guardrails rules:
 * - destructive commands
 * - fabric-cicd deploys (prompt dev/test; block prod or unnamed targets)
 * - non-GET az rest / fab api calls
 * - Power BI Desktop reload / preview (as a simple command)
 * After it, anything that may be a git commit goes to the kernel's staged-file check, and every
 * other command is `destructive` (`prod_mutation` on a prod target), which always needs approval.
 */
export function classifyShellCommand(
  command: string,
  scope: ResolvedScope,
): ClassificationResult {
  const prodMatch = matchesProductionTarget(command, scope);

  for (const { re, label } of DESTRUCTIVE_SHELL_PATTERNS) {
    if (re.test(command)) {
      return {
        effectiveCapability: prodMatch ? "prod_mutation" : "destructive",
        environment: prodMatch ? "production" : "nonprod",
        reason: `Destructive command detected: ${label}.`,
      };
    }
  }

  if (FABRIC_CICD_MUTATIONS.test(command)) {
    if (prodMatch) {
      return {
        effectiveCapability: "prod_mutation",
        action: "deny",
        environment: "production",
        reason: `fabric-cicd mutation targeting production (${prodMatch}) is blocked.`,
      };
    }
    const hasExplicitNonProd = /\b(dev|test|qa|uat|sandbox|nonprod)\b/i.test(command);
    if (!hasExplicitNonProd) {
      return {
        effectiveCapability: "destructive",
        action: "deny",
        reason: "fabric-cicd mutation without an explicit non-prod target is blocked.",
      };
    }
    return {
      effectiveCapability: "write_external",
      environment: "nonprod",
      reason: "fabric-cicd mutation on non-prod target requires confirmation.",
    };
  }

  if (NON_GET_AZ_OR_FAB.test(command)) {
    return {
      effectiveCapability: prodMatch ? "prod_mutation" : "write_external",
      environment: prodMatch ? "production" : "nonprod",
      reason: "Non-GET Azure/Fabric REST API call requires confirmation.",
    };
  }

  const words = simpleWords(command);
  // A secret file named on an otherwise-read command needs approval, as the `read` tool's does.
  const secret = words && secretWord(words);
  if (words && !secret && isPbiReloadCommand(command)) {
    if (prodMatch) {
      return {
        effectiveCapability: "prod_mutation",
        environment: "production",
        reason: `Power BI reload/preview names a production target (${prodMatch}).`,
      };
    }
    if (targetsPbiService(words)) {
      return {
        effectiveCapability: "write_external",
        reason: "powerbi-report-author --host service interacts with a live remote workspace.",
      };
    }
    return {
      effectiveCapability: "write_local",
      reason: "Power BI Desktop reload/preview requires unsaved-changes status verification.",
    };
  }

  // A recursive grep reads every file below its operands: a read only for named subfolders or files.
  const recursion = words && !secret ? recursiveGrepProblem(words, scope.allowedWriteRoots) : undefined;
  if (words && !secret && !recursion && isReadOnlyCommand(words)) {
    return {
      effectiveCapability: "read",
      reason: "Shell command classified as read-only.",
    };
  }

  // A simple `git … commit` goes to the kernel's staged-file check. Anything else that may commit
  // (wrappers, shell syntax) stays below: the kernel runs the same check for every non-read.
  if (words && isGitWord(words[programIndex(words)]) && gitSubcommand(words, programIndex(words)) === "commit") {
    return {
      effectiveCapability: prodMatch ? "prod_mutation" : "write_local",
      ...(prodMatch ? { environment: "production" as const } : {}),
      reason: `git commit requires staged-file allowlist verification${prodMatch ? ` and names a production target (${prodMatch})` : ""}.`,
    };
  }

  // Not provably a single read-only command: a person approves the exact text.
  return {
    effectiveCapability: prodMatch ? "prod_mutation" : "destructive",
    environment: prodMatch ? "production" : "nonprod",
    reason: secret
      ? `Shell command names a secret file (${secret}); it needs approval as written: ${command}`
      : recursion
        ? `Recursive grep ${recursion}; it needs approval as written: ${command}`
        : `Shell command is not a simple allowlisted read; it needs approval as written: ${command}`,
  };
}
