CREATE OR ALTER VIEW gold.vw_dim_vendor
AS
SELECT
    CONCAT(v.dataareaid, '|', v.accountnum) AS vendor_key,
    v.dataareaid AS company,
    v.accountnum AS vendor_account,
    p.name AS vendor_name,
    v.vendgroup AS vendor_group,
    g.name AS vendor_group_name,
    v.blocked AS blocked
FROM silver.vendtable AS v
JOIN silver.dirpartytable AS p
    ON p.recid = v.party
LEFT JOIN silver.vendgroup AS g
    ON g.vendgroup = v.vendgroup
    AND g.dataareaid = v.dataareaid;
