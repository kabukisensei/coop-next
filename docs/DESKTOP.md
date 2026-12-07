# Desktop app on the coop-next daemon

Status: proposal. Companion to `DESIGN.md` section 10.

## Scope (decided 2026-12-04)

- coop-next is pi-durable configured per client (the Three Places config and
  the client pack), with stronger data-modeling behaviour. The "Coop 2.0" ADE
  vision (in-app client switching, editor pane, phone web app) is dropped.
- The app is a thin Electron client of the daemon: conversation, approvals,
  questions, workflow status, and a Changes pane. One client per session.
- Platform order: **Windows on the client VM first**, then Linux, then macOS.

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
| `delta steer_*`, snapshot `pendingSteers`, message `steer: true` | steered user message and its state (accepted, waiting behind an approval, placed, withdrawn, refused); see `DESIGN.md` 4.7 |
| message `attachments` | attachment chips (name, type, size, kind) under the user message |
| `delta question`, snapshot `questions` | question card (slice A4 in `APP.md`): never an approval card; answered on `POST .../answers`; see `DESIGN.md` 4.8 |
| `delta question_answered`, `question_withdrawn` | the card closes (answered: the answer under it; withdrawn: the reason line) |

Daemon work the window's Steer and `+` (shipped in slice A3, `APP.md`) need:

- [x] Steer into a running turn: `mode: "steer"` on the turns route, never the default (slice 1c).
- [x] Attachments on turns and steers: images and text documents, secret-blocked on the server (slice 1c).
- [ ] PDF and Office attachments: refused as "not supported yet" until a vetted extractor exists.
- [x] The window's steer and attachment UI (A3 in `APP.md`: `+` and pasted screenshots read by the main process, drag-and-drop read by Chromium and passed as bytes; chips; Alt+Enter steer with the stream's states).
- [x] The A3 attachment path rules on a real Windows 11 machine (probe, 2026-12-07): 25 cases through the real `AttachmentStore`: secret names (also through an 8.3 short name), a link or junction into a place the app keeps to itself, a link out of the folder, a UNC share, a `\\?\` path, a device name, an alternate data stream and a network-mapped drive are refused with the right reason; a plain file, a `subst` drive and a junction to an ordinary folder are accepted. Not a UI test.
- [x] The A3 window checks by a person on Windows (owner-reported 2026-12-07, development build of `main` on the VM, no screenshots kept): drag from Explorer, a Win+Shift+S paste, the `+` picker, the `demo` approval and production cards, and the model picker all worked.
- [x] macOS Cmd+V on a real Mac (issue #29, 2026-12-07, development build): a screenshot pasted with Cmd+V, the same through Edit > Paste, Cmd+V into the file picker's "Go to the folder" box (press Cmd+Shift+G first: a macOS open dialog has no path field until then) and plain text.
- [ ] Still open from the A3 list: a OneDrive online-only file (needs a signed-in OneDrive), a network share dragged from Explorer through the window itself, and the docked-DevTools quirk in development builds (issue #29).
- [ ] On Windows and macOS, check that each theme looks right, the choice survives an app restart, and System follows an OS appearance switch.

Daemon work the window's question card (A4 in `APP.md`) needs:

- [x] Operating charter in the system layer of every request: ask only on a conflict, an ambiguity or a decision (slice 1d, `DESIGN.md` 4.8).
- [x] `ask_user` charter form, `question` / `question_answered` / `question_withdrawn` frames, `POST .../answers`; a question is never an approval (slice 1d).
- [x] TUI and headless clients answer by number or text (slice 1d).
- [ ] The window's question card (A4, spec only).
- [ ] A first real-model charter eval baseline (needs a model credential).

## Platforms

| | Windows (first) | Linux | macOS |
| --- | --- | --- | --- |
| Core (config, policy, runtime, daemon) | Node + `node:path`; CI already runs Ubuntu/macOS/Windows | same | same |
| Azure/Fabric tools | `az.cmd` / `fab.exe` shims need explicit handling; tokens minted by `az`, never stored | `az`/`fab` on PATH | same |
| Crash-recovery test | not yet run on Windows (uses `SIGKILL`, mapped to `TerminateProcess`); must pass in Windows CI before the VM | native | native |
| App packaging | per-user installer, no elevation (reuse the current window's pipeline) | AppImage first | `.dmg`; needs a paid Apple developer account for signing and notarization, otherwise Gatekeeper blocks it |
| Runtime on the VM | bundle Node inside the app so nothing is installed system-wide on a client VM | bundled | bundled |

Sign-in that needs a browser (WebAuthn/FIDO) does not work inside Electron on
Linux (electron#24573). The app never does that itself: tokens come from the
`az` CLI, which opens the system browser.

## Non-goals

- No change to the shipped Pi-mode window while slices 1 to 2 are in flight. The old window stays the team's tool until the new app passes real-client acceptance on the VM.
- No in-app client switching, editor pane or phone app (Coop 2.0 is dropped).
- No client names, tenant or workspace ids in this repo. Client packs live in
  private repos and are loaded at runtime from `<repo>/.coop/`.

## Risks

- `pi-durable` is marked experimental; its API can change between releases.
  Mitigation: keep it behind `@coop/runtime` and pin `~1.8.x` (coop-next may lead coop-agent's pin).
- Two backends in one window doubles the parity surface until Pi mode retires.
- Prod permits must never travel over the daemon or phone path; keep the
  existing "separate go-ahead, given outside this session" rule.
