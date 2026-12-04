# Runbook: Fabric Warehouse & Semantic Model Promotion (`fabric-deploy`)

Invoke with `/runbook fabric-deploy`. Each phase checkpoints in `pi-durable`; mutating steps pause for explicit human approval.

## Phase 1 — Pre-Flight & Diff (Read-Only)
1. Confirm target environments (`source`: `[Client]-Dev`, `target`: `[Client]-Test` or `[Client]-Prod`).
2. Run `schema_compare` (`coop-schema-compare`) between source and target to generate the ordered promotion script and identify any destructive changes (`DROP`, `TRUNCATE`, table rebuilds).
3. Run `lineage_impact` (`coop-data-doc`) on every altered or dropped object to capture downstream views, semantic tables, DAX measures, and report pages.
4. Run `te_bpa_check` on any modified TMDL semantic models and verify zero BPA errors.

## Phase 2 — Deployment Brief & Standards Review (Read-Only)
1. Generate `/deploy-brief` containing:
   - Changes grouped by schema (`silver`, `gold`, semantic model)
   - `coop-standards` and `.coop/modeling-rules.md` compliance summary
   - Full downstream impact list from `coop-data-doc`
   - Explicit **Destructive Operations** list (or "None")
   - Git authorship summary for changed files
2. Present the brief and pause for reviewer sign-off before proceeding.

## Phase 3 — Approval & Production Permit Gate
- **Non-prod (`Test`):** Pause for standard per-run approval.
- **Production (`Prod`):** Require an interactive at-desk session and a time-limited typed permit (`PERMIT PROD [Client]-Prod`). Never run headless or via remote/mobile approval.

## Phase 4 — Backup & Promotion Execution
1. Confirm `GuardedEnv` has snapshotted any local state/scripts to `<client>/backups/`.
2. Execute the reviewed promotion script / `sqlsc deploy` in dependency order (tables -> views -> stored procedures).
3. Deploy TMDL semantic model changes via approved `te_mutate` or `powerbi-authoring` MCP action.

## Phase 5 — Post-Deploy Smoke Checks (Read-Only)
1. Re-run `schema_compare` between source and target to confirm zero unintended drift remains.
2. Run read-only row-count / freshness `SELECT TOP` checks on key `gold.vw_*` views via `fabric-sqlendpoint`.
3. Validate key DAX measures via read-only `powerbi-authoring` DAX evaluation.
4. Update `docs/data-doc` via `coop-data-doc build` and present a docs-only commit prompt if desired.
