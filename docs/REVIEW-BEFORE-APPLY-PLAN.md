# Review before apply: how to build it (slice A4 plan)

Status: proposal, for the owner's decisions (section 7). Nothing here is built. This builds on two
documents that already decide the behaviour and are **not changed by this one**:
[`REVIEW-BEFORE-APPLY.md`](REVIEW-BEFORE-APPLY.md) (what the person sees, the chunk rule, the
proposal flow) and [`CHANGE-CHAIN.md`](CHANGE-CHAIN.md) (hops, ordering, layers). This file adds
what the code and a spike say about building them.

## 1. What the existing design already settles

Stage the change set in an overlay and write nothing; run deterministic checks, then a critique pass;
post hunks with three lines of context and real line numbers, split at about 200 changed lines (hard
cap 400) at structural boundaries, one part at a time; per-hop approval, per-hunk accept, reject or
comment; apply only on an explicit approve, then verify. Mutating `bash` cannot be previewed and stays a
per-call approval. This plan does not reopen any of that.

## 2. Today's code, as far as it was read

- `beforeTool` (`durable-adapter.ts`) judges each call with the policy kernel. Approval is
  **block, then grant, then retry**: the call is blocked, the person approves, a one-shot grant bound
  to the exact arguments and real paths is recorded, and the model's retry of the same call consumes it.
- Kernel step 4 denies any `write_local` call until a plan is approved (`approvedPlanId` or
  `editModeEnabled`). *Not traced:* what steps 6 and 7 decide for an `edit` after the plan is approved
  (still a per-call approval, or allowed). The first slice must trace this before anything is built on it.
- The window's approval card shows the request as the model wrote it, with no diff and no check that the
  file still matches. Backups are taken before any write.
- The coding tools run over an injectable env (`createCodingTools`, `GuardedDurableEnv` over a raw
  `NodeExecutionEnv`, with `opts.rawEnv` as the seam). `edit` takes `{ path, edits: [{ oldText, newText }] }`
  and returns `diff`, a unified `patch` and `firstChangedLine`; `write` returns none of these.

## 3. Evidence: the staging env can be the real tools over a recording env

The overlay in `REVIEW-BEFORE-APPLY.md` ("stage, do not write") needs the model's edits to behave
exactly as they will when applied. The edit tool's matching (exact, then fuzzy; line endings and BOM
kept; several edits against one original) is pi-durable's and is not exported. A second implementation
could preview a change the tool then does not make. The alternative: run the **real** tool against an
env that is real for everything except `writeFile`, which records and writes nothing.

Spike (throwaway script, not committed; pi-durable 1.5.2, Node 26, Linux). Each case once on the
recording env and once for real on a copy of the file:

| Case | Disk untouched | Recorded write equals a real apply |
|---|---|---|
| LF file, one edit | yes | yes |
| CRLF file | yes | yes |
| UTF-8 BOM file | yes | yes |
| Two edits far apart | yes | yes |
| Fuzzy match (smart quotes in the file, straight quotes in `oldText`) | yes | yes |
| `oldText` not found | yes | same error as a real apply |
| `oldText` twice | yes | same error as a real apply |
| `write`, new file | yes (one write recorded) | no `details` returned: no diff |

Not shown: Windows, very large files, a hostile file (huge line, binary), `write` over an existing file,
and a *read-through overlay* (a later tool call reading an earlier staged edit). Section 6 makes those
the first slice's acceptance.

## 4. The build, in slices

Each slice: one builder, a different reviewer, three-OS CI, tests only gain lines.

- **A4a: the staging env and the change set (daemon and runtime).**
  - `StagingEnv`: reads check the overlay first, then the real file; `writeFile` records
    `{ path, baseHash, bytes }` and writes nothing; nothing else is overridden. It lives in
    `durable-adapter.ts` (the one file that may import pi-durable) and wraps `GuardedDurableEnv`, so the
    path guards and secret-name refusals still apply to every staged path.
  - `edit` and `write` run through it during the plan and execute phases; the model sees its own staged
    edits.
  - The change set: ordered hops (`CHANGE-CHAIN.md`), each with target, before text, after text and hunks.
    Hunks for `edit` come from the tool's own `patch`; for `write`, from a small line diff of the current
    text against the recorded bytes, **with a conformance test that runs that same diff on the edit cases
    and requires the same hunks as the tool's patch**.
  - **Apply** replays the recorded bytes through the real guarded env, backup first, **writing only if the
    file's current hash still equals `baseHash`**; otherwise that hop is refused and re-proposed. What is
    approved is therefore what is written, byte for byte, and the stale-file guard needs no race window.
  - The frame: a new optional `changeSet` on the approval frame, additive like `questions` and `model`
    (older clients ignore it). `REVIEW-BEFORE-APPLY.md` says "protocol version bump"; additive optional
    avoids one (decision 3).
- **A4b: the window and the TUI.** The proposal in chat as specified: summary per hop, checks that ran,
  hunks with real line numbers, the full object on request. First cut: unified hunks per hop, approve or
  reject per hop, a comment that goes back to the agent. The jump bar, structural units, word-level
  highlight and virtualised rendering follow once the first cut is used.
- **A4c: the deterministic checks** (step 2 of the proposal flow). Available now: the secret scan
  (`secret-scan.ts`), a size rule, a stale-base check, `te_bpa_check`, `lineage_impact`. Needs a declared
  form first: a pack's standards (`.coop/modeling-rules.md` is prose today).
- **A4d: the critique pass.** Needs a reviewer role that can run. Roles ship as configuration only today
  (no spawning), so this waits for that work.
- **Live DEV SQL.** `sqlsc_mutate` and the layers that are not text files (`te_mutate`, `pbi_report_mutate`)
  need their own staging and preview; the file tools come first.

## 5. What changes in the kernel's meaning (the real risk)

Today a write is judged when it is attempted. Under staging, an `edit` during the plan phase has no
external effect, and the gated act becomes **apply**. Two requirements follow, and a reviewer should
attack them first:

1. **A staged write must be unable to reach the disk or a database, provably.** `StagingEnv` overrides
   only `writeFile` (and the other mutating methods: `appendFile`, `truncateFile`, `renameFile`,
   `createDir`, `removeFile` if present); a test with a filesystem spy must show that a whole staged
   session writes nothing outside the recorded overlay. A tool that bypasses the env (a shell command)
   is not staged and keeps today's per-call approval.
2. **Apply must be the single gated step.** The kernel decision that gates apply is `write_local`
   as today, and production is never satisfiable by an approval. An approval is for a **specific change
   set** (its hash), not for "whatever is staged now".

Also stated plainly: a `bash` command reads the real disk, not the overlay, so a check that shells out
(a SQL parser, a BPA run) sees the **unstaged** file. Verification that needs real files runs after apply,
as the existing design already says; checks that can run on the overlay must go through the env.

## 6. Acceptance for A4a (first slice)

- Trace the kernel (steps 6-7) for `edit` after plan approval; record the result in the slice report.
- A corpus of at least 30 cases (LF, CRLF, BOM, fuzzy, multi-edit, empty file, new file, write over an
  existing file, a very long line, binary, a path with spaces, a read after a staged edit) where the
  staged result equals a real apply on a copy.
- A filesystem spy proves a staged session writes nothing; a file changed after staging makes apply
  refuse that hop; a failed dry run produces no proposal; a hostile line (bidirectional characters, one
  megabyte) renders inert; a denied or secret-named path has no preview.
- Windows and macOS CI green, and the first slice's Windows check on the dev VM (CRLF file, a long path,
  an OneDrive folder) before the window slice starts.

## 7. Decisions for the owner

1. **Granularity of approval.** `REVIEW-BEFORE-APPLY.md` says hops approve or reject individually and
   hunks can be accepted, rejected or commented. Today a grant is per call. The plan above follows your
   document (per hop), and treats per-hunk accept inside a hop as a later step (apply only the accepted
   hunks means writing something the model did not ask for as one change, and telling it). Confirm.
2. **Apply by replay, with a hash condition** (above) rather than by re-running the tool. Recommended:
   it makes "what you approved is what is written" a property of the code. Confirm.
3. **Protocol.** Additive optional `changeSet` (no version bump) or a version bump as the document says.
4. **Order.** A4a (daemon) before A4b (window), as above, or a thin vertical slice first (one hop, one
   file, in the window) to see the card sooner at the cost of rework.
5. Your two open questions from `REVIEW-BEFORE-APPLY.md` stand: one click for a plan with N hops or one
   per hop, and whether verification should run against the overlay first where it can.
