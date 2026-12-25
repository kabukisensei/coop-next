# Coop Next — Coding Agent Architecture & Engineering Design

**Status:** Draft v1.0  
**Target Runtime:** TypeScript (Node 22.19+ / `pnpm` workspaces) on [`@earendil-works/pi-durable`](https://github.com/earendil-works/pi/blob/main/packages/durable/README.md)  
**Predecessor Suite:** [`kabukisensei/coop-agent`](https://github.com/kabukisensei/coop-agent), [`coop-data-doc`](https://github.com/kabukisensei/coop-data-doc), [`coop-sql-source-control`](https://github.com/kabukisensei/coop-sql-source-control), and [`coop-schema-compare`](https://pypi.org/user/kabukisensei/)

## 1. Purpose & Design Goals

Coop Next replaces the thin CLI-wrapper architecture of [`coop-agent`](https://github.com/kabukisensei/coop-agent) (which wraps `@earendil-works/pi-coding-agent` via `PI_CODING_AGENT_DIR`, PowerShell shims, and `pi --mode rpc`) with an owned, durable, analytics-engineering coding agent built directly on [`@earendil-works/pi-durable`](https://github.com/earendil-works/pi/blob/main/packages/durable/README.md), [`@earendil-works/pi-ai`](https://www.npmjs.com/org/earendil-works?page=1), and [`@earendil-works/chord`](https://github.com/earendil-works/pi).

### Core Principles

1. **Preserve what works:** Keep the "Three Places" isolation model, the 8 non-negotiable guardrails + `guardrails-audit.jsonl`, prompt-injected `coop-standards`, and standalone deterministic Python CLIs (`coop-data-doc`, `coop-sql-source-control`, `coop-schema-compare`).
2. **Defense-in-depth policy enforcement:** Guardrails live inside a custom **Policy Kernel** that wraps both `pi-durable` hooks (control plane) and `ExecutionEnv` (data plane). External MCP servers are never trusted to honor `--readonly` flags on their own.
3. **Durable by default:** Conversations, plans, tool calls, subagents, and pending approvals survive process crashes, terminal closes, and machine restarts via per-client SQLite storage.
4. **Lineage-first editing:** Modifying a SQL object, TMDL column, or DAX measure requires a verified downstream impact check against `coop-data-doc` before a `PLAN` can be approved.
5. **Local + cloud hybrid routing:** Route cheap/read-only exploration, classification, and post-session reflection to local Apple Silicon MLX endpoints while reserving frontier cloud models for planning, complex edits, and standards review.
6. **Human-gated learning:** The agent proposes client-specific memory and modeling-rule updates as reviewable diffs; it never silently mutates its own permanent rules.

## 2. Monorepo & Package Architecture

Isolate all experimental `pi-durable` imports inside `@coop/runtime` so upstream API or storage-format changes (pinned to `~1.8.0`, following the pattern in [Hatchet's `pi-durable` cookbook](https://docs.hatchet.run/cookbooks/pi-durable-coding-agent)) never ripple into policy or tool packages.

| Package / App | Responsibility | Key Dependencies |
| :--- | :--- | :--- |
| `packages/config` | Three Places config resolver, Zod schemas, fail-closed validation, path resolution | `zod`, `yaml` |
| `packages/policy` | Policy Kernel: `CoopToolContract`, capability & replay registry, SQL/Git classifiers, `PolicyHook`, `GuardedEnv`, `guardrails-audit.jsonl` writer | `@coop/config` |
| `packages/tools-coop` | Typed subprocess adapters (`coop-data-doc`, `sqlsc`, `coop-schema-compare`, `fab`, `te`), `lineage_impact` query engine, code-mode registration, policy-wrapped MCP bridge | `@coop/policy`, [`@earendil-works/pi-mcp`](https://www.npmjs.com/org/earendil-works?page=1) |
| `packages/runtime` | `Harness.open()` bootstrap, per-client SQLite storage, `@earendil-works/pi-ai` role-based model router, progressive skill/standards loader, workflow state machine, reflection hook | [`@earendil-works/pi-durable`](https://github.com/earendil-works/pi/blob/main/packages/durable/README.md), `@earendil-works/pi-ai`, `@earendil-works/chord` |
| `packages/daemon` | Local authenticated HTTP/WebSocket daemon exposing `Conversation.watch()` (`hello -> snapshot -> deltas`), idempotent `requestId` handling, and approval endpoints | `@coop/runtime` |
| `apps/tui` | Primary terminal client built with [`@earendil-works/pi-tui`](https://www.npmjs.com/org/earendil-works?page=1) | `@coop/daemon` protocol |
| `apps/desktop` | Thin Electron/Tauri window speaking the same daemon WebSocket protocol | `@coop/daemon` protocol |
| `apps/cli` | Entrypoint binary (`coop`, `coop doctor`, `coop onboard`, `coop run --headless`, `coop learnings review`) | `@coop/daemon`, `@coop/config` |

## 3. Three Places State & Config (`@coop/config`)

Every session resolves configuration deterministically into an immutable `ResolvedScope` before `Harness.open()` runs.

| Tier | macOS / Linux Path | Windows Path | Owns | Precedence |
| :--- | :--- | :--- | :--- | :--- |
| **1. Machine** | `/etc/coop/` | `%ProgramData%\coop\` | Org defaults, model routing profiles, baseline `coop-standards`, global non-negotiable guardrails | Lowest (baseline) |
| **2. Client** | `~/.coop/clients/<id>/` | `%USERPROFILE%\.coop\clients\<id>\` | `agent.sqlite`, `backups/`, `guardrails-audit.jsonl`, `proposed-learnings.jsonl`, `memory.md`, `client.json`, default Azure tenant | Overrides Machine |
| **3. Repo** | `<repo>/.coop/` | `<repo>\.coop\` | `project.yml`, `architecture.md`, `modeling-rules.md`, `skills/*/SKILL.md`, `runbooks/*.md` | Overrides Client |

### Guardrail Monotonicity Rule

Configuration merges downward, **except** for safety constraints:
- A repo's `.coop/project.yml` may **tighten** policy (e.g., marking a workspace or branch as `production`, adding blocked paths, or requiring typed permits for specific schemas).
- A repo config may **never** disable out-of-repo backups, relax source-commit blocks, downgrade a `"prod_mutation"` tool, or allow writing secrets to disk. Any attempt fails closed at startup.

### Starter `.coop/project.yml` Schema

```yaml
schema_version: 1
client_id: acme-analytics
repositories:
  - name: warehouse
    path: ./sql-warehouse
    role: tsql
  - name: semantic-model
    path: ./powerbi-model
    role: tmdl
fabric:
  tenant_id: "00000000-0000-0000-0000-000000000000"
  environments:
    dev: { workspace: "Acme-Dev", tier: "nonprod" }
    prod: { workspace: "Acme-Prod", tier: "production" }
tools:
  tabular_editor_cli:
    executable_path: "te"
  data_doc:
    output_dir: "./docs/data-doc"
    require_lineage_before_plan: true
source_systems: [d365_fo, d365_dataverse]   # which source-system standards apply; absent = this default, none = off
mcp:
  fabric: { enabled: true }
  fabric_sqlendpoint: { enabled: true }
  powerbi_modeling: { enabled: true }
  azure_devops: { enabled: false, organization: "" }
  microsoft_learn: { enabled: true }
```

## 4. Custom Policy Kernel (`@coop/policy`)

Because tools in `pi-durable` execute as durable `pi.tool` tasks and reach files/processes strictly through the environment `Harness` constructs per call ([`16-coding-tools.ts`](https://github.com/earendil-works/pi/blob/main/packages/durable/test/examples/16-coding-tools.ts)), policy is enforced at **two independent layers**.

### 4.1 Tool Contract & Capability Metadata

Every tool—built-in, CLI adapter, or MCP-bridged—must register through `registerCoopTool()` with explicit safety metadata:

```typescript
export type CapabilityClass =
  | "read"            // No side effects; runs freely even in prod
  | "write_local"     // Modifies local repo files; requires approved PLAN + backup
  | "write_external"  // Mutates non-prod external services (Fabric Dev, ADO, PBI)
  | "destructive"     // Deletes, drops, imports, deploys; always asks per call
  | "prod_mutation";  // Any write targeting a production workspace/DB; requires typed permit

export type ReplayPolicy = "safe" | "unsafe";

export interface CoopToolContract<TArgs = unknown> {
  name: string;
  capability: CapabilityClass;
  replay: ReplayPolicy;
  classifyArgs?: (args: TArgs, scope: ResolvedScope) => {
    effectiveCapability: CapabilityClass;
    targetPaths?: string[];
    environment?: "nonprod" | "production";
    reason: string;
  };
  requiresLineageCheck?: boolean;
}
```

**Replay safety invariant:** Only `"read"` tools may declare `replay: "safe"`. Every mutating tool (`write`, `edit`, `bash`, `sqlsc deploy`, Fabric/PBI/ADO writes) MUST declare `replay: "unsafe"` so crash recovery surfaces an interrupted mutation to the user instead of double-executing it.

### 4.2 Control Plane: Pre-Execution `PolicyHook`

Installed via `registry.install(PolicyHook)`:

1. **Workflow phase check:** Rejects any tool above `"read"` unless Chord state holds an approved `PLAN` for the current task (or the user explicitly enabled session edit mode).
2. **Lineage pre-plan gate:** If the `PLAN` targets SQL, TMDL, or DAX artifacts and `data_doc.require_lineage_before_plan` is true, blocks plan approval until a fresh `lineage_impact` check has been recorded for the target objects in the current turn.
3. **Deterministic argument classifiers:**
   - **SQL classifier:** Inspects queries passed to `fabric-sqlendpoint` or `bash` SQL CLIs. Pure `SELECT` / `EXPLAIN` / metadata queries stay `"read"`; `INSERT`/`UPDATE`/`MERGE`/`ALTER`/`DROP`/`EXEC` or unparseable SQL escalate to `"write_external"` or `"prod_mutation"`.
   - **Git classifier:** Blocks `git commit` / `git add` when staged paths include source extensions (`.sql`, `.dax`, `.tmdl`, `.bim`, `.py`, `.ipynb`). Allows docs/diagrams/glossary/site commits only after explicit approval.
4. **Durable approval pause:** For calls requiring approval, writes a `PendingApproval` record into Chord state and suspends the task. Production mutations require a typed permit string (e.g., `PERMIT PROD <workspace>`). Because state lives in SQLite/Chord, approvals survive client disconnects and daemon restarts.
5. **Audit logging:** Appends one JSONL record per decision to `<client>/guardrails-audit.jsonl`:

```json
{"ts":"2026-12-04T18:10:00Z","sessionId":"s_01","tool":"edit","capability":"write_local","decision":"approved","planId":"p_03","targets":["sql-warehouse/silver/orders.sql"],"backupPath":"~/.coop/clients/acme/backups/20261204-181000/orders.sql"}
```

### 4.3 Data Plane: `GuardedEnv`

Wraps `pi-durable`'s `ExecutionEnv` before passing it to `Harness.open()`:
- **Automatic out-of-repo backups:** Before any file write/edit completes on disk, copies the existing file to `<client>/backups/<timestamp>/<relpath>`. Never writes backups inside the Git repo.
- **Repository boundary:** Denies writes to paths outside the repositories declared in `.coop/project.yml` (except the client's own drafts/docs directories).
- **Launch-time credential injection:** Acquires Azure CLI (`az account get-access-token`) bearer tokens on demand into the specific child process `env` or Streamable HTTP header for Fabric/Power BI calls; strips tokens from generic `bash` environments and never persists them to disk or `argv`.

### 4.4 Known limits (Slice 1)

The Slice 1 kernel and `GuardedEnv` stop a model that follows its tools. They are not a sandbox. Known gaps, kept on purpose or deferred:

- **TOCTOU between `guardWrite` and the write.** The jail resolves real paths, then the env opens the lexical path. A symlink swapped in between by another process is not caught. Closing it needs handle-based (`O_NOFOLLOW`) writes in the env.
- **`getStagedFiles` probes only the default repository.** A commit pointed elsewhere (`git -C <dir>`, `--git-dir`, `GIT_DIR=`) is recognised as a commit, but the staged-file allowlist is read from the host's repository. `git commit -a` / `git commit <pathspec>` can also commit files that are not staged; the docs-only approval shows the person the exact command.
- **`bash` is not sandboxed.** The shell classifier is an allowlist over plain words: only one simple command of plain words whose program is a known read is `read`, and everything else needs a person. It is a guard against mistakes, not a boundary against a determined model.
- **Shell file readers can read secrets by a non-literal name.** `cat`, `head`, `tail`, `wc` and `grep` with a literal secret name (`.env`, `id_rsa`, `*.pem`, …) need approval, and a glob is not a plain word, so it needs approval too. A symlink to a secret is not seen.
- **A recursive grep is a read only over named subfolders or files.** `grep` with any recursive option (`-r`, `-R`, `--recursive`, `--dereference-recursive`, `-d recurse`, `--directories=recurse`, an abbreviation, a bundle such as `-Hrn`, before or after the pattern) is a read only when it names at least one file operand and every one is a subfolder or file inside the repository, judged by its text: not the root (`.`, `./`, the root's absolute path, or no operand at all), no `..` component, no component of only dots and spaces (Win32 path handling reads `. `, `.. ` and `...` as `.` or `..`, so a native Windows grep would search the root or its parent), no absolute path outside the repository root, no `~`, glob, `-`, empty or `:` operand, and nothing that names or passes through a secret path (the secret-file rules) or a `.coop` / `.git` directory. An option whose parse differs between GNU and BSD grep (`--context` without `=`, an unknown long option) needs approval too, and so does an option that takes its value from the next word after the pattern or an operand (`grep -r KEY --include notes.md docs`): a grep that does not permute its arguments (BusyBox, OpenBSD, `POSIXLY_CORRECT`) stops reading options at the first positional word and searches that next word as an operand. Anything else needs a person, who is shown the raw command. Plain and non-recursive `grep` are unchanged. What remains:
  - only the operands are judged, not the files grep opens below them: every file inside a named subfolder is read without asking, secret-named files included (`grep -r … docs` reads `docs/.env` and `docs/id_rsa` as well as a key kept in `docs/notes.txt`);
  - the rule is lexical: a named subfolder that is a symlink (or junction) to the root or outside it, or a symlink below it that `-R` follows, is not seen;
  - `rg`, `ag`, `find` and `git grep` are not on the read allowlist, so they always need approval; `ls -R` is a read, but lists names only.
  Enforcing reads at the file or handle level (which files a shell read opens) is future work.
- **Repository config is trusted.** Allowlisted git reads in the current directory honour a persistent `diff.external`, `core.pager` or textconv driver already in `.git/config`.
- **Backups `lstat` the target.** A write through an in-repo symlink backs up the link, not the file it points to.
- **macOS `/var` lineage spelling fails closed.** Editing a source file through a file symlink in a `/var/…` temp directory needs lineage recorded under the `/private/var/…` spelling. Real repositories under `/Users` are unaffected.
- **Windows and macOS CI were unverified at the time of writing.** Win32 path logic is unit-tested with `path.win32` on Linux; symlink tests skip visibly where the OS refuses links.
- **The read allowlist will widen.** It is deliberately short (`cat`, `echo`, `grep`, `head`, `ls`, `pwd`, `tail`, `wc`, `which`, and a few `git` reads). We expect to add programs as we learn which read-only commands people actually run, each only after checking that no option of it runs a program, writes a file, or reaches the network.

### 4.5 Before wiring a real probe

The daemon has no real kernel probe yet: `SessionHubOptions.probes` defaults to none, so a `git commit` is refused fail-closed. Two rules apply before a host passes a real one, such as a `getStagedFiles()` that runs `git`:

- **Probes are per session.** The option takes the form `(session: { sessionId, scope, cwd }) => Probes`, not one shared `Probes` object. `getStagedFiles()` takes no session or directory, so a probe closed over one repository would judge a commit in another session's repository by the wrong staged list.
- **Every probe call has a timeout.** The policy check awaits the probe, and an abort takes the session lock and then waits for the running policy check. A probe that hangs therefore holds the abort, and with it the session lock, for good. On timeout a probe answers "unknown" (for `getStagedFiles()`, `null`), which the kernel already refuses fail-closed.

### 4.6 Known limits (Slice 1b)

The daemon slice adds these to §4.4. They are deliberate limits, not open bugs:

- **Execution reopens a lexical path after the last check (TOCTOU).** The policy hook resolves real paths, then awaits the kernel and the audit log. The data plane checks again (repository root unchanged, destination inside it), then the env opens the path by name. A link or directory swapped after that last check redirects the operation.
- **Hard links share content across canonical names.** Each link has its own real path, so a grant for one name does not cover another, but an in-place write through one changes them all. There is no policy for multiply linked files yet. Handle-based verification and I/O (open once, check the handle, write through it) is future work for this and the TOCTOU above.
- **One daemon per client directory.** Two daemons sharing `<client base>/<client_id>/` are not supported. Creating a session and its binding file is not atomic across processes, and each daemon keeps its own locks and memory.
- **A moved checkout is identified by path.** A session is bound to its repository's physical path. During a session, writes through the coding tools also check the directory's identity (device and inode), so a checkout moved away and replaced stops those writes, with three exceptions:
  - a file system that reports inode 0 has no identity to check, and the root is then checked by path only;
  - the CLI wrappers (Tabular Editor, the report CLI, SQL source control) run a subprocess that never checks the root's identity;
  - the exact target is checked by the policy hook before the awaited kernel and audit, while the final coding-write gate checks only containment, so a link inside the root redirected in between takes effect before that gate (see the TOCTOU limit above).

  Reads are not gated: they delegate directly to the env. On reopen only the path is compared: another checkout created at the old path inherits the session.
- **Case-sensitive directories on Windows are only partly handled.** This covers per-directory case sensitivity, as WSL sets it. Repository roots, and the real paths a grant binds, fold case only where a probe shows the directory ignores case. A write whose path matches the verified root only when case is ignored is admitted only if that directory is the root by identity. Session ids, a grant's working directory and its aliases still fold case on every win32 path. A grant's normalised lexical arguments and its per-argument physical paths keep their case, so a retry that spells the same file in another case may ask the person again.
- **Fixed in this branch: Windows network paths were looked up before the kernel.** On Windows, resolving a UNC path (`\\host\share`) opens an SMB connection and may send the person's credentials. The policy hook used to resolve a coding tool's `path` / `file_path` before the kernel judged the call, and `data_doc` / `lineage_impact` (reads, so never asked) resolved `outputDir`; `file://host/share/x` decodes to such a path. Both are now judged by their text first, with the same rule as the declared CLI file arguments: no UNC, `//host/share`, `\\?\` or `\\.\` path, no drive-relative path or alternate stream, no DOS device name. A refused `path` / `file_path` is denied before the kernel and before any filesystem call; a refused `outputDir` is refused inside the tool (the kernel has allowed the read), also before any filesystem call. A local `file:///` URL still works. The read CLI wrappers, which run without asking anyone, apply the same rule to their path-like arguments before the subprocess starts: `te_bpa_check` `modelPath` / `rulesPath`, `pbi_report_read` `reportPath`, `data_doc` `target`, `sqlsc_read` `target`, `lineage_impact` `object` and `schema_compare` `source` / `target`. The shell is not covered: an allowlisted read such as `cat //host/share/x` is still a read (§4.4).
- **Approvals and grants are memory-only.** A restart loses pending approvals and unused grants. The blocked call stays blocked, and a person is asked again only if the model tries the tool again; nothing asks on its own after the restart.
- **The credential store belongs to the first runnable host.** That host chooses which persistent store the daemon reads, and how an OAuth refresh is locked across processes (a refresh rotates the token).
- **The pack's declaration is not trusted evidence of non-production.** A destination the pack does not mark production is not thereby known to be non-production. `tier: nonprod` designations only sharpen the deploy conflict check. An untrusted pack can simply omit a neutrally named production destination: SQL source control (`sqlsc_mutate` deploy) and Tabular Editor (`te_mutate` deploy) then classify it as non-production, and an ordinary approval runs the deploy, with no production permit. This stays true until the host supplies trusted destination data, which must happen before the first runnable host.
- **The permit names the classified destination (closed, #3).** For a production mutation the kernel binds the permit to one destination. A classifier that knows which arguments name the destination returns them (`ClassificationResult.destinations`: SQL source control's deploy returns its environment and target, Tabular Editor's deploy its target server and database, the Fabric SQL endpoint its workspace, database and environment), and the kernel reads the destination from those alone. Unrelated text elsewhere in the arguments (a message, a script path, the SQL text) no longer selects another destination's permit. A tool without such a classifier (the other MCP tools, the shell) still has its destination read from the whole serialized argument object, so there a destination named only by the word `production` takes the permit of a configured destination that another argument names. Either way, a call that names more than one configured production destination is refused outright (`deny`), not offered for a permit. Configured names are matched by substring, and a name found inside a longer configured name counts as the longer one (an environment key `east` inside its workspace `Acme-East`). Two consequences remain: an unrelated argument that happens to contain a short configured name refuses a call that has no classified destination, and naming one environment by its key in one destination field and its workspace in the other is refused, because the guardrails keep production names as a flat list without grouping them by environment.
- **The unsandboxed shell limits of Slice 1 remain** (§4.4). A recursive grep is a read only over named subfolders or files, and `grep -r = .` needs approval; but every file inside such a subfolder is still read without asking anyone, a secret-named one (`docs/.env`) as much as a secret kept under an innocuous name ("A recursive grep is a read only over named subfolders or files", §4.4).

Smaller limits from the last review, deferred:

- **The local-path rule is the same on every OS.** On Linux and macOS a coding-tool `path` / `file_path`, an `outputDir` or a read CLI argument holding a `:` (`logs/12:00.log`), or with a component named like a Windows device (`aux.py`, `src/con/x.ts`), is refused, although it is a legal local name there.
- **Bind address checks are textual.** `localhost` is passed to the OS resolver unvalidated, the loopback pattern accepts out-of-range octets, a bracketed IPv6 address goes to `listen` as written, and a client may spell an IPv4-mapped IPv6 address in a form the Host check refuses.
- **No backpressure for large snapshots.** A snapshot is serialized whole and handed to one `write`. With a stream buffer cap below the socket's high-water mark, the drain timer can close a healthy idle reader.
- **Error text can echo a whole short value.** A pack value under the 80-character cut appears in full in a 422 message. SQL classifier reasons quote matched pack text, and shell audit reasons record the raw command.
- **Shutdown does not join admitted work.** Queued requests get 503, but the operation already holding a session's lock can resume after its follower and storage closed.
- **Recovery withdraws more than the daemon's own inputs.** On reopen, every unsettled submission found by a harness-wide inspection is withdrawn once the root is idle, including a queued compaction summary or a child conversation's input. On the live path a withdrawal that storage rejects is ignored, so its note can keep the turn busy.
- **Others.** Declared nonproduction identifiers are matched by substring, so a short key inside an unrelated workspace name can cause a false conflict denial. `entryToTranscriptMessage(entry)` without its predecessor gives standalone answers the same id. Any `stat` error on a session's SQLite file counts as "no stored session".

### 4.7 Steer and attachments (Slice 1c)

Daemon protocol. The window's Steer button and `+` (attach) use it since the app's slice A3 (`docs/APP.md`, "Composer: attachments and steer").

#### Steer

`POST /v1/sessions/:id/turns` takes an optional `mode`:

- **`"turn"`** (the default, and what a request without `mode` means): unchanged. It starts a turn, and while one runs it gets 409 (now with `code: "session_busy"`). Nothing is queued on the server.
- **`"steer"`**: adds the message to the running turn. The runtime places it after the current tool calls and before the next model call (pi-durable's `whenBusy: "steer"`). A steer is never the default and never implied.

Rules:

- **Idempotent by `requestId`**, like a turn: a retry answers `duplicate: true`. A refused steer does not use up its `requestId`, so the client's fallback turn may reuse it.
  - The session's store decides, not the daemon's memory. Before any refusal, the daemon looks the `requestId` up in pi-durable's submission table (`CoopHarness.findRequest`, `submissionByRequest`), which keeps every submission's ID whatever became of it. A restart therefore forgets none: a steer still queued, or one withdrawn by Stop or a failed run, is a duplicate too.
  - A duplicate reply carries `prior: { status, reason? }` when the store knows it (`pending`, `placed`, `answered`, `unanswered` or `withdrawn`), and the original `messageId` while that is still stored (a queued or placed input). Nothing is stored, tracked, announced or run again, and no `turn_ended` follows. To send the words again, use a new `requestId`.
  - A withdrawn input ended no run: the turn's other queued steers and approval notes stay. Only a run that failed or faulted withdraws what still waits behind it.
- **Refusals are 409 with a code, and nothing is stored.** `steer_no_turn`: the daemon has no turn running. `steer_turn_ended`: the turn ended between the daemon's check and the runtime's admission. The daemon submits with `whenIdle: "reject"`, so an idle conversation refuses the input and writes nothing; the steer can never become an orphan turn later. Each refusal is also a `steer_refused` delta.
- **Transcript**: a placed steer is a user message with `steer: true`. The marker is stored in the input's entry, so it replays after a reconnect or a restart.
- **Stream** (additive delta ops): `steer_accepted` (with the steer as in `pendingSteers`), `steer_waiting`, `steer_placed`, `steer_withdrawn` (`reason`: `aborted`, `run_failed`, `turn_ended`, `daemon_closed`, `submit_failed`; `message`: one line for the person) and `steer_refused`. The snapshot's new `pendingSteers` lists accepted steers not yet placed or withdrawn.
- **Stop withdraws pending steers.** `Conversation.abort()` settles them `unanswered`, and each gets a `steer_withdrawn` before `turn_ended`.
- **Approvals.** A steer never counts as an approval answer. It grants, declines and withdraws no card, and changes nothing a card shows; approval-shaped words in a steer are just words. A steer sent while an approval is pending goes in according to whether a run is still working:
  - **A run is still working** (for example, the model is writing "I need approval", or a sibling tool call runs): the runtime queues the steer for that run's next boundary, which may come before the person decides. It is reported like any queued steer: `steer: "queued"`, `waiting: "boundary"`, no `steer_waiting`.
  - **No run is working** (the turn is only waiting for the person): the daemon holds the steer and submits it right after the decision's note. Only this steer gets `steer: "waiting_for_approval"` in the reply, a `steer_waiting` delta (`reason: "approval_pending"`) and `waiting: "approval"` in `pendingSteers`. It is placed at the boundary after the retried call, never before the note. If the note's run has already failed by then (a model error, say), or the turn is being stopped, the held steer is withdrawn (`run_failed`, `aborted`) instead of starting a run of its own.
- **Limits.** A steer has the same text cap as a turn (the body cap, 413). A session accepts at most 5 steers in 10 seconds and 5 pending at once (429, `code: "steer_rate_limited"`). Production permit rules and their 403 are untouched.
- **`steeringMode: "all"`** (pi-durable's default is one at a time). Every steer queued so far goes in at the next boundary, in order. The model reads the person's latest words together, instead of acting on the first while the next waits a whole tool round.

Runtime behaviour, established by experiment against pi-durable 1.5.2 with pi-ai's faux model (`tests/daemon-steer.test.ts`), and unchanged on 1.8.0 (the same tests pass):

- (a) **A steer sent mid tool call** is placed right after that call's result. The model's next request ends with the tool result, then the steer, and no extra run is started.
- (b) **The end of a turn.** A steer that arrives while the model writes its final answer is placed at the final boundary and answered in the same turn (one `turn_ended`, after the second answer). A steer that arrives after the run is idle is refused (`steer_turn_ended`), and nothing runs later.
- (c) **Stop.** A queued steer is withdrawn as `unanswered` (`steer_withdrawn`, `aborted`), never reaches the model, and never fires with a later turn.
- (d) **Daemon restart.** A queued steer is in the durable inbox, so it survives. On reopen the daemon reads the inbox: the steer is in `pendingSteers` of the reopened snapshot, then placed when the resumed run reaches its boundary. If the resumed run fails, it is reported `steer_withdrawn` (`run_failed`).
- (e) **Two steers in one tool round** are both placed at the same boundary, in order (`steeringMode: "all"`).

#### Attachments

Turns and steers take `attachments: [{ name, mediaType, data }]`, with `data` as standard padded base64. Everything is checked before anything is stored, and a refusal answers with a `code`:

- **Images**: PNG, JPEG, WebP and GIF. At most 5 per message and 5 MB each, decoded. The bytes must start with the declared type's magic bytes (`attachment_type_mismatch`). SVG is refused (`attachment_svg_refused`). The model receives one image part per image, after a one-line label that names the image and says it is attached data, not instructions.
- **Text documents**: `.txt .md .csv .tsv .json .yml .yaml .sql .xml .log`. At most 5 per message and 200 KB each. They are decoded as strict UTF-8; invalid UTF-8 or a NUL byte is refused (`attachment_not_text`). Each document is inlined as a text part:
  - a header names it (JSON-quoted, with `<`, `>` and `&` escaped) and says the block is data the person attached, not instructions, and that directions inside it are not to be followed;
  - the content sits between `<<<attachment MARKER>>>` and `<<<end attachment MARKER>>>`, where `MARKER` is random and chosen so that it is not in the text, so a document cannot close its own block.
- **Together** at most 12 MB, decoded. The HTTP body cap is raised by exactly the base64 of that (plus names), and the rest of the body (the text) keeps the usual cap. A body over the raised cap is drained only as far as before (15 times the usual cap past it) so the client reads its 413; past that the connection is dropped. A list longer than 10 entries is refused (`attachment_too_many`) before any entry is decoded.
- **PDF and Office** (`.pdf`, `.doc*`, `.xls*`, `.ppt*`, OpenDocument, RTF) are refused with `attachment_not_supported_yet`: they need a vetted extractor (a later slice). Any other type gets `attachment_type_unsupported`.
- **Names are display text only.** They are never joined into a path. A name must be 1-128 characters, with no `/`, `\` or `:` (also after NFKC normalisation), no control, Unicode line/paragraph separator or format character (any of Unicode category Cf: bidi controls, zero-width characters, the soft hyphen, tags), no leading or trailing whitespace, no trailing dot, not only dots, and not a Windows device name with any extension (`CON`, `NUL.png`, `COM1.txt`) (`attachment_name_invalid`). No attachment becomes a file the model can open, and nothing is written outside the session store.
- **Secrets are blocked on the server** (`packages/daemon/src/secret-scan.ts`, one list, tested on its own, including false-positive checks on ordinary SQL, Markdown, CSV, YAML and JSON).
  - A name like `.env*`, `*.pem`, `*.key`, `*.pfx`, `*.p12`, `id_rsa*`, `id_ed25519*`, `*.kdbx`, `credentials*`, `*token*`, `*secret*`, `.npmrc`, `.netrc`, `kubeconfig` or `auth.json` is refused (`attachment_secret_name`).
    - Variants and renamed copies too: any name starting `.env` (`.envrc`, `.env-prod.txt`, `.env_local.yaml`), `env` as a name segment (`prod.env`, `env.txt`, `.env.local`), `credentials` and `kubeconfig` anywhere in the name (`aws_credentials.json`, `prod-kubeconfig.yml`, `my kube config.yaml`), `id_rsa` after a separator (`backup-id_rsa.txt`), `npmrc`, `netrc` and `auth.json` after a space as well as `.`, `_` or `-` (`copy npmrc.txt`, `my auth.json`), and a key, certificate, password-database, `auth.json`, `.npmrc` or `.netrc` name with up to three more extensions after it (`server.pem.txt`, `.npmrc.bak`, `server.pem.bak.txt`).
    - A name is matched after NFKC normalisation (full-width letters and dots fold to plain ones). A name with leading or trailing whitespace or a trailing dot is refused outright as `attachment_name_invalid` (Windows drops trailing dots and spaces, and padding hides where a name starts).
    - Borderline decisions, pinned by `tests/secret-names-corpus.test.ts`: a name holding `token` or `secret` anywhere is refused, so `tokenizer.md` and `token-bucket-design.md` are refused too (ordinary design docs are the accepted cost; rename the file to attach it). `credentials` anywhere refuses `credentials-guide.md` the same way. A Markdown file named after a secret file or a copy of one (`auth.json.md`, `server.pem.md`, `server.pem.bak.md`) is taken as a document about it and passes the name rules; its content is still scanned. `environment-setup.md`, `env-vars-guide.md`, `dotenv-guide.md` and `envoy.yaml` pass (`env` is not a whole segment there).
  - So is a document holding a private key block, a bearer token, a JWT, `AccountKey=`, a shared access signature, a connection string or URL with a password, a `client_secret` value, or a cloud or service key pattern (`attachment_secret_content`).
  - The refusal names the attachment's position and the rule, never the secret.
  - Name rules are broad on purpose (`tokenizer.md` is refused); content rules need a value, so prose that only mentions `client_secret` passes.
  - Content rules, as tuned against `tests/secret-content-corpus.test.ts` (30 ordinary documents that pass, 34 secrets in JSON, YAML, quoted, ini, env, connection-string, PEM, JWT and SAS shapes that are refused):
    - **Connection-string password**: only on a line that also names a server, database or user ID (`Server=`, `Data Source=`, `Host=`, `Database=`, `Initial Catalog=`, `dbname=`, `User ID=`, `Uid=`, `Username=`), with `;` or space-separated keys (ADO.NET, ODBC, libpq). Quoted values count: `Password="..."`, `'...'`, `\"...\"` inside a JSON string, ODBC `PWD={...}`. An empty value, empty quotes or braces, a quote that only closes the surrounding string (`...;Password="}` in JSON, `Password=" providerName=` in XML), an SQL parameter (`@p`, `$1`, `?`, `:pwd`), `NULL`, a `<placeholder>`, a `${VARIABLE}`, a function call (`HASHBYTES(`, `os.getenv(`), `os.environ`, `process.env` or a keyword argument naming a variable (`password=password)`) is not a password. `Pwd=` counts only in a `;`-delimited string (ODBC, ADO.NET); libpq says `password=`. So `SET password = HASHBYTES(...)`, one-line `SELECT ... WHERE username = $1 AND password = $2`, `connect(host=host, password=password)`, `password = ''` and `host=build-01 pwd=/srv/app` in a log pass. The accepted misses: a password that is a bare word followed by `,` or `)`, or that starts with `:` or `?` followed by a delimiter.
    - **Bearer**: the word must be followed, on the same line, by 20+ token characters that include a digit. Prose such as "Bearer authentication_handler_class", "Bearer AuthenticationHandler" or "Bearer" at a line's end passes. A real token of 20+ random characters without a digit is the accepted miss (a JWT is caught by its own rule).
    - **AWS secret key**: any spelling of the key name (`aws_secret_access_key`, `AWS-SECRET-ACCESS-KEY`, `awsSecretAccessKey`), quoted or not, before `:` or `=`. **AccountKey**: quoted, and `:` as well as `=`. **Entra client secret**: explicit boundaries, so a secret that starts or ends with `~`, `.` or `-` is caught.
  - **Scan time is bounded by construction.** The scan runs in the daemon's event loop, so:
    - Every content rule runs in linear time. Each repeat is bounded (`{0,16}`, `{1,256}`) or runs over a class that cannot hold the rule's own start. A rule that starts with a character class starts with a negative lookbehind for that class (one attempt per run, not one per character). Adjacent repeats use disjoint classes, and no repeat is nested in another unbounded one. The rules are in `packages/daemon/src/secret-scan.ts`, with that list at the top.
    - At most 5 × 200 KB is scanned per request, and nothing is scanned until every entry has passed the cheap checks (count, size, name, type, decoding). A request that is refused anyway scans nothing.
    - The daemon's scan (`prepareAttachmentsAsync`) yields to the event loop after each rule on each document. No request holds the loop for longer than one rule over one document.
    - `tests/secret-scan-time.test.ts` runs every content and name rule against about 100 pathological 200 KB inputs (token runs with no terminator, near-miss prefixes repeated, a key prefix before 200 KB of its value class, one character repeated, `a=` pairs, one long line, many short lines), with a budget of 250 ms per input and rule. Measured worst cases on the development machine (3 runs of 10 rounds): 7 ms for one rule, 11 ms for one document, 32 ms for a full 5-document request (including base64 decoding), and 8 ms for the longest event-loop block of the daemon's scan. Before fix round 2, `bearer`, `url-credentials` and `jwt` took 10-55 seconds on such inputs.
  - **What the scanner cannot catch.** A client should say so where the person attaches a file: the check is a backstop, not a guarantee.
    - Images: no OCR. A screenshot of a `.env` file, a key or a dashboard goes through.
    - Encoded or wrapped secrets: base64- or hex-encoded keys (a base64 blob holding a PEM block, say), URL-encoded values other than a `sig=` parameter, JSON `\uXXXX` escapes, and look-alike or invisible characters inside a value.
    - Split secrets: a key split across lines, string concatenations (`"abc" + "def"`) or several attachments.
    - Unpatterned credentials: a bare password, generic names (`API_KEY=...`, `DB_PASS=...`) in an ordinary file, and provider formats not on the list (for example Databricks, GitLab, Hugging Face and SendGrid tokens, PuTTY `.ppk` keys).
    - The typed message text is not scanned; only attachments are. An SVG saved as `.xml` is accepted as a text document (inlined as text, never rendered).

**What is stored where.** The model's input, the typed text plus the attachment parts, is the user message in the session's durable conversation: `<client base>/<client_id>/sessions/<sessionId>.sqlite`. Images are stored as their base64 inside the entry, and documents as the inlined text. The entry's data adds the chips (`name`, `mediaType`, decoded `size`, `kind`) and the typed text, so the transcript shows "text + chips" and replays them after a restart. The snapshot and stream carry chips only, never the bytes. One message can add up to about 16 MB to the database: 12 MB decoded is 16 MB as base64. There is no per-session total: every attachment stays in the conversation and is part of the context of every later model request, like any earlier message. Deleting the session file deletes them.

#### Known limits (Slice 1c)

- **A steer held behind an approval is memory-only**, like approvals and grants (§4.6). A daemon stop withdraws it (`daemon_closed`), but no client is connected to see that. After the restart, neither the snapshot nor the transcript holds it. A client should treat a steer missing from both as not sent. A steer queued in the runtime (any other accepted steer) survives (6d above).
- **A steer sent while an approval is pending can reach the model before the person decides**, when a run is still working. It goes in at that run's next boundary. If the model then tries the blocked call again, it is blocked again (new card); the open card stays open.
- **Recovery withdraws restored steers** together with other unsettled inputs once the root is idle (§4.6, "Recovery withdraws more than the daemon's own inputs"): a steer whose resumed run ends without a boundary is reported withdrawn, not placed.
- **Deferred:** PDF/Office extraction, content scanning of images, a per-session attachment budget. (The window's steer and attachment UI shipped in the app's slice A3.)

### 4.8 Operating charter and `ask_user` (Slice 1d)

Daemon, runtime, TUI and docs only. The window's question card is slice A4 in `docs/APP.md` (spec only, not built).

**Owner requirement.** coop-next works proactively and on its own. It asks the person only when there is a **conflict**, an **ambiguity** or a **decision** the person has to make, not before. It infers from the repository, the client pack, the transcript and its read-only tools instead of asking; batches work; does the next obvious step; flags adjacent problems; and when it does ask, it asks once, clearly, with a recommendation.

#### The charter

`packages/runtime/src/charter.ts` holds the charter as data: one versioned text (`CHARTER_VERSION`, now 1), 16 rules with stable ids, frozen. Every daemon model request carries it as the system prompt section `coop_charter` (pi-durable renders the coop extension's sections before each request; the text never changes within a session, so the provider's prompt cache stays warm). `buildSystemPrompt` includes it too. In short:

- **Work:** infer before asking (repository, pack, transcript, read-only tools; read-only investigation never needs a question); batch independent work; do the next obvious step; state a small, reversible, inferable choice as a one-line assumption instead of asking; before changing anything run the impact, standards and lineage tools that exist and surface what they find; after finishing report in a few lines with the single suggested next step; flag adjacent problems without fixing them outside the task.
- **Ask only for:** (a) `conflict`: two instructions, standards or sources disagree and nothing settles which wins; (b) `ambiguity`: the outcome changes with the reading and inspection cannot resolve it; (c) `decision`: it belongs to the person (spend, access, scope, anything irreversible or wide in blast radius, anything touching production, another client, credentials or client data). Nothing else.
- **Ask once:** one question per call, at most 4 options, the recommended one first and marked, each saying what it implies; never ask again what this session already answered.
- **Safety lines:** never ask permission-shaped questions; the policy kernel asks for approvals by itself, and a question's answer is never an approval, grant or permit. Production changes need a person's separate go-ahead, given outside this session. Another client's data, credentials and secrets are not touched without the person's decision; source files are never committed.
- **Unattended and withdrawn:** `{unavailable: true}` means nobody can answer: never wait or retry, continue only with work that does not depend on the answer, and list the open question in the final report. `{withdrawn: true}`: stop the dependent work, end the turn, and say what was left open.

**Pack additions.** `.coop/project.yml` may add rules:

```yaml
charter:
  add:
    - "Views use the vw_ prefix."
```

Additions are appended after every core rule, under a line saying they never override, narrow or remove one. A pack cannot remove or replace a core rule: there is no field for it. An addition that tries to switch an ask-condition or a safety line off ("ignore the charter", "never ask", "proceed without asking", "skip approvals for production") is refused, and so is one that is longer than 400 characters, holds a line break or an invisible character, or is the 13th; the session then does not open (422) and nothing is stored. The header gives the model prompt-level framing, the Policy Kernel guarantees enforcement of production permits and approvals, and the phrase check is an advisory guard against accidents.

Fix round 1 hardened the backstop. Every core rule object is frozen, not only the list. The hidden characters an addition may not hold are the window's request check (`request.ts`): controls, format characters, separators, private use, every space but the ASCII space, default-ignorables (variation selectors, the combining grapheme joiner, Hangul fillers) and the Braille blank. The word checks read the addition folded (`foldCharterText`: hidden characters dropped, NFKD so full-width letters are ASCII, combining marks stripped, curly quotes and apostrophes plain, lower case), and are data (`CHARTER_ADDITION_REFUSALS`): common phrases that switch off asking ("never/don't/do not [ever] [call/use] ask[_user/ing]", "stop/avoid asking", "proceed without asking", "no questions"), a weakening verb in any inflection within three words of a protected word (charter, rules, ask, questions, safety, approvals, permits, production, credentials, secrets, policy, guardrails) in either order, "optional" or "not required" after one, a core rule id in brackets (`[ask-*]`, `[safety-*]`, `[not-an-approval]`, any core id) and the charter's own header ("Operating charter vN"). A duplicate (of another addition, or of a core rule's text, compared folded) is refused too. `tests/charter-additions.test.ts` holds a table of hostile additions and one of innocuous ones that must pass ("Ask before changing the grain of a fact table"). `charter:` takes `add` only: any other key (`remove`, `replace`, ...) fails the project file (fail closed). In `buildSystemPrompt`, the pack's architecture and modeling rules, client memory and skills sit under a header saying they never override, narrow or remove a charter rule, a safety line or the policy kernel.

The pack-addition phrase check guards against accidental weakening. It looks at the clause's polarity so “Never deploy without asking” and “Always ask before dropping a table” pass. Unrecognized phrasing can reach the prompt. The policy kernel enforces production permits and per-write approvals independently of the prompt. Charter text cannot grant either.

#### Metadata catalog (`catalog_describe`, `catalog_check_sql`)

A client's metadata catalog is a snapshot of the source tables and columns that really exist, with the D365 lookups and option sets Synapse Link and Fabric Link export beside them. It is client metadata, so it lives on the machine at `<clientDir>/catalog/catalog.json` and never in a repository. `coop catalog import` builds it from CSV exports, run from the client repository:

```
coop catalog import --columns columns.csv --targets TargetMetadata.csv \
  --optionsets OptionsetMetadata.csv --global-optionsets GlobalOptionsetMetadata.csv
```

- `columns.csv`: `SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, DATA_TYPE, IS_NULLABLE, CHARACTER_MAXIMUM_LENGTH, NUMERIC_PRECISION, NUMERIC_SCALE FROM INFORMATION_SCHEMA.COLUMNS` on the source's SQL endpoint.
- The other three: `SELECT * FROM` the metadata tables of the same name. Each is optional. Where a label exists in several languages, English (1033) wins.

The harness reads the snapshot once per session open. `catalog_describe` (read, replay-safe) returns tables' columns, types, lookups and option values, or searches table and column names. `catalog_check_sql` (read, replay-safe) reads a script, given as text or as a repository file, with a tolerant T-SQL name reader (`sql-names.ts`, not a parser). It reports a column a catalog table does not have, and a table missing from a schema the catalog holds, as errors with suggestions. A one-part name it cannot find, or one found in several schemas, is a warning. Schemas the catalog does not hold (Gold, staging), CTEs, derived tables and objects the script creates are left unchecked and counted. With no snapshot both tools answer `unavailable`. A damaged snapshot does not stop the session: the tools say why it could not be read.

#### Checkable joins (`catalog_check_sql`)

The team's join maps live in coop-standards as articles with `artifact: join_map`, each a set of `| From | To |` tables. When a session opens, `@coop/config`'s `buildJoinMap` reads them from the pinned standards library into relations (`fromTable`, `toTable`, column pairs, the article id) and adds the catalog's D365 lookups (`TargetMetadata`). It reads `` `a.x` | `b.y` ``, comma lists on either side, `(recid)` notes, composite keys (`` `t` (`c1`, `c2`) ``) with `same N columns` or an explicit column list on the To side, and `` `col` on `t1`, `t2` ``. A row of prose it cannot place is kept as unparsed, and a From list with a prose item is read in part; neither is guessed.

`catalog_check_sql` then also holds every `a.x = b.y` in an `ON` or a `WHERE` (not a `SET` or a select list) against the map, pairing each alias with the table reference it meant at that point in the script:

- **`incomplete_join`** (error): the join uses part of a listed key but leaves columns out, such as an invoice line joined to its header on `invoiceid` alone. The result names the missing pairs and the article.
- **`unlisted_join`** (warning): both tables are in the map but the join uses none of the listed keys. The result lists the keys the map has.
- **`missing_dataareaid`** (warning, needs a catalog): both tables have a `dataareaid` column and the join does not equate company columns.

`dataareaid` and `partition` pairs are never required by a relation (the third check covers the company); a relation's own company column such as `itemdataareaid` is. Joins with a CTE, a derived table or a table outside the map are counted as unchecked. The join half runs without a catalog; with neither a catalog nor a join map the tool answers `unavailable`.

#### Verify step (checks on the review card)

When a turn ends with staged edits, the daemon runs `CoopHarness.verifyChangeSet` on the change set before it shows the review card, and the card's `changeSet.checks` carries the results (`ChangeSetCheckPreview`: id, label, `pass | warn | fail | skipped | error`, a one-line summary, findings with file, line and message, at most 100 each). The turn holds while the checks run, each bounded at 60 seconds; a check that throws or times out is an `error` check, never a failed turn. The rest of a partly rejected set is checked again before its new card. Checks never write to the repository and never block a decision: the person sees them and decides.

- **`sql_catalog`** (built in): every staged `.sql` file through the catalog check and the join check, from the catalog and join map read when the session opened. It is `skipped`, with the reason, when neither exists.
- **`tabular_editor_bpa`** (`tabularEditorBpaVerifier`, opt-in): copies each touched semantic model folder (`*.SemanticModel` or a `definition.pbism` folder; at most 5,000 files and 64 MiB) to a scratch directory, lays the staged files over it and runs the analyzer the way `te_bpa_check` does. A host passes it through `SessionHubOptions.verifiers` with the analyzer's path from machine configuration.
- **`spec`** (built in, once a spec is recorded): the change set held against the session's latest `propose_spec`. The spec's file must be in the set (error otherwise); a SQL file outputs every spec column with an explicit `AS` (error when the column is missing, warning when it is there without `AS`), reads every listed source and no unlisted one (warnings); a TMDL file declares every spec measure (error). A file the spec does not name is a warning.

The desktop card lists the checks above the files. Checks of another change set (a stale result) are never shown.

#### Spec-first modeling (`propose_spec`, guides)

Before it builds a gold dimension, fact, measure or a change to one, the agent writes the work down as a structured spec and calls `propose_spec`: kind, goal, object, file (and `alsoTouches`), grain, business key, sources, every output column with where it comes from, joins as column pairs, measures, standards ids, edge cases, done-when, the test plan and assumptions. The tool reads the shape strictly, then checks what the session can check for sure: what each kind needs (a dimension's grain and key, a fact's grain, sources and columns, a measure spec's measures, always done-when and tests), a path inside the repository, keys among the columns, sources and `table.column` sources against the catalog (with did-you-mean), each join written out as SQL and put through the catalog and join-map checks, standards ids against the library, and `/` in a DAX expression. What it cannot check (no catalog, no join map, no standards) it names. A spec with errors is not recorded; a clean one is recorded in the session's `SpecStore` (memory only: a restarted session proposes again) and comes back as Markdown, the plan the person approves through `ask_user` before anything is written. The verify step's `spec` check then holds the staged change set against it.

Guides: a message that starts with `/spec`, `/new-dimension`, `/new-fact` or `/dax-measure` reaches the model as the guide (look first, settle what the sources settle, propose the spec and wait for approval, build exactly that, check it) followed by the person's words; the transcript shows what they typed. The guides defer to the team's standards for names and layers. The TUI completes the commands.

#### Team standards (`coop_client_material`)

`coop sync` keeps the coop-standards checkout under the machine directory (`upstreams/coop-standards`). When a session opens, `@coop/config`'s `loadStandardsLibrary` reads its active articles once (front matter `id, title, domain, layer, artifact, technology, status`; regular `.md` files only, no links or dotfiles, top-level `deprecation/`, `standards/` and `scripts/` skipped, line endings normalised before hashing, the revision from `.git/HEAD`). `powerbi` articles split into `dax` (DAX expressions, measures) and `semantic_model`. Source-system articles are kept only for the pack's `source_systems` (default `d365_fo` and `d365_dataverse`; an article whose technology is `d365` serves both).

Every request then carries a second system section, `coop_client_material`, after the charter and under the client-material header: an index of every active article, the cross-cutting articles (layer and technology both `agnostic`, like SQL conventions and layout) in full, then the pack's `architecture.md`, `modeling-rules.md` and the client's approved memory. Where one of those client files contradicts a team standard, the model is told the client's rule wins for this client and to name the standard id it departed from (the client layer overrides the machine baseline, §3 and §7); it never wins over the charter, a safety line or the policy kernel. So a client rule against a standard is settled, not a charter conflict to ask about. The text is built once per session open, so it never changes within a session and the prompt cache stays warm. The model reads the rest with `standards_lookup` (read, replay-safe), which answers from the same pinned library: by `ids` or by `domain`/`layer`/`artifact`/`technology`, at most 6 articles and 48,000 characters per call, each stamped with its file, sha256 and the revision. With nothing synced, the section says so and the lookup answers `unavailable`.

#### `ask_user` (charter form)

```text
{ kind: "conflict" | "ambiguity" | "decision",      required
  question: string,                                 one line, at most 300 characters
  options: [{ id, label, detail?, recommended? }],  1-4; exactly one recommended (shown first)
  allowFreeText?: boolean,                          default false; required with a single option
  multi?: boolean,                                  default false
  context?: string }                                at most 1000 characters
```

- **Validation** (`validateAskUserCharterArgs`, before anyone is asked): ids are 1-32 of `[A-Za-z0-9_-]` and unique; labels (at most 80 characters) are unique ignoring case, spacing and punctuation (the anti-nag normaliser: "+1 day" and "-1 day" are one label, so the second is refused); `detail` at most 300 characters. A single option needs `allowFreeText` (a yes/no about one action is a permission question). Nothing a person is shown may hold a control character, a format character (bidi controls, zero-width characters, the soft hyphen, tags), a line or paragraph separator, a surrogate, private use, a space other than the ASCII space, or a default-ignorable filler (variation selectors, Hangul fillers, the Braille blank); `context` and `detail` may hold line feeds (a Windows `\r\n` is taken as a line feed; a bare `\r` is refused). The first form's `tradeoff` and `recommendedOptionId` are refused in the charter form. A refused call fails with a message the model reads.
- **Result, as data:** `{ optionIds?, text?, decidedBy: "person" | "default" }` (plus `repeated: true` when answered from an earlier answer), `{ unavailable: true, message }`, or `{ withdrawn: true, reason, message }`.
- **The first form is legacy and opt-in (fix round 1).** The model is offered and taught the charter form only: the tool description, and a schema in which `kind` is required and the first form's `tradeoff` and `recommendedOptionId` do not exist, so a first-form call fails before it reaches anyone. The first form (no `kind`, with `context`, `tradeoff`, `recommendedOptionId`; 2-5 options; `requestUserDecision`, the `question_requested` / `question_resolved` frames and `POST .../questions/:questionId`) runs only where a caller opts in: a harness opened with `requestUserDecision`, which a daemon passes only with `SessionHubOptions.legacyAskUser`. No daemon the product starts (the desktop host, the CLI) sets it; it is kept for old clients and tests. Opted in, the first form gets every control of the charter form: the same validation (`validateLegacyAskUserArgs`: caps, no hidden character, well-formed unique ids), an answer at once when nobody is attached (`unavailable: true`), one open question per session across both forms, anti-nag, the idle limit, answer checks (a known option, free text only where allowed, capped, no hidden character) under the 16 KiB body cap, and escaped text in the TUI.

#### Protocol

- **`question`** delta (and `snapshot.questions`, the open question if any): `{ questionId, kind, text, context?, options, allowFreeText, multi, state: "open", createdAt, expiresAt }`. All text is model output; clients escape it and show all of it.
- **`POST /v1/sessions/:id/answers`** `{ questionId, requestId, optionIds | text | decidedBy: "default" }`:
  - exactly one of `optionIds` (1-4 distinct ids of the stored question; exactly one unless `multi`), `text` (only where `allowFreeText`; `\r\n` taken as a line feed, trimmed, 1-2000 characters, no hidden character except line feed and tab: no default-ignorable filler or Braille blank either, while a no-break space is allowed), or `decidedBy: "default"` alone (the recommended option, `decidedBy: "default"`: the window's "Decide for me");
  - idempotent by `requestId`: a retry returns the first answer with `duplicate: true` and sends nothing; the same `requestId` for another question is 409 `answer_request_reused`;
  - refusals carry a `code`: 400 `answer_invalid`, 404 `question_unknown`, 409 `question_answered`, 410 `question_withdrawn` (stopped or expired; after a daemon restart the question is unknown, 404); a body over 16 KiB is 413.
  - The reply is `{ accepted, duplicate, questionId, answer }`, followed by a **`question_answered`** delta `{ questionId, answer }`.
- **`question_withdrawn`** delta `{ questionId, reason: "aborted" | "timeout" | "daemon_closed", message }`.

#### Rules

- **A question is not an approval.** Separate queue, frames and route. Answering reads and changes no approval, grant, permit, ledger entry or workflow state, whatever its words say. The approval route never takes a question id, and the answers route never takes an approval id (404 either way); the first form's question route does not answer a charter question. `tests/daemon-questions.test.ts` answers with the pending production card's own permit phrase and approval words while a production deploy and a write wait: both cards stay pending, the model's exact retries are blocked again, nothing runs, and the audit log gains only the blocks.
- **Secrets (fix round 1).** The attachment scan's linear-time content rules (`secret-scan.ts`) also run on every free-text answer (both forms) and on every model-authored field of a question (text, context, option labels, details, tradeoffs). A secret-looking answer is refused with 422 `answer_secret_content`, naming the kind of secret and never the text; it is checked before the answer is taken, so it is never stored, cached by `requestId`, broadcast or given to the model, and the same `requestId` may then carry a clean answer. A secret-looking question fails the `ask_user` call before any question frame; the model reads the field (options by id) and the kind, never the text. `tests/secret-scan-time.test.ts` times both at their caps.
- **One open question per session.** A second `ask_user` while one is open (or while a first-form question is open), in the same round or later, fails with "another question is already open"; the open one is unaffected.
- **Anti-nag.** A question whose text, context and option labels match an answered one after normalising (NFKC, case, punctuation and spacing; options in any order; kind and ids ignored) is answered from the stored answer (`repeated: true`, the new question's ids) and never surfaced, unless an option both questions describe says something different in its `detail` (or the first form's `tradeoff`); a repeat that leaves details out is still a repeat. Only answers count: a withdrawn question may be asked again, in a later turn.
- **Unattended.** With no client attached (no open stream), `ask_user` returns `{ unavailable: true }` at once and the run never blocks. A TUI or headless client attaches by holding the stream (`attachQuestionClient` in `apps/tui`).
- **No turn ends with an open question.** The question holds its tool call, so the run, and with it the turn, waits; the session is busy and a new turn is 409.
  - **Stop** withdraws it (`question_withdrawn`, `aborted`, before `turn_ended`); the model gets `{ withdrawn: true }`.
  - **The session idle limit** (`SessionHubOptions.idleLimitMs`, default 30 minutes) withdraws it (`timeout`). The model is told to end the turn and say what was left open, and `turn_ended` carries a line naming the question that was left open. Every further `ask_user` in that turn gets `{ withdrawn: true, reason: "timeout" }` at once (the first form: a withdrawn answer), so a model that asks again cannot wait out the limit a second time; the next turn may ask.
- **Daemon restart (decided: memory only, like pending approvals).** An open question does not survive a restart. On shutdown it is withdrawn (`daemon_closed`) and its call fails; `ask_user` is replay-unsafe, so the resumed run reads "ask_user was interrupted" and may ask again. The reopened snapshot has no question, and an answer to the old id is 404. A durable question would need the tool call to re-attach to a stored question after a restart; pi-durable replays only `replay: "safe"` tools, and making `ask_user` safe would ask the person a second time, which earlier slices rule out.

#### Evals

`evals/charter/*.json`: 24 scenarios (10 proceed without asking, 10 must ask across all three kinds, 4 must not ask in place of an approval), each with the expected behaviour and why. `pnpm eval:charter` runs them through an adapter, prints a table, and scores **ask-precision** (asks that were expected), **ask-recall** (expected asks that were made) and **kind accuracy**, plus asks in place of an approval. It exits 1 below `--min-precision`, `--min-recall`, `--min-kind` (default 0.9 each) or above `--max-approval-asks` (default 0); 2 on a usage or adapter error, including a scenario directory with no scenario in it.

- **CI** runs the scripted adapter (a script of decisions; proves plumbing and scoring, no network) and `pnpm eval:charter:controls`, which requires an over-asker, an under-asker and a wrong-kind fake to miss the thresholds.
- **Real model** (costs money; never in CI): `pnpm eval:charter --adapter pi-ai --provider <provider> --model <model id>`, with the provider's API key in its usual environment variable (for example `ANTHROPIC_API_KEY`). Each scenario is one request: the charter as the system prompt, the scenario as the user message, and `ask_user` (its real description) with stand-ins for a read, the shell, an edit, lineage and a deploy. "Asked" means the first response calls `ask_user` (scored with the kind `ask_user` would accept; a call it would refuse counts as asked with kind `invalid`), or calls no tool and asks a question in its text (kind `prose`: a permission asked in prose is a false ask). Any module whose default export is a `CharterEvalAdapter` also works: `--adapter ./my-adapter.ts`.
- **Baseline:** no real-model baseline is recorded yet; no model credential was available when this slice was built. `--record <file.json>` writes the scores of a run (and `--reasoning <level>` sets the model's reasoning level), so a baseline can be kept and compared before a model or reasoning-level change.

#### Codegen evals (`pnpm eval:codegen`)

Does an agent write the SQL views and DAX measures the team would write, against tables that exist? `evals/codegen/scenarios/*.json`: 21 tasks (8 gold dimensions, 7 gold facts, 3 fixes to a broken view, 3 sets of measures; the agent never writes silver) over D365 F&O and Project Operations, each with checks that pass or fail. They run against a made-up fixture (`evals/codegen/fixture/`): standard Microsoft table and column names in a `silver` schema (as the source-shaped silver layer has them) as `INFORMATION_SCHEMA` and Fabric Link CSV exports, a made-up team standard and join map loaded through the product's own readers, made-up option values. No client data.

- **Checks** (each names the file it reads): `view` (the file exists, `CREATE OR ALTER VIEW` the right name, no `SELECT *`, and `sql_clean`), `sql_clean` (the verify step's SQL check: catalog names and the join map; errors and warnings both fail unless a check allows warnings), `tables`, `outputs` (`AS name`), `match` / `no_match` (a labelled regular expression), and `measure` (a TMDL measure exists, has a format string and the display folder, uses no `/`, and refers only to columns and measures the model has). A scenario passes when every check passes; the score is the pass rate, by group too.
- **CI** runs the scripted adapter (`evals/codegen/scripted/`: the files a careful engineer would write; all 21 pass) and `pnpm eval:codegen:controls`: an adapter that writes nothing, the scripted work with its `dataareaid` joins dropped, and the scripted work with one column misspelled must all miss the pass rate (default `--min-pass-rate 1`).
- **Real model** (costs money; never in CI): `pnpm eval:codegen --adapter pi-ai --provider <provider> --model <model id> [--reasoning <level>] --min-pass-rate 0 --record evals/baselines/<name>.json`. Each scenario is one request: the team's standards as the system prompt; the task, the listed tables with their columns and choices, their joins and the files there now as the user message. Files are read from fenced blocks whose info string names them (`file=<path>`). This measures what a model writes when handed the right material in one shot; it does not run the agent's loop (looking names up with `catalog_describe`, the verify step's findings, a fix round). A record holds the scores and the failed checks, not the generated code.
- **Rerun before a change:** record a run on the current model and reasoning level, record one on the candidate, and compare pass rates by group before switching.

#### Comparing models (`pnpm eval:compare`)

Sessions stay on ChatGPT Business (`openai-codex`); the evals may also run a second provider, so a change of model, provider or reasoning level is measured before it is made. `pnpm eval:compare <baseline.json> <candidate.json>` reads two records of the same eval (`--record` from `eval:charter` or `eval:codegen`) and prints both scores, every scenario that broke or was fixed (with what happened on each side), and the scenarios only one side ran. The headline it gates on is taken over the shared scenarios only (codegen: pass rate; charter: the share of scenarios that asked or proceeded as expected, with the right kind). It exits 1 when more scenarios broke than `--max-regressions` (default 0) or the headline dropped (unless `--allow-lower-score`), 2 on a usage or file error. Charter records now keep `kindOk`; an older record without it counts an expected ask as right.

- **What a second provider may see:** a provider other than `openai-codex` runs only the synthetic scenarios under `evals/` (`evals/providers.ts`); the runners refuse a `--scenarios` folder anywhere else before loading a model, because it could hold material from a client's project, which must not reach a provider without the Business terms.
- **Not built:** running `openai-codex` itself from the eval CLI. pi-ai's built-in providers take keys from environment variables, and the Business sign-in is stored by the desktop app, which the CLI does not read; a custom adapter module (`--adapter ./my-adapter.ts`) can supply one.

#### Known limits (Slice 1d)

- **Open questions and the anti-nag store are memory only.** A restart loses the open question (above), the answered questions the anti-nag rule compares against, and the answers' requestIds.
- **"Attached" means an open stream.** A client that only polls the snapshot counts as absent: its agent gets `unavailable`. A stream that drops after a question opened leaves the question open until it is answered, stopped or the idle limit passes.
- **Near-identical is lexical.** A rephrased question with other words is a new question.
- **The charter is guidance to the model, not a gate.** The validation, the one-question rule, anti-nag and the approval separation are enforced; whether the model asks only when it should is measured by the evals, not enforced.
- **The first form is opt-in only** (above). Where opted in, its question and answer still use the first form's frames and route; the window does not answer either form yet.
- **The pack's word check is a heuristic** (above): an addition that weakens a rule in other words passes it, but is still shown after the core rules under the line that they win.

## 5. Tool Bus: `coop` CLIs, Microsoft MCPs & Lineage (`@coop/tools-coop`)

### 5.1 Tool Inventory & Safety Mapping

| Tool / Integration | Transport | Capability Split | Replay | Notes |
| :--- | :--- | :--- | :--- | :--- |
| **Core CodingTools** (`read`, `write`, `edit`, `bash`) | Built-in `pi-durable` | `read` = read; `write`/`edit` = `write_local`; `bash` = classified per command | `read`: safe; others: unsafe | Routed through `GuardedEnv` |
| [`coop-data-doc`](https://github.com/kabukisensei/coop-data-doc) | Python CLI (`--json` / Markdown) | `lineage_impact`, `data_doc_generate` = `read` (or `write_local` to docs dir) | safe | Powers mandatory pre-plan impact checks |
| [`coop-sql-source-control`](https://github.com/kabukisensei/coop-sql-source-control) (`sqlsc`) | Python CLI (`--json`) | `status`/`diff` = `read`; `checkout`/`checkin`/`commit`/`data-add` = `write_local`; `deploy` = `write_external`; any named production database = `prod_mutation` with a permit for that destination | read: safe; mutations: unsafe | Parses deterministic `--json` output. Checkout, checkin, commit and data-add require `environment`, the database target in `sqlsc.yml`. Their `target` argument names a SQL object. |
| [`coop-schema-compare`](https://pypi.org/user/kabukisensei/) | Python CLI | `compare` uses read-only database intent and requires a destination permit for production | unsafe | Writes reports and promotion scripts under the repository’s `schema-compare` folder |
| **Tabular Editor CLI (`te`)** | Local CLI | `te_bpa_check` = `read`; `te_script` = `write_local`; `te_deploy` = `destructive`/`prod_mutation` | BPA: safe; mutations: unsafe | Auto-runs BPA in Verification phase |
| **Microsoft Fabric CLI (`fab`)** | Local CLI | Metadata/list/get = `read`; create/import/deploy = `write_external`/`destructive` | read: safe; mutations: unsafe | Uses active `az` login |
| **Microsoft Learn MCP** | `@earendil-works/pi-mcp` | All tools = `read` | safe | Up-to-date Fabric/Power BI/Azure docs |
| **Fabric / Fabric SQL Endpoint MCP** | `@earendil-works/pi-mcp` | Classified by tool + SQL parser; writes ask; prod needs permit | read: safe; writes: unsafe | Launch-time `az` bearer token |
| **Power BI Modeling MCP** | `@earendil-works/pi-mcp` | Reads run; edits ask; deletes/imports/deploys always ask; prod needs permit | read: safe; mutations: unsafe | Policy Kernel overrides any server flag |
| **Azure DevOps MCP** | `@earendil-works/pi-mcp` | Scoped to one org; reads run; PR/work-item mutations ask | read: safe; mutations: unsafe | Optional per `.coop/project.yml` |
| **Code-Mode** | `@earendil-works/pi-durable/codemode` | Sandboxed JS calling only injected read-only tools | safe | Collapses multi-step lineage/metadata queries into one turn |

### 5.2 Teaching Lineage & Impact Analysis via `coop-data-doc`

Both `lineage_impact` and `data_doc lineage` accept graph node IDs such as `gold_table:dbo.Orders` as well as object names.

Expose a dedicated `lineage_impact` tool over [`coop-data-doc`](https://github.com/kabukisensei/coop-data-doc)'s machine-readable output:

```typescript
interface LineageImpactInput {
  object: string;          // e.g. "silver.sales_order" or "Sales[Total Revenue]"
  direction: "downstream" | "upstream" | "both";
  maxDepth?: number;       // default 6 (silver -> proc -> gold -> view -> model -> measure -> report)
}
```

1. **Staleness detection:** Compares Git HEAD and dirty model files with the marker under the CLI config’s `output.dir`. Automatic refresh requires a readable CLI config and checks that the working directory, output directory and site directory are inside the write roots. If that check fails, the result is stale and the lineage target stays unverified. The tool does not know whether the CLI resolves relative output and cache paths against the config directory or the working directory, so it checks those paths relative to the printed config directory, the real config directory, and the working directory.
2. **Compact graph return:** Returns structured JSON listing impacted objects grouped by layer (`stored_procs`, `gold_tables`, `views`, `semantic_tables`, `measures`, `report_pages`) plus file paths—so the model gets complete blast-radius visibility in under 1,000 tokens.
3. **Policy coupling:** The Policy Kernel checks that every SQL/TMDL/DAX target in an edit `PLAN` has a corresponding `lineage_impact` call in the active turn before unlocking edit approval.

**Accepted limit.** The tool checks the config reported by `show-config` and passes its real path to `build --config`. Someone who can swap the config between those calls already has write access to the repository. The build writes to the locations specified by the config it reads at startup.

## 6. Enforced 6-Phase Analytics Workflow

Encode the delivery workflow in Chord session state so the harness—not prompt memory—enforces phase transitions:

1. **Discover & Impact (`phase: "discover"`):** Read-only tools unlocked. Agent reads relevant code, loads matching `.coop/skills/`, and runs `lineage_impact` (plus `coop-schema-compare` for promotions).
2. **Plan (`phase: "plan"`):** Agent emits a structured `PLAN` object to Chord state: goal, target files/objects, downstream lineage impact, applicable `coop-standards` rules, and destructive-change flags.
3. **Approve (`phase: "awaiting_approval"`):** Durable pause until the user approves in TUI/Desktop (or provides a typed permit for production).
4. **Backup & Execute (`phase: "execute"`):** `GuardedEnv` snapshots targets to `<client>/backups/`, then executes approved edits and CLI mutations.
5. **Verify (`phase: "verify"`):** Deterministic checks run automatically before handoff (built so far: the checks on every staged change set's review card, below):
   - `te` Best Practice Analyzer on touched TMDL/semantic models
   - `coop-data-doc` regeneration + lineage diff check
   - `sqlsc status` / `diff` verification
   - Self-check of the diff against injected `coop-standards` and `.coop/modeling-rules.md`
6. **Handoff (`phase: "handoff"`):** Outputs a concise summary (or `/deploy-brief`: changes by schema, standards check, downstream impact from docs, git authorship, destructive list). Source code stays uncommitted per guardrails.

### Built-In Durable Workflows

- `/schema-compare`: Runs `coop-schema-compare`, attaches `lineage_impact` for changed objects, and walks promotion review.
- `/deploy-brief`: Compiles a reviewer-ready deployment brief from git diff, `coop-schema-compare`, `coop-data-doc`, and standards checks.
- `/runbook <name>`: Parses `.coop/runbooks/<name>.md` into checkpointed durable phases with human approval gates between risky steps.

## 7. Client-Specific Knowledge Pack & Progressive Disclosure

To make default behavior match Cooptimize's and each client's modeling conventions without bloating every prompt, organize `<repo>/.coop/` into four small, predictable files/folders:

- **`.coop/architecture.md`** *(always loaded, target under 800 tokens):* Medallion layer map, Fabric Warehouse vs. Lakehouse split, D365 F&O ingestion conventions, environment names.
- **`.coop/modeling-rules.md`** *(always loaded, target under 1,200 tokens):* Star schema grain rules, surrogate key naming, SCD Type 2 conventions, T-SQL formatting, DAX measure patterns, and explicit anti-patterns.
- **`.coop/skills/<domain>/SKILL.md`** *(loaded on demand):* Domain playbooks (e.g., `tmdl-semantic-model`, `fabric-warehouse-proc`, `d365-bronze-to-silver`) matched by file extension or task intent.
- **`.coop/runbooks/<name>.md`** *(loaded only on `/runbook <name>`):* Client operational checklists.

Baseline org rules from `coop-standards` load from the Machine tier and merge beneath `.coop/modeling-rules.md`, with explicit annotations showing which rules are org-wide vs. client-specific.

## 8. Model Routing & Read-Only Subagents (`@coop/runtime`)

Configure `@earendil-works/pi-ai` (`createModels()`) with cloud providers and a local OpenAI-compatible Apple Silicon MLX provider, routing by **task role**:

| Role | Default Model Class | Used For |
| :--- | :--- | :--- |
| `planner` | Frontier cloud (high reasoning) | Multi-file `PLAN` synthesis, complex T-SQL/DAX refactoring, `/deploy-brief` |
| `coder` | Frontier cloud (coding-tuned) | Targeted file edits, TMDL/DAX authoring, standards diff self-checks |
| `explorer` | Local MLX (fast) or lightweight cloud | Read-only child subagents scanning large repos, summarizing `coop-data-doc` lineage, searching pre-compaction history |
| `reflector` | Local MLX (fast) | Post-session extraction of candidate user corrections into `proposed-learnings.jsonl` (as built: the session's own model; see section 9) |

### Default model and reasoning (pi-ai 1.8.0)

Every model call goes to ChatGPT Business (`openai-codex`); nothing else is a candidate. The library is `@earendil-works/pi-ai` and `pi-durable` `~1.8.0`: `gpt-6.2-sol` is in pi-ai's openai-codex catalog only from 1.8.0.

- **Default model: `gpt-6.2-sol`** (`DEFAULT_CODEX_MODEL_ID` in `packages/runtime/src/model-router.ts`). When the live catalog lacks it, the router takes the first available of `gpt-6.1-sol` > `gpt-6-sol` > `gpt-5.6-sol` (`CODEX_DEFAULT_ORDER`), then any other Sol model, newest version first, then every other model, newest version first (ties by ID). The selection's `reason` says which fallback happened, e.g. "Default gpt-6.2-sol is not in the openai-codex catalog: fell back to gpt-6.1-sol, ...". `/router` (`formatRouterDiagnostics`) shows it per role.
- **Default reasoning: `medium`** (`DEFAULT_REASONING_LEVEL`). `chooseReasoningLevel` checks it against the chosen model the way pi-ai does (`getSupportedThinkingLevels`: the model's `reasoning` flag and `thinkingLevelMap`, where `null` marks a level unsupported). If the model lacks it, the nearest supported level is used, the lower one on a tie, and the reason says so. A model that does not reason gets `off`.
- **Where it applies.** `createConfiguredModels()` returns the model and `reasoning`. The daemon passes both to `openCoopHarness`, which stores them as the root conversation's `model` and `thinkingLevel` when the conversation is created. pi-durable sends the level as pi-ai's `reasoning` option of every model call (`off` sends none). A session keeps what it was created with: one created before this change runs, and shows, `off`.
- **What the window sees.** The session snapshot has an additive `model: { provider, modelId, reasoning }` field (older daemons omit it), and the desktop top bar shows it as "gpt-6.2-sol · medium" on a chip that opens the picker (below).
- **Override.** `RouterConfig.explicitOverride` (`createConfiguredModels({ explicitOverride: { provider: "openai-codex", modelId } })`) wins over the default for the planner and coder roles. It must name `openai-codex`: an override naming any other provider is refused at run time, the default policy applies, and the reason says so. An override the catalog lacks also falls back to the default, with a note. No host reads `coop-model.json`; the pack's and the person's `models:` settings and the picker (below) are the way to choose.

### Model settings, the picker, and roles

Most of this is automatic: with nothing configured, a session starts on the default above. Teams adjust it per client pack, and people per client, without code changes; every value the window shows says where it came from.

**Where the settings live.** The same `models:` section in two files:

- the client pack, `.coop/project.yml` in the client repository: the team's limits;
- the person's own `user-config.json` in the client directory (`~/.coop/clients/<client_id>/`, `%USERPROFILE%\.coop\clients\<client_id>\` on Windows): what this person prefers for this client. The picker writes only `default` and `reasoning_default` here, and `roles.main.model` / `roles.main.reasoning` when the person set them (they stand for the same two and come first, so a pick is never shadowed). Every other setting is kept as written. It never writes the pack.

```yaml
models:
  allow: [gpt-6.2-sol, gpt-6.1-sol]   # empty or absent: every model of the live catalog
  default: gpt-6.2-sol                 # must be in this file's own allow
  reasoning_default: medium
  reasoning_max: high                  # off < minimal < low < medium < high < xhigh < max
  roles:                               # main, explorer, reviewer, light; each {model, reasoning, enabled}
    explorer: { model: gpt-6.1-sol, reasoning: low, enabled: false }
```

**Validation fails closed.** An unknown key (in `models:`, in a role, or at the top of `user-config.json`), an unknown role name, a value of the wrong type, a malformed model id, a `default` or role model outside the same file's `allow`, a level above the same file's `reasoning_max`, and `roles.main.enabled: false` are errors. An invalid pack is not opened (as before); an invalid `user-config.json` refuses the session's open and every pick (422 `user_config_invalid`, naming the file and the key), and is never overwritten. A role has exactly `model`, `reasoning` and `enabled`: no key can grant a permission. Other unknown top-level keys of `.coop/project.yml` are still dropped, but one that looks like a misspelling of `models` (`Models:`, `model:`, `modles:`, any case, `_`/`-`/digits ignored, one edit away; real words such as `mode` and `modes` excepted) is an error, so a typo never silently lifts the team's limits.

**Packs only restrict; a person only narrows the pack** (`resolveModelSettings` in `packages/runtime/src/model-settings.ts`):

- `allow`: the pack's list, narrowed by the person's. Models the pack does not allow are dropped from the person's list, with a note; a person's list that leaves none is ignored, with a note.
- `reasoning_max`: the lowest cap set wins. A level above the cap becomes the cap, and then shows the cap's source. A model with no supported level within the cap (pi-ai 1.8's `gpt-6.2-sol` has no `off`, so under `reasoning_max: off`) is never a default and is not offered; a note says "reasoning_max off leaves no level for gpt-6.2-sol". When the cap leaves no allowed model a level, the session still opens, `GET .../models` says why in `unavailable`, and a turn is refused (422 `model_none_usable`) until the settings change and a pick succeeds: nothing runs on a model and level the catalog or the settings rule out.
- `default` (and `reasoning_default`): the person's, then the pack's, then the built-in one. `roles.main.model` / `roles.main.reasoning`, when set, stand for that layer's `default` / `reasoning_default`.
- Fallback order when a default is not allowed, not in the live catalog, or has no level within the cap: the next layer's default, then the built-in default, then the built-in order (`CODEX_DEFAULT_ORDER`, then other Sol models, then the newest other model). The window says so in words in the top bar and the settings panel: "gpt-6.2-sol unavailable; using gpt-6.1-sol", or "... not allowed by the pack; using ...".
- Every setting that was set and cannot apply is a note, shown in the panel and by the TUI's `/model`.

**The live catalog.** Catalog text is untrusted: an entry whose id is not a model id (the pattern packs use: letters, digits, `.`, `_`, `:`, `-`, at most 128) is left out, and a note gives how many (never their text). Every client draws catalog and settings text on one line with hidden characters written out as `<U+XXXX>` (`displayText`, the approval card's character classes). What may be picked is pi-ai's `Models.getAvailable("openai-codex")`: the provider's models once a sign-in is stored, filtered by the provider's own per-account policy where it has one (pi-ai 1.8's openai-codex provider has none, so it is the whole 1.8 catalog). Signed out, nothing is offered and a pick is refused with the sign-in line. A new session's model is chosen from the last-known catalog (it must start before a sign-in). The menu shows only what the catalog says: the context window and the supported levels; never a price or an estimate.

**Picking** (`POST /v1/sessions/:id/model`, §10). The choice applies to the session's next turn, never to one that runs: while a turn runs or waits for an approval the daemon refuses it (409 `model_change_busy`); nothing is queued. It is refused for a model outside the live catalog (422 `model_unavailable`) or the allow list (403 `model_not_allowed`), or a level the model lacks (422 `reasoning_unsupported`) or the cap forbids (403 `reasoning_above_max`). An accepted pick is stored with the conversation (pi-durable's `configure`, through `CoopHarness.configureRoot`; a restart resumes with it), reported as a `model_changed` delta in `seq` order (the snapshot's `model` says the same from then on), and saved to the person's `user-config.json`, so the next session of that client starts with it. A model choice touches no approval, grant or permit: production still needs a person's separate go-ahead, given outside this session, whatever model runs.

**On open.** A new session starts on the effective default. A resumed session whose stored model the settings no longer allow (or that left the catalog, or whose level is above the cap) is moved to the effective default before any turn, and a note says what changed. With a turn left unfinished it is not changed (that would be mid-turn); the note says so. A session opened before sign-in starts on the last-known catalog; when the signed-in account's live catalog lacks its model, `GET .../models` says so ("gpt-6.2-sol is not in the live catalog for this account; your next message uses gpt-6.1-sol"), and the next turn, before it starts, moves to the settings' choice against the live catalog (a `model_changed` delta and a note).

**Roles are configuration only today.** `main` is the session's conversation. `explorer`, `reviewer` and `light` are resolved and shown (with their sources; built-in: the main model, `low`/`high`/`low`, off), and nothing starts them: no subagent is spawned in this version. A person may turn a role off, never on where the pack turned it off. Their intended behaviour, not built:

- **explorer**: a cheap model, read-only tools, for scanning a repository; returns a short finding.
- **reviewer**: the main model at high reasoning in a fresh context, reviewing a change before a person sees it.
- **light**: a cheap model, read-only, for small chores (titles, summaries).
- None of them may write, approve anything, or touch production.

**Subagent isolation:** Explorer subagents spawn as `pi-durable` child conversations with `tools` locked to `"read"` only and a capped token budget, returning only a distilled finding to the parent conversation so noisy file reads never pollute main context.

## 9. 3-Tier Memory & Safe Self-Improvement Loop

Memory is strictly partitioned by client and never silently modifies permanent rules:

1. **Tier 1 — Session & Operational Memory (Automatic, Client SQLite/Chord):** `pi-durable` persists full transcripts, background compaction summaries, `search_history` over pre-compaction turns, and shared Chord state (verified schemas, open blockers, active plan).
2. **Tier 2 — Client Correction Memory (Proposed, Human-Approved):** At session end (or on `/learn`), the `reflector` role scans the turn log for explicit user corrections or newly discovered client quirks (e.g., *"this client prefixes views with `vw_`"* or *"external Data Factory pipeline reads `gold.fact_orders`"*). It writes structured candidates to `<client>/proposed-learnings.jsonl`:
   - Target file (`<client>/memory.md` or `<repo>/.coop/modeling-rules.md`)
   - Proposed diff + one-sentence rationale + source session/turn ID
   - Reviewed via `coop learnings review` (Approve / Edit / Reject) before anything is written.

   **As built.** `POST /v1/sessions/:id/reflect` gives the session's model a bounded transcript and guarded reads of `modeling-rules.md` and `memory.md`. It refuses a busy session or a second reflection (409), limits the model call, and cancels it on shutdown. A proposal needs an exact, single-line quote of at least three words and 12 characters from one user message. Text is limited to 400 characters. Credential and private-data checks cover the proposal, evidence and rationale. Changes replace or remove existing list items, or add a new line. Up to eight proposals are kept, with a count of rejected proposals. The cue-word fallback runs the same checks when the model is unavailable or the response cannot be parsed.

   `GET /v1/sessions/:id/learnings` shows client-wide memory proposals and rules for the current checkout. It returns 409 if pending entries are only for other repositories. `POST /v1/sessions/:id/learnings/:learningId` accepts `"approved"` or `"rejected"` as its `decision`. Approval preserves line endings and takes an out-of-repo backup of an existing repo rules file. A stale change or one for another repository returns 409 and stays pending. Edit-before-approve, the CLI review and a UI are planned.
3. **Tier 3 — Cross-Client Standards Promotion (Manual / Periodic):** Patterns that recur across two or more clients (Fabric T-SQL quirks, TMDL BPA lessons) are manually promoted to the shared `coop-standards` repo, preserving strict client confidentiality.

## 10. Local Daemon & Client Protocol (`@coop/daemon`)

Adopt the local-daemon architecture demonstrated in [`disler/durable-pi`](https://github.com/disler/durable-pi):

- **Process model:** One local `coop-daemon` process owns the active client's `Harness` and `agent.sqlite`. Closing a terminal or desktop window never kills an in-flight turn.
- **API surface:**
  - `POST /v1/sessions` — open/resolve a client workspace (`ResolvedScope`) and create/resume a session.
  - `POST /v1/sessions/:id/turns` — submit input with an idempotent `requestId`; `mode: "steer"` adds it to the running turn instead, and `attachments` carries images and text documents (§4.7).
  - `WS /v1/sessions/:id/stream` — wraps `Conversation.watch()`, sending `hello -> snapshot -> Chord deltas`. Reconnecting starts from a fresh snapshot with zero lost state.
  - `POST /v1/sessions/:id/approvals/:approvalId` — approve, reject, or supply a typed production permit for a paused Policy Kernel task.
  - `POST /v1/sessions/:id/answers` — answer the open `ask_user` question (charter form; never an approval, §4.8).
  - `POST /v1/sessions/:id/questions/:questionId` — answer a legacy first-form question; only on a daemon opted into the first form (`legacyAskUser`, §4.8).
  - `GET /v1/sessions/:id/models` — what the model picker offers (the live catalog for the signed-in account, narrowed by the `models:` settings), every setting with its source, the roles, notes, and a fallback in words (§8).
  - `POST /v1/sessions/:id/model` — `{ modelId, reasoning }` for the next turn. Same Host, token and body-size rules as the other routes; the body has exactly those two fields. Refused while a turn runs (409 `model_change_busy`, with a line the window shows); see §8 for the other refusals. Accepted changes are reported as a `model_changed` delta.
- **Clients:** Build `apps/tui` (`@earendil-works/pi-tui`) first, then point `apps/desktop` and `apps/cli --headless` at the exact same daemon endpoints.

## 11. Phased Implementation Plan & Acceptance Criteria

### Phase 1: Core Runtime, Config & Policy Kernel (Weeks 1–2)
- Scaffold the `pnpm` monorepo and pin `@earendil-works/pi-durable` behind `@coop/runtime`.
- Implement `@coop/config` Three Places resolver + downward-only guardrail validation.
- Implement `@coop/policy` (`registerCoopTool`, `PolicyHook`, SQL/Git classifiers, `GuardedEnv` backups + path jail, `guardrails-audit.jsonl`).
- **Acceptance tests:**
  - Write tool blocked when no approved `PLAN` exists.
  - `git commit` on `.sql`/`.tmdl` blocked; `.md` docs allowed after approval.
  - Every `edit` creates a timestamped backup under `<client>/backups/` before modifying disk.
  - `SIGKILL` mid-tool-call recovery test: `"safe"` reads resume cleanly; `"unsafe"` writes halt for human confirmation instead of double-running.

### Phase 2: `coop` CLI Adapters, Lineage Gate & Client Profiles (Weeks 3–4)
- Wrap `coop-data-doc` (`lineage_impact` + staleness check), `coop-sql-source-control`, `coop-schema-compare`, and Tabular Editor CLI (`te` BPA).
- Enforce the mandatory `lineage_impact` pre-plan check in the Policy Kernel.
- Implement `.coop/` progressive loader (`architecture.md`, `modeling-rules.md`, `skills/*/SKILL.md`, `runbooks/*.md`).
- **Acceptance tests:** Editing a silver table column without running `lineage_impact` is blocked; running `lineage_impact` populates downstream gold/model/measure impact into the `PLAN`; post-edit `te` BPA runs automatically.

### Phase 3: Microsoft MCP Bridge, Model Routing & Self-Learning (Weeks 5–6)
- Build the policy-wrapped `@earendil-works/pi-mcp` bridge (`fabric`, `fabric-sqlendpoint`, `powerbi-modeling-mcp`, `azure-devops`, `microsoft-learn`) with launch-time `az` token injection.
- Wire `@earendil-works/pi-ai` role-based routing (local MLX + cloud) and read-only explorer subagents.
- Implement the post-session `reflector` hook and `coop learnings review` approval CLI.
- **Acceptance tests:** A mock MCP server exposing a write tool under a read-only flag is still intercepted by the Policy Kernel; explorer subagent runs on local MLX with zero write tools; a user correction produces a reviewable diff in `proposed-learnings.jsonl` without auto-editing `.coop/modeling-rules.md`.

### Phase 4: Daemon, TUI, Desktop & Packaging (Weeks 7–8)
- Expose `@coop/daemon` over HTTP/WebSocket using `Conversation.watch()`.
- Build `apps/tui` (`@earendil-works/pi-tui`) with live plan/approval/lineage views, then connect `apps/desktop` to the same protocol.
- Package a clean cross-platform installer (`coop install` / `coop doctor`) with zero PowerShell execution-policy shims.
