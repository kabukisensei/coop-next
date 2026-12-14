CREATE OR ALTER VIEW gold.vw_fact_purchase_line
AS
SELECT
    pl.dataareaid AS company,
    pl.purchid AS purchase_order,
    pl.linenumber AS line_number,
    CONCAT(pt.dataareaid, '|', pt.orderaccount) AS vendor_key,
    CONCAT(pl.dataareaid, '|', pl.itemid) AS product_key,
    CAST(pt.createddatetime AS date) AS order_date,
    pl.purchqty AS quantity,
    pl.lineamount AS line_amount,
    pt.currencycode AS currency_code
FROM silver.purchline AS pl
JOIN silver.purchtable AS pt
    ON pt.purchid = pl.purchid
    AND pt.dataareaid = pl.dataareaid;
