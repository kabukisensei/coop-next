# Review before apply

Status: proposal. Requirement from Aaron (2026-12-04): coop-next shows every
piece of code it is about to change, in the app window, and nothing is applied
until he has reviewed it there. Some stored procedures are very long.

## Update 2026-12-04 (later): review happens in the chat, after internal review

Aaron's decision: when the plan is ready, coop-next shows what it wants to
write, in the chat, before anything is applied. It runs standards checks and
reviews internally first, so the proposal is its best offer, and feedback comes
after that. This replaces the idea of a separate review pane; the staged change
set below is unchanged, only the surface moves.

### Proposal flow

1. **Draft** the change set into the overlay (nothing on disk, nothing in the database).
2. **Deterministic checks first** (no model, no false positives): `coop-standards` and `.coop/modeling-rules.md` check, Tabular Editor BPA on staged TMDL, SQL parse, data-doc lineage diff against the plan, secret scan.
3. **Independent critique pass** in a fresh context (a different reviewer prompt, ideally a different model), told to find defects and to cite file and line. Findings that hold up are fixed; the draft is re-checked. Loop at most twice, then stop and report what is still open.
4. **Post the proposal in the chat:** a short summary per hop (what, why, downstream impact), the checks that ran with their result, findings fixed, findings left open (never hidden), then the annotated code in chunks (below).
5. **Feedback in the chat.** Reply in plain language, or quote a chunk. The agent revises the staged edit, re-runs steps 2 and 3, and posts only what changed.
6. **Apply** only on an explicit approve action, hop by hop or all, then verify on real files.

### What the chat shows (decided by Aaron)

Not whole files. Each change is a hunk: the changed lines with 3 lines of
context above and below, and the real line numbers from the actual file
(old and new numbers side by side, so the reviewer can find the spot in
SSMS, Tabular Editor or the repo). Gaps between hunks fold to one
"... N unchanged lines (a-b) ..." row. For live DEV SQL the numbers are lines
within the object's current definition. The full object is one request away
("show the whole proc"), never posted by default.

```
dbo.usp_load_fact_sales   (live DEV)   hunk 2 of 3   why: rebate now net of returns
  41   41 |   FROM stg.sales s
  42   42 |   JOIN dim.customer c ON c.sk = s.customer_sk
  43      | - WHERE s.is_deleted = 0
       43 | + WHERE s.is_deleted = 0 AND s.status <> 'VOID'
  44   44 |   GROUP BY ...
  ... 118 unchanged lines (45-162) ...
```

### Chunking rule, from evidence

- Reviewer effectiveness falls as the amount of code per review grows. In the Cisco study (2,500 reviews, 3.2M lines), reviews under about 200 lines found several times the average defect density; none over 250 lines exceeded 37 defects per 1,000 lines; the authors advise 200 lines and an absolute maximum of 400, at 300 to 500 lines per hour, under 60 minutes per sitting. Source: SmartBear, "Best Kept Secrets of Peer Code Review" (Cisco case study, 2006), https://smartbear.com/learn/code-review/best-practices-for-peer-code-review/ . Caveat: 2006, human-written code; what carries over is the human attention limit.
- The same study found authors who annotated their changes had far fewer defects, presumably because annotating forces a self-review. So every chunk carries a short "why" note.
- Rule: with context-only hunks most proposals are small. As a guard, post at most about 200 changed lines per message (hard cap 400); a bigger change is split at structural boundaries (statement, CTE, measure) and posted one part at a time, and the user says "next". Unchanged lines always fold.

### Why an internal critic first, and its limits

- LLM critics caught more inserted bugs than paid human reviewers, and critiques were preferred over human critiques in 63% of cases; human plus critic teams hallucinated less than the critic alone. Source: McAleese et al., OpenAI, "LLM Critics Help Catch LLM Bugs", https://arxiv.org/abs/2407.00215 . Caveats from the paper: short Python snippets, no multi-file repos, and critics still produce nitpicks and hallucinated bugs. So deterministic checks run first, the critic's claims must cite lines, and unverifiable claims are labeled as such rather than silently applied.

### What the evidence does not settle

No source I found compares reviewing in a chat against a dedicated diff pane. Chat-first is chosen because it matches the daemon's transcript model and costs least; we measure it (time to approve, defects caught after apply, revisions per proposal) and revisit a separate pane if long procs prove awkward.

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
