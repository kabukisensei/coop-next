CREATE OR ALTER VIEW gold.vw_fact_customer_open_balance
AS
SELECT
    ct.dataareaid AS company,
    CONCAT(ct.dataareaid, '|', ct.accountnum) AS customer_key,
    ct.voucher AS voucher,
    ct.invoice AS invoice_number,
    CAST(ct.transdate AS date) AS transaction_date,
    CAST(ct.duedate AS date) AS due_date,
    ct.amountmst - ct.settleamountmst AS open_amount_mst
FROM silver.custtrans AS ct
WHERE ct.amountmst <> ct.settleamountmst;
