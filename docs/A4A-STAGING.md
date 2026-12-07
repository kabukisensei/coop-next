# A4a-1 staging library

The runtime can run the built-in file tools against an in-memory overlay.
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
A4a-2 must sanitise (strip or escape bidirectional and control
characters) and cap line and string lengths at the daemon and window
boundary, before any of it reaches a model or a person.

Presentation groups hunks at about 200 changed lines and splits hunks at
a hard cap of 400. Ending-only changes count like other changed lines, and
a hop with only a format change costs one line toward the presentation limit.

Staging allows up to 2 MiB per file version, 10 MiB across base and replay
bytes, and 100 hops. Line count is not a limit. The diff trims the common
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

A4a-2 will wire the staging session into the plan and approval flow, carry
the proposal through the daemon, and call replay after approval for the exact
set. The library functions currently have no production callers.
