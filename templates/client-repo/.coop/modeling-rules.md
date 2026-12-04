# Client Data Modeling & Code Defaults — [Client Name]

> Always-loaded defaults (keep under ~1,200 tokens). Layers on top of Cooptimize's baseline `coop-standards`.

## Dimensional Modeling Defaults

- **Grain first:** Every `gold.fact_*` table and stored procedure header must explicitly state the grain in a leading comment (e.g., `-- Grain: one row per sales order line`).
- **Naming conventions:**
  - Dimensions: `gold.dim_<entity>` (singular noun, e.g., `dim_customer`, `dim_item`)
  - Facts: `gold.fact_<process>` (e.g., `fact_sales_order_line`, `fact_gl_transaction`)
  - Consumption views: `gold.vw_<object>` (Power BI binds to `vw_*` views, never directly to base tables)
  - Stored procedures: `silver.usp_load_<entity>` / `gold.usp_load_<object>`
- **Keys & SCD handling:**
  - Surrogate keys: `[BIGINT / INT / SHA-256 hash]` named `<entity>_sk` (e.g., `customer_sk`).
  - Natural/business keys: preserved as `<entity>_bk` or source column name.
  - SCD Type 2 tables include `effective_from_utc`, `effective_to_utc`, and `is_current` (`BIT`).
  - Always include an Unknown member row (`sk = -1`) in every dimension so facts never drop rows on inner joins.

## T-SQL (Fabric Warehouse) Defaults

- Use explicit column lists in every `SELECT` and `INSERT` (never `SELECT *` in production procs or views).
- Prefix all objects with two-part schema names (`silver.orders`, `gold.dim_customer`).
- Use `DATE` / `DATETIME2(3)` consistently; align fiscal calendar joins to `gold.dim_date`.
- Keep warehouse DDL compatible with Microsoft Fabric Warehouse T-SQL surface (verify unsupported syntax via `microsoft-learn` MCP before proposing).

## Power BI Semantic Model (TMDL) & DAX Defaults

- **Base measures:** Define explicit measures for all numeric aggregations; hide raw fact numeric columns and foreign keys (`isHidden`).
- **Measure organization:** Group measures in dedicated display folders (`Sales\Base`, `Sales\Time Intelligence`, `Sales\Variance`).
- **DAX hygiene:** Use `DIVIDE(num, denom, 0)` instead of `/`; use `VAR` / `RETURN` for multi-step calculations; avoid `FILTER(ALL(FactTable), ...)` when column-level filters suffice.
- **Verification:** Run `te_bpa_check` (Tabular Editor BPA) after every TMDL/DAX change before handoff.

## Never Do (Client Anti-Patterns)

- Never bind Power BI tables directly to `silver.*` or `bronze.*` schemas.
- Never rename or drop a `gold.*` column without first running `lineage_impact` via `coop-data-doc` and listing every affected view, measure, and report page in the `PLAN`.
- Never hardcode workspace IDs, tenant IDs, or credentials in SQL, TMDL, or scripts.
- Never use bidirectional cross-filtering on relationships unless explicitly approved via `ask_user`.
