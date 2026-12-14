CREATE OR ALTER VIEW silver.vw_dim_main_account
AS
SELECT
    m.recid AS main_account_key,
    m.mainaccountid AS main_account_id,
    m.name AS main_account_name,
    m.type AS account_type
FROM dbo.mainaccount AS m;
