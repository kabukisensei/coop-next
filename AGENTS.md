# AGENTS.md — coop-next

Starter monorepo for rebuilding `coop-agent` on `@earendil-works/pi-durable`. Read `docs/DESIGN.md` for the architecture; this file covers how to work in the repo.

## This repo is PUBLIC

- Never commit secrets, tokens, tenant/workspace IDs, client names, client data, or anything copied from a client's project uploads. Use obvious fakes (`Acme-Prod`, all-zero GUIDs).
- Do not name the production unlock (command or file) anywhere: code, docs, tests, PRs. Neutral wording only: "a person's separate go-ahead, given outside this session".
- Run a secret/identifier grep over `git diff` before every push.

## Setup and checks

Node 22.19+, pnpm 10+ (CI pins pnpm 10; pnpm 12 also works).

```bash
pnpm install --frozen-lockfile
pnpm build        # must run before typecheck: workspace packages resolve via dist/
pnpm typecheck
pnpm test         # node --experimental-strip-types --test tests/*.test.ts
```

All four must pass before a commit. CI runs the same sequence on Ubuntu, macOS and Windows.

## Conventions

- TypeScript strict, `exactOptionalPropertyTypes` on. Optional class fields that may be assigned `undefined` are typed `T | undefined`, not `field?: T`.
- Relative imports use the `.ts` extension (needed by `--experimental-strip-types`; `rewriteRelativeImportExtensions` handles emit).
- Tests drive real code paths. Don't write tests that grep source.
- Async tests wait on the condition (poll with a bound), never on a single tick.
- Conventional commits (`fix:`, `feat:`, `chore:`, `docs:`).
- Packages: `config`, `policy`, `tools-coop`, `runtime`, `daemon`; apps: `cli`, `tui`. Each workspace dependency must be declared in that package's `package.json`.

## Supply chain

- GitHub Actions are pinned to commit SHAs (comment shows the tag). Re-pin by resolving the tag, never by switching to a floating tag.
- Dependency build scripts are blocked (`allowBuilds` in `pnpm-workspace.yaml`). Allow one only after reading what it runs.
- `@earendil-works/*` packages stay on the same `~1.5.x` line as the Pi pin in `coop-agent`. Move them together.
- `sync-upstreams.yml` has `contents: write`; keep its permissions minimal and review its PRs before merging.

## Git

- `git pull --ff-only` before work. No force-push, stash or reset.
- Releases and tags need the owner's explicit word naming the version.
