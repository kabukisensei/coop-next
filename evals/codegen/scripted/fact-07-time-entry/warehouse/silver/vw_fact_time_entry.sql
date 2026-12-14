CREATE OR ALTER VIEW silver.vw_fact_time_entry
AS
SELECT
    te.msdyn_timeentryid AS time_entry_key,
    te.msdyn_project AS project_key,
    te.msdyn_projecttask AS project_task_key,
    te.msdyn_bookableresource AS resource_key,
    CAST(te.msdyn_date AS date) AS entry_date,
    te.msdyn_duration / 60.0 AS hours,
    es.LocalizedLabel AS entry_status
FROM dbo.msdyn_timeentry AS te
LEFT JOIN dbo.OptionsetMetadata AS es
    ON es.EntityName = 'msdyn_timeentry'
    AND es.OptionSetName = 'msdyn_entrystatus'
    AND es.[Option] = te.msdyn_entrystatus
    AND es.LocalizedLabelLanguageCode = 1033
WHERE ISNULL(te.isdelete, 0) = 0;
