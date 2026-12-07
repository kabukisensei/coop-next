# A4a-1 staging library

The runtime can run the built-in file tools against an in-memory overlay.
It records one hop per physical path in first-touch order, with SHA-256
hashes, exact replay bytes, and text hunks with three lines of context.
Binary hops carry sizes, hashes, and replay bytes. Presentation groups hunks
at about 200 changed lines and splits hunks at a hard cap of 400.

Staging allows up to 2 MiB per file version, 10 MiB across base and replay
bytes, 100 hops, and 20,000 lines per diffed version. A diff that reaches
its work limit returns one approximate hunk around the changed region.

Replay requires the approved change-set hash. It checks every base and path
before writing, uses the guarded environment's out-of-repo backups, verifies
the written bytes, and attempts rollback on failure. The result identifies
the failing hop, the paths restored, and any rollback failures.

A4a-2 will wire the staging session into the plan and approval flow, carry
the proposal through the daemon, and call replay after approval for the exact
set. The library functions currently have no production callers.
