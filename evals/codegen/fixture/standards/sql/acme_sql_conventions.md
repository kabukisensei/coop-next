---
id: acme_sql_conventions
title: Gold view conventions (eval fixture)
domain: sql
layer: agnostic
artifact: convention
technology: agnostic
status: active
---

A made-up standard for the codegen evals. It reads like a team's real one so that a model has
something specific to follow, but it belongs to no team.

1. A gold object is a view: `CREATE OR ALTER VIEW gold.vw_<dim|fact>_<name>`, one view per file,
   at `warehouse/gold/<view name>.sql` (for example `warehouse/gold/vw_dim_customer.sql`).
2. Read from the silver copies of the source tables (schema `silver`, same names and columns as the
   source) with two-part names, each with a short alias. Never write to `silver`: tooling owns it.
3. Give every output column an explicit snake_case alias with `AS`. Never `SELECT *`.
4. F&O tables that carry `dataareaid` are company-specific. Join two of them on `dataareaid` as well
   as their keys, and output `dataareaid` as `company`.
5. Keys: a company-specific entity's key is `CONCAT(<alias>.dataareaid, '|', <business key>) AS <entity>_key`.
   A shared F&O table's key is its `recid`. A Dataverse table's key is its id column. Facts carry the
   keys of the dimensions they point at, built the same way.
6. Dataverse (Project Operations) tables come through Fabric Link: leave out deleted rows with
   `ISNULL(<alias>.isdelete, 0) = 0` on every Dataverse table read.
7. Dataverse choice columns: output the label as `<name>` by joining `silver.OptionsetMetadata` on
   `EntityName`, `OptionSetName`, `[Option]` and `LocalizedLabelLanguageCode = 1033`; keep the number only
   when the task asks for it.
8. Dates: cast date-times that are dates to `date`, and name them `<what>_date`.
