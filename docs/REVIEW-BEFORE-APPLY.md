# Review before apply

Status: proposal. Requirement from Aaron (2026-12-04): coop-next shows every
piece of code it is about to change, in the app window, and nothing is applied
until he has reviewed it there. Some stored procedures are very long.

## How the harness has to change

Today (branch `feat/pi-durable-harness`) an approval is a block-then-retry on a
tool call, and the approval carries only the tool name and arguments. The user
cannot see the resulting code, and each edit is approved alone. Three changes:

1. **Stage, do not write.** In the plan and execute phases, `edit`, `write` and
   live-SQL tools write to an overlay inside the guarded env, not to disk or to
   the database. `GuardedDurableEnv` already implements the full `ExecutionEnv`,
   so reads check the overlay first and the model sees its own staged edits.
2. **One change set per plan.** The overlay is the change set: ordered hops
   (see CHANGE-CHAIN.md), each with object, target (git file or live DEV
   object), before text, after text and hunks. The daemon sends it in an
   `approval_requested` frame (new field `changeSet`; protocol version bump).
3. **Apply on approval, then verify.** Approving applies the hops in order
   (backups and definition capture first), then runs the verify checks, which
   need real files (BPA, data-doc check, `snapshot --build`). A failed verify
   offers a revert from the backups. Hops can be approved or rejected
   individually; a rejected hop drops its dependents from the plan and says so.

Limit to state plainly: anything that changes files through a shell command
cannot be previewed. Mutating `bash` calls stay per-call approvals and the
agent is told to use `edit`/`write` for code.

## Reviewing long code

Defaults that keep a 2,000-line procedure reviewable:

- **Changes only.** Unchanged regions fold to "N unchanged lines", with 3 lines of context around each hunk; expand on click.
- **Hunk list and jump bar.** A gutter strip shows where the hunks are in the file; next/previous hunk by key. Hunks are named by structure (the statement, CTE, or measure they sit in), not only by line numbers.
- **Structural units.** For T-SQL show the enclosing statement or CTE; for TMDL the measure or column; for PBIR the visual or page. Review one unit at a time, with the whole file one click away.
- **Word-level highlight** inside changed lines, whitespace-only changes hidden by default with a count.
- **Unified by default, side by side on demand.** Long lines wrap or scroll horizontally per file.
- **Summary first.** Per hop: what changed, why, and the downstream objects it touches (from the lineage graph), then the diff.
- **Per-hunk accept, reject or comment.** A comment goes back to the agent, which revises the staged edit.
- **Performance.** Virtualize the rendered lines; compute the diff in the daemon, not the renderer; send hunks plus fold ranges, not whole files, for files over a size cutoff.

## Reuse from the current window

`desktop/renderer/diff-view.mjs`, `unified-diff.mjs`, `pane-changes.mjs` and the
comment-on-a-line flow already exist. They are the starting point; the folding,
hunk navigation and structural units are new.

## Open questions

- Should approving a plan with N hops be one click, or one confirmation per hop?
- Is a revert-on-failed-verify enough, or should verify run against the overlay first where it can (SQL parse checks, TMDL validation)?
