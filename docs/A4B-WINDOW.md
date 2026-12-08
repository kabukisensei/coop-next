# Desktop change-set review

The daemon stages built-in file edits for review. The Electron window shows
the file count and total additions and removals, then each file in the order
it was staged. Each file shows its path, whether it is new or modified, its
counts, format notes such as BOM and line endings, and a unified diff with
old and new line numbers. The diff preserves tabs at four columns and shows
escaped characters such as `<U+200B>` literally. It labels approximate diffs
and shows where unchanged or omitted lines are skipped. Long lines scroll
inside the diff. A file with more than 60 changed lines starts folded. **Show
N lines** opens it. Folding leaves the totals and approval available.
An incomplete preview explains why approval is unavailable.

**Approve all** applies the full set. Use **Reject this file** on individual
files to change the primary action to **Approve N of M**. Clicking that
action sends the selection to coop and opens a fresh card for the remaining
files. Approve that card to write them. Toggling every file leaves **Reject
all**, which discards the proposal. The optional **tell coop what to change**
field takes up to 2,000 characters. **Reject all** with a comment is the way
to ask for a revised proposal.

With the chat focused and a pending review card on screen, **y** approves
all files only while no file is toggled for rejection. Use the button for
a partial approval. **n** rejects all files in any selection. With every
file toggled, **n** and **Reject all** are the only decision controls.
Typing in the comment field leaves those keys in the field. The production
card still requires a person's separate go-ahead, given outside this session.

## Outcomes

| Daemon outcome | What the card says |
| --- | --- |
| Applied | “applied N files” |
| Rejected | “rejected” |
| Revised | “N of M files kept; coop was told what you changed” |
| Preflight failed | “not applied” with the reported file and reason, followed by “coop was told to restage them; nothing was written” |
| Write failed | “write failed and was rolled back” or “write failed; rollback had errors” with any reported errors, restored files and the failed file |

A stale or invalid decision shows the daemon's refusal in chat (409 or 400).
The preflight result names the first failed file from the stream. The daemon
can tell the model about additional stale files in its follow-up.

## Try the demo

From the repository root, after installing with `pnpm install --frozen-lockfile`,
building with `pnpm build`, and fetching the pinned Electron binary once with
`pnpm --filter @coop/desktop fetch-electron`, launch a standalone demo.

**Windows PowerShell**

```powershell
pnpm --filter @coop/desktop start --fake-model
```

**macOS or Linux bash**

```bash
pnpm --filter @coop/desktop start --fake-model
```

1. Type `demo changes` and press Enter. The card header says **demo · temp
   folder**. Sign-in is unnecessary.
2. Read the CRLF measure edit, the new Markdown note, and the two SQL hunks.
   Scroll the long SQL line inside its diff.
3. Click **Reject this file** on the SQL file. Optionally type a comment,
   then click **Approve 2 of 3**.
4. Confirm the two-file card and click **Approve all**. The card reports
   **applied 2 files**. Close and relaunch the demo for a fresh copy.

The demo uses the real daemon and staging and replay code with a scripted
model. Its files, backups, client data, and window profile live under a
temporary folder. The TMDL and SQL examples use `.tmdl.txt` and `.sql.txt`
suffixes so the demo needs no installed lineage CLI. Launching with
`--client` leaves the file-edit demo disabled.

## Known gaps

The daemon returns 409 when the TUI answers a change-set card because the
TUI omits the change-set hash. Stop the turn in the TUI. The jump bar,
structural units, word-level highlights, virtualized rendering, and the
critique pass are pending. A daemon restart loses pending staged proposals.
