---
id: acme_dax_measures
title: Measure conventions (eval fixture)
domain: dax
layer: agnostic
artifact: convention
technology: agnostic
status: active
---

A made-up standard for the codegen evals.

1. Measures live in the `_Measures` table (`definition/tables/_Measures.tmdl`), one `measure` block each.
2. Names are Title Case words with spaces (`Sales Amount`), quoted in TMDL.
3. Every measure has a `formatString` and a `displayFolder`.
4. Ratios use `DIVIDE`, never the `/` operator.
5. Build on base measures: a ratio refers to measures (`[Sales Amount]`), not to columns again.
6. Refer to columns with their table: `fact_sales_line[line_amount]`.
