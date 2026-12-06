# Change chain: one request, every layer

Status: proposal. Companion to `DESIGN.md` sections 5.2 and 6, and `INVENTORY.md`.

## Source of truth per layer (decided 2026-12-04)

| Layer | Where the truth lives | Read | Write |
| --- | --- | --- | --- |
| Power BI (semantic model, report, measures) | git (TMDL / PBIR files) | files | files in git; never auto-commit source |
| SQL (stored procs, tables, views) | the live DEV database | catalog read (`coop-data-doc snapshot`) | live DEV via `sqlsc` / the Warehouse MCP, approval-gated, DEV only |
| Pipelines, notebooks | git, or the DEV workspace | files / Fabric API | per existing guardrails |

PROD is never touched without the separate go-ahead given outside the session.

## What exists already

`coop-data-doc` v1.6.6 already builds the graph this needs: silver table, stored
proc, gold table, view, semantic model, measure, report. It reads Power BI from
git and SQL from either files or `coop-data-doc snapshot`, which reads a live DEV
database's catalog (`sys.objects`, `sys.sql_modules`, `sys.columns`,
`sys.sql_expression_dependencies`) read-only, with no row data, into a repo
folder. coop-next's `lineage_impact` tool wraps `impact` and groups results by layer.

## Gaps to close

1. **Staleness is git-only.** `lineage_impact` compares the graph to git HEAD and dirty files. With live SQL, a graph can be stale because someone changed DEV. Fix: compare the snapshot's read time to the database's newest `sys.objects.modify_date`; when stale, run `snapshot --build` before answering. Bounded, read-only, DEV only.
2. **No setup step.** data-doc has a wizard. coop-next should derive its config from the client pack instead: repos and roles from `.coop/project.yml`, the DEV warehouse resolved by name through the Fabric API (workspace to warehouse item to SQL endpoint), layers from `architecture.md`. The generated file is never hand-edited. Teammates do no data-doc setup.
3. **No change ordering.** A request like "add column X from the proc to the report" crosses five layers. The PLAN needs a per-hop list in dependency order.
4. **No definition capture for live SQL writes.** With no git history for SQL and change history retired, a live DEV write could lose the previous definition. Fix: before any write to an object, save its current definition (from the snapshot) outside the repo, and keep the snapshot folder in a private git repo so object history is diffable.

## The chain, as a workflow

For a change to any object `O`:

1. **Impact:** `lineage_impact(O, both)` returns upstream sources and downstream consumers, grouped by layer. The kernel blocks edit approval until this ran in the turn (already designed).
2. **Plan, ordered:**
   - Additive change (new column or measure): bottom-up. Proc, then table, then view, then model, then report, then measure use.
   - Removal or rename: top-down. Remove consumers first, then the producer. The plan flags any consumer that lives outside the repos (data-doc lists unresolved links).
   - Each hop names the object, file or live target, the check that proves it, and its flags (live DEV write, git file).
3. **Approve:** one approval for the plan; each live DEV write also passes the kernel's per-call gate.
4. **Execute hop by hop**, verifying before moving down:
   - SQL hop: capture definition, apply to DEV, `snapshot --build`, confirm the object and its dependents in the graph.
   - Model hop: edit TMDL, Tabular Editor BPA, data-doc `check`.
   - Report hop: edit PBIR, validate.
5. **Verify and hand off:** regenerate lineage, diff the graph against the plan (any impacted object not in the plan is a finding), and write a handoff with the per-hop evidence. Source files stay uncommitted.

## Microsoft skills catalog, always current

Keep the pinned lockfile model (reproducible, drift visible) but refresh it
automatically: the scheduled `sync-upstreams` workflow (already Mondays and Thursdays) opens the update PR; `coop sync` at
startup applies the latest verified lock, bounded and fail-soft; launch uses the
local last-known-good catalog and never needs the network. Sources are the official Microsoft skills repositories already listed
in `config/upstreams.yml`.

## Order of work

Blocked on slice 1a (the harness fix round touches `tools-coop/data-doc.ts`).
After it merges: gap 1 (live staleness), gap 2 (derived config), gap 4 (definition
capture), then gap 3 (ordered plan) with a fake-data end-to-end test across all
five layers.
