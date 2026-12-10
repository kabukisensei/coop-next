# A4a-2 file staging and review

The daemon stages file edits by default. It runs the model's built-in
`edit` and `write` tools against an in-memory overlay during planning and
execution. The person sees a review before those changes reach disk. It holds one overlay for
the conversation's current turn group, including approval follow-ups.
The root conversation's file reads and edits see staged bytes in its
original working directory. Staged reads use the built-in read tool and
match disk reads for the same bytes, including line endings, tabs, BOM
handling, offset, limit, and truncation. Shell commands see disk. Staging
uses the existing path and lineage gates and leaves the workspace and
backup directories untouched.
It records one hop per physical path in first-touch order, with SHA-256
hashes, exact replay bytes, and text hunks with three lines of context.
Text comparisons include raw line endings. Changed lines display the text
without its terminator and carry an `eol` value of `crlf`, `lf`, `cr`, or
`none` for that side. Each hop carries a `formatChange` array that records
BOM additions and removals and reports byte differences that hunks cannot
show, including changes to binary bytes. A hop with differing bytes has
at least one hunk or a non-empty `formatChange` array, with one exception:
a created empty file has neither, and is shown by its `kind: "create"`
(with `baseHash: null` and `afterSize: 0`). Binary hops also carry sizes,
hashes, and replay bytes.

## Untrusted text

Everything this library returns that came from a file or a path is
unsanitised, untrusted text: hunk line text, `before` and `after`,
`display`, the physical `path`, and every `reason` and error message,
since many of them include a raw path. It can hold bidirectional
overrides, control and zero-width characters, and lines megabytes long.
The daemon escapes invisible and control characters as `<U+XXXX>` in
reviews and read summaries. Hunk lines preserve tabs for indentation. The
approval frame carries complete hunks and display paths. Whole before and
after text, physical paths and replay bytes stay in the daemon. The
runtime also escapes staged tool errors. Follow-up notes put file paths,
failure reasons and comments inside JSON.

The protocol adds `approval_requested.approval.changeSet`, also present on
the corresponding `pendingApprovals[]` item in a snapshot. The field is
optional. It carries the set's SHA-256 hash, ordered hop summaries with IDs,
display paths, kinds, counts and format changes, plus presentation parts
with hunk line numbers and context. `CHANGE_PART_SOFT_LINES` is 200 changed
lines and `CHANGE_PART_HARD_LINES` is 400. `MAX_CHANGE_FRAME_LINES` allows
3,000 total hunk lines per approval, including context. This gives an
ordinary multi-file change room for review. `MAX_CHANGE_FRAME_BYTES`
caps a complete preview at 1,500,000 UTF-8 bytes after JSON serialization.
A boundary test measured a 1,499,997-byte preview in a 1,500,492-byte approval
frame and a 1,500,963-byte reconnect snapshot, including SSE framing.
The daemon stream buffer cap is 4,194,304 bytes. Before the byte limit, a
synthetic packed frame measured 19,291,475 bytes with SSE framing.
`MAX_CHANGE_TEXT_CHARS` is 2,000 UTF-16 code units per wire text value after escaping. A capped value ends with `...` and carries
`truncated: true`.

`complete` requires a preview within the byte limit, zero `omittedLines`,
gap-free hunks, and every line, path and format notice within the text limit.
Any binary hop makes the entire set incomplete, including when either side
contains NUL or invalid UTF-8. A text-only BOM or line-ending change can
still be reviewed.
`omittedLines` counts lines left out by the frame limit and by the diff
library. A hop's `omitted` counts the library's omissions for that hop.
An incomplete set is discarded without a card or a disk write. The
daemon explains that it cleared all staged hops and asks the model to
stage smaller sets of text files. For binary or non-UTF-8 changes, it
names the affected files and instructs the model to keep them out of the
file tools. The decision endpoint returns 409 for any attempt to approve
an incomplete card.

Staging allows up to 2 MiB per file version, 10 MiB across base and replay
bytes, and 100 hops. The line limit applies when preparing the review. The diff trims the common
prefix and suffix first and builds lines only for the hunks and their
context. A changed middle of up to 20,000 lines (both sides together) runs a
bounded Myers search. A longer middle, or one that reaches the search's work
limit, is split at anchors: lines that occur exactly once on each side, kept
in an order both sides share (the longest such run). Each stretch between
anchors trims its own shared ends and is diffed on its own, and a stretch
still too long is split again by the same rule. Edits scattered through a
large file therefore come out exact, each in its own small hunk with true
line numbers. Only a stretch that is still too long and has no anchors left
(for example a block where every line changed, or one made only of repeated
lines) becomes an approximate hunk: its old lines deleted and its new lines
added, flagged `approximate`. Hunks elsewhere in the file stay exact. A work
budget for the whole diff (ten times the per-search limit) bounds the time;
a stretch reached after it is spent is approximate too. "Exact" (no
`approximate` flag) means the lines are byte-exact and the edit is minimal
between consecutive anchors, not that it is the smallest edit for the whole
file: when a unique line moves across many repeated lines, the anchor locks
onto it and the hunk deletes and re-adds the repeated lines in between.

A hop lists at most 250,000 lines of approximate stretches in full
(`MAX_APPROXIMATE_LINES`). Past that, an approximate stretch lists only the
first and last 100 lines of each side (`APPROXIMATE_EDGE_LINES`), and the
hunk's `omitted` array records each unlisted run: where it sits in `lines`,
whether its lines are deleted or added, and how many there are. Line counts,
line numbers, and `added` and `removed` still count every line, and the
exact bytes are always in `afterBytes`. Exact hunks are always listed in
full. Each change set has its own copy of the replay bytes, while the hunks
are frozen and shared, so a change set costs no copy of its lines.

Replay requires the approved change-set hash. It checks every base and path
before writing, uses the guarded environment's out-of-repo backups, verifies
the written bytes, and attempts rollback on failure. The result identifies
the failing hop, the paths restored, and any rollback failures.

Windows and macOS report the stored case of an existing directory, so two
hops that spell a new shared parent in different cases must create it once
and roll it back completely. The tests simulate that behaviour on every
platform; the check against a real case-insensitive volume needs Windows or
macOS, because Linux reports a path in the case it was spelled. On Linux the
suite can still run on a case-folding ext4 loop volume, where the one-level
casing test, otherwise skipped, becomes real. The volume must be mounted at a
path with no letters and flagged at its root, because the case probe swaps
the case of the whole temp path, so every ancestor must fold case or have no
letters. As root, from the repository root (create the empty mount point
`/_` first if it does not exist):

```sh
truncate -s 128M img; mkfs.ext4 -q -O casefold -F img; mount -o loop img /_; rmdir /_/lost+found; chattr +F /_; mkdir /_/t; TMPDIR=/_/t node --experimental-strip-types --test tests/change-set.test.ts tests/staging-env.test.ts tests/change-set-apply.test.ts
```

Unmount `/_` afterwards.

## Decisions and replay

Send `approved` and the current `changeSetHash` to the existing approval
endpoint, with optional `rejectedHopIds` and `comment`. Rejecting selected
hops closes that approval and opens a new approval for the remaining hash.
The same request cannot approve the remainder. Rejecting all discards the
overlay. The daemon gives the model the review result in a follow-up and
refreshes the card if the model restages. The daemon returns the structured
result to the caller and sends it on `approval_resolved.changeSetResult`.

An unchanged set requires a separate one-shot grant for its hash. A target
classified as production has no apply path through these approvals. A
failed base check makes no file edits, closes that approval, and removes
only the failed hops from the overlay. The daemon tells the model which
files to restage against the current disk contents. After the follow-up
run, the daemon offers a fresh hash and approval ID for the retained hops
and any restaged hops. A decision for the old ID returns 409.
A write failure reports the failed hop, the restored hops, and any rollback
failures using review paths. There is a 100-entry cap on rollback failure details, with
`omittedRollbackFailures` giving the remaining count.

The overlay and its pending approval live in memory. Aborting the turn
discards them. Restarting the daemon loses a pending set, even if earlier
messages about it remain in the transcript. A decision for a cancelled,
replaced or lost set returns 409. Restart-resume for pending proposals is
tracked in issue #6.

Until slice A4b adds change-set cards to the window, the desktop and TUI
cannot decide a change set. For a nonproduction review, an `approved`
request without `changeSetHash` returns 409. The person must stop the turn.
