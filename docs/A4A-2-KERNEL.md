# Kernel rules for staged file changes

The daemon stages file edits by default. The staged-write capability lets the built-in overlay tools draft file
changes before a plan is approved. The runtime chooses that capability when
it installs the overlay-backed tools. The model cannot select it through an
argument. Local direct writes still need a plan or edit mode under the
existing rules. Shell commands keep their call-by-call policy checks and
cannot see staged bytes. The built-in read tool reads raw overlay bytes
in the root conversation's working directory with the same BOM handling,
line windows and truncation as a disk read. Reviews and read summaries
escape invisible characters for the person. Hunk lines preserve tabs.

Applying is host-only. The daemon asks for approval of the exact ordered
change-set hash and consumes a one-shot grant to replay it. The kernel
records that hash as the approved plan ID for the apply audit entry. It
does not set a session-wide plan ID or open edit mode. Production targets
cannot be applied through this capability.

The daemon offers only complete previews for approval. Each preview must
include every hunk line and gap-free hunk, with every line, display path
and format notice intact. A binary hop, including NUL or invalid UTF-8
on either side, prevents review of the whole set. A text-only BOM or
line-ending change can still be reviewed. `MAX_CHANGE_FRAME_LINES` allows
3,000 hunk lines including context. `MAX_CHANGE_FRAME_BYTES` limits the
serialized UTF-8 JSON preview to 1,500,000 bytes. A near-limit preview
produced a 1,500,492-byte SSE approval frame and a 1,500,963-byte SSE
reconnect snapshot, below the 4,194,304-byte stream buffer cap.
`MAX_CHANGE_TEXT_CHARS` caps each escaped text value at 2,000 UTF-16 code units. The separate presentation limits are 200 changed
lines per part as a target and 400 as a hard cap. For an incomplete
preview the daemon explains that it cleared the overlay and asks the
model to stage smaller sets of text files. If a named hop fails preflight,
the daemon writes nothing, removes only the failed hops, and asks the
model to restage them. Any remaining changes go through a new review when
the model finishes. The decision endpoint returns 409 for an incomplete
preview or a superseded approval ID.

Until the window can show change-set cards in slice A4b, the desktop and
TUI cannot decide them. For a nonproduction review, an `approved` request
without `changeSetHash` returns 409. The person must stop the turn.

Start a review with these questions.

- Can a staged tool reach a real file, backup, temporary file, directory,
  subprocess or database through any environment method?
- Can a model argument, nested tool, shell command or swapped path obtain the
  staged capability or evade the ordinary path, secret or lineage gates?
- Can a person approve one hash or hop selection and cause another to run,
  reuse a grant, or apply through a cancelled or replaced approval?
- Can a production target be applied with a grant, active plan, edit mode or
  any combination of those?
- Can the new workflow leave any way for a direct local write to pass the
  old plan gate that was previously blocked?
