# Client Architecture Overview — [Client Name]

> Always-loaded context (keep concise, under ~800 tokens). Update when workspaces, schemas, or ingestion patterns change.

## Data Estate & Medallion Layers

| Layer | Platform / Engine | Schema Prefix | Purpose & Ownership |
| :--- | :--- | :--- | :--- |
| **Bronze** | Fabric Lakehouse (`[lh_bronze]`) | `bronze.` | Raw landed extracts (D365 F&O Synapse Link / Fabric Link, ERP, flat files). Append/immutable; no business transforms. |
| **Silver** | Fabric Warehouse (`[wh_analytics]`) | `silver.` | Conformed, deduplicated, typed entities with standardized keys and soft-delete handling. |
| **Gold** | Fabric Warehouse (`[wh_analytics]`) | `gold.` | Dimensional star schemas (`dim_*`, `fact_*`) and consumption views (`vw_*`) feeding Power BI semantic models. |
| **Semantic** | Power BI / Fabric Direct Lake or Import (TMDL) | N/A | Certified business measures, hierarchies, RLS roles, and report definitions (PBIR). |

## Source Systems & Ingestion Notes

- **D365 Finance & Operations:** Landed via [Fabric Link / Synapse Link]. Filter active records using `[IsDelete IS NULL / SinkModifiedOn]` per client conventions.
- **Other Sources:** [List secondary ERP/CRM/CSV sources and refresh cadence.]

## Environment Promotion Path

- **Dev (`[Client]-Dev`):** Active feature development; `sqlsc` and `powerbi-authoring` edits allowed after `PLAN` approval.
- **Test (`[Client]-Test`):** Integration and UAT validation via `coop-schema-compare` promotion scripts.
- **Prod (`[Client]-Prod`):** Protected production tier. Reads run freely; any mutation requires an at-desk, time-limited typed permit (`PERMIT PROD [Client]-Prod`).

## External Consumers Not Visible in Git

- [List Data Factory pipelines, Power Automate flows, paginated reports, or Excel live connections that read `gold.*` objects outside this repository.]
