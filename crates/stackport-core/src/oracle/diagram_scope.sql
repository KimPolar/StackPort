WITH requested AS (
    SELECT CAST(:schema_name AS VARCHAR2(128)) AS schema_name, CAST(:object_id AS NUMBER) AS object_id
    FROM dual
), tables_visible AS (
    SELECT o.object_id, t.owner, t.table_name,
        CASE WHEN t.temporary = 'Y' OR t.partitioned = 'YES' OR t.iot_type IS NOT NULL
            OR EXISTS (SELECT 1 FROM all_external_tables e WHERE e.owner = t.owner AND e.table_name = t.table_name)
            OR EXISTS (SELECT 1 FROM all_tab_cols c WHERE c.owner = t.owner AND c.table_name = t.table_name
                AND c.hidden_column = 'YES' AND c.user_generated = 'YES')
            THEN 1 ELSE 0 END AS unmodeled
    FROM all_tables t
    JOIN all_objects o ON o.owner = t.owner AND o.object_name = t.table_name
        AND o.object_type = 'TABLE' AND o.subobject_name IS NULL AND o.oracle_maintained = 'N'
    WHERE t.nested = 'NO' AND t.secondary = 'N' AND NVL(t.dropped, 'NO') = 'NO'
        AND (t.iot_type IS NULL OR t.iot_type = 'IOT')
        AND NOT EXISTS (
            SELECT 1 FROM all_mviews m WHERE m.owner = t.owner AND m.mview_name = t.table_name
        )
), roots AS (
    SELECT t.object_id, t.owner, t.table_name
    FROM tables_visible t CROSS JOIN requested r
    WHERE t.owner = r.schema_name AND (r.object_id IS NULL OR t.object_id = r.object_id)
), associated_keys AS (
    SELECT f.owner, f.constraint_name, f.table_name, f.r_owner, f.r_constraint_name,
        f.delete_rule, f.status, f.validated, f.deferrable, parent.table_name AS target_name,
        parent.status AS parent_status, parent.validated AS parent_validated, parent.deferrable AS parent_deferrable
    FROM all_constraints f
    LEFT JOIN all_constraints parent ON parent.owner = f.r_owner
        AND parent.constraint_name = f.r_constraint_name AND parent.constraint_type IN ('P', 'U')
    WHERE f.constraint_type = 'R' AND (
        EXISTS (SELECT 1 FROM roots t WHERE t.owner = f.owner AND t.table_name = f.table_name)
        OR EXISTS (SELECT 1 FROM roots t WHERE t.owner = parent.owner AND t.table_name = parent.table_name)
    )
), graph_names AS (
    SELECT owner, table_name FROM roots
    UNION
    SELECT owner, table_name FROM associated_keys
    UNION
    SELECT r_owner, target_name FROM associated_keys WHERE target_name IS NOT NULL
), graph_tables AS (
    SELECT t.object_id, t.owner, t.table_name, t.unmodeled
    FROM graph_names n
    JOIN tables_visible t ON t.owner = n.owner AND t.table_name = n.table_name
)
