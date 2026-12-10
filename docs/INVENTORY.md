# Capability inventory: coop-agent to coop-next

Purpose: keep every capability worth keeping while rebuilding on pi-durable.
Nothing is dropped silently: each row gets a decision (keep, improve, replace,
retire) with a reason, and "retire" needs an owner's yes.

Source: coop-agent `origin/main` ee1a51b1 (read 2026-12-04). coop-next status is
from `docs/DESIGN.md` and the code as it stands; "not run" means read, not executed.

## Where the efficiency comes from (no capability loss)

| Today in coop-agent | Cost | In coop-next |
| --- | --- | --- |
| CLI written twice (`bin/coop`, `bin/coop.ps1`, `lib/common.ps1`, `.sh` twins) plus a parity checker | double the code and tests; drift bugs; Windows-only quirks | one TypeScript core on all OSes |
| Four runtimes: PowerShell, Bash, Python (`lib/*.py`), Node (`lib/*.mjs`) | each is a prerequisite and a failure point at install | one Node runtime, bundled in the app |
| Pi wrapped through shims, env vars and `--mode rpc` | launch fragility; token helper; PATH collisions | owned harness, tools called in-process |
| Guardrails as an extension reacting to Pi events | cannot stop a replay after a crash | policy hook on every tool call plus crash-safe replay rules |
| Config spread over user.json, project.yml, features, MCP config, standards registry | the main setup burden for teammates | Three Places config; client pack in the client repo |
| Always-loaded context (guardrails about 12.7 KB, 16 skills, 13 prompts at last count) | tokens on every turn | progressive disclosure: small always-loaded pack, rest on demand |

## Commands (`coop <cmd>`)

| Command | Decision | Note |
| --- | --- | --- |
| launch (`coop`) | keep, improve | daemon + TUI; client picked from the pack |
| `install`, `uninstall`, `update`, auto-update | replace | one installer per OS; per-user; bundled runtime |
| `doctor` (`--fix`, `--json`) | keep, improve | becomes the first-run flow: check, fix per user, say what is missing |
| `onboard`, `profile` | keep, merge | one first-run; profile in the Machine tier |
| `sync` | keep | exists in coop-next (`--check`, `--lock-only`, `--fail-on-drift`) |
| `support` (offline, sanitized bundle) | keep | not ported yet |
| `feedback` | keep | not ported yet |
| `data-doc`, `catalog snapshot/status` | keep | `data-doc` adapter ported; catalog not ported |
| `version`, `help` | keep | trivial |
| `desktop` | replace | new Electron app on the daemon |
| `dev teamai` | **retire** | unused by the team |
| `dev context-budget`, `dev fabric` | decide | maintainer tools; decide per tool |

## Extensions

| Extension | Decision | coop-next |
| --- | --- | --- |
| coop-guardrails | keep, improve | `@coop/policy`: classifiers ported; hook wiring on `feat/pi-durable-harness` (in review) |
| coop-tools | keep | `@coop/tools-coop`: data-doc, sqlsc, schema-compare, Tabular Editor, report author, MCP contracts, web fetch, ask-user |
| coop-profile | keep | `@coop/config` profile loader |
| coop-router (model routing) | keep | `@coop/runtime` model router (partial) |
| coop-codemode | verify | pi-durable documents a Code Mode; confirm it covers this before porting |
| coop-powerline (footer, splash) | **retire** | unused. The app keeps a plain workflow-phase status line, nothing more |

## Skills (16) and prompts (19)

Mapping is not done. Skills load from `.coop/skills/` and upstream catalogs in
coop-next, and DESIGN section 6 defines a 6-phase workflow (discover, plan,
approve, execute, verify, handoff) plus three built-in durable workflows
(`/schema-compare`, `/deploy-brief`, `/runbook`). The 6-phase flow would absorb
some prompts (`spec-first`, `new-fact`, `new-load`, `slice-next`); the three
workflows map directly to existing prompts. First pass, to confirm one by one:

- Keep as client or domain skills: dax-patterns, sql-formatting, tabular-editor-bpa, power-bi-report-authoring, power-bi-report-review, power-bi-impact-analysis, report-themes, data-doc-analysis, fabric-workspace-review, azure-devops, fabric-apps, custom-visuals, add-silver-columns, git-helper, coop-workflow.
- Retired (unused by the team): team-knowledge skill, share-learning prompt, team-knowledge sync in `coop sync`.
- Keep, always current: the Microsoft skills catalog (`_microsoft`). Refreshed automatically through the pinned lockfile; see CHANGE-CHAIN.md.
- Decide with usage evidence: daily-logger.
- Prompts to fold into the 6-phase flow: spec-first, new-fact, new-dimension, new-load, dax-measure, model-table, slice-next, handoff, pr-description.
- Prompts that become built-in durable workflows: schema-compare, deploy-brief, runbook.
- Prompts to keep as slash commands: discovery, explain, annotate, blindspots, devil, quiz, fabric-architecture-review, clean-model, clean-unused.

## Retired for coop-next (confirmed by Aaron 2026-12-04: nobody on the team uses them)

- TeamAI / team-knowledge (`dev teamai`, the `team-knowledge` skill, `/share-learning`, shared-knowledge sync). Reviewed client learnings still flow through coop-next's own approved-corrections file in the client pack.
- Fleet digest and fleet publishing from `doctor` (`fleet-digest`, `doctor --publish`).
- coop-powerline footer and splash.
- Window panes: git diff, history, team share.
- Change history (shadow-git action history with restore). Power BI work is protected by git; live DEV SQL is protected by a definition capture before each write (see CHANGE-CHAIN.md). The out-of-repo backups in the policy kernel stay: they are a guardrail, not the history feature.

Platforms: Windows is primary; Linux and macOS are supported where practical (see DESKTOP.md). Linux is not "retired": coop-next supports Linux and macOS, which
supersedes the earlier decision to keep Linux off coop-agent's main. coop-agent
itself is unchanged by any of this.

## Guardrails and features worth carrying over exactly

Source-commit blocking, destructive shell/SQL classification, production
permits issued outside the session, out-of-repo backups, lineage gate before
plan, plan-before-edit for direct writes, standards resolved from the canonical repo, change
history (shadow git), per-client instructions, diff review comments. Each needs
its coop-agent test ported with it (about 44,000 lines of tests are the
record of why each rule exists).

The daemon stages built-in file edits in an overlay and asks for approval
of the exact change-set hash before replay. It supports per-hop rejection,
review comments, stale-base refusal, and rollback. [File staging and review](A4A-STAGING.md)

A4b first cut is implemented in the desktop window with a temporary demo.
TUI change-set review is pending. [Desktop change-set review](A4B-WINDOW.md)

## How we measure "better"

- Steps and minutes from download to the first useful answer on a clean VM.
- Prerequisites a teammate must install by hand: today several, target zero.
- Tokens loaded before the first user turn.
- Cold start time.
- Capability parity: every row above is kept, improved or retired by name.
- Crash test: kill mid-turn, resume, no unsafe step re-run. Passes on Linux on the harness branch; Windows CI still to do.

## Replacing coop-agent: the gate

coop-agent stays the team's tool until all of this is true:

1. Every inventory row is resolved (kept and ported, improved, replaced, or retired by name).
2. All ported guardrail tests pass in CI on Ubuntu, macOS and Windows, including the crash-recovery test on Windows.
3. Real-client acceptance on the VM, starting with DEV workspaces and fake data, then a client sandbox, then one live client DEV session.
4. A teammate other than Aaron installs from the download and reaches a first useful answer unaided; steps and minutes recorded.
5. Neon review of the whole branch with no Blocker or Major findings.
6. Aaron's explicit go. Until then both run side by side with separate config, and no installs on a client VM happen without his word.
