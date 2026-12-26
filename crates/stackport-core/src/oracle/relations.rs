//! Follow enabled Oracle foreign keys across readable local tables.
use super::{
    catalog::{
        decode_column, filter_binding, ident, related_cell, rows, value_expression, Column,
        Parameter,
    },
    query::value_search::{local_tables, ReadOnly},
    query_error, Manager,
};
use crate::{
    column_mask::ColumnMask,
    foreign_key_picker::MAX_PARTS,
    relations::{preview_column, RelatedPage, Relation, RelationInput, MAX_COLUMNS, PAGE_SIZE},
    table_query::{FilterOperand, FilterValue},
    Result,
};
use oracledb::Row;

const STALE: &str = "Oracle 외래 키 또는 조회 권한이 바뀌었습니다. 관계 목록을 다시 불러오세요.";
const TOO_WIDE: &str = "Oracle 참조 정보가 조회 한도를 초과했습니다.";
const META_LIMIT: usize = 4096;

impl Manager {
    pub async fn relations(&self, id: &str, object: i64) -> Result<Vec<Relation>> {
        self.read(id, move |connection| {
            let sql = links_sql(connection.version().map_err(query_error)?.0);
            links(object, &rows(connection, &sql, &[&object])?)
        })
        .await
    }

    pub async fn related_page(
        &self,
        id: &str,
        object: i64,
        request: &str,
        input: RelationInput,
    ) -> Result<RelatedPage> {
        input.validate()?;
        if input.values.iter().any(|v| v.kind != "text") {
            return Err("Oracle 참조 키의 원본 값을 확인하세요.".into());
        }
        self.read_only(id, request, move |reader| page(reader, object, &input))
            .await
    }
}

// ALL_TABLES also lists tables with a REFERENCES grant alone. Require read
// access on both ends. Keep hidden key parts in the grouping as NULL types
// so that an invisible last column never turns into a shorter valid key.
fn links_sql(major: usize) -> String {
    let tables = local_tables(major);
    format!(
        "WITH readable AS (
            {tables}
            AND (t.owner = SYS_CONTEXT('USERENV','SESSION_USER')
                OR EXISTS (SELECT 1 FROM sys.session_privs WHERE privilege IN ('SELECT ANY TABLE','READ ANY TABLE'))
                OR EXISTS (SELECT 1 FROM sys.all_tab_privs a
                    WHERE a.table_schema = t.owner AND a.table_name = t.table_name
                      AND a.privilege IN ('SELECT','READ')
                      AND (a.grantee IN ('PUBLIC', SYS_CONTEXT('USERENV','SESSION_USER'))
                           OR a.grantee IN (SELECT role FROM sys.session_roles))))
        )
        SELECT f.constraint_name, k.position,
               c.object_id AS child_id, c.owner AS child_owner, c.table_name AS child_name,
               p.object_id AS parent_id, p.owner AS parent_owner, p.table_name AS parent_name,
               k.column_name AS child_col, r.column_name AS parent_col,
               ct.data_type AS child_type, pt.data_type AS parent_type
        FROM sys.all_constraints f
        JOIN sys.all_constraints u ON u.owner = f.r_owner AND u.constraint_name = f.r_constraint_name
             AND u.constraint_type IN ('P','U') AND u.status = 'ENABLED' AND u.validated = 'VALIDATED'
        JOIN readable c ON c.owner = f.owner AND c.table_name = f.table_name
        JOIN readable p ON p.owner = u.owner AND p.table_name = u.table_name
        JOIN sys.all_cons_columns k ON k.owner = f.owner AND k.constraint_name = f.constraint_name
        LEFT JOIN sys.all_cons_columns r ON r.owner = u.owner AND r.constraint_name = u.constraint_name
             AND r.position = k.position
        LEFT JOIN sys.all_tab_cols ct ON ct.owner = c.owner AND ct.table_name = c.table_name
             AND ct.column_name = k.column_name AND ct.hidden_column = 'NO' AND ct.column_id IS NOT NULL
             AND ct.virtual_column = 'NO' AND ct.data_type_owner IS NULL
        LEFT JOIN sys.all_tab_cols pt ON pt.owner = p.owner AND pt.table_name = p.table_name
             AND pt.column_name = r.column_name AND pt.hidden_column = 'NO' AND pt.column_id IS NOT NULL
             AND pt.virtual_column = 'NO' AND pt.data_type_owner IS NULL
        WHERE f.constraint_type = 'R' AND f.status = 'ENABLED'
          AND :sp_id IN (c.object_id, p.object_id)
        ORDER BY c.object_id, f.constraint_name, k.position FETCH FIRST 4097 ROWS ONLY"
    )
}

const COLUMNS: &str = "
    SELECT c.column_name, c.data_type, c.nullable, c.identity_column, c.data_precision,
           c.data_scale, c.char_length, c.char_used, c.data_length
    FROM sys.all_tab_cols c
    JOIN sys.all_objects o ON o.owner = c.owner AND o.object_name = c.table_name
    WHERE o.object_id = :sp_id AND o.owner = :sp_owner AND o.object_name = :sp_table
      AND o.object_type = 'TABLE' AND o.subobject_name IS NULL
      AND c.hidden_column = 'NO' AND c.column_id IS NOT NULL
      AND c.virtual_column = 'NO' AND c.data_type_owner IS NULL
    ORDER BY c.column_id FETCH FIRST 4097 ROWS ONLY";

#[derive(Clone, PartialEq, Eq)]
struct Table {
    id: i64,
    schema: String,
    name: String,
}

#[derive(Clone)]
struct Part {
    constraint: String,
    position: i64,
    child: Table,
    parent: Table,
    from: String,
    to: String,
    supported: bool,
}

fn key_type(ty: &str) -> bool {
    matches!(
        ty,
        "NUMBER" | "FLOAT" | "CHAR" | "NCHAR" | "VARCHAR2" | "NVARCHAR2" | "DATE"
    ) || ty.starts_with("TIMESTAMP")
}

fn decode(row: &Row) -> Result<Part> {
    let table = |i: usize| -> Result<Table> {
        Ok(Table {
            id: row.get(i).map_err(query_error)?,
            schema: row.get(i + 1).map_err(query_error)?,
            name: row.get(i + 2).map_err(query_error)?,
        })
    };
    let optional = |i: usize| {
        row.get::<Option<&str>>(i)
            .map(|v| v.unwrap_or_default())
            .map_err(query_error)
    };
    Ok(Part {
        constraint: row.get(0).map_err(query_error)?,
        position: row.get(1).map_err(query_error)?,
        child: table(2)?,
        parent: table(5)?,
        from: row.get(8).map_err(query_error)?,
        to: optional(9)?.into(),
        supported: key_type(optional(10)?) && key_type(optional(11)?),
    })
}

fn collect(object: i64, parts: &[Part]) -> Vec<Relation> {
    let mut result = Vec::new();
    for group in parts.chunk_by(|a, b| a.child.id == b.child.id && a.constraint == b.constraint) {
        let first = &group[0];
        if group.len() > MAX_PARTS
            || group.iter().enumerate().any(|(i, part)| {
                !part.supported
                    || ColumnMask::current().any([part.from.as_str(), part.to.as_str()])
                    || part.position != i as i64 + 1
                    || part.child != first.child
                    || part.parent != first.parent
                    || part.from.is_empty()
                    || part.to.is_empty()
                    || group[..i]
                        .iter()
                        .any(|p| p.from == part.from || p.to == part.to)
            })
        {
            continue;
        }
        for (direction, source, target) in [
            ("parent", &first.child, &first.parent),
            ("child", &first.parent, &first.child),
        ] {
            if source.id != object {
                continue;
            }
            let (columns, target_columns) = group
                .iter()
                .map(|part| {
                    if direction == "parent" {
                        (part.from.clone(), part.to.clone())
                    } else {
                        (part.to.clone(), part.from.clone())
                    }
                })
                .unzip();
            result.push(Relation {
                id: format!("{}:{}", first.child.id, first.constraint),
                direction: direction.into(),
                object: Some(target.id),
                schema: target.schema.clone(),
                table: target.name.clone(),
                columns,
                target_columns,
            });
        }
    }
    result
}

fn links(object: i64, rows: &[Row]) -> Result<Vec<Relation>> {
    if rows.len() > META_LIMIT {
        return Err(TOO_WIDE.into());
    }
    let parts = rows.iter().map(decode).collect::<Result<Vec<_>>>()?;
    Ok(collect(object, &parts))
}

fn projection(mut columns: Vec<Column>, keys: &[String]) -> (Vec<Column>, bool) {
    let total = columns.len();
    columns.retain(|c| {
        let ty = c.native_type.as_str();
        preview_column(&c.name, keys)
            && (key_type(ty)
                || matches!(
                    ty,
                    "RAW" | "BLOB" | "CLOB" | "NCLOB" | "BINARY_FLOAT" | "BINARY_DOUBLE" | "ROWID"
                )
                || ty.starts_with("INTERVAL"))
    });
    if columns.len() > MAX_COLUMNS {
        columns.sort_by_key(|c| !keys.contains(&c.name));
        columns.truncate(MAX_COLUMNS);
    }
    let more = columns.len() < total;
    (columns, more)
}

fn query(input: &RelationInput, columns: &[Column]) -> Result<(String, Vec<Parameter>)> {
    let target = &input.relation;
    let mut params = Vec::new();
    let mut conditions = Vec::new();
    for (name, value) in target.target_columns.iter().zip(&input.values) {
        let column = columns
            .iter()
            .find(|c| &c.name == name && key_type(&c.native_type))
            .ok_or(STALE)?;
        let bind = filter_binding(
            &column.native_type,
            &FilterValue::Text(value.value.clone()),
            FilterOperand::Comparison,
            &mut params,
        )?;
        let field = format!("sp_source.{}", ident(name));
        // A VARCHAR bind does not inherit CHAR blank padding. Keep all-space
        // keys distinct from NULL even when parent and child widths differ.
        conditions.push(match column.native_type.as_str() {
            "CHAR" | "NCHAR" => {
                format!("({field} IS NOT NULL AND RTRIM({field}) || '.' = RTRIM({bind}) || '.')")
            }
            _ => format!("{field} = {bind}"),
        });
    }
    let select = columns
        .iter()
        .enumerate()
        .map(|(i, c)| value_expression(c, i))
        .collect::<Vec<_>>()
        .join(", ");
    let table = format!("{}.{}", ident(&target.schema), ident(&target.table));
    let predicate = conditions.join(" AND ");
    Ok((
        format!(
            "SELECT {select} FROM {table} sp_source WHERE {predicate}
        ORDER BY sp_source.ROWID OFFSET :sp_skip ROWS FETCH NEXT :sp_limit ROWS ONLY"
        ),
        params,
    ))
}

fn page(reader: &ReadOnly<'_>, object: i64, input: &RelationInput) -> Result<RelatedPage> {
    let sql = links_sql(reader.major()?);
    let target = &input.relation;
    if !links(object, &reader.rows(&sql, &[&object])?)?.contains(target) {
        return Err(STALE.into());
    }
    let id = target.object.ok_or(STALE)?;
    let metadata = reader.rows(COLUMNS, &[&id, &target.schema, &target.table])?;
    if metadata.len() > META_LIMIT {
        return Err(TOO_WIDE.into());
    }
    let columns = metadata
        .iter()
        .map(decode_column)
        .collect::<Result<Vec<_>>>()?;
    let (columns, more_columns) = projection(columns, &target.target_columns);
    let (sql, params) = query(input, &columns)?;
    let skip = i64::from(input.page) * PAGE_SIZE as i64;
    let limit = PAGE_SIZE as i64 + 1;
    let mut bindings: Vec<_> = params.iter().map(Parameter::bound).collect();
    bindings.push(&skip);
    bindings.push(&limit);
    let result = reader.rows(&sql, &bindings)?;
    let rows = result
        .iter()
        .take(PAGE_SIZE)
        .map(|row| {
            columns
                .iter()
                .enumerate()
                .map(|(i, c)| related_cell(row, i, c))
                .collect::<Result<Vec<_>>>()
        })
        .collect::<Result<Vec<_>>>()?;
    Ok(RelatedPage {
        columns: columns.into_iter().map(|c| c.name).collect(),
        rows,
        has_next: result.len() > PAGE_SIZE,
        more_columns,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ForeignKeyValue;

    fn parts() -> [Part; 2] {
        let first = Part {
            constraint: "FK parent".into(),
            position: 1,
            child: Table {
                id: 10,
                schema: "OPS".into(),
                name: "Line".into(),
            },
            parent: Table {
                id: 11,
                schema: "A.B".into(),
                name: "Order\"#".into(),
            },
            from: "tenant_ref".into(),
            to: "Z tenant".into(),
            supported: true,
        };
        let last = Part {
            position: 2,
            from: "order_ref".into(),
            to: "A\"key".into(),
            ..first.clone()
        };
        [first, last]
    }

    fn column(name: &str, ty: &str) -> Column {
        Column {
            name: name.into(),
            native_type: ty.into(),
            data_type: ty.into(),
            nullable: true,
            identity: false,
            byte_length: 32,
        }
    }

    fn input() -> RelationInput {
        RelationInput {
            relation: collect(10, &parts()).remove(0),
            values: ["12345678901234567890123456789012345678", " O'Brien%_ 🦀 "]
                .into_iter()
                .map(|s| ForeignKeyValue {
                    kind: "text".into(),
                    value: s.into(),
                })
                .collect(),
            page: 4,
        }
    }

    #[test]
    fn resolves_both_directions_in_key_order_including_self_references() {
        let mut parts = parts();
        let forward = collect(10, &parts).remove(0);
        let reverse = collect(11, &parts).remove(0);
        assert_eq!(forward.id, reverse.id);
        assert_eq!(forward.direction, "parent");
        assert_eq!(forward.object, Some(11));
        assert_eq!(forward.columns, ["tenant_ref", "order_ref"]);
        assert_eq!(forward.target_columns, ["Z tenant", "A\"key"]);
        assert_eq!(reverse.direction, "child");
        assert_eq!(reverse.object, Some(10));
        assert_eq!(reverse.columns, forward.target_columns);
        assert_eq!(reverse.target_columns, forward.columns);
        assert!(collect(12, &parts).is_empty());
        for part in &mut parts {
            part.parent = part.child.clone();
        }
        let links = collect(10, &parts);
        assert_eq!(links.len(), 2);
        assert_ne!(links[0].direction, links[1].direction);
    }

    #[test]
    fn owner_scoped_names_do_not_merge_or_reveal_incomplete_keys() {
        let (mut a, mut b) = (parts(), parts());
        for part in &mut b {
            part.child.id = 13;
            part.child.schema = "SECOND".into();
        }
        let links = collect(11, &[a.clone(), b].concat());
        assert_eq!(links.len(), 2);
        assert_ne!(links[0].id, links[1].id);
        a[1].supported = false;
        assert!(collect(10, &a).is_empty());
        a[1].supported = true;
        a[1].position = 3;
        assert!(collect(10, &a).is_empty());
        a[1].position = 2;
        a[1].to = a[0].to.clone();
        assert!(collect(10, &a).is_empty());
        for ty in [
            "",
            "BINARY_FLOAT",
            "BINARY_DOUBLE",
            "RAW",
            "CLOB",
            "XMLTYPE",
        ] {
            assert!(!key_type(ty));
        }
    }

    #[test]
    fn page_quotes_names_binds_exact_numbers_and_preserves_text() {
        let mut input = input();
        let columns = [column("A\"key", "NVARCHAR2"), column("Z tenant", "NUMBER")];
        let (sql, params) = query(&input, &columns).unwrap();
        assert!(sql.contains(r##"FROM "A.B"."Order""#" sp_source"##));
        assert!(sql.contains(
            r#"sp_source."Z tenant" = :sp_filter_1 AND sp_source."A""key" = TO_NCHAR(:sp_filter_2)"#
        ));
        assert!(sql.ends_with(
            "ORDER BY sp_source.ROWID OFFSET :sp_skip ROWS FETCH NEXT :sp_limit ROWS ONLY"
        ));
        assert!(input.values.iter().all(|v| !sql.contains(&v.value)));
        assert!(matches!(&params[0], Parameter::Number(_)));
        assert!(matches!(&params[1], Parameter::Text(s) if s == &input.values[1].value));
        assert!(query(&input, &columns[..1]).is_err());
        input.values[0].value = "1 OR 1 = 1".into();
        assert!(query(&input, &columns).is_err());
    }

    #[test]
    fn temporal_keys_distinguish_eras_and_char_padding_never_matches_null() {
        let columns = [
            column("Z tenant", "TIMESTAMP(9) WITH TIME ZONE"),
            column("A\"key", "CHAR"),
        ];
        let mut input = input();
        input.values[0].value = "2026-01-02T03:04:05.123456789+09:00".into();
        input.values[1].value = "   ".into();
        let (sql, _) = query(&input, &columns).unwrap();
        assert!(sql.contains("SYYYY-MM-DD"));
        assert!(sql.contains("TO_TIMESTAMP_TZ(:sp_filter_1"));
        assert!(sql.contains("IS NOT NULL AND RTRIM("));
        input.values[0].value.insert(0, '-');
        assert!(query(&input, &columns).is_err());
    }

    #[test]
    fn projection_keeps_late_keys_and_skips_private_or_unsupported_values() {
        let mut columns = vec![
            column("SECRET_REF", "VARCHAR2"),
            column("CUSTOM", "XMLTYPE"),
            column("MEMO", "CLOB"),
        ];
        let (small, more) = projection(columns, &[]);
        assert!(more);
        assert_eq!(small.len(), 1);
        assert_eq!(small[0].name, "MEMO");
        columns = (0..MAX_COLUMNS)
            .map(|i| column(&i.to_string(), "NUMBER"))
            .collect();
        columns.push(column("TOKEN_ID", "NUMBER"));
        let (wide, more) = projection(columns, &["TOKEN_ID".into()]);
        assert!(more);
        assert_eq!(wide.len(), MAX_COLUMNS);
        assert_eq!(wide[0].name, "TOKEN_ID");
    }

    #[test]
    fn metadata_requires_readable_local_tables_and_complete_ordinals() {
        let sql = links_sql(19);
        assert_eq!(sql.matches(":sp_id").count(), 1);
        assert!(sql.contains("sys.session_roles"));
        assert!(sql.contains("a.privilege IN ('SELECT','READ')"));
        assert!(sql.contains("t.hybrid = 'NO'"));
        assert!(!links_sql(12).contains("t.hybrid"));
        assert!(sql.contains("r.position = k.position"));
        assert!(sql.contains("f.status = 'ENABLED'"));
        for sql in [&sql[..], COLUMNS] {
            assert!(sql.contains(&format!("FETCH FIRST {} ROWS ONLY", META_LIMIT + 1)));
            assert!(sql.contains("hidden_column = 'NO'"));
            assert!(sql.contains("virtual_column = 'NO'"));
        }
    }
}
