CREATE OR ALTER VIEW silver.vw_dim_site
AS
SELECT
    CONCAT(s.dataareaid, '|', s.siteid) AS site_key,
    s.dataareaid AS company,
    s.siteid AS site_id,
    s.name AS site_name
FROM dbo.inventsite AS s;
