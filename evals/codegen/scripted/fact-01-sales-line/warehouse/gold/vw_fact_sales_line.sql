CREATE OR ALTER VIEW gold.vw_fact_sales_line
AS
SELECT
    sl.dataareaid AS company,
    sl.salesid AS sales_order,
    sl.linenum AS line_number,
    CONCAT(st.dataareaid, '|', st.custaccount) AS customer_key,
    CONCAT(sl.dataareaid, '|', sl.itemid) AS product_key,
    CONCAT(d.dataareaid, '|', d.inventsiteid) AS site_key,
    CAST(sl.shippingdaterequested AS date) AS requested_ship_date,
    sl.salesqty AS quantity,
    sl.lineamount AS line_amount,
    sl.currencycode AS currency_code
FROM silver.salesline AS sl
JOIN silver.salestable AS st
    ON st.salesid = sl.salesid
    AND st.dataareaid = sl.dataareaid
LEFT JOIN silver.inventdim AS d
    ON d.inventdimid = sl.inventdimid
    AND d.dataareaid = sl.dataareaid;
