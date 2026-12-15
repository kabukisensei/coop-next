CREATE OR ALTER VIEW gold.vw_dim_site
AS
SELECT
    CONCAT(s.dataareaid, '|', s.siteid) AS site_key,
    s.dataareaid AS company,
    s.siteid AS site_id,
    s.name AS site_name
FROM silver.inventsite AS s;
