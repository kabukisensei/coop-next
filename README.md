# coop-next

Starter monorepo for rebuilding `coop-agent` on `@earendil-works/pi-durable`, `@earendil-works/pi-ai`, and `@earendil-works/chord`.

## Repository Layout

- **`docs/DESIGN.md`** — Full v1.0 architecture specification.
- **`packages/config` (`@coop/config`)** — Three Places (`machine -> client -> repo`) config resolver, downward-only guardrail monotonicity, sanitized `user.json` profile loader, and upstream skill lockfile/precedence resolver (`first_party > client_repo > upstream`).
- **`packages/policy` (`@coop/policy`)** — Two-layer Policy Kernel (`PolicyKernel` + `GuardedEnv`) porting every `coop-guardrails` classifier (source-commit blocking, destructive shell/SQL, `fabric-cicd`, Power BI Desktop reload safety, secret files, SQL read/write classification, mandatory lineage pre-plan gate, time-limited at-desk prod permits, out-of-repo backups, and `guardrails-audit.jsonl`).
- **`packages/tools-coop` (`@coop/tools-coop`)** — Typed adapters for `coop-data-doc` (`lineage_impact` + staleness detection), `coop-sql-source-control` (`sqlsc`), `coop-schema-compare`, Tabular Editor CLI (`te`), `powerbi-report-author`, Microsoft MCP policy contracts (`powerbi-authoring`, `fabric`, `fabric-sqlendpoint`, `azure-devops`, `microsoft-learn`), SSRF-hardened `web_fetch`, and durable `ask_user`.
- **`apps/desktop` (`@coop/desktop`)** — Electron chat window that hosts the daemon in-process (slices A1-A2: chat, sign-in, first run, portable build). See `docs/APP.md`.
- **`apps/cli` (`@coop/cli`)** — Runnable `coop sync` CLI (`--check`, `--lock-only`, `--install-tools`, `--fail-on-drift`).
- **`config/upstreams.yml` & `upstreams.lock.json`** — Declarative upstream Microsoft/Cooptimize skill and CLI manifest + lockfile.
- **`templates/client-repo/.coop/`** — Starter client profile (`project.yml`, `architecture.md`, `modeling-rules.md`, and `runbooks/fabric-deploy.md`).
- **`.github/workflows/`** — Cross-platform `ci.yml` (Ubuntu/macOS/Windows) and scheduled `sync-upstreams.yml` PR automation.
- **`tests/`** — Automated test suites (`policy.test.ts`, `tools-coop.test.ts`, `microsoft-and-sync.test.ts`, `sync-cli.test.ts`, `web-and-ask.test.ts`).

## Quick Start (Node 22.19+ & pnpm 10+)

```bash
pnpm install
pnpm check   # build, then typecheck, then the tests
```

Build before typecheck and tests: the packages import each other through their built `dist/` output, so a test run after switching branches without a build exercises the previous branch's code.
