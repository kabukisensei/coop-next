# Desktop window on the coop-next daemon

Status: proposal. Companion to `DESIGN.md` section 10.

## Why this exists

The shipped Windows "coop window" (`coop-agent/desktop`, Electron) runs
`node <Pi entry> --mode rpc <args>` and speaks Pi's RPC messages over stdio
(`get_commands`, `set_model`, `extension_ui_request`, streamed message events).
Its renderer, parity tests (`desktop/PARITY.md`) and phone companion are all
written against that surface.

coop-next replaces the Pi coding agent with `pi-durable` + `pi-ai` + `chord`
and a local daemon. The window therefore cannot launch coop-next unchanged.

## What exists today in coop-next (verified 2026-12-04)

| Piece | State |
| --- | --- |
| `@coop/daemon` | ~430 lines. HTTP + **SSE** (not WebSocket as `DESIGN.md` 10 says), loopback, bearer token. Routes: health, snapshot, stream, turns, approvals, questions. |
| Session creation | **Missing.** There is no `POST /v1/sessions`; sessions are attached in-process via `SessionHub.attachRuntime`. |
| `submitTurn` | **Records the user message only.** No model turn runs. |
| `@coop/runtime` on `main` | `CoopSessionRuntime` gates `invokeTool` through the policy kernel, but nothing imports `pi-durable` or `pi-ai`. There is no agent loop. |
| Durable harness (branch `feat/pi-durable-harness`, not merged) | Built and under review: `durable-adapter.ts` runs the kernel as a `beforeTool` hook on a real pi-durable `Harness`, with a guarded env, SQLite storage and crash-recovery tests. Exposes `prompt()`, `resume()`, `waitForIdle()`. Not yet connected to the daemon. |
| `apps/desktop` | Does not exist (`apps/` has `cli`, `tui`). |

So the blocker for any GUI is not the GUI. It is the agent loop.

## Decision

Build the window as a **daemon client**, not an RPC shim:

- Option rejected: a `--mode rpc` compatibility mode in coop-next. It would pin
  the new agent to Pi's command set, which is what the rewrite leaves behind.
- Option rejected: a fresh `apps/desktop`. It throws away the window's shell,
  installer, Changes pane, standards view and phone companion.
- Chosen: keep the window's shell and Pi-independent panes; add a second
  backend ("daemon mode") that maps daemon frames to the renderer's timeline
  model. Pi RPC mode stays until coop-next replaces coop-agent.

## Slices (each ships and tests on its own)

1. **Agent loop** (coop-next), in two parts.
   - 1a. Policy kernel on a real durable harness: built on
     `feat/pi-durable-harness`, in review-fix round. Merge before 1b.
   - 1b. Wire the daemon to it: `SessionHub.submitTurn` calls the harness's
     `prompt()`, and harness events become transcript, workflow, approval and
     question deltas. Acceptance: a scripted fake model produces assistant text
     and one gated tool call; an approval pauses the turn and resuming after a
     daemon restart completes it. Note the harness currently handles approval
     as block-then-retry with a one-shot grant, not a durable pause; the
     daemon's `approval_requested` frame has to be driven from that ledger.
2. **Daemon API gaps** (coop-next). `POST /v1/sessions` (resolve scope from a
   repo path, create/resume), streamed assistant text deltas (not only whole
   messages), `POST .../abort`, protocol version in `hello`. Decide SSE vs
   WebSocket once and update `DESIGN.md` to match. Acceptance: contract tests
   on frames; reconnect starts from a fresh snapshot with no lost state.
3. **Window daemon mode** (coop-agent/desktop). 3a (the adapter, tested
   against a fake SSE daemon, unwired and off by default) can proceed in
   parallel with 1b because it depends only on the frame format. A `DaemonSession` that exposes
   the same events as `PiSession` (`message_*`, `tool_execution_*`,
   `extension_ui_request`) so `timeline.mjs` and `view.mjs` need no change.
   Approvals map to the existing dialog cards; typed prod permits keep their
   at-desk, out-of-session rule.
4. **Parity contract** (coop-agent/desktop). A daemon section in `PARITY.md`
   and fixture-driven tests, the way Pi mode is checked today. Slash commands
   with no daemon equivalent open the terminal (the window's default rule).
5. **Companion** (coop-agent/desktop). `companion-hub.mjs` reads session state
   through the same adapter, so the phone page keeps working.

## Mapping (frame to renderer event)

| Daemon frame | Renderer event |
| --- | --- |
| `snapshot` | rebuild timeline from `messages`, then pending approvals and questions |
| `delta message_added` | `message_start` + `message_end` (user or assistant) |
| `delta approval_requested` | `extension_ui_request` (`confirm`), prod permits excluded |
| `delta question_requested` | `extension_ui_request` (`select` / `input`) |
| `delta workflow_updated` | status line (one-line live status, full log kept) |
| none yet | text/tool streaming deltas (slice 2) |

## Non-goals

- No change to the shipped Pi-mode window while slices 1 to 2 are in flight.
- No client names, tenant or workspace ids in this repo. Client packs live in
  private repos and are loaded at runtime from `<repo>/.coop/`.

## Risks

- `pi-durable` is marked experimental; its API can change between releases.
  Mitigation: keep it behind `@coop/runtime` and pin `~1.5.x` with coop-agent.
- Two backends in one window doubles the parity surface until Pi mode retires.
- Prod permits must never travel over the daemon or phone path; keep the
  existing "separate go-ahead, given outside this session" rule.
