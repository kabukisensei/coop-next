CREATE OR ALTER VIEW gold.vw_fact_project_actual
AS
SELECT
    a.msdyn_actualid AS actual_key,
    a.msdyn_project AS project_key,
    a.msdyn_task AS project_task_key,
    a.msdyn_bookableresource AS resource_key,
    CAST(a.msdyn_documentdate AS date) AS document_date,
    tt.LocalizedLabel AS transaction_type,
    tc.LocalizedLabel AS transaction_classification,
    a.msdyn_quantity AS quantity,
    a.msdyn_amount AS amount
FROM silver.msdyn_actual AS a
LEFT JOIN silver.OptionsetMetadata AS tt
    ON tt.EntityName = 'msdyn_actual'
    AND tt.OptionSetName = 'msdyn_transactiontype'
    AND tt.[Option] = a.msdyn_transactiontype
    AND tt.LocalizedLabelLanguageCode = 1033
LEFT JOIN silver.OptionsetMetadata AS tc
    ON tc.EntityName = 'msdyn_actual'
    AND tc.OptionSetName = 'msdyn_transactionclassification'
    AND tc.[Option] = a.msdyn_transactionclassification
    AND tc.LocalizedLabelLanguageCode = 1033
WHERE ISNULL(a.isdelete, 0) = 0;
