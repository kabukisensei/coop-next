CREATE OR ALTER VIEW silver.vw_fact_general_ledger
AS
SELECT
    gje.recid AS journal_entry_key,
    CAST(gje.accountingdate AS date) AS accounting_date,
    gje.subledgervoucher AS voucher,
    l.name AS ledger_name,
    gjae.mainaccount AS main_account_key,
    gjae.accountingcurrencyamount AS amount_accounting_currency,
    l.accountingcurrency AS accounting_currency_code
FROM dbo.generaljournalaccountentry AS gjae
JOIN dbo.generaljournalentry AS gje
    ON gje.recid = gjae.generaljournalentry
JOIN dbo.ledger AS l
    ON l.recid = gje.ledger;
