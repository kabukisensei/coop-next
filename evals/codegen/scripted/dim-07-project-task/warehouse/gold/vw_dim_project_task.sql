CREATE OR ALTER VIEW gold.vw_dim_project_task
AS
SELECT
    t.msdyn_projecttaskid AS project_task_key,
    t.msdyn_project AS project_key,
    p.msdyn_subject AS project_name,
    t.msdyn_subject AS task_name,
    CAST(t.msdyn_scheduledstart AS date) AS start_date,
    CAST(t.msdyn_scheduledend AS date) AS end_date,
    t.msdyn_effort AS effort_hours
FROM silver.msdyn_projecttask AS t
JOIN silver.msdyn_project AS p
    ON p.msdyn_projectid = t.msdyn_project
    AND ISNULL(p.isdelete, 0) = 0
WHERE ISNULL(t.isdelete, 0) = 0;
