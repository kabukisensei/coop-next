CREATE OR ALTER VIEW gold.vw_fact_invoice_line
AS
SELECT
    t.dataareaid AS company,
    t.invoiceid AS invoice_number,
    CAST(t.invoicedate AS date) AS invoice_date,
    t.linenum AS line_number,
    CONCAT(j.dataareaid, '|', j.invoiceaccount) AS customer_key,
    CONCAT(t.dataareaid, '|', t.itemid) AS product_key,
    CONCAT(d.dataareaid, '|', d.inventsiteid) AS site_key,
    t.qty AS quantity,
    t.lineamountmst AS line_amount_mst
FROM silver.custinvoicetrans AS t
JOIN silver.custinvoicejour AS j
    ON j.salesid = t.salesid
    AND j.invoiceid = t.invoiceid
    AND j.invoicedate = t.invoicedate
    AND j.numbersequencegroup = t.numbersequencegroup
    AND j.dataareaid = t.dataareaid
LEFT JOIN silver.inventdim AS d
    ON d.inventdimid = t.inventdimid
    AND d.dataareaid = t.dataareaid;
