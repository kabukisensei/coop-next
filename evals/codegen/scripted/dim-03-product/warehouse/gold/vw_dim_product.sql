CREATE OR ALTER VIEW gold.vw_dim_product
AS
SELECT
    CONCAT(i.dataareaid, '|', i.itemid) AS product_key,
    i.dataareaid AS company,
    i.itemid AS item_number,
    pr.displayproductnumber AS product_number,
    t.name AS product_name,
    i.itemtype AS item_type
FROM silver.inventtable AS i
JOIN silver.ecoresproduct AS pr
    ON pr.recid = i.product
LEFT JOIN silver.ecoresproducttranslation AS t
    ON t.product = pr.recid
    AND t.languageid = 'en-us';
