# AGENTS.md — coop-next

Starter monorepo for rebuilding `coop-agent` on `@earendil-works/pi-durable`. Read `docs/DESIGN.md` for the architecture; this file covers how to work in the repo.

## This repo is PUBLIC

- Never commit secrets, tokens, tenant/workspace IDs, client names, client data, or anything copied from a client's project uploads. Use obvious fakes (`Acme-Prod`, all-zero GUIDs).
- Do not name the production unlock (command or file) anywhere: code, docs, tests, PRs. Neutral wording only: "a person's separate go-ahead, given outside this session".
- Run a secret/identifier grep over `git diff` before every push.

## Planned work with a design doc

- Generated visuals (charts, tables, KPI cards drawn in the chat window from model-written JSON, local rendering only): read `docs/GENUI-BLOCKS.md` before touching a `show_blocks` tool, a board delta in `StreamFrame`, or board code in the desktop renderer. Design only; nothing is built yet.

## Setup and checks

Node 22.19+, pnpm 10+ (CI pins pnpm 10; pnpm 12 also works).

Run `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm test` in that order. Build comes before typecheck because workspace packages resolve through `dist/`. All four are green before a commit; CI repeats them on Ubuntu, macOS and Windows.

## Conventions

- TypeScript strict, `exactOptionalPropertyTypes` on. Optional class fields that may be assigned `undefined` are typed `T | undefined`, not `field?: T`.
- Relative imports use the `.ts` extension (needed by `--experimental-strip-types`; `rewriteRelativeImportExtensions` handles emit).
- Tests drive real code paths. Don't write tests that grep source.
- Async tests wait on the condition (poll with a bound), never on a single tick.
- Conventional commits (`fix:`, `feat:`, `chore:`, `docs:`).
- Packages: `config`, `policy`, `tools-coop`, `runtime`, `daemon`; apps: `cli`, `tui`, `desktop` (see `docs/APP.md`). Each workspace dependency must be declared in that package's `package.json`.

## Supply chain

- GitHub Actions are pinned to commit SHAs (comment shows the tag). Re-pin by resolving the tag, never by switching to a floating tag.
- Dependency build scripts are blocked (`allowBuilds` in `pnpm-workspace.yaml`). Allow one only after reading what it runs.
- `@earendil-works/*` packages are pinned to one `~1.8.x` line (all moved together). coop-next has no obligation to match the Pi pin in `coop-agent` and must not be held back by it (owner decision); a shared version is only a convenience, and coop-agent moves as its own change. A library bump goes in its own PR with a supply-chain check of every new package (publisher, provenance, install scripts).
- `sync-upstreams.yml` has `contents: write`; keep its permissions minimal and review its PRs before merging.

## Git

- `git pull --ff-only` before work. No force-push, stash or reset.
- Releases and tags need the owner's explicit word naming the version.

## Agent compatibility

This file is the single source of truth. Codex, Cursor, Copilot, Pi and agy read `AGENTS.md` natively. `CLAUDE.md` and `GEMINI.md` are one-line `@AGENTS.md` imports; edit only this file. Plain files rather than symlinks, so Windows checkouts work.
