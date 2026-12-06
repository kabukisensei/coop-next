# coop·next desktop app (slice A1)

`apps/desktop` (`@coop/desktop`) is the first runnable host of the coop-next daemon. The Electron main
process starts the daemon in-process on loopback, opens one session for one client, and shows a chat
window that talks to it. Windows comes first; Linux and macOS build and run the same code (CI runs the
smoke test on all three).

![The A1 window, captured headless by the smoke run](app-mockups/a1-actual-chat.png)

The approved mockups are in [`app-mockups/`](app-mockups/) (`1-chat`, `2-review`, `3-lineage`,
`4-approvals`, `5-composer`). A1 builds the parts of 1, 4 and 5 shown above.

## Run it

You need Node 22.19+ and pnpm 10+, as for the rest of the repo.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @coop/desktop fetch-electron   # once: downloads the pinned Electron binary
pnpm --filter @coop/desktop start --client <repoRoot> --fake-model
```

- `--client <repoRoot>`: a repository that holds `.coop/project.yml`. Without it, a folder picker opens.
- `--fake-model`: a scripted model with no network use. Type `demo` to see an ordinary approval and a
  production card; anything else is echoed back.
- Without `--fake-model` the configured provider is used. A1 stores no sign-in (see below), so the first
  turn ends with the daemon's `model_error` and its one-line sign-in message in the chat.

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
`--smoke` and, with `--smoke` only, `--screenshot <file>`. Anything else, such as `--inspect`,
`--remote-debugging-port`, `--no-sandbox`, `--disable-web-security`, `--js-flags` or
`--user-data-dir`, ends the launcher with exit code 2 and one line, and Electron is not started. A
value may not start with `-`. Electron starts without any `NODE_*` or `ELECTRON_*` environment
variable (`NODE_OPTIONS`, `NODE_EXTRA_CA_CERTS`, `ELECTRON_RUN_AS_NODE`, `ELECTRON_NO_ASAR`,
`ELECTRON_ENABLE_LOGGING`, ...). The development binary has no fuses set (see Roadmap), so these two
rules are what keep such switches out of the process that holds the daemon's token.

**macOS**: as above. The development binary is unsigned (see Packaging).

### Self-test

```sh
xvfb-run -a pnpm --filter @coop/desktop smoke                # Linux
pnpm --filter @coop/desktop smoke                            # Windows, macOS
pnpm --filter @coop/desktop smoke --screenshot out.png       # also save a capture of the window
```

The smoke run creates a throwaway client (a nonprod pack, client and machine directories in a temp
folder) and starts the host with `--fake-model`. It drives the real window as a person would:

- typing, and Enter;
- a mouse click on the Approve button;
- `n` to decline the production card;
- Esc to dismiss a card, then Esc to stop a turn.

It runs four turns: hostile text echoed back, the demo (an ordinary approval and a production card),
a message queued while the demo runs, and a stopped turn. It asserts the DOM after each step. Then it
shuts down, checks that the daemon no longer answers, and exits 0.

On Linux the launcher also checks that no Electron process with its profile directory is left. If
Chromium aborts because the OS cannot give it a sandbox (some containers), the launcher says so and
runs the smoke again with `--no-sandbox`. Only the self-test does this; a normal launch never does,
and the unit tests check both. The window's own `sandbox: true` is unchanged, and it is asserted by
the unit tests. The self-test's throwaway `--user-data-dir` is the launcher's own, also smoke-only.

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

`validateDaemonRequest` forwards only these routes, for the open session only. Each path is matched
exactly: no query, no fragment, no other session, no absolute or protocol-relative URL.

- `GET /v1/sessions/:id/snapshot`
- `POST /v1/sessions/:id/turns`, with body `{ requestId, text }`
- `POST /v1/sessions/:id/abort`, with body `{}`
- `POST /v1/sessions/:id/approvals/:approvalId`, with body `{ approved }` only

The body checks:

- A body with any other field is refused. In particular, a `typedPermit` never crosses IPC.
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
- DevTools are off unless the app runs unpackaged (a development run). There is no default menu: none
  on Windows and Linux, and on macOS only the app menu (hide, quit) and Edit, so there is no Reload,
  Toggle Developer Tools or Help item.
- The page's CSP is
  `default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'none'; …`.
  No remote script, style, font or image loads, and the page itself opens no connection: all traffic
  goes through IPC.

**Model and daemon text never becomes HTML.** Views return element descriptions. `dom.ts` mounts them
with `createElement` and `createTextNode` only, from a short allowlist of tags and attributes (no
`a`, `img` or `script`; no `href`, `src`, `style` or `on*`). Markdown-lite understands code spans and
fenced blocks; every other character, including `<tags>` and `[links](javascript:…)`, stays text.
Tool lines are cut to one line. An approval request is shown exactly as it will run, and never
scrolls inside its box: see "Ordinary approval" below for long requests.

**Production gate.** Open issues #3 and #4 (trust in production destinations) are not closed, so:

- The host refuses to open a session for a pack that declares any production environment or
  production target. The window explains why, with a red environment pill.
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
- A production card has no approve button. The daemon answers 403 to approving it anyway, and a
  typed permit cannot cross IPC.

**What is shown and logged:** the client id and the environment names, never workspace names, paths of
clients, pack contents or the token. The host logs only smoke-test steps and failures.

**Network:** none at run time apart from the model provider call made by the runtime (none at all with
`--fake-model`). Tests and the smoke run make no network calls.

## Chat, approvals, queue, keys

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
  - Keys held with Ctrl, Alt or Cmd are left to the system.

The lineage, changes and runs tabs are shown, disabled, with a "soon" tooltip. They draw no data.

## Model sign-in: what is missing

`createConfiguredModels` reads a pi-ai `CredentialStore`. The pinned pi-ai (1.5.2) ships only
`InMemoryCredentialStore` and documents that apps inject their own persistent store; it exports no file
or keychain store. A1 therefore stores nothing and passes no store, so the configured provider
(`openai-codex`) has no sign-in, and a turn ends with `model_error` and the daemon's sign-in line.

Two owner decisions are needed before a real sign-in:

- where the persistent store lives (a file in the client or machine tier, or the OS keychain);
- how an OAuth refresh is locked across processes (a refresh rotates the token).

A login flow (`models.login`) then needs a window prompt. None of this is invented in A1.

## What A1 does not do

- No review-before-apply, lineage view, runs view, attachments or steering. Steer and the attach (+)
  button are hidden, because the daemon cannot do either yet.
- No answers to `ask_user` questions. The window says a question was asked; Stop ends the turn.
- One client per run, one session per client. Switching clients means restarting the app.
- Tool lines are not part of the daemon's snapshot, so a reconnect redraws messages and pending cards
  but not earlier tool lines.
- No packaging, installer, auto-update or code signing.

## Roadmap

- **A2: review before apply.** The changes tab (mockup 2): proposed hunks, per-hunk approve, apply.
- **A3: lineage.** The lineage tab (mockup 3), from `coop-data-doc`'s `lineage_impact`.
- **A4: attachments and steer.** Mockup 5's `+` and Steer. This needs daemon work: an attachment input
  on turns, and a steer endpoint that adds input to a running turn at a safe point.
- **Packaging and signing.** Installers per OS (Windows first), with code signing (Authenticode;
  Apple Developer ID and notarisation) and a decided update channel. Electron fuses set for production:
  `RunAsNode` off, `EnableNodeOptionsEnvironmentVariable` off, `EnableNodeCliInspectArguments` off,
  `GrantFileProtocolExtraPrivileges` off, `EnableCookieEncryption` on, and with an ASAR,
  `OnlyLoadAppFromAsar` on and ASAR integrity on. Fuses are bits in the Electron binary itself. A1
  runs the shared development binary from `node_modules` with no packaging step, so none are set yet:
  flipping them there would rewrite the downloaded binary in place (on Apple Silicon that also voids
  its ad-hoc signature, so it would not start until re-signed), and needs `@electron/fuses`, a
  dependency A1 does not take. Until then the launcher's flag allowlist and environment scrubbing are
  the enforcement.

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
