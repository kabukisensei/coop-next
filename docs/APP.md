# coop·next desktop app (slices A1, A2 and A3)

`apps/desktop` (`@coop/desktop`) is the first runnable host of the coop-next daemon. The Electron main
process starts the daemon in-process on loopback, opens one session for one client, and shows a chat
window that talks to it. Windows comes first; Linux and macOS build and run the same code (CI runs the
smoke test on all three).

A1 built the chat window. A2 makes it usable end to end with nothing to install: a portable build per
OS, a sign-in with the ChatGPT Business account stored encrypted by the OS, and a first-run card to
open a client folder. A3 wires the composer to the daemon's steer and attachments (slice 1c): `+`,
drag-and-drop and a pasted screenshot attach files, and Alt+Enter steers a running turn (see
[Composer: attachments and steer (A3)](#composer-attachments-and-steer-a3)). A person on a Windows VM follows [Trying it on the Windows VM](#trying-it-on-the-windows-vm).

![The A1 window, captured headless by the smoke run](app-mockups/a1-actual-chat.png)

The approved mockups are in [`app-mockups/`](app-mockups/) (`1-chat`, `2-review`, `3-lineage`,
`4-approvals`, `5-composer`). A1 builds the parts of 1, 4 and 5 shown above. A2 adds no screen beyond
the first-run card and the sign-in states; these are real captures from the smoke run (and, for "no
secure storage", from a real launch on a Linux machine without a keyring):

| | |
| :--- | :--- |
| ![First run](app-mockups/a2-first-run.png) First run: Open a client folder, recent folders | ![Refused](app-mockups/a2-refused-no-nonprod.png) A pack with no nonprod environment is refused |
| ![Signed out](app-mockups/a2-signed-out.png) Signed out: the sign-in line in the chat is a Sign in button | ![Signing in](app-mockups/a2-signing-in.png) Signing in: the code and Cancel |
| ![Signed in](app-mockups/a2-signed-in.png) Signed in | ![Unavailable](app-mockups/a2-unavailable.png) No secure storage: sign-in is off |
| ![Model picker](app-mockups/a3-model-picker.png) The model picker (Ctrl+M), with the model settings panel at the right | |

## Run it

You need Node 22.19+ and pnpm 10+, as for the rest of the repo.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @coop/desktop fetch-electron   # once: downloads the pinned Electron binary
pnpm --filter @coop/desktop start --client <repoRoot> --fake-model
```

- `--client <repoRoot>`: a repository that holds `.coop/project.yml`. Without it, the window opens on
  the first-run card (below), or the temporary demo if launched with `--fake-model`. A local folder only: a network share (`\\server\share`), a device path
  and, on Windows, any path without a drive letter are refused from their text before anything is
  read, as for a folder picked in the window or remembered as recent.
- `--fake-model`: a scripted model with no network use. Type `demo` to see an ordinary approval and a
  production card. With no `--client`, type `demo changes` to review staged
  edits in a temporary folder. [Desktop change-set review](A4B-WINDOW.md)
- `--fake-auth` (only together with `--fake-model`): a sign-in that never leaves the machine. Sign in
  shows a fake code and finishes after a moment; the fake model refuses until then, as the real
  provider does. The credential stays in memory.
- Without the fakes, the configured provider (ChatGPT Business, `openai-codex`) is used with the
  stored sign-in. Signed out, the first turn ends with the daemon's `model_error` sign-in line, which
  the window turns into a **Sign in** button.

`fetch-electron` runs Electron's own `install-electron`. It downloads the binary for this platform and
checks it against the checksums shipped in the `electron` npm package. Nothing downloads at run time:
the launcher stops with a hint if the binary is missing.

**Windows** (PowerShell): `pnpm --filter @coop/desktop start --client C:\work\acme-repo --fake-model`.
The repository must be on a local drive (`C:\...`): the daemon refuses UNC and device paths.

**Linux**: needs a display (`xvfb-run -a` for headless). Chromium's sandbox needs unprivileged user
namespaces. Ubuntu 23.10+ restricts these through AppArmor; allow them with
`sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`, or give Electron an AppArmor
profile. The launcher does not pass `--no-sandbox` (or any other Chromium switch) on.

**What the launcher accepts.** Exactly `--client <folder>` (or `--client=<folder>`), `--fake-model`,
`--fake-auth`, `--smoke` and, with `--smoke` only, `--screenshot <file>` and `--captures <dir>`.
Development smoke runs also accept `--theme <id>` to seed their temporary profile.
Anything else, such as `--inspect`,
`--remote-debugging-port`, `--no-sandbox`, `--disable-web-security`, `--js-flags` or
`--user-data-dir`, ends the launcher with exit code 2 and one line, and Electron is not started. A
value may not start with `-`. Electron starts without any `NODE_*` or `ELECTRON_*` environment
variable (`NODE_OPTIONS`, `NODE_EXTRA_CA_CERTS`, `ELECTRON_RUN_AS_NODE`, `ELECTRON_NO_ASAR`,
`ELECTRON_ENABLE_LOGGING`, ...). The development binary in `node_modules` has no fuses set, so in a
development run these two rules are what keep such switches out of the process that holds the
daemon's token. The packaged build is started without the launcher; there its fuses do this (see
[Fuses](#fuses-packaged-build)). The launcher
only lets `--fake-auth` through; the app itself still refuses it without `--fake-model` (`flags.ts`).

**macOS**: as above. The development binary is unsigned (see Packaging).
In the `+` file picker a macOS open dialog has no path field until you press Cmd+Shift+G ("Go to the folder"); Cmd+V pastes into that box.

### Self-test

```sh
xvfb-run -a pnpm --filter @coop/desktop smoke                # Linux
pnpm --filter @coop/desktop smoke                            # Windows, macOS
pnpm --filter @coop/desktop smoke --screenshot out.png       # also save a capture of the window
```

The smoke run creates throwaway clients (a nonprod pack, a pack with no environment, client and
machine directories in a temp folder) and its own profile directory, and starts the host with
`--fake-model --fake-auth`. It drives the real window as a person would:

- the first-run card: both folders offered as recent; `2` opens the pack with no nonprod environment
  and the window shows the refusal; a mouse click on the other opens the session;
- signed out, a first turn ends with the sign-in line; a click on its **Sign in** shows the fake code;
  the flow is released and the window says signed in;
- typing, and Enter; a mouse click on the Approve button; an auto-repeated `n` that does nothing,
  then `n` to decline the production card;
- Esc to dismiss a card, then Esc to stop a turn;
- a long request cut short: neither `y` nor a click approves it until `a` (Show all);
- the model picker: Ctrl+M opens the menu on the fake catalog (`faux-1`, the default, and `faux-2`),
  Esc closes it and changes nothing; then `↓ Enter ↓↓↓↓ Enter` picks `faux-2 · high`, the chip shows
  it pending, then confirmed, the settings panel shows it as yours, and `user-config.json` holds it;
- a pick while a turn waits on a dismissed production card is refused (409): the notice says so and the
  chip keeps the model;
- with the menu open, another client starts the demo turn: the menu closes when the production card
  arrives, Ctrl+M does not open it over the card, and `n` reaches the card;
- Sign out, then Ctrl+S and Esc to cancel a sign-in;
- last, it asks the window to open DevTools. A development run must open them (and close them
  again), which proves the check can see them; a packaged build must keep them closed.

- attachments (A3): `+` with the test's stand-in for the picker (never a native dialog) attaches an
  image and a Markdown file, with chips and a preview and no path anywhere in the page; Ctrl+U attaches
  a `.env` and a text file holding a fake key, and both show red chips with the daemon's reason; a
  dropped `File` the page made itself is refused (it has no path) and Delete removes its chip; a real
  file dropped through Chromium's own drag (DevTools protocol `Input.dispatchDragEvent`) crosses as the
  bytes Chromium read and is accepted, with no path in the page; a pick of a file in the app's own
  profile is refused with one plain reason; with a PNG on the clipboard, the page's own call to the
  paste channel reads nothing, Ctrl+V (Cmd+V) attaches it once, and a second call reads nothing; Enter
  sends, and the model reports one image and one document; nothing of the fake key reaches the page;
- steer (A3): `demo steer` holds its first answer; Alt+Enter steers it with an image; the strip says
  accepted; the steer is placed and answered in the same turn. Then the window's frames are held back
  while the daemon ends the next turn, so a steer goes out to a turn that has ended: the strip says
  refused with the daemon's line and offers **Send as a new message** and **Queue it**; nothing is sent
  until the first is clicked.

It runs twelve turns: the signed-out one, hostile text echoed back, the demo (an ordinary approval and a
production card), a message queued while the demo runs, a stopped turn, the long request, a demo held
open by its dismissed production card (the refused pick), a demo started from outside the window, a
message with two attachments, a steered turn, a turn that ends before its steer, and that steer sent as
a new message. It asserts the DOM after
each step. Before the window steps it round-trips a random credential through the real `safeStorage`
store where the OS offers secure storage (Windows, macOS, a Linux desktop with a keyring) and says so
where it does not. Then it shuts down, checks that the daemon no longer answers, and exits 0.
`--captures <dir>` saves the first-run, refusal, sign-in and model picker captures shown above, and
A3's chips and steer captures. It also saves one chat screenshot per theme as `theme-<id>-chat.png`.
With no arguments the smoke command runs twice, once with the default settings and once with a
saved Dark theme to check the native background and first paint at startup.

On Linux the launcher also checks that no Electron process with its profile directory is left. If
Chromium aborts because the OS cannot give it a sandbox (some containers), the launcher says so and
runs the smoke again with `--no-sandbox`. Only the self-test does this; a normal launch never does,
and the unit tests check both. The window's own `sandbox: true` is unchanged, and it is asserted by
the unit tests. The self-test's throwaway `--user-data-dir` is the launcher's own, also smoke-only.

## Themes

Use the theme chip at the right edge of the top bar to choose System, Light, Dark, or Tokyo Night. System is
the default and follows the OS, switching between Light and the neutral Dark palette. The desktop
main process saves the choice in `window-settings.json` in the app's user data directory. Client
packs cannot style the window or change that choice.

The theme chip and its wrapper, the sign-in buttons, and both the device code and “signing in…”
stay fully visible. When space runs out, the model note gives way first and can reach zero width.
The model chip gives way next and keeps at least 12 characters' worth of space. The signed-in
label gives way last and keeps eight characters plus room for an ellipsis. Each shortened label
has an ellipsis and a title with its full text. Client and environment chips can also give up
space before the signed-in label shortens.

The bar measures the current layout when its content, theme, font, or window width changes.
If the full row runs out of space, it tries the shrink order above. If the full row still cannot
fit with its right padding, the bar hides inactive tabs and the session label, aligns the model
menu with the bar’s right padding, and fits the shorter row. Each state uses its own measurements.

Foreground text meets 4.5:1 contrast on the window background and highlight in every palette.
Light and Dark also meet 4.5:1 for accent colors and muted text on both backgrounds. Tokyo Night's
accents meet 3:1 on both backgrounds. Its approved muted text stays at 3.86:1 on the background
and 3.03:1 on the highlight.

The composer focus indicator meets 3:1 contrast against both the window and panel backgrounds in Light
and Dark. Ordinary borders on text-labelled controls are decorative and keep their existing colors
to preserve the approved Tokyo Night appearance.

## How it fits together

```
Electron main (host)                                   renderer (sandboxed page)
  @coop/config: read the pack, production gate         static/index.html + dist/renderer/*.js
  @coop/daemon: SessionHub + CoopDaemonServer           reducer: frames -> view state
     127.0.0.1, random port, per-run token             outbox: queue, 409 handling
  fetch() to its own daemon  <--- IPC (allowlisted) ---  window.coop (preload, contextBridge)
  SSE stream from its daemon --- daemon:event ------->
```

- `src/main/host.ts` opens a client. It verifies the folder, reads the pack and applies the production
  gate. It then starts `SessionHub` and `CoopDaemonServer` on `127.0.0.1:0` with a random 32-byte
  token, and opens one session.
- `src/main/ipc.ts` validates every renderer request before it is forwarded.
- `src/main/events.ts` follows the session's SSE stream and forwards each frame. When the stream
  drops it reconnects, and the daemon starts again from a fresh snapshot.
- `src/main/window.ts` holds the window options and the handlers that deny navigation and permissions.
- `src/main/fake-model.ts` is the `--fake-model` script (pi-ai's faux provider).
- `src/main/credential-store.ts`, `auth.ts`, `auth-ipc.ts`: the sign-in (A2, below).
- `src/main/single-instance.ts`, `flags.ts`, `recent.ts`: one process; the command line and the fake
  gate; the recent client folders.
- `scripts/package.ts`, `scripts/smoke-package.ts`: the portable build and its self-test.
- `src/main/smoke.ts` holds the self-test; `src/launch.ts` starts Electron and runs the self-test.
- `src/renderer/` is vanilla TypeScript compiled by `tsc` (no framework, no bundler):
  - `state.ts`: the pure reducer;
  - `queue.ts`: the outbox;
  - `keys.ts`: the shortcut rules;
  - `markup.ts`: markdown-lite;
  - `dom.ts`: the only code that creates DOM;
  - `view.ts` and `app.ts`.

## Security model

**The token and the port stay in the main process.** The renderer names a method, a daemon path and a
body; the host adds its own loopback address and token. A window cannot pick a host or a URL, and
nothing it can call returns the token, the port or a filesystem path.

**One IPC channel set**, each checked against the sender (this window's main frame, at our
`index.html`):

| Channel | Direction | What it does |
| :--- | :--- | :--- |
| `app:start` | invoke | Host status (client id, environment names, session id, model label); (re)starts the event stream |
| `app:open-client` | invoke | Folder picker, only while no client is open |
| `app:copy` | invoke | Puts at most 64 KiB of text on the clipboard (Copy request) |
| `daemon:request` | invoke | One request to the daemon, after `validateDaemonRequest` |
| `daemon:event` | host to window | Stream frames and connection changes |
| `app:open-recent` | invoke | Opens a remembered folder by its place in the list (an integer 0-4), only while none is open |
| `auth:state` | invoke, and host to window | The sign-in state with its revision, `{revision, auth}`; `auth` is `signedOut {message?}`, `signingIn {userCode?}`, `signedIn {accountLabel?}` or `unavailable {reason}` |
| `auth:signIn` | invoke | Starts the sign-in (no arguments) |
| `auth:cancel` | invoke | Cancels a sign-in in progress (no arguments) |
| `auth:signOut` | invoke | Deletes the stored sign-in (no arguments) |
| `attach:pick` | invoke | The native file picker (A3), no arguments. Answers when the dialog closes, with an id for what was picked (`""` for nothing); the paths stay in the host. The window is under the dialog only until then |
| `attach:picked` | invoke | `(id, draft)`: the host reads the files picked under `id` (once; an unknown or used id reads nothing) and answers one chip per file. `draft`: the ids the message being written holds. Stop, Send and the approvals work while this read runs |
| `attach:reserve` | invoke | Room for a drop, `(count, bytes)`, from the sizes Chromium knows: asked before the preload reads a byte. Answers `{ ticket }`, or `{ refused }` (a plain line) when four intakes are running or waiting, or when the bytes would not fit in the one 36 MB budget shared by what is held, what other drops carry and what they reserved. Unused room lapses after 60 s |
| `attach:drop` | invoke | `(ticket, items, draft)`: files dropped on the window, as `{ name, bytes }` (or `{ name, problem }`): the preload reads each dropped `File` through Chromium, at most 5 MB + 1 bytes of each of the first 10, and sends no path. At most 64 entries; any other shape is refused, as are more files or bytes than the ticket reserved, a byte array that is a view of a larger buffer, and a draft that names anything but host-made ids, all before the batch is kept |
| `attach:paste` | invoke | The image on the clipboard (a pasted screenshot), read by the host |
| `attach:release` | invoke | Forget attachment ids the window no longer holds (a removed chip or queued message) |

**The window converges on the host's sign-in state.** Every change in the host raises a revision by
one and is pushed; each `auth:` reply carries the revision current when the call finished. A reply and
a push travel separately (on macOS CI the "signing in" reply once arrived after the pushed code and
hid it), and a push sent before the page listens is lost. So the window (`src/renderer/auth-sync.ts`)
keeps only a higher revision than it holds, subscribes before it pulls the state, and pulls again
after every action. The smoke waits for the host's state, then for the window to have drawn that
revision (`data-auth-revision`), and only then checks what is shown.

**The window draws the client gate from the host's status only.** It holds no status of its own until
the host first answers (`src/renderer/host-status.ts`); until then the stream pane is empty. The window
once started from a made-up "no client open", and a frame drawn when the sign-in reply landed before
`app:start`'s answer showed the first-run card without the remembered folders (macOS CI). The status
has no pushes, and each reply carries the host's status as of that reply, in order, so the last reply
is the newest and no revision is needed.

The four `auth:` calls refuse any argument: the window can start, cancel or end a sign-in, never name a
URL, a provider or a flag. No reply, state or log line carries a token, an authorization code, the
OAuth `state` or a URL (a test scans every reply, state change and log line of a full fake sign-in,
and of a failing one, for them).

`validateDaemonRequest` forwards only these routes, for the open session only. Each path is matched
exactly: no query, no fragment, no other session, no absolute or protocol-relative URL.

- `GET /v1/sessions/:id/snapshot`
- `POST /v1/sessions/:id/turns`, with body `{ requestId, text, mode?, attachments? }`: `mode` only as
  `"turn"` or `"steer"`; `attachments` only as a list of at most 10 ids (one message's 5 images and 5 documents) the host made (`att_` and 16
  hex digits). The host puts the held bytes in on its way to the daemon (A3).
- `POST /v1/sessions/:id/abort`, with body `{}`
- `POST /v1/sessions/:id/approvals/:approvalId`, with body `{ approved }` only
- `GET /v1/sessions/:id/models` (the model picker's list and settings)
- `POST /v1/sessions/:id/model`, with body `{ modelId, reasoning }` only (a model id and a level name)

The body checks:

- A body with any other field is refused. In particular, a `typedPermit` never crosses IPC, and neither
  does a file's path or its bytes.
- Bodies over 256 KiB are refused.
- Opening sessions, questions and health stay with the host.

**The window** is created with `contextIsolation: true`, `nodeIntegration: false` (also in workers and
subframes), `sandbox: true` and `webviewTag: false`. `webSecurity` and the other web preferences stay
at Electron's defaults. Electron 45 has no remote module.

- `will-navigate`, `will-frame-navigate`, `will-redirect` and `will-attach-webview` are prevented,
  and `setWindowOpenHandler` denies every window.
- Every permission request, permission check and device permission is denied.
- The same handlers are installed on every web contents the app creates (`web-contents-created`), not
  only on the window's own.
- DevTools are off unless the run is a development run (see [Packaged or not](#packaged-or-not-the-build-stamp)).
  The self-test asks the window to open them and checks the answer. There is no default menu: none
  on Windows and Linux, and on macOS only the app menu (hide, quit) and Edit, so there is no Reload,
  Toggle Developer Tools or Help item.
- The page's CSP is
  `default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'none'; …`.
  No remote script, style, font or image loads, and the page itself opens no connection: all traffic
  goes through IPC. `data:` images are for attachment previews only (A3): the page has no `img` tag
  in general; one preview node becomes an `img`, and only for a PNG `data:` URL of at most 24 KiB that
  the host made.

**Model and daemon text never becomes HTML.** Views return element descriptions. `dom.ts` mounts them
with `createElement` and `createTextNode` only, from a short allowlist of tags and attributes (no
`a`, `img` or `script`; no `href`, `src`, `style` or `on*`). Markdown-lite understands code spans and
fenced blocks; every other character, including `<tags>` and `[links](javascript:…)`, stays text.
Tool lines are cut to one line. An approval request is shown exactly as it will run, and never
scrolls inside its box: see "Ordinary approval" below for long requests.

**Production gate.** Open issues #3 and #4 (trust in production destinations) are not closed, so:

- The host refuses to open a session for a pack that declares any production environment or
  production target. The window explains why, with a red environment pill.
- A pack is also refused if it declares **no** nonprod environment (fail closed): with nothing
  declared, the host cannot tell a nonprod destination from an undeclared production one. The window
  then names that reason (`NOT OPENED · no nonprod environment`) instead of the production gate.
- A pack is opened only if it declares at least one nonprod environment, and none of its
  environments marked nonprod has a key or workspace that says production (`prod`, `production` as a
  word: `Acme-Prod`, `copy_of_prod`, `AcmeProd`, `01prod`, `v2prod`). Names are judged after folding
  wide forms and accents, and with any invisible character both dropped and read as a separator; the
  pill's colour comes from the same judgement.
- Before that, the pack's raw document is searched: a key that names a destination (case variants of
  `fabric`, `environments`, `guardrails`, `production_targets`, `tier`; and `servers`, `targets`,
  `databases`, `workspaces`, `production`, `prod`, `productionTargets`, ... anywhere in the document)
  is refused, naming the key, unless it is the schema's own key in its own place. The loader would
  drop it silently. The document comes from the daemon's own strict read (no duplicate keys, no
  aliases); `@coop/config`'s schema is unchanged. The starter pack's MCP switches `mcp.fabric` and
  `mcp.fabric_sqlendpoint` pass (their contents are still searched). This can refuse a harmless key,
  such as an `mcp.servers` block or a tool's `target_dir`: such a pack is refused until it is moved
  out of the pack. A test opens every pack the repository ships, nonprod-only, through the host.
- A key, environment name or string value that holds a control, format, direction-changing,
  zero-width or other invisible character refuses the pack, naming the key with the character
  written out as `<U+XXXX>` (tab, CR and LF are allowed in values). A pack nested deeper than 32
  levels is refused; the search keeps memory in proportion to the document.
- Every repository the pack declares is checked for its own `.coop/project.yml`, at the real
  directory its path reaches (links followed). One that exists is loaded and judged the same way; one
  refusal, or a pack that cannot be read, refuses the whole session. Repositories declared by a
  nested pack are not followed further.
- The same checks run again when the daemon opens the session, on the scope it resolved: no
  production target, at least one nonprod environment and none named like production, the root pack's
  raw document read again, and every listed repository's own pack. So a pack edited between the two
  checks is refused too; the pills then show the read that refused.
- A `tier` written as a sequence or a mapping is refused by the pack reader (the daemon answers 422
  with the same line); the window shows that line.
- A production card has no approve button. The daemon answers 403 to approving it anyway, and a
  typed permit cannot cross IPC.

**What is shown and logged:** the client id and the environment names, never workspace names, paths of
clients, pack contents or the token. The host logs only smoke-test steps and failures.

**Network:** none at run time apart from the model provider call made by the runtime (none at all with
`--fake-model`). Tests and the smoke run make no network calls.

## Chat, approvals, queue, keys

- **Top bar:** at the right, before the session id, a chip with the session's model and reasoning level
  ("gpt-6.2-sol · medium"), from the snapshot's `model` field. An older daemon sends none, and there is
  no chip. When the session runs on a fallback for the default, the bar says so in words before the
  chip ("gpt-6.2-sol unavailable; using gpt-6.1-sol"). See `docs/DESIGN.md` §8 for the policy.
- **Model picker** (the chip, or Ctrl+M / Cmd+M from any focus):
  - A small menu under the chip, titled "model for your next message": "Applies from your next message;
    a turn that is running keeps its model." It lists the models the signed-in account may pick, from
    the live catalog via the daemon (`GET .../models`), narrowed by the pack's and your settings; a
    model the catalog lacks, or the settings do not allow, is not offered. The default is marked, the
    model in use has a dot, and each model has one plain line from the catalog only: its context window
    (when the catalog gives one) and its reasoning levels. No prices, no estimates.
  - Below, the levels of the model under the keys (those it supports, up to the cap).
  - Keys: `↑`/`↓` move, `Enter` (or `→`) on a model shows its levels, `Enter` on a level picks model and
    level, `←` goes back, Esc closes. A click on a model, then on a level, does the same.
  - A pick is sent as `POST .../model {modelId, reasoning}`. The chip shows it at once, marked
    `· pending` (yellow), until the stream reports that model; a refusal drops it and a notice says why
    (e.g. "Model not changed (409): A turn is running ..."). While a turn runs or waits for an approval
    the menu says a pick is refused until it ends; nothing is queued.
  - Picks go to the daemon one at a time, in order, each with a local id: a refusal settles only its own
    pick. The daemon's answer carries the `seq` of the pick's `model_changed`; once the stream (a delta or
    a reconnect's snapshot) is at or past it, the pick is no longer pending. If another client (the TUI,
    another window) changed the model after it, a notice says the pick was replaced and which model the
    next turn uses. A `GET .../models` answer older than one already applied is dropped.
  - The pick is saved as your choice for this client (`user-config.json` in the client's folder), never
    in the pack; the next session of this client starts with it.
  - Signed out, the menu offers nothing and shows the sign-in line.
  - The menu never sits over an approval card and never takes a card's keys: it does not open while a
    card waits (a notice says to answer the card first), and it closes the moment a card is drawn ("The
    model menu closed: a card is waiting for you. Nothing was picked."). Its keys act only while no card
    is on screen or settling. Nothing in it approves, declines or dismisses anything.
- **Model settings** (side panel, read-only): the model in use; `allowed`, `default`, `reasoning`,
  `reasoning cap`, each with its source (built-in, pack, yours); the four roles with their model, level
  and on/off, each with its source on a line below (`model pack · reasoning built-in · on yours`; the
  TUI's `/model` prints the same `from:` line), marked configuration only (only main runs); notes on settings that could not apply; and
  where to change them: the team's limits are a file edit of `.coop/project.yml` (`models:`), yours of
  `user-config.json`. The panel edits neither. **Change model `^M`** opens the picker.
- **Stream:** user messages, the assistant's streamed text, dim one-line tool lines, approval cards,
  production cards, and notices (why a turn ended, e.g. `model_error` with the sign-in line).
- **Ordinary approval:** shows the raw command exactly. **Approve once `y`**, **Deny `n`**. There is
  no Edit command button, because the daemon cannot edit a blocked call yet.
  - Hidden characters (controls other than tab and line feed, format and direction characters, line
    and paragraph separators, lone surrogates, spaces other than the ASCII space, default-ignorables
    such as variation selectors and Hangul fillers, the Braille blank) are written out as `<U+XXXX>`,
    and the card counts them.
  - Three or more blank lines in a row are marked where they are (`[19 blank lines]`); nothing is
    collapsed.
  - Over 12 lines or 800 characters, the card says how long the request is, above the buttons.
  - Over 20 lines or 2000 characters, the card shows the start, with **Show all `a`**. Approve is
    disabled, `y` does nothing and a click is dropped, until the whole request has been drawn and on
    screen for a frame. Deny always works. A production card is cut short the same way.
- **Production card:** **Copy request `c`**, **Decline `n`**, **Dismiss `esc`**. Dismiss folds the
  card to one line; it still holds the turn until Decline or Stop.
- **Working strip:** what the turn is doing, elapsed time, and **Stop `esc`**, which calls the daemon's
  abort.
- **Composer:**
  - **`+ ^U`** attaches files, and **Steer `Alt+↵`** (`⌥↵` on macOS) shows beside Queue while a turn
    runs (A3, below).
  - **Send `↵`**, which reads **Queue `↵`** while a turn runs. A message typed then waits in the
    queue, where it can be edited (`e`) or removed (`del`), and goes out when `turn_ended` arrives,
    one at a time.
  - A 409 from a busy daemon keeps the message queued.
  - Any other failure keeps it too, marked, until the next `turn_ended` or Send with an empty box.
  - Each message keeps its `requestId`, so a retry is never run twice; an edited message gets a new
    `requestId`.
- **Keys:**
  - Every button shows its key.
  - In the composer only Enter (send or queue) and Esc (leave the box) act; typing is never taken.
  - Outside it, card keys act only on the active card (the oldest pending, undismissed one): `y`/`n`
    for an ordinary approval, `c`/`n`/`esc` for a production card, and `a` on a card cut short.
  - The active card is the one on screen: taken from the state last drawn, and only after it has been
    painted for a full frame. A card that just arrived, or was just promoted, takes no key before that.
  - An auto-repeated key (a key held down) and a key that belongs to an IME composition do nothing.
  - Keys and clicks send an answer only for a card that is drawn and still waiting (`PageKeys`, the
    page's key glue, kept out of `app.ts` so tests drive it as the page does).
  - `e`/`del` act only on the queued row that has focus.
  - Keys held with Ctrl, Alt or Cmd are left to the system, except three app shortcuts that work from
    any focus: Ctrl+O (Cmd+O) opens a client while none is open, Ctrl+S (Cmd+S) signs in while
    signed out, and Ctrl+M (Cmd+M) opens or closes the model picker while a session is open. Esc cancels a sign-in in progress (after a card and a busy turn). On the first-run
    card, `1`-`5` open a recent folder.
  - The sign-in keys follow the same rules: a card that arrives while signing in, or signed out,
    takes no key (not even Esc) until it has been on screen a frame; then Esc acts on the card, not
    the sign-in. A held-down Ctrl+S does nothing. A redraw for a sign-in change
    neither arms a card early nor disarms one already on screen.

The lineage, changes and runs tabs are shown, disabled, with a "soon" tooltip. They draw no data.

## Composer: attachments and steer (A3)

![Chips: an image with its preview, a document, two refused secret files](app-mockups/a3-attachments.png)

| | |
| :--- | :--- |
| ![Steer accepted](app-mockups/a3-steer-accepted.png) A turn runs: Queue and Steer, a steer accepted | ![Steer refused](app-mockups/a3-steer-refused.png) A steer the turn ended before: the two choices |

**What ships.**

- **Attach**: the **`+ ^U`** button (or Ctrl+U, Cmd+U on macOS), dropping files anywhere on the window,
  and pasting a screenshot (an image on the clipboard with no text; pasted text stays text) into the
  composer. Picked files are chosen and read by the main process (`src/main/attach.ts`); a dropped
  file is read by Chromium for the page and its bytes cross to the main process (no path crosses). The
  page gets a chip per file: an id, the name, the kind, the size, and for an image a small preview.
  Never the bytes it did not drop itself, never a path.
- **Chips** above the composer: the name, the kind (the extension, or a preview for an image), the
  size, and **✕ `del`** (a focused chip takes Delete). A refused file shows a red chip with the
  daemon's reason (a secret-file name, secret content, too large, an unsupported type, PDF/Office "not
  supported yet") and is never sent. The reason never repeats the secret. A sent message shows its
  chips (name, type, size) under it, from the daemon's transcript, so a reconnect redraws them.
- **One permanent line** under the composer says what is not checked, in DESIGN 4.7's words: the
  secret check is a backstop, not a guarantee; images are not scanned (no OCR); encoded, wrapped or
  split secrets are not caught.
- **Send paths**: Enter sends a turn when the session is free, and queues while a turn runs (the
  client-side queue, unchanged). A queued message keeps its attachments through an edit, and a removed
  one releases them. **Steer `Alt+↵`** (`⌥↵` on macOS) sends the text and attachments with
  `mode: "steer"`. It is shown only while a turn runs, is never the default, and Enter alone never
  steers.
- **Steer states** in the strip under the working line, from the daemon's stream: accepted (goes in at
  the next safe point), waiting behind a pending approval (the stream's own line), placed (then it is a
  user message marked **steer** in the chat), withdrawn (by Stop, with the stream's line; ✕ puts it
  away), refused (`steer_no_turn`, `steer_turn_ended`, or any other refusal: the daemon's line, with
  **Send as a new message `↵`**, **Queue it `q`** and **✕ `del`**). Nothing is sent again by itself.
  Send as a new message goes before the rest of the queue; Queue it goes at its end. Both keep the
  refused steer's requestId (the daemon did not use it up) and its attachments.
- **After a reconnect** the snapshot is the truth: pending steers from `pendingSteers`, steered messages
  from their `steer` mark, chips from each message's `attachments`. A steer's HTTP reply and its stream
  frames can arrive in either order: the stream's state wins, a refusal from either side is final, and a
  reply that comes after the turn ended leaves nothing behind (`composer.ts`, `SteerBook`).

**Keys** (every action is a button with its key shown in it):

| Key | Where | Does |
| :--- | :--- | :--- |
| `↵` | composer | Send when the session is free; Queue while a turn runs |
| `Alt+↵` (`⌥↵`) | composer, while a turn runs | Steer the running turn with the text and attachments. Nothing when no turn runs |
| `Ctrl+U` (`Cmd+U`) | anywhere, while a session is open | Attach files (the picker) |
| `del` | a focused chip | Remove it (the host forgets the file) |
| `↵`, `q`, `del` | a focused refused steer's row | Send as a new message, Queue it, put it away |
| `del` | a focused withdrawn steer's row | Put it away |

The A1/A2 rules hold with these controls in play: card keys act only on the card painted as active,
an auto-repeated key or one inside an IME composition does nothing (Alt+Enter too), typing in the
composer never reaches a card, and a request cut short still cannot be approved before Show all. A
steer is never drawn, keyed or enabled as an approval: its rows carry no approval id or action, and a
steer answers no card (the daemon's rule). While a picker (files or client folder) is on top of the
window, no page key acts at all, Alt+Enter and Ctrl+U included. A focused chip or steer row takes only
its own keys: `y`, `n`, `a` and Esc do nothing there, as on a queued row. The `+` and Steer buttons
are ordinary buttons: with one focused, the page's keys are what they were.

**Limits** (the daemon's, applied by the host before a file is read):

| | |
| :--- | :--- |
| Image (PNG, JPEG, WebP, GIF) | 5 MB each, at most 5 per message |
| Text document (`.txt .md .csv .tsv .json .yml .yaml .sql .xml .log`) | 200 KB each, at most 5 per message |
| All attachments of one message | 12 MB together |
| One pick, drop or paste | 10 files; more are refused one by one. A list of more than 64 is refused whole |
| Held unsent by the host (drafts, queued messages, refused steers) | 30 files, 36 MB; a drop's bytes count against the same 36 MB from before they are read |
| Pasted screenshot | a PNG is read up to 64 MB, and one over 5 MB is re-encoded as JPEG; any other image type is read only up to 5 MB |
| Decoded in the main process (a preview, a pasted PNG re-encoded) | only a PNG or JPEG whose header says at most 16384 px a side and 32 Mpx; GIF and WebP never (no preview) |
| Preview | at most 64 px on its longer side, PNG, at most 24 KiB as a `data:` URL; otherwise none |

**How a picked file is judged** (`AttachmentStore`), in this order, nothing read until the last steps:

1. Its path, from the text alone: a local path only, by the same rule as a client folder (no UNC
   share `\\server\share`, no device path `\\.\`, `\\?\`, no drive-relative `C:x`, on Windows a drive
   path only, no Windows device name such as `CON.txt`).
2. Its name and type, by the daemon's own check (`prepareAttachments`, with a stand-in body of the
   declared type): secret-file names, SVG, PDF/Office ("not supported yet"), other types, names the
   daemon refuses (controls, bidi characters, `:`, device names). The file is not touched for these.
3. The file: a folder is refused; a link is followed only to a file in the same folder as the link
   (a link out of it is refused); the real path must be local too (a mapped network drive or a
   junction to a share is refused); anything but a regular file (a device, a pipe) is refused. A file
   whose real path is in a place the app keeps to itself is refused with one plain line, "This file
   cannot be attached.": the app's profile (`userData`, with its session data, logs and crash dumps),
   the client store (`~/.coop/clients`, other clients' folders included) and the machine folder.
   These are compared as paths (not by a string prefix), as named and as they really are, without
   case on Windows. The name the file really has (a link's target, the long name behind a Windows 8.3
   short name such as `MY_SEC~1.TXT`) goes through step 2 again. The file's real folder must be the
   picked one's real folder by identity too (dev and ino): on Windows a name that differs only in case
   is the same folder only if it is (a case-sensitive NTFS folder can hold both `Docs` and `docs`).
4. Its size, from `stat`, against the limits above and what the message already holds.
5. Only then is it opened (without following a link or waiting on a pipe swapped in since), checked
   to be the same file (64-bit ids), checked again to be in the folder it was judged in (its real
   place asked after the open, that folder's identity, and the file there being the one opened:
   Windows has no flag that refuses a link swapped in before the open), and read: at most its limit plus one byte, and exactly the size
   it had when opened (a file that grew or shrank is refused, never cut short).

   Steps 3 to 5 are one filesystem operation under one 30 s deadline: lstat, the realpaths (the file,
   its folder, the places the app keeps), stat, open and every read. One that takes longer (an
   online-only OneDrive file offline, a disconnected mapped drive, a hung filesystem provider) is given
   up with "took too long to read", and makes no further call once its stalled one ends. While that
   call is still out, no picked file is looked at (one plain line says so); dropped files and pasted
   screenshots, which carry their bytes, go on. A window that starts over lets go of intakes waiting in
   the queue at once.
6. The bytes go through the daemon's full check (magic bytes, UTF-8, secret content). A refusal
   there is a red chip too, before anything is sent.

**A dropped file** is read by Chromium, not by the host. The preload asks Chromium for the bytes of
each `File` the page got from the drop (`File.slice(0, 5 MB + 1)`, the first 10 files) and sends name
and bytes to the host; no path crosses. A `File` the page made itself, or one on a network share, is
not read (the preload asks `webUtils.getPathForFile` only to tell these apart, and keeps the answer).
The host then applies steps 2, 4 and 6 to the name and bytes. A folder, or a file gone since the drop,
is refused with the one plain line, and a refused drop's chip shows no size. Picks, drops and pastes
are taken in one at a time, and the caps on what is held are checked again just before a file is held.

The daemon checks everything again when the message is sent. Names are display text only: shown with
hidden and direction characters written out as `<U+XXXX>`, never joined into a path. Attachments go
from the host to its daemon; the page names ids.

**Trying it**: start with `--fake-model`; type `demo steer` and, while it waits a few seconds, type a
steer and press Alt+Enter. The fake model's echo says how many images and documents it received.

## Question card (slice A4)

Spec only: not built. The daemon side is done (`DESIGN.md` 4.8). Until this ships, the window says a
question was asked and Stop ends the turn (see "What A1 does not do"). The roadmap below lists A4 as
review before apply; this card was given the A4 label by the slice 1d brief, and which one keeps it is open.

- **What it shows:** the agent's question (`question` frame, snapshot `questions`): kind (conflict,
  ambiguity or decision), the question, the context, and 1-4 options, each with its detail.
- **Not an approval card**, and never drawn like one:
  - its own colour and label, "Question from the agent";
  - no Approve, Deny, Allow or Permit wording anywhere on it;
  - a line under the buttons: "Your answer goes to the agent as information. It approves nothing."
- **Buttons, each showing its key:**
  - `1`-`4` for the options, in the order the daemon sends them (the recommended one first). The
    recommended one is marked "Recommended" and also takes `Enter`.
  - **Other... `o`**, only when the question allows free text. It opens a one-line box; `Enter` sends
    the text and `Esc` closes the box.
  - **Decide for me `esc`**: answers with the recommended option, `decidedBy: "default"`.
  - For a multi-select question the number keys toggle options and `Enter` sends them; Decide for me
    still sends the recommended option alone.
- **Sending:** `POST /v1/sessions/:id/answers` with a fresh `requestId` per answer, kept for retries. A
  409 `question_answered` or 410 `question_withdrawn` closes the card with that reason; a network
  failure keeps the card and retries with the same `requestId`.
- **Closing:** `question_answered` shows the answer under the card (and "decided by default" when it
  was); `question_withdrawn` shows the reason line (stopped, no answer within the idle limit, the
  daemon closed). Stop works as for an approval and withdraws the question.
- **Key rules, as for approval cards** (see "Chat, approvals, queue, keys"):
  - a key acts only on the active card, after it has been painted for a full frame;
  - an auto-repeated key or one inside an IME composition does nothing;
  - keys go to the card only while no dialog is on top of it, and never while the composer has
    focus.
  - With an approval card and a question card both waiting, the older one is active; their keys never
    overlap (`y`/`n`/`a`/`c` against `1`-`4`/`o`/`Enter`/`esc`). `esc` on an active production card
    still means Dismiss.
- **Untrusted text:** the question, context, labels and details are model output. They are escaped
  and never rendered as HTML or Markdown links, and hidden characters are written out as `<U+XXXX>`
  with a count, as on approval cards. Long text follows the show-all rule: over 20 lines or 2000
  characters the card shows the start with **Show all `a`**, and the option keys do nothing until the
  whole text has been drawn and on screen for a frame. Decide for me always works.

## Sign-in (A2)

The only provider is ChatGPT Business (`openai-codex`, `packages/runtime/src/configured-models.ts`).
Client data goes to no other provider. The app has its **own** sign-in: it never reads or writes Pi's
`~/.pi/agent/auth.json`.

**Flow.** **Sign in** (top bar, or the button on the chat's sign-in line, or Ctrl+S) starts pi-ai's
openai-codex OAuth flow in the main process (`openaiCodexProvider().auth.oauth`, which lazily loads
`dist/auth/oauth/openai-codex.js`; `src/main/auth.ts` drives it):

- **Browser flow (preferred).** PKCE, with a loopback callback server on `127.0.0.1:1455` (the
  library's fixed redirect, `http://localhost:1455/auth/callback`). The app opens the authorization
  URL in the system browser; the person signs in there; the browser comes back to the loopback
  server; the library exchanges the code. The library also offers "paste the redirect URL" as a
  fallback prompt; the window has no paste box, so the app never answers it.
- **Device code (fallback).** When port 1455 is taken (the Codex CLI uses it too), the app picks the
  library's device-code flow instead: the window shows the code, and the app opens the verification
  page (`https://auth.openai.com/codex/device`) where the person types it.
- **Limits.** One flow at a time (a second Sign in returns the running state). Cancel (or Esc) aborts
  it. A flow still running after 15 minutes (the device code's own lifetime) is aborted.
- **What the window sees.** The state only. Errors are a fixed set of one-line messages; a library
  error is never shown, because it can quote a redirect URL with `code=`/`state=` or a token response.
  The host logs nothing about sign-in.

**The browser opens only checked URLs.** `shell.openExternal` is called only with a URL that passes
`validateAuthUrl`: a string of at most 2048 characters with no spaces, control characters or
backslashes; `https:`; host exactly `auth.openai.com`; the default port; no user name or password; and
text that starts with `https://auth.openai.com/` as written. The one host is taken from the library's
flow definition: `AUTH_BASE_URL` is `https://auth.openai.com`, and both URLs the flow hands the host
are built on it (`/oauth/authorize`, `/codex/device`). Lookalikes (IDN homographs, which parse to
punycode; `auth.openai.com.evil.example`; `auth.openai.com@evil.example`; a trailing dot), other
schemes (`javascript:`, `file:`, `data:`, `vbscript:`, `ms-settings:`) and overlong URLs are refused
with a message that does not repeat the URL.

**Storage: what is encrypted where.**

| What | Where | Protection |
| :--- | :--- | :--- |
| The OAuth credential (access token, refresh token, expiry, account id) | `<userData>/sign-in.bin` | Encrypted as a whole by Electron `safeStorage`: DPAPI (Windows, tied to the Windows account), the login Keychain (macOS), the desktop keyring (Linux). File mode 0600 where the OS has modes |
| Recent client folders (at most 5) | `<userData>/recent-clients.json` | Plain JSON, paths only: nothing from a pack |
| Session history | `~/.coop/clients/<client>/` (the daemon's, unchanged) | Plain files, as before |

`<userData>` is `%APPDATA%\coop-next` on Windows, `~/Library/Application Support/coop-next` on
macOS, `~/.config/coop-next` on Linux (`productName` is `coop-next`).

- `SafeStorageCredentialStore` (`src/main/credential-store.ts`) implements pi-ai's `CredentialStore`.
  Writes are serialized in the process. Each write goes to a new temp file (mode 0600, synced) that is
  renamed over the old one, retried briefly when Windows holds the target; a failed write leaves the
  old file whole and removes the temp file.
- pi-ai refreshes a token inside `modify`, so the rotated token is written back through the same file
  (tested with the real `openai-codex` provider object and a fake exchange).
- **No secure storage, no sign-in.** When `safeStorage.isEncryptionAvailable()` is false, or on Linux
  when `getSelectedStorageBackend()` is `basic_text` (no keyring: Chromium's fallback key is a
  constant), nothing is stored; the top bar says "no secure storage on this machine".
- **An unreadable file** (another Windows account's DPAPI blob, a reset keychain, a damaged file)
  means "signed out", with one line in the top bar. It is never deleted or overwritten, except by
  **Sign out**, the one button shown in that state.
- **Sign out** deletes the credential, and the file with it.
- `--fake-auth` uses an in-memory store with the same surface: fake credentials never reach the disk.
- **Why the synchronous `safeStorage` calls stay (Electron 45.6.1).** Electron 45.6.1 marks
  `isEncryptionAvailable`, `encryptString` and `decryptString` deprecated, and logs a warning for each
  on first use (seen in the macOS CI log). Its docs point to `isAsyncEncryptionAvailable`,
  `encryptStringAsync` and `decryptStringAsync`, which are not marked experimental. The store keeps the
  synchronous calls, and the stored format does not change, for three reasons:
  - The docs promise one direction only: data from `encryptString` can be read by `decryptStringAsync`.
    Nothing says a file written by `encryptStringAsync` reads back the same way on Windows (DPAPI) or
    macOS (Keychain), and neither could be tried here.
  - On Linux (Xvfb, no keyring, the `basic_text` backend) the two disagree about availability:
    `isEncryptionAvailable()` is false, while `isAsyncEncryptionAvailable()` resolves true. Switching
    would change what "no secure storage, no sign-in" rests on.
  - With Chromium's plain-text key forced on both sides (`setUsePlainTextEncryption(true)`, Linux),
    both write `v10` blobs of the same length and each reads the other's. That shows the format is
    unchanged on Linux only.

  Moving to the async calls means: test the round trip both ways on Windows and macOS (the CI smoke's
  secure-storage step does this), keep the Linux `basic_text` refusal, then switch the whole store at once.

**Single instance.** `app.requestSingleInstanceLock()` makes one process own the store and its token
refreshes, so two processes never race a refresh that rotates the token. A second launch quits and
brings the first window to the front. The second launch's command line and folder are ignored.

**Fakes cannot be reached from outside.** `--fake-model`, `--fake-auth` and `--smoke` are read once
from the process's own argv. Nothing the window can call takes a flag. No pack field reads them. The
app registers no URL protocol. A second launch's argv is ignored. `--fake-auth` alone is refused. A
packaged build refuses all three unless `COOP_APP_ALLOW_FAKES=1` is set in its environment, which the
CI smoke of the unpacked archive does. ("Packaged" means Electron's flag or the build stamp: see
[Packaged or not](#packaged-or-not-the-build-stamp).)

## First run (A2)

Started without `--client` or `--fake-model`, the window shows one card, **Open a client folder `^O`** (the native
folder picker). Below it are the folders opened before, newest first, as buttons with `1`-`5`.

- Remembered folders: at most 5, under userData, paths only. A folder is remembered only once it has
  opened.
- Windows spellings of one folder (`c:/Work/acme/`, `C:\work\acme`) are one entry.
- A button shows the folder's name, with its parent's name when two names collide; never the full path.
- Opening a folder reads and judges its pack. A refusal shows its reason, with the same buttons to
  open another.
- One client per run, as in A1.

## Portable build (A2)

No installer and no code signing (on macOS only the ad-hoc re-sign the fuse flip needs; see
[Fuses](#fuses-packaged-build)).

```sh
pnpm build
pnpm --filter @coop/desktop fetch-electron
pnpm --filter @coop/desktop package          # -> apps/desktop/out/
pnpm --filter @coop/desktop smoke-package apps/desktop/out/<archive>   # Linux: under xvfb-run -a
```

`package` builds, for the current OS, `apps/desktop/out/coop-next-desktop-<version>-<os>-<arch>/`:

- Electron's prebuilt runtime, renamed: `coop-next.exe` on Windows, `coop-next` on Linux,
  `coop-next.app` on macOS. Electron's sample app is removed.
- `resources/app`: the compiled app (`dist/`, `static/` with the fonts and `OFL.txt`) and its
  production dependencies only, as real directories with no symlinks, so the zip unpacks the same on
  Windows. The script assembles this itself (`scripts/package-plan.ts` is the pure part):
  - the workspace packages the app needs (`@coop/config`, `daemon`, `policy`, `runtime`,
    `tools-coop`) are found from the manifests. Their `dist/` is copied to `node_modules/@coop/<name>`
    with a manifest cut to what Node resolves;
  - their registry dependencies install from a lockfile pruned out of `pnpm-lock.yaml` (exact
    versions, integrity kept), in a standalone temp directory:
    `pnpm install --frozen-lockfile --prod --ignore-scripts --ignore-workspace --config.node-linker=hoisted`;
  - the install uses the store the repository's install used. What that store lacks is fetched
    (`--prefer-offline`), so a fresh machine works; `--offline` and `--store-dir <dir>` are options;
  - every copy target is a fixed relative name under `resources/app`. An absolute or drive-qualified
    segment is refused.
  - pnpm's bookkeeping and `.bin` shims are removed, and the app manifest is cut to what Electron
    reads, so nothing names the build machine.

  **Why not `pnpm deploy`.** With a shared lockfile, pnpm 10 joins `path.relative(deployDir, pkgDir)`
  onto the deploy directory. On Windows CI the checkout is on `D:` and the temp directory on `C:`.
  Across drives that "relative" path is absolute, so the join named
  `C:\...\Temp\coop-desktop-deploy-x\D:\a\...\packages\config` (ENOENT). pnpm's own workaround,
  `forceLegacyDeploy`, is the deploy that "doesn't use the shared lockfile", so the package would no
  longer hold the lockfile's versions. It also could not be tried on Windows here.

  **Tests.** `tests/desktop-package-plan.test.ts` covers the pure part on fixtures for both path flavours,
  including that `D:`/`C:` layout. `tests/desktop-package.test.ts` runs the real script `--offline` and
  skips, saying why, when the store cannot serve it. The `package-desktop` CI job runs that test with
  the network (`COOP_PACKAGE_TEST_NETWORK=1`), never skipped.
- `LICENSE` and `LICENSES.chromium.html` (Electron's), a `README.txt` (how to run, the unsigned
  warning, where data lives, how to sign out and delete data, licences), and `PACKAGE.json` (version,
  executable).

Next to that folder it writes `coop-next-desktop-<version>-win-x64.zip` (Windows), `…-linux-x64.tar.gz`
(Linux) or `…-mac-arm64.zip` (macOS, `ditto`), and a `.sha256` file for it.

**Size** (Linux x64, measured here): 138.7 MB archive, 364.7 MB unpacked. The app is 90.4 MB of that;
the rest is Electron. The Windows and macOS sizes are reported by the CI job's log.

`smoke-package` unpacks the archive into a new temp directory outside the checkout and runs from
there. It checks the build stamp is there and well-formed. It checks that the build refuses `--smoke`
without `COOP_APP_ALLOW_FAKES=1` (exit 2), then runs the full self-test with it, which must report
DevTools kept closed. On Windows and Linux it does both again on a copy of the executable named
`electron` (`electron.exe`) (see [Packaged or not](#packaged-or-not-the-build-stamp)). It also reads the
fuses back and runs the fuse probes (next section).
The CI job `package-desktop` does this on all three OSes and keeps the
archive and its checksum as a workflow artifact for 14 days. No release or tag is created.

### Fuses (packaged build)

A packaged build is started directly (double-click, or from a shell that may have `NODE_OPTIONS`
set), so the launcher's environment scrubbing and flag allowlist do not apply to it. Its Electron
fuses close those doors instead. Fuses are bytes in the Electron binary itself (on macOS in
`Electron Framework` inside the bundle), so they hold however the executable is started.
`scripts/package.ts` flips them in the **staged copy only**, with `@electron/fuses` (`scripts/fuses.ts`).
The development binary in `node_modules` is never touched.

| Fuse | Packaged build | Why |
| :--- | :--- | :--- |
| `RunAsNode` | **off** | `ELECTRON_RUN_AS_NODE=1` would turn the app into a plain Node that runs any script |
| `EnableNodeOptionsEnvironmentVariable` | **off** | `NODE_OPTIONS` (`--require`, `--inspect`, ...) from the caller's environment is ignored |
| `EnableNodeCliInspectArguments` | **off** | `--inspect`, `--inspect-brk` on the command line are ignored |
| `EnableCookieEncryption` | **on** | cookies on disk are encrypted with the OS key store |
| `GrantFileProtocolExtraPrivileges` | on (as shipped) | **Needed.** The window loads `static/index.html` from `file://`, and that page loads its renderer with `<script type="module" src="../dist/renderer/app.js">`. Module scripts are fetched in CORS mode; without this privilege the page's origin is `null` and Chromium blocks the script ("Access to script at 'file:///…/app.js' from origin 'null' has been blocked by CORS policy"). The window stays blank and the smoke fails at the first-run card (tried on Linux). Turning it off needs the page served another way (a privileged custom scheme, or a classic script) |
| `OnlyLoadAppFromAsar` | off (as shipped) | Required on only for a package with an ASAR. This one has none: the app is the directory `resources/app` |
| `EnableEmbeddedAsarIntegrityValidation`, `LoadBrowserProcessSpecificV8Snapshot`, `WasmTrapHandlers` | as shipped (off, off, on) | not changed |

**The order in `package.ts`** (nothing after step 2 writes into the staged app):

1. Stage everything: Electron, `resources/app` with its build stamp `coop-build.json`, `README.txt`,
   `PACKAGE.json`.
2. Flip the fuses in the staged executable (`coop-next.exe`, `coop-next`; on macOS
   `coop-next.app/Contents/Frameworks/Electron Framework.framework/Electron Framework`).
3. **macOS only:** re-sign. The flip changed bytes in a signed Mach-O, which voids its signature, and
   Apple Silicon (arm64) will not run code whose signature is invalid. Electron's fuse documentation
   calls for resetting the ad-hoc signature after flipping. So:
   `codesign --sign - --force --preserve-metadata=entitlements,requirements,flags,runtime --deep coop-next.app`
   (what `@electron/fuses`' own `resetAdHocDarwinSignature` runs), then
   `codesign --verify --deep --verbose=1 coop-next.app`. The signature seals the bundle's resources,
   which is why it comes after every write into the bundle. This is ad hoc, not a Developer ID
   signature: Gatekeeper still treats the app as unsigned.
4. Read the fuses back from the staged executable. Any fuse not as required stops the script.
5. Make the archive and its SHA-256.

**What is checked, and where:**

- `tests/desktop-fuses.test.ts` (unit, any OS): the table; a fixture wire as Electron 45 ships it fails,
  naming each fuse; one wrong, removed or missing fuse fails; a flip in place changes exactly the
  required bytes; a macOS bundle is read through its framework; the probe helpers.
- `tests/desktop-package.test.ts`: the package script on a stand-in Electron that carries a fixture
  wire; the result reads back right (`check-fuses.ts`). The stand-in only skips the macOS signing.
- CI `package-desktop`, step **Read back the packaged executable's fuses**: `scripts/check-fuses.ts`
  on the staged folder; exit 1 names each wrong fuse.
- CI `package-desktop`, step **Self-test the unpacked archive, outside the checkout**
  (`smoke-package.ts`), on the extracted archive:
  - reads the fuses back;
  - starts the packaged executable directly with `NODE_OPTIONS=--require=<probe>`. The probe writes a
    marker file; the marker must not appear and the app must run as itself;
  - the same on a copy named `electron` (`electron.exe`), on Windows and Linux, with `--smoke` (which
    the copy refuses, being packaged by its stamp). Electron already drops
    `--require` from `NODE_OPTIONS` in a packaged app, and decides "packaged" by the executable's
    name (anything but `electron`). So only this copy shows the fuse at work: with the fuse on, its
    marker is written (tried). The macOS bundle's executable is named `Electron`, so there the run
    as shipped is already that case;
  - starts it with `ELECTRON_RUN_AS_NODE=1 <probe script>`. The script must not run and the app must
    run as itself.

  Each probe first runs under plain Node, where it must write its marker, so a broken probe fails
  instead of passing.

### Packaged or not (the build stamp)

Electron's `app.isPackaged` is decided by the executable's name: anything but `electron`
(`electron.exe`) counts as packaged. The macOS bundle's executable is `coop-next.app/Contents/MacOS/Electron`,
so the macOS package counted as a development run. CI showed it: the macOS self-test of the unpacked
archive failed with `the packaged build ran --smoke without COOP_APP_ALLOW_FAKES=1 (exit 0)`. A copy of
the Windows or Linux executable renamed to `electron` did the same (tried on Linux): it ran the fakes
without the variable and allowed DevTools.

So the app does not rely on `app.isPackaged` alone:

- `package.ts` writes a **build stamp**, `coop-build.json`, into the app directory:
  `resources/app/coop-build.json` (macOS: `coop-next.app/Contents/Resources/app/coop-build.json`). It
  holds `{"packaged": true, "version": "<version>", "commit": "<git commit, or unknown>"}`, and no paths
  or machine names. It is written with the rest of the app, before the fuse flip, so on macOS the
  ad-hoc re-sign seals it with the bundle's other resources.
- `src/main/packaged.ts` (no Electron import, unit-tested under plain Node) decides once, at startup:
  **packaged if Electron's flag is true, or if the stamp file exists.** It looks only at
  `<app.getAppPath()>/coop-build.json`. `app.getAppPath()` is the app directory Electron loaded, which
  in a package is always `resources/app` beside the executable (the package has no default app, so no
  other app can be named on the command line). Never the working directory, never an environment
  variable.
- **Fail closed.** A stamp file that exists but cannot be read, or is malformed (not JSON, wrong shape,
  `packaged` not `true`), still means packaged. Only "Electron says no, and there is no stamp file" is a
  development run. The development run has no stamp: `apps/desktop` never gets one.
- Every packaged-only rule uses that one answer: the refusal of `--fake-model`/`--fake-auth`/`--smoke`
  without `COOP_APP_ALLOW_FAKES=1` and its error dialog, and DevTools. The application menu is the same
  in both kinds of run (none on Windows and Linux; app and Edit on macOS), and nothing else (first run,
  recent folders, the launcher) depends on it. `main.ts` no longer reads `app.isPackaged`.

**macOS executable name: not renamed.** Renaming the bundle's executable to `coop` would also make
Electron's own flag true. That means changing `CFBundleExecutable` and the binary's name, and probably
`CFBundleName`, then re-signing. Electron finds its helper apps (`… Helper.app` in
`Contents/Frameworks`) by name, and the usual packagers rename the helpers and their `Info.plist`s
together with the executable. Whether renaming only the main executable is safe could not be tried
without a Mac, so it is not done. The stamp alone is the fix. The only visible effect is the process
name `Electron` in Activity Monitor.

**Checks:**

- `tests/desktop-packaged.test.ts`: `isPackagedBuild()` with the flag true; flag false with a stamp;
  flag false with a malformed or unreadable stamp (packaged); flag false and no stamp (development).
  The reader on real files: a stamp in the working directory, or named by an environment variable,
  changes nothing. A guard fails if `isPackaged` is read anywhere in the apps' or packages' sources
  outside `packaged.ts`.
- `tests/desktop-devtools.test.ts`: the self-test's DevTools check, on fakes.
- `tests/desktop-package.test.ts`: the package script's output carries a well-formed stamp for this
  version, written before the fuse flip, naming no path; the archive carries it too.
- CI `package-desktop`, step **Self-test the unpacked archive, outside the checkout**
  (`smoke-package.ts`): the stamp is there and well-formed; the executable as shipped refuses the
  fakes and its self-test keeps DevTools closed. On macOS that run is the case that failed before. On
  Windows and Linux the same two checks run on a copy named `electron` (`electron.exe`), which Electron
  calls unpackaged.

## Trying it on the Windows VM

What you need: the VM, a browser on it, the Cooptimize ChatGPT Business account, and a client
repository on a local drive (`C:\…`) whose `.coop/project.yml` declares at least one `tier: nonprod`
environment and no `tier: production` one.

1. **Download.** In GitHub, open the repository's Actions tab, then the latest green CI run on the
   branch. Under Artifacts, download `coop-next-desktop-Windows`. Artifacts expire after 14 days.
2. **Check (optional).** In PowerShell: `Get-FileHash .\coop-next-desktop-*-win-x64.zip`. Compare it
   with the `.sha256` file in the same artifact.
3. **Unzip** to a folder you can write to, e.g. `C:\Tools\coop-next`. If Windows marks the zip as
   downloaded, right-click it first: Properties, Unblock.
4. **Run** `coop-next.exe`. SmartScreen says "Windows protected your PC": choose **More info**, then
   **Run anyway** (the build is unsigned).
   - Expect: the window with the **Open a client folder `^O`** card, and **Sign in `^S`** at the top
     right. *Screenshot this.*
   - If the top right says "no secure storage on this machine" instead, DPAPI is unavailable for this
     account: stop and report it with a screenshot.
5. **Sign in.** Press **Sign in**. The default browser opens `auth.openai.com`. Sign in with the
   business account.
   - The browser then shows a "Signed in" page, and the window says **● signed in**. *Screenshot both.*
   - If the window shows a code instead, port 1455 was taken: type the code on the page that opened.
6. **Open the client.** Press **Open a client folder** and pick the repository.
   - Expect: the client chip and a green environment pill. *Screenshot this.*
   - A pack declaring production, or no nonprod environment, shows a red NOT OPENED card with the
     reason. *Screenshot that card if you get it.*
7. **First question.** Type a question about the repository and press Enter.
   - Expect: a streamed answer. Tool calls show as dim lines, and anything that needs approval shows
     a card with the exact command. *Screenshot the answer.*
8. **Model picker.** Press Ctrl+M (or click the model chip at the top right).
   - Expect: the menu lists the models your account may use, `gpt-6.2-sol` marked default, each with
     its context window and levels. *Screenshot the open menu, and the "model settings" panel.*
   - Pick another model and level with the arrows and Enter. Expect the chip to show it with
     `· pending` for a moment, then without. Ask a question: it runs on the new model.
   - Ask a long question and press Ctrl+M while it runs, then pick: expect "Model not changed (409)".
   - Esc closes the menu. *Report anything that looks wrong on Windows: fonts, the menu's position,
     focus, or the keys.*
9. **Restart.** Close the window and start `coop-next.exe` again.
   - Expect: still signed in, and the client is offered under "recent". Opened again, the session
     shows the model you picked.
   - Starting it a second time while it runs only brings the window to the front.
10. **Sign out.** Press **Sign out**. `%APPDATA%\coop-next\sign-in.bin` is gone. *Screenshot the
   signed-out top bar.*
11. **Fuses.** Close the app. In PowerShell, in the unzipped folder (here `C:\Tools\coop-next`):

    ```powershell
    Set-Content probe.cjs "require('fs').writeFileSync('C:/Tools/coop-next/probe-ran.txt', 'ran')"
    $env:ELECTRON_RUN_AS_NODE = "1"; .\coop-next.exe .\probe.cjs
    ```

    - Expect: the normal window opens. Close it. `Test-Path probe-ran.txt` prints **False**.

    ```powershell
    Remove-Item Env:ELECTRON_RUN_AS_NODE
    Copy-Item coop-next.exe electron.exe
    $env:NODE_OPTIONS = "--require=C:/Tools/coop-next/probe.cjs"; .\electron.exe
    ```

    - Expect: the normal window opens. Close it. `Test-Path probe-ran.txt` prints **False**.
    - Clean up: `Remove-Item Env:NODE_OPTIONS; Remove-Item electron.exe, probe.cjs`.
    - If either prints **True**, the fuses are not set: stop using the build and report it.

11. **Attach (A3).** Open the client again (recent folder), then:
    - **Drag a file from Explorer** (a small `.md` or `.png` from Documents) onto the window.
      Expect: a chip with its name and size (and a preview for an image). *Screenshot this.*
    - **Paste a screenshot**: press Win+Shift+S, take a region, then click into the message box and
      press Ctrl+V. Expect: a chip named `screenshot-<date>-<time>.png` with a preview. Send it with a
      question; the answer comes back as usual. *Screenshot the chip.*
    - **A OneDrive file** that is online-only (the cloud icon in Explorer): attach it with `+`.
      Report what happens within 30 s: a chip, a red chip with a reason ("took too long to read"
      when offline), or a download prompt from OneDrive. Then press `+` again at once: the picker
      must open. *Screenshot it.*
    - **A Windows short name**: in Documents make a file `my_secret.txt`; in a Command Prompt there,
      `dir /x my_secret.txt` shows its short name (such as `MY_SEC~1.TXT`; if none shows, short names
      are off on this drive: skip this). In the `+` picker type that short name in the File name box.
      Expect: a red chip saying its name looks like a secret file.
    - **Drag from a share**: in Explorer open `\\<server>\<share>` and drag a file onto the window.
      Expect: a red chip, "it is not a file on this computer". From a mapped drive (`Z:`): report
      what happens (expected: a chip; see Known limits).
    - **Paste only on a paste**: copy a screenshot (Win+Shift+S), click another window so coop·next
      is not focused, wait, then click back into the message box *without* pressing Ctrl+V. Expect:
      no chip appears. Then Ctrl+V: one chip.
    - **A file on a network share**: in the `+` picker, go to `\\<server>\<share>` (or a mapped drive
      such as `Z:`) and pick a file. Expect: a red chip, "This file cannot be attached: its path is a
      network (UNC) or device path" (or "it leads to a path that ..." for a mapped drive). It is never
      sent. *Screenshot it.*
    - **A secret file**: attach a file named `.env` (any content). Expect: a red chip saying its name
      looks like an environment file.
12. **Steer (A3).** Ask a question that takes a while (for example, to look through a folder). While
    it runs, the composer shows **Queue `↵`** and **Steer `Alt+↵`**. Type a short steer and press
    Alt+Enter. Expect: the strip says accepted, then the steer shows in the chat marked **steer**, and
    the answer takes it into account. *Screenshot both.*

Report anything else: the step, what you saw, and the screenshot.

## Known limits (A3)

- **Unverified here** (Linux only, under Xvfb): dragging a file from Explorer or Finder (the smoke
  drops a real file through Chromium's own drag on Linux, not from a file manager), pasting a real
  screenshot (Win+Shift+S, Cmd+Shift+4),
  OneDrive online-only placeholders (reading one may make OneDrive download it, or fail), mapped
  network drives and junctions on a real Windows machine (tested with an injected `realpath`), and the
  `⌥↵` label on a Mac.
- **What a compromised renderer can still do with attachments.** No path crosses from the window,
  so it cannot make the host open a file. It can attach only files a person actually dropped (Chromium
  gives a page read access to those alone) or picked in the host's own dialog, and it can read, and
  send, whatever bytes of a dropped file it is handed (the page can already read a dropped `File`).
  Secret names and contents are still refused on the way in and again by the daemon.
- **A file dropped from a mapped network drive is read.** For a drop, Chromium reads the file the
  person dragged; the preload refuses only a path that is itself a network (UNC) path. A picked file
  on a mapped drive is still refused (its real path is a share).
- **An image's preview** is made only from a PNG or JPEG whose header declares at most 16384 px a side
  and 32 Mpx; a larger declared image, a GIF or a WebP is attached without a preview.
- **A dropped link is judged by its own name.** The host has no path for a drop, so a link dropped as
  `notes.txt` that leads to `.env` is judged as `notes.txt` (its content is still scanned). A picked
  link is judged by both names.
- **A pasted image** is read by the host from the system clipboard, never passed by the page, and only
  when the host itself saw the paste: its window is focused and not minimized, and a real paste
  (Ctrl+V or Shift+Insert on Windows/Linux; Cmd+V or **Edit > Paste** via our custom macOS menu item)
  reached that window in the last 2 s, once per paste (`src/main/paste-gate.ts`). Losing focus or
  minimizing clears any unused allowance. The page also asks only for a trusted paste event. Nothing is
  taken from a clipboard that also holds plain text, by the page or the host.
- Images are not scanned for secrets (no OCR); see DESIGN 4.7 for what the text scan cannot catch.
- A file attached and then changed before it is sent goes as it was when attached.
- A steer withdrawn by Stop or a failed run offers no resend: its attachments were sent with it and
  are no longer held. Type it again.

## Known limits (A2)

- **Unverified here:**
  - the real ChatGPT Business sign-in and a real model turn (no network or account in this build
    environment);
  - Windows DPAPI and the macOS Keychain behind `safeStorage` (the CI smoke round-trips a credential
    through them on GitHub's runners, but that run has not been seen yet);
  - the packaged app on Windows and macOS (CI only);
  - the model picker against the real catalog of a signed-in business account (the tests use pi-ai's
    1.8 catalog with a stored fake sign-in, and the smoke run the fake catalog), and its look and keys
    on Windows. Step 8 of the VM check covers both.
- The account label is the email in the access token's profile claim (`https://api.openai.com/profile`),
  when present. It is shown only as the "signed in" tooltip.
- The library's "paste the redirect URL" fallback is not offered.
  - Where the browser cannot reach `127.0.0.1:1455` (a browser on another machine), the browser flow
    cannot finish. Close the Codex CLI (or whatever holds the port) and sign in again.
  - When the port is busy, the app falls back to the device code. That flow is disabled for some
    servers (OpenAI then answers 404, and the window says sign-in did not complete).
- One sign-in per Windows account and machine. A credential is tied to DPAPI/Keychain, so copying
  `sign-in.bin` to another machine gives "cannot be read" there.
- The packaged build's fuses are set (see [Fuses](#fuses-packaged-build)). It still has no ASAR, so
  `OnlyLoadAppFromAsar` and ASAR integrity are not set, and `GrantFileProtocolExtraPrivileges` stays
  on (the `file://` page needs it).
- "Packaged" no longer depends on the executable's name. The build stamp makes the macOS bundle
  (executable `Electron`) and any copy renamed to `electron` (`electron.exe`) packaged: they refuse the
  fakes without `COOP_APP_ALLOW_FAKES=1` and have no DevTools. A damaged stamp still counts as
  packaged. Deleting the stamp from an unpacked copy *and* renaming its executable to `electron` gives
  a development run; that needs write access to the app folder, which already lets someone change the
  app itself. The macOS fix is proven by CI only (no Mac here). The macOS executable keeps the name
  `Electron` (see [Packaged or not](#packaged-or-not-the-build-stamp)).
- **Linux:** the archive's `chrome-sandbox` is not setuid. Chromium needs unprivileged user
  namespaces. Without a keyring (GNOME Keyring or KWallet), sign-in is off.
- **macOS:** the zip is unsigned and not notarised. Gatekeeper needs right-click, Open (or removing
  the quarantine attribute).

## What A1 does not do

- No review-before-apply, lineage view or runs view. (Attachments and steer came in A3.)
- No answers to `ask_user` questions. The window says a question was asked; Stop ends the turn.
- One client per run, one session per client. Switching clients means restarting the app.
- Tool lines are not part of the daemon's snapshot, so a reconnect redraws messages and pending cards
  but not earlier tool lines.
- No installer, auto-update or code signing (A2 adds a portable, unsigned build).

## Roadmap

- **A2 (done): real sign-in, first run, portable build.**
- **A3 (done): attachments and steer.** Mockup 5's `+`
  and Steer, on the daemon's slice 1c (`DESIGN.md` 4.7). Still to come: PDF and Office documents (the
  daemon refuses them as "not supported yet" until a vetted extractor exists).
- **A4: review before apply.** The changes tab (mockup 2): proposed hunks, per-hunk approve, apply. The requirement is [`REVIEW-BEFORE-APPLY.md`](REVIEW-BEFORE-APPLY.md); how to build it, and the decisions that need an owner, is [`REVIEW-BEFORE-APPLY-PLAN.md`](REVIEW-BEFORE-APPLY-PLAN.md).
- **A5: lineage.** The lineage tab (mockup 3), from `coop-data-doc`'s `lineage_impact`.
- **Question card.** Answering the agent's `ask_user` questions in the window. Specified on a separate
  branch; it gets its slice number when that work merges.
- **Installers and signing.** Installers per OS (Windows first), with code signing (Authenticode;
  Apple Developer ID and notarisation) and a decided update channel. The portable build's fuses are
  set and checked (see [Fuses](#fuses-packaged-build)). Still to do here: an ASAR, with
  `OnlyLoadAppFromAsar` on and ASAR integrity on; `GrantFileProtocolExtraPrivileges` off, once the
  window's page no longer loads from `file://` (a privileged custom scheme); a macOS executable named
  after the app, with its helpers, once it can be tried on a Mac (the build already counts as
  packaged through its stamp). The development run keeps the unfused shared binary
  in `node_modules`: flipping fuses there would rewrite the downloaded binary in place (and on Apple
  Silicon void its signature). There the launcher's flag allowlist and environment scrubbing are the
  enforcement.

## Electron version

Electron is pinned to exactly **45.6.1**:

- It was the latest stable release when A1 was built (2026-12-03), inside Electron's supported
  window (the three newest majors).
- Its Node (24.23) has `node:sqlite`, which the durable storage needs in the main process (verified
  by the smoke run).
- The `electron` package has no install script. Its binary is fetched explicitly by
  `fetch-electron` and checked against the checksums it ships, so no `allowBuilds` entry was needed.
- `pnpm audit` reports nothing for it or its dependencies.

Move it deliberately, re-running the smoke on all three OSes.

## Fonts

JetBrains Mono (Regular, SemiBold, Bold; v2.304) is bundled in `apps/desktop/static/fonts/` under the
SIL Open Font License 1.1 (`OFL.txt` beside the files). The stack falls back to Cascadia Mono, Consolas
and `ui-monospace`.
