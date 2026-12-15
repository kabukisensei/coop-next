---
id: acme_d365_fo_joins
title: D365 F&O joins (eval fixture)
domain: source
layer: agnostic
artifact: join_map
technology: d365_fo
status: active
---

How the F&O tables in the eval fixture join. Company-specific tables also join on `dataareaid`
(see acme_sql_conventions); the map lists only the keys.

| From | To |
|---|---|
| `custtable.party` | `dirpartytable.recid` |
| `vendtable.party` | `dirpartytable.recid` |
| `custtable.custgroup` | `custgroup.custgroup` |
| `vendtable.vendgroup` | `vendgroup.vendgroup` |
| `salestable.custaccount` | `custtable.accountnum` |
| `salesline.salesid` | `salestable.salesid` |
| `salesline.itemid` | `inventtable.itemid` |
| `salesline.inventdimid` | `inventdim.inventdimid` |
| `inventtable.product` | `ecoresproduct.recid` |
| `ecoresproducttranslation.product` | `ecoresproduct.recid` |
| `inventdim.inventsiteid` | `inventsite.siteid` |
| `custinvoicetrans` (`salesid`, `invoiceid`, `invoicedate`, `numbersequencegroup`) | `custinvoicejour`, same four columns |
| `custinvoicejour.invoiceaccount` | `custtable.accountnum` |
| `custinvoicetrans.itemid` | `inventtable.itemid` |
| `custinvoicetrans.inventdimid` | `inventdim.inventdimid` |
| `custtrans.accountnum` | `custtable.accountnum` |
| `purchtable.orderaccount` | `vendtable.accountnum` |
| `purchline.purchid` | `purchtable.purchid` |
| `purchline.itemid` | `inventtable.itemid` |
| `purchline.inventdimid` | `inventdim.inventdimid` |
| `generaljournalaccountentry.generaljournalentry` | `generaljournalentry.recid` |
| `generaljournalaccountentry.mainaccount` | `mainaccount.recid` |
| `generaljournalentry.ledger` | `ledger.recid` |
