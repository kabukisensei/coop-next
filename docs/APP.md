# coop·next desktop app (slices A1 and A2)

`apps/desktop` (`@coop/desktop`) is the first runnable host of the coop-next daemon. The Electron main
process starts the daemon in-process on loopback, opens one session for one client, and shows a chat
window that talks to it. Windows comes first; Linux and macOS build and run the same code (CI runs the
smoke test on all three).

A1 built the chat window. A2 makes it usable end to end with nothing to install: a portable build per
OS, a sign-in with the ChatGPT Business account stored encrypted by the OS, and a first-run card to
open a client folder. A person on a Windows VM follows [Trying it on the Windows VM](#trying-it-on-the-windows-vm).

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

## Run it

You need Node 22.19+ and pnpm 10+, as for the rest of the repo.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @coop/desktop fetch-electron   # once: downloads the pinned Electron binary
pnpm --filter @coop/desktop start --client <repoRoot> --fake-model
```

- `--client <repoRoot>`: a repository that holds `.coop/project.yml`. Without it, the window opens on
  the first-run card (below).
- `--fake-model`: a scripted model with no network use. Type `demo` to see an ordinary approval and a
  production card; anything else is echoed back.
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
profile. `--no-sandbox` is passed through to Chromium, but it turns the OS sandbox off; use it only
where nothing else works.

**macOS**: as above. The development binary is unsigned (see Packaging).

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
- typing, and Enter; a mouse click on the Approve button; `n` to decline the production card;
- Esc to dismiss a card, then Esc to stop a turn;
- Sign out, then Ctrl+S and Esc to cancel a sign-in.

It runs five turns: the signed-out one, hostile text echoed back, the demo (an ordinary approval and a
production card), a message queued while the demo runs, and a stopped turn. It asserts the DOM after
each step. Before the window steps it round-trips a random credential through the real `safeStorage`
store where the OS offers secure storage (Windows, macOS, a Linux desktop with a keyring) and says so
where it does not. Then it shuts down, checks that the daemon no longer answers, and exits 0.
`--captures <dir>` saves the first-run, refusal and sign-in captures shown above.

On Linux the launcher also checks that no Electron process with its profile directory is left. If
Chromium aborts because the OS cannot give it a sandbox (some containers), the launcher says so and
runs the smoke again with `--no-sandbox`. The window's own `sandbox: true` is unchanged, and it is
asserted by the unit tests.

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

**The window converges on the host's sign-in state.** Every change in the host raises a revision by
one and is pushed; each `auth:` reply carries the revision current when the call finished. A reply and
a push travel separately (on macOS CI the "signing in" reply once arrived after the pushed code and
hid it), and a push sent before the page listens is lost. So the window (`src/renderer/auth-sync.ts`)
keeps only a higher revision than it holds, subscribes before it pulls the state, and pulls again
after every action. The smoke waits for the host's state, then for the window to have drawn that
revision (`data-auth-revision`), and only then checks what is shown.

The four `auth:` calls refuse any argument: the window can start, cancel or end a sign-in, never name a
URL, a provider or a flag. No reply, state or log line carries a token, an authorization code, the
OAuth `state` or a URL (a test scans every reply, state change and log line of a full fake sign-in,
and of a failing one, for them).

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

- `will-navigate`, `will-redirect` and `will-attach-webview` are prevented, and
  `setWindowOpenHandler` denies every window.
- Every permission request and permission check is denied.
- The page's CSP is
  `default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'none'; …`.
  No remote script, style, font or image loads, and the page itself opens no connection: all traffic
  goes through IPC.

**Model and daemon text never becomes HTML.** Views return element descriptions. `dom.ts` mounts them
with `createElement` and `createTextNode` only, from a short allowlist of tags and attributes (no
`a`, `img` or `script`; no `href`, `src`, `style` or `on*`). Markdown-lite understands code spans and
fenced blocks; every other character, including `<tags>` and `[links](javascript:…)`, stays text.
Tool lines are cut to one line. Approval requests are always shown whole, exactly as they will run.

**Production gate.** Open issues #3 and #4 (trust in production destinations) are not closed, so:

- The host refuses to open a session for a pack that declares any production environment or
  production target. The window explains why, with a red environment pill.
- Since A2 it also refuses a pack that declares **no** nonprod environment (fail closed): with nothing
  declared, the host cannot tell a nonprod destination from an undeclared production one.
- So only packs that declare at least one environment, all of them nonprod, are opened. Both checks
  run again on the scope the daemon resolves when it opens the session, so a pack edited between the
  two checks is refused too.
- A `tier` written as a sequence or a mapping is refused by the pack reader (the daemon answers 422
  with the same line); the window shows that line.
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
    for an ordinary approval, `c`/`n`/`esc` for a production card.
  - `e`/`del` act only on the queued row that has focus.
  - Keys held with Ctrl, Alt or Cmd are left to the system, except two app shortcuts that work from
    any focus: Ctrl+O (Cmd+O) opens a client while none is open, and Ctrl+S (Cmd+S) signs in while
    signed out. Esc cancels a sign-in in progress (after a card and a busy turn). On the first-run
    card, `1`-`5` open a recent folder.

The lineage, changes and runs tabs are shown, disabled, with a "soon" tooltip. They draw no data.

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
CI smoke of the unpacked archive does.

## First run (A2)

Started without `--client`, the window shows one card, **Open a client folder `^O`** (the native
folder picker). Below it are the folders opened before, newest first, as buttons with `1`-`5`.

- Remembered folders: at most 5, under userData, paths only. A folder is remembered only once it has
  opened.
- Windows spellings of one folder (`c:/Work/acme/`, `C:\work\acme`) are one entry.
- A button shows the folder's name, with its parent's name when two names collide; never the full path.
- Opening a folder reads and judges its pack. A refusal shows its reason, with the same buttons to
  open another.
- One client per run, as in A1.

## Portable build (A2)

No installer and no code signing.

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

**Size** (Linux x64, measured here): 138.7 MB archive, 364.9 MB unpacked. The app is 90.6 MB of that;
the rest is Electron. The Windows and macOS sizes are reported by the CI job's log.

`smoke-package` unpacks the archive into a new temp directory outside the checkout and runs from
there. It first checks that the build refuses `--smoke` without `COOP_APP_ALLOW_FAKES=1` (exit 2), then
runs the full self-test with it. The CI job `package-desktop` does this on all three OSes and keeps the
archive and its checksum as a workflow artifact for 14 days. No release or tag is created.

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
8. **Restart.** Close the window and start `coop-next.exe` again.
   - Expect: still signed in, and the client is offered under "recent".
   - Starting it a second time while it runs only brings the window to the front.
9. **Sign out.** Press **Sign out**. `%APPDATA%\coop-next\sign-in.bin` is gone. *Screenshot the
   signed-out top bar.*

Report anything else: the step, what you saw, and the screenshot.

## Known limits (A2)

- **Unverified here:**
  - the real ChatGPT Business sign-in and a real model turn (no network or account in this build
    environment);
  - Windows DPAPI and the macOS Keychain behind `safeStorage` (the CI smoke round-trips a credential
    through them on GitHub's runners, but that run has not been seen yet);
  - the packaged app on Windows and macOS (CI only).
- The account label is the email in the access token's profile claim (`https://api.openai.com/profile`),
  when present. It is shown only as the "signed in" tooltip.
- The library's "paste the redirect URL" fallback is not offered.
  - Where the browser cannot reach `127.0.0.1:1455` (a browser on another machine), the browser flow
    cannot finish. Close the Codex CLI (or whatever holds the port) and sign in again.
  - When the port is busy, the app falls back to the device code. That flow is disabled for some
    servers (OpenAI then answers 404, and the window says sign-in did not complete).
- One sign-in per Windows account and machine. A credential is tied to DPAPI/Keychain, so copying
  `sign-in.bin` to another machine gives "cannot be read" there.
- The packaged build has no Electron fuses flipped and no ASAR (see Roadmap). `NODE_OPTIONS` in the
  environment still reaches it, as in development.
- **Linux:** the archive's `chrome-sandbox` is not setuid. Chromium needs unprivileged user
  namespaces. Without a keyring (GNOME Keyring or KWallet), sign-in is off.
- **macOS:** the zip is unsigned and not notarised. Gatekeeper needs right-click, Open (or removing
  the quarantine attribute).

## What A1 does not do

- No review-before-apply, lineage view, runs view, attachments or steering. Steer and the attach (+)
  button are hidden, because the daemon cannot do either yet.
- No answers to `ask_user` questions. The window says a question was asked; Stop ends the turn.
- One client per run, one session per client. Switching clients means restarting the app.
- Tool lines are not part of the daemon's snapshot, so a reconnect redraws messages and pending cards
  but not earlier tool lines.
- No installer, auto-update or code signing (A2 adds a portable, unsigned build).

## Roadmap

- **A2 (done): real sign-in, first run, portable build.**
- **A3: review before apply.** The changes tab (mockup 2): proposed hunks, per-hunk approve, apply.
- **A4: lineage.** The lineage tab (mockup 3), from `coop-data-doc`'s `lineage_impact`.
- **A5: attachments and steer.** Mockup 5's `+` and Steer. This needs daemon work first:
  - an attachment input on turns;
  - a steer endpoint that adds input to a running turn at a safe point.
- **Installers and signing.** Installers per OS (Windows first), with code signing (Authenticode;
  Apple Developer ID and notarisation) and a decided update channel. Electron fuses set for production:
  `RunAsNode` off, `EnableNodeOptionsEnvironmentVariable` off, `EnableNodeCliInspectArguments` off,
  `OnlyLoadAppFromAsar` on, ASAR integrity on.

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
