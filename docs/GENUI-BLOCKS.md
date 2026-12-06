# Generated visuals ("blocks"): charts, tables and KPI cards in the chat window

Status: **design, nothing built.** Read this before touching a `show_blocks` tool, a new `StreamFrame` delta for boards, or the desktop renderer's board code. Verify every "exists today" claim against the code before building on it (the notes in `AGENTS.md` apply).

## What and why

Today a turn ends in text. Many answers are better drawn: a BPA result as a sortable table, model size by table as a bar chart, a before/after lineage diff, a refresh-time trend, a checklist of what is left. The idea comes from the open-source `hermes-genui` plugin for Hermes Desktop (MIT, <https://github.com/sagarmainkar/hermes-genui>). It is a pointer to the idea only: **no code, no dependency, no network tool from it comes into this repo.** The block schema below is written here, for this product.

## The privacy rule (the reason this design is shaped as it is)

The only thing that may leave the machine is the model call, and that already goes to the ChatGPT Business account through `openai-codex`, the one allowed path for client data. A board adds no second path.

1. **The model writes data, never code.** A board is JSON: block types from a closed list, with plain values. Never HTML, SVG, CSS, scripts or URLs to fetch. A block with an unknown type or field is rejected with a precise error so the model can correct it; the renderer also skips anything malformed.
2. **Drawing happens locally** in the desktop renderer, from the validated JSON. No charting service, no hosted renderer, no CDN, no image proxy.
3. **No network tools for boards.** The source plugin fetches prices, weather and photos; coop-next has no equivalent and must not gain one for this feature. No `image` or `photo` block in v1. A block cannot carry a link that the window follows.
4. **Boards are session data.** They are stored with the session transcript in the client's own storage, like any other message. Nothing about a board goes into the public repo, a log line, or telemetry. Fixtures and screenshots use obvious fakes (`Acme-Prod`, all-zero GUIDs), per `AGENTS.md`.
5. **The same secret scan** that guards transcripts and attachments (`packages/daemon/src/secret-scan.ts`) runs over a board's JSON before it is stored or sent to the window.
6. **Export is a local file save**, chosen by the person, through an allowlisted command. Nothing is uploaded. (Later slice.)

## What exists today (checked against `origin/main`)

- The daemon speaks HTTP plus SSE. `StreamFrame` deltas are listed in `packages/daemon/src/protocol.ts` (`message_added`, `assistant_text`, `tool_status`, `question_requested`, ...). There is no board delta.
- `ask_user` (`packages/tools-coop/src/ask-user.ts`) is the working precedent for "a tool whose result is a structured thing the window draws": a tool, a delta (`question_requested`), a card in the renderer.
- The renderer (`apps/desktop/src/renderer`) draws from daemon frames only. Its page CSP (`apps/desktop/static/index.html`) is `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'none'`. That is the safety net for this feature; do not loosen it.
- Tool contracts declare a `capability` (`read`, ...). A display-only tool is `read` and touches no client file.

## Design

### Tool

`show_blocks` in `packages/tools-coop`, contract `capability: "read"`. Arguments: `{ blocks: Block[], title?: string }`. It validates against the schema, runs the secret scan, and returns `{ boardId }` to the model, or a structured error list. A second tool, `block_guide({ blocks: string[] })`, returns the fields and one example for the named block types, locally, so the model's prompt carries only a short menu and asks for details when it uses a block (the source plugin found this halves the tokens per message and helps smaller models; measure it here before claiming the same).

A board is immutable once stored. "Change that chart" produces a new version under the same `boardId` (keep the last few); the window shows the latest. Do not build editing in v1.

### Wire

One new delta kind, `board_added` (`{ boardId, version, title?, blocks }`), added to `StreamFrame` and to the snapshot, following how `question_requested` is carried. `protocolVersion` stays 1 only if old clients ignore unknown delta kinds; check that in `server.ts` and the app's frame handling and, if they do not, bump deliberately in the same PR. A board is also written to the session transcript so a resumed session redraws it.

### Schema

Zod, in one place (`packages/tools-coop/src/blocks/schema.ts`), exported to the daemon and renderer. Keep every limit explicit: max blocks per board, max rows and points per block, max string length, max nesting depth (columns, tabs, sections nest; cap it). Numbers are numbers; `null` means no data, never 0.

**v1 block set (small on purpose):**

| Block | Use in coop work |
|---|---|
| `kpis` | 2 to 4 headline numbers (rules failed, objects changed, rows differing) with a worked-out change |
| `table` | BPA findings, schema-compare differences, measures touched; sortable, typed columns (text, number, status) |
| `chart` | `bar`, `hbar`, `line` first (table sizes, refresh times, row counts over runs); more kinds later |
| `list` | ranked or plain rows with title, subtitle, value |
| `checklist` | steps left, or review items (read-only in v1) |
| `callout` | one verdict, warning or tip |
| `diff` | a lineage or definition change as removed/added/unchanged lines. This is coop-specific and reuses the hunk rules in `docs/REVIEW-BEFORE-APPLY.md` (3 lines of context, real line numbers, folded gaps) |
| `section`, `columns` | layout, one level deep |

Not in v1: calculators, simulations, forms, photos, maps, tabs, flows, anything interactive that sends a message back. Buttons that send chat messages are a later decision, and a board's buttons must never run a command or reach an approval path.

### Numbers come from tools, not from the model's memory

The weak point of any model-drawn chart is a mistyped or invented number. Two layers:

- **v1:** the guide tells the model to draw only from results already returned by tools in this turn, and the window shows a small "source" line (the tool name and call id) on each board.
- **v1.1 (the deterministic version, preferred):** a block may carry `source: { callId, path }` instead of literal values. The daemon resolves the path against that tool call's recorded result, in code, so the model chooses what to draw and cannot alter what the numbers are. Literal values stay allowed but are labelled "typed by the model".

### Renderer

New code under `apps/desktop/src/renderer` (a `boards/` folder), plain DOM and SVG built with `createElement` / `createElementNS`, no framework and no charting library. This keeps the supply-chain surface at zero and fits the CSP. CSP constraints that bite:

- no inline `style="..."` attributes; set styles through the CSSOM (`el.style.x = ...`) or classes in `app.css`
- no `<script>` or event-handler attributes; attach listeners in code
- no external fonts or images; use the bundled fonts and colour tokens in `app.css`
- every string from a board goes in with `textContent`, never `innerHTML`

Accessibility from the start: each chart has a text summary and a table fallback, keyboard focus works, and colour is never the only signal (status also has a word or icon).

### Where it sits in the slice order

After 1b (daemon runs a real model turn) and the A3 composer. Suggested order:

1. **G1: schema and `show_blocks` / `block_guide`**, with tests that feed good and bad boards through real code paths (including a board with a fake secret, which must be refused).
2. **G2: `board_added` delta, snapshot and transcript persistence**, with a resume test.
3. **G3: renderer for `kpis`, `table`, `callout`**, plus the smoke capture on all three OSes.
4. **G4: `chart` (bar, hbar, line) and `list`, `checklist`.**
5. **G5: `diff`, wired to review-before-apply.**
6. **G6: `source` references (v1.1)**, then export.

Each slice follows the repo's baseline (`pnpm build`, `typecheck`, `test`) and the review loop in `docs/LOOPS-AND-GRAPHS.md`: write the program-evaluable `done_when` lines first.

## Open questions (decide with the owner; do not assume)

**When to ask.** Each question has a slice it blocks. Before you start that slice, and not earlier or mid-run, ask the owner once, with the question, your recommended answer and why (use `ask_user` in a session, or the QUESTIONS section of a builder report). Ask all questions due at that slice in one batch, then continue without further interruption. Do not build the affected part until the owner has answered; do not pick a default silently. Questions that do not block the slice you are on are not asked yet (the owner dislikes an agent that stops to ask what it does not need). Record each answer in the "Decisions" list at the end of this section in the same PR as the slice, so the next agent does not ask again.

| # | Question | Ask before | Recommended answer to offer |
|---|---|---|---|
| 1 | Should boards appear in the TUI and CLI? | G1 (it decides what `show_blocks` returns to the model outside the desktop app) | No. Return a Markdown table as the tool's text result there, as the source plugin does outside Desktop. |
| 2 | Does the model prompt cost of the block menu fit the lean setup planned for the main model? | G1 (measure with the real provider first, then ask only if the cost is material) | Keep the menu short and fetch fields through `block_guide`; report tokens per message before and after. |
| 3 | Is `diff` a block, or does it belong to the review-before-apply card only? | G5 (do not build a second diff renderer before this is answered) | One implementation: reuse the review card's renderer and expose it as a block only if that costs nothing extra. |
| 4 | Is a persistent "keep this board" or sidebar page wanted? | Only if the owner raises it. Out of scope for G1 to G6: it needs scheduled model calls. | Not now. |

Also ask before adding a dependency (including any charting library) or a new permission. The design above assumes neither.

### Decisions

None recorded yet.

## Acceptance for the whole feature

- A fake-data session draws each v1 block in the smoke run on Ubuntu, macOS and Windows, with a captured image like the existing A1/A2 captures.
- A malformed board, an unknown block type and a board containing a fake secret are each refused with a readable error, and the window shows nothing partial.
- With the network disabled except the model endpoint, every board still draws. (This is the test of the privacy rule.)
- The CSP in `index.html` is unchanged and the smoke test that asserts it still passes.
- A resumed session redraws its boards.
