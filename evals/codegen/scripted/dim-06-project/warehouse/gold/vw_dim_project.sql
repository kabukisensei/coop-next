CREATE OR ALTER VIEW gold.vw_dim_project
AS
SELECT
    p.msdyn_projectid AS project_key,
    p.msdyn_subject AS project_name,
    a.accountid AS customer_key,
    a.name AS customer_name,
    CAST(p.msdyn_scheduledstart AS date) AS start_date,
    CAST(p.msdyn_finish AS date) AS finish_date,
    st.LocalizedLabel AS status
FROM silver.msdyn_project AS p
LEFT JOIN silver.account AS a
    ON a.accountid = p.msdyn_customer
    AND ISNULL(a.isdelete, 0) = 0
LEFT JOIN silver.OptionsetMetadata AS st
    ON st.EntityName = 'msdyn_project'
    AND st.OptionSetName = 'statecode'
    AND st.[Option] = p.statecode
    AND st.LocalizedLabelLanguageCode = 1033
WHERE ISNULL(p.isdelete, 0) = 0;
