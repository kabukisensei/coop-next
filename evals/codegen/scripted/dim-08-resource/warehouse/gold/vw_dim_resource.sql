CREATE OR ALTER VIEW gold.vw_dim_resource
AS
SELECT
    r.bookableresourceid AS resource_key,
    r.name AS resource_name,
    r.resourcetype AS resource_type
FROM silver.bookableresource AS r
WHERE ISNULL(r.isdelete, 0) = 0;
