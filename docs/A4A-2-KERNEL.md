# Kernel rules for staged file changes

The staged-write capability lets the built-in overlay tools draft file
changes before a plan is approved. The runtime chooses that capability when
it installs the overlay-backed tools. The model cannot select it through an
argument. Local direct writes still need a plan or edit mode under the
existing rules. Shell commands keep their call-by-call policy checks and
cannot see staged bytes.

Applying is host-only. The daemon asks for approval of the exact ordered
change-set hash and consumes a one-shot grant to replay it. The kernel
records that hash as the approved plan ID for the apply audit entry. It
does not set a session-wide plan ID or open edit mode. Production targets
cannot be applied through this capability.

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
