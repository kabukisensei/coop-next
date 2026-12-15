CREATE OR ALTER VIEW gold.vw_fact_invoice_header
AS
SELECT
    j.dataareaid AS company,
    j.invoiceid AS invoice_number,
    CAST(j.invoicedate AS date) AS invoice_date,
    CONCAT(j.dataareaid, '|', j.invoiceaccount) AS customer_key,
    SUM(t.lineamountmst) AS lines_amount_mst,
    j.invoiceamountmst AS invoice_amount_mst
FROM silver.custinvoicejour AS j
JOIN silver.custinvoicetrans AS t
    ON t.salesid = j.salesid
    AND t.invoiceid = j.invoiceid
    AND t.invoicedate = j.invoicedate
    AND t.numbersequencegroup = j.numbersequencegroup
    AND t.dataareaid = j.dataareaid
GROUP BY j.dataareaid, j.invoiceid, j.invoicedate, j.invoiceaccount, j.invoiceamountmst;
