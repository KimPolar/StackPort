WITH available AS (
    SELECT t.object_id, s.name AS schema_name, t.name AS table_name,
           CAST(COALESCE(HAS_PERMS_BY_NAME(QUOTENAME(s.name) + N'.' + QUOTENAME(t.name), 'OBJECT', 'VIEW DEFINITION'), 0) AS bit) AS definition_visible,
           CAST(CASE WHEN t.temporal_type = 0 AND t.is_memory_optimized = 0 AND t.is_filetable = 0
                     AND NOT EXISTS (SELECT 1 FROM sys.columns AS c WHERE c.object_id = t.object_id AND c.is_hidden = 1)
                THEN 1 ELSE 0 END AS bit) AS ordinary_table,
           CONVERT(nvarchar(30), t.modify_date, 126) AS modified
    FROM sys.tables AS t JOIN sys.schemas AS s ON s.schema_id = t.schema_id
    WHERE t.is_ms_shipped = 0
      AND HAS_PERMS_BY_NAME(QUOTENAME(s.name) + N'.' + QUOTENAME(t.name), 'OBJECT', 'SELECT') = 1
), roots AS (
    SELECT TOP (@P2) object_id FROM available
    WHERE @P1 IS NULL OR schema_name = @P1 ORDER BY schema_name, table_name, object_id
), adjacent_keys AS (
    SELECT f.object_id, f.name, f.parent_object_id, f.referenced_object_id,
           f.delete_referential_action_desc, f.update_referential_action_desc,
           f.is_disabled, f.is_not_trusted
    FROM sys.foreign_keys AS f
    JOIN available AS owner ON owner.object_id = f.parent_object_id
    WHERE f.parent_object_id IN (SELECT object_id FROM roots)
       OR f.referenced_object_id IN (SELECT object_id FROM roots)
), selected AS (
    SELECT TOP (@P2) a.*
    FROM available AS a
    WHERE a.object_id IN (
        SELECT object_id FROM roots
        UNION SELECT parent_object_id FROM adjacent_keys
        UNION SELECT referenced_object_id FROM adjacent_keys
    )
    ORDER BY a.schema_name, a.table_name, a.object_id
), fields AS (
    SELECT TOP (@P3) c.object_id, c.column_id, c.name, ty.name AS type_name,
           CASE WHEN ty.is_user_defined = 1 THEN type_schema.name END AS type_schema,
           c.max_length, c.precision, c.scale, c.is_nullable, c.is_identity,
           CAST(CASE WHEN TRY_CONVERT(decimal(38,0), seed.seed_value) = 1
                      AND TRY_CONVERT(decimal(38,0), seed.increment_value) = 1
                      AND seed.is_not_for_replication = 0 THEN 1 ELSE 0 END AS bit) AS default_identity,
           pk.name AS primary_name, CONVERT(int, COALESCE(part.key_ordinal, 0)) AS primary_position,
           SUBSTRING(COALESCE(df.definition, OBJECT_DEFINITION(c.default_object_id)), 1, 4097) AS default_sql,
           df.name AS default_constraint,
           SUBSTRING(TRY_CONVERT(nvarchar(4097), description.value), 1, 4097) AS comment,
           CAST(CASE WHEN c.is_computed = 1 OR c.generated_always_type <> 0
                      OR c.is_sparse = 1 OR c.is_column_set = 1 OR c.is_rowguidcol = 1
                      OR c.is_masked = 1 OR c.encryption_type IS NOT NULL OR c.xml_collection_id <> 0
                      OR c.collation_name <> CONVERT(sysname, DATABASEPROPERTYEX(DB_NAME(), 'Collation'))
                      OR (c.default_object_id <> 0 AND df.definition IS NULL)
                     THEN 1 ELSE 0 END AS bit) AS unmodeled
    FROM selected AS t
    JOIN sys.columns AS c ON c.object_id = t.object_id AND c.is_hidden = 0
    JOIN sys.types AS ty ON ty.user_type_id = c.user_type_id
    JOIN sys.schemas AS type_schema ON type_schema.schema_id = ty.schema_id
    LEFT JOIN sys.identity_columns AS seed ON seed.object_id = c.object_id AND seed.column_id = c.column_id
    LEFT JOIN sys.default_constraints AS df ON df.object_id = c.default_object_id
    LEFT JOIN sys.indexes AS pk ON pk.object_id = t.object_id AND pk.is_primary_key = 1 AND pk.is_disabled = 0
    LEFT JOIN sys.index_columns AS part ON part.object_id = c.object_id AND part.index_id = pk.index_id
         AND part.column_id = c.column_id AND part.key_ordinal > 0
    LEFT JOIN sys.extended_properties AS description ON description.class = 1 AND description.major_id = c.object_id
         AND description.minor_id = c.column_id AND description.name = N'MS_Description'
    ORDER BY c.object_id, c.column_id
), links AS (
    SELECT TOP (@P4) f.object_id AS id, f.name, f.parent_object_id AS source_id,
           dst.object_id AS target_id, p.constraint_column_id AS ordinal,
           src_col.name AS source_column, dst_col.name AS target_column,
           f.delete_referential_action_desc AS on_delete, f.update_referential_action_desc AS on_update,
           f.is_disabled AS disabled, f.is_not_trusted AS untrusted
    FROM adjacent_keys AS f
    JOIN selected AS src ON src.object_id = f.parent_object_id
    JOIN sys.foreign_key_columns AS p ON p.constraint_object_id = f.object_id
    JOIN sys.columns AS src_col ON src_col.object_id = src.object_id AND src_col.column_id = p.parent_column_id
    LEFT JOIN selected AS dst ON dst.object_id = f.referenced_object_id
    LEFT JOIN sys.columns AS dst_col ON dst_col.object_id = dst.object_id AND dst_col.column_id = p.referenced_column_id
    ORDER BY f.object_id, p.constraint_column_id
), indexes AS (
    SELECT TOP (@P5) i.object_id, i.index_id, i.name, i.is_unique, i.is_unique_constraint, i.is_primary_key,
           CAST(CASE WHEN i.type NOT IN (1, 2) OR i.is_disabled = 1 OR i.is_hypothetical = 1
                      OR i.has_filter = 1 AND i.filter_definition IS NULL
                      OR EXISTS (SELECT 1 FROM sys.index_columns AS k WHERE k.object_id = i.object_id AND k.index_id = i.index_id
                             AND (k.is_included_column = 1 OR k.partition_ordinal > 0))
                     THEN 1 ELSE 0 END AS bit) AS unmodeled,
           CAST(CASE WHEN i.fill_factor <> 0 OR i.is_padded = 1 OR i.ignore_dup_key = 1
                       OR i.allow_row_locks = 0 OR i.allow_page_locks = 0 THEN 1 ELSE 0 END AS bit) AS specialized,
           CAST(CASE WHEN i.type <> 2 OR i.is_primary_key = 1 OR i.is_unique_constraint = 1
                       OR EXISTS (SELECT 1 FROM sys.foreign_keys AS f WHERE f.referenced_object_id = i.object_id
                                  AND f.key_index_id = i.index_id)
                     THEN 1 ELSE 0 END AS bit) AS protected_change,
           SUBSTRING(i.filter_definition, 1, 4097) AS filter_sql
    FROM selected AS t JOIN sys.indexes AS i ON i.object_id = t.object_id
    WHERE i.index_id > 0 AND i.name IS NOT NULL
    ORDER BY i.object_id, i.index_id
), checks AS (
    SELECT TOP (@P5) c.parent_object_id AS object_id, c.name,
           SUBSTRING(c.definition, 1, 4097) AS expression,
           CAST(CASE WHEN c.is_disabled = 1 OR c.is_not_trusted = 1 OR c.is_not_for_replication = 1 THEN 1 ELSE 0 END AS bit) AS unmodeled
    FROM selected AS t JOIN sys.check_constraints AS c ON c.parent_object_id = t.object_id
    ORDER BY c.parent_object_id, c.object_id
)
SELECT t.object_id, t.schema_name, t.table_name,
       (SELECT f.* FROM fields AS f WHERE f.object_id = t.object_id ORDER BY f.column_id FOR JSON PATH),
       (SELECT l.* FROM links AS l WHERE l.source_id = t.object_id ORDER BY l.id, l.ordinal FOR JSON PATH),
       (SELECT i.*, JSON_QUERY((SELECT c.name AS [column], k.is_descending_key AS descending
            FROM sys.index_columns AS k JOIN sys.columns AS c ON c.object_id = k.object_id AND c.column_id = k.column_id
            WHERE i.object_id = k.object_id AND i.index_id = k.index_id AND k.key_ordinal > 0
            ORDER BY k.key_ordinal FOR JSON PATH)) AS parts
        FROM indexes AS i WHERE i.object_id = t.object_id ORDER BY i.index_id FOR JSON PATH),
       (SELECT c.* FROM checks AS c WHERE c.object_id = t.object_id ORDER BY c.name FOR JSON PATH),
       t.definition_visible, t.ordinary_table, t.modified
FROM selected AS t ORDER BY t.schema_name, t.table_name, t.object_id;
