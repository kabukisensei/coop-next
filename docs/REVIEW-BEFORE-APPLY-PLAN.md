# Review before apply: how to build it (slice A4 plan)

Status: decided (section 7). Nothing here is built. This builds on two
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

## 2. Today's code

- **No edit can succeed in a live session today (traced 2026-12-07).** Kernel step 4 denies every
  `write_local` call until `approvedPlanId` or `editModeEnabled` is set; step 8 then *allows* it with no
  per-call approval ("Approved under active PLAN"). Nothing outside tests sets either: `approvePlan()` is
  called only from tests, and `editModeEnabled` is never set. `daemon-turns.test.ts` pins the deny as
  "not approvable". So the PLAN step in `DESIGN.md` (phase plan, awaiting_approval, execute, a structured
  PLAN object) has no production code, and coop-next can read and analyse but cannot change a file.
  **A4 is where editing first becomes possible**, not a better preview of something that already works.
- `beforeTool` (`durable-adapter.ts`) judges each call with the policy kernel. For the calls that do ask
  (destructive, external, production), approval is **block, then grant, then retry**: the call is blocked,
  the person approves, a one-shot grant bound to the exact arguments and real paths is recorded, and the
  model's retry consumes it. The window's approval card for those calls shows the request as the model
  wrote it, with no diff.
- Backups are taken before any write (`DESIGN.md`).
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

Today there is no way through the plan gate. Under this design the **approval of a change set takes the
place of the missing PLAN step**: the model stages edits against the overlay (no effect on disk), the
person approves the resulting change set, and only then are the bytes applied. Three requirements follow,
and a reviewer should attack them first:

1. **A staged write must be unable to reach the disk or a database, provably.** Staged `edit` and `write`
   calls run against `StagingEnv`, which overrides every mutating method (`writeFile`, `appendFile`,
   `truncateFile`, `renameFile`, `createDir`, and removal where present); a test with a filesystem spy
   must show a whole staged session writes nothing outside the recorded overlay. Because staged writes
   have no external effect, the kernel may let them through step 4 **without** an approved plan; this needs
   a distinct, explicit decision in the kernel (a staged-write capability or equivalent), not a quiet
   exception to `write_local`. A tool that bypasses the env (a shell command) is not staged and keeps
   today's rules.
2. **Apply is the single gated step.** A new capability for applying a change set always asks, is bound
   to the **hash of that exact set**, and is never satisfied for a production target by any approval.
   Approving the set records an approved plan id for that set and permits exactly that apply, nothing
   else. One click covers the whole set (section 7, decision 5).
3. **The existing `write_local` rules do not loosen.** Direct (unstaged) edits stay denied without a plan,
   as today; the new path is additive and every existing kernel test keeps passing unchanged.

Also stated plainly: a `bash` command reads the real disk, not the overlay, so a check that shells out
(a SQL parser, a BPA run) sees the **unstaged** file. Checks that can run on the overlay go through the
env; verification that needs real files runs after apply, as the existing design already says.

## 6. Acceptance for A4a (first slice)

- Add a live-session test, through the real daemon with the fake model, that today **fails**: the model asks to edit a file, the edit is staged, a change-set card appears with real hunks, nothing is on disk, approving writes exactly those bytes, and denying leaves the file untouched. Show it failing on `main` first.
- A corpus of at least 30 cases (LF, CRLF, BOM, fuzzy, multi-edit, empty file, new file, write over an
  existing file, a very long line, binary, a path with spaces, a read after a staged edit) where the
  staged result equals a real apply on a copy.
- A filesystem spy proves a staged session writes nothing; a file changed after staging makes apply
  refuse that hop; a failed dry run produces no proposal; a hostile line (bidirectional characters, one
  megabyte) renders inert; a denied or secret-named path has no preview.
- Windows and macOS CI green, and the first slice's Windows check on the dev VM (CRLF file, a long path,
  an OneDrive folder) before the window slice starts.

## 7. Decisions (recorded 2026-12-07)

Answered by the owner:

1. **Granularity.** Approval is per hop, as `REVIEW-BEFORE-APPLY.md` says, with per-hunk accept as a later step.
2. **Apply** is by replay of the recorded bytes, conditional on each file's hash. Confirmed.
3. **Protocol.** An additive optional `changeSet`, no version bump (the planner's recommendation, taken by the owner).
4. **Order.** The daemon side (A4a) first, then the window (the planner's recommendation, taken by the owner).
5. **One click for a plan with N hops.** One approval covers the whole change set (every hop, in order).
   The person can still reject a hop before approving; the approval is bound to the hash of what
   remains. This reads "per hop" (decision 1) as the unit of display and of rejection, and "one click"
   as the unit of approval. Flagged in the final report if the owner meant otherwise.
6. **Verification against the overlay first**, wherever a check can run through the env; checks that
   need real files (a SQL parser, a BPA run that shells out) run after apply, as `REVIEW-BEFORE-APPLY.md`
   already says. Taken as the planner's recommendation by the owner.

What one click for N hops adds to A4a's acceptance:

- **Apply is all or nothing as far as a file system allows.** Before the first write, apply checks every
  hop's `baseHash` against the file now; if any differs, nothing is written and the whole change set is
  re-proposed. Then it writes in order, backup first. If a write fails part-way, the files already
  written are restored from their backups and the report says exactly what was restored.
- **The approval names the change set by hash.** Rejecting a hop changes the set and its hash; the
  approval card is shown again for the remaining set rather than reused.
- **Tests:** a change set of five hops where the fourth file changed after staging writes nothing;
  a write failure injected at the third hop restores the first two byte for byte; an approval for set A
  does not apply set B; rejecting hop 2 yields a new hash and a new card.
- **Production:** unchanged. A change set that touches a production target is never satisfied by an
  approval, one click or many.

Still open, and not blocking A4a: how the checks are declared per pack (A4c), and the critique pass (A4d).
