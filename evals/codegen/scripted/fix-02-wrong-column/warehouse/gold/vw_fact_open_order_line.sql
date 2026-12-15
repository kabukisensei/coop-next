CREATE OR ALTER VIEW gold.vw_fact_open_order_line
AS
SELECT
    sl.dataareaid AS company,
    sl.salesid AS sales_order,
    sl.linenum AS line_number,
    CONCAT(sl.dataareaid, '|', sl.itemid) AS product_key,
    sl.salesqty AS quantity,
    sl.lineamount AS line_amount
FROM silver.salesline AS sl
WHERE sl.salesstatus = 1;
