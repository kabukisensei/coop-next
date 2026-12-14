CREATE OR ALTER VIEW silver.vw_fact_order_customer
AS
SELECT
    sl.dataareaid AS company,
    sl.salesid AS sales_order,
    sl.linenum AS line_number,
    c.custgroup AS customer_group,
    sl.lineamount AS line_amount
FROM dbo.salesline AS sl
JOIN dbo.salestable AS st
    ON st.salesid = sl.salesid
    AND st.dataareaid = sl.dataareaid
JOIN dbo.custtable AS c
    ON c.accountnum = st.custaccount
    AND c.dataareaid = st.dataareaid;
