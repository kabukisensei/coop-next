CREATE OR ALTER VIEW gold.vw_fact_order_customer
AS
SELECT
    sl.dataareaid AS company,
    sl.salesid AS sales_order,
    sl.linenum AS line_number,
    c.custgroup AS customer_group,
    sl.lineamount AS line_amount
FROM silver.salesline AS sl
JOIN silver.salestable AS st
    ON st.salesid = sl.salesid
    AND st.dataareaid = sl.dataareaid
JOIN silver.custtable AS c
    ON c.accountnum = st.custaccount
    AND c.dataareaid = st.dataareaid;
