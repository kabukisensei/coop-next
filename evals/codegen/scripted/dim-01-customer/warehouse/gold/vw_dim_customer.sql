CREATE OR ALTER VIEW gold.vw_dim_customer
AS
SELECT
    CONCAT(c.dataareaid, '|', c.accountnum) AS customer_key,
    c.dataareaid AS company,
    c.accountnum AS customer_account,
    p.name AS customer_name,
    c.custgroup AS customer_group,
    g.name AS customer_group_name,
    c.currency AS currency_code
FROM silver.custtable AS c
JOIN silver.dirpartytable AS p
    ON p.recid = c.party
LEFT JOIN silver.custgroup AS g
    ON g.custgroup = c.custgroup
    AND g.dataareaid = c.dataareaid;
