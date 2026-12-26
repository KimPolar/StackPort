//! Read-only navigation through SQL Server foreign keys on the active database.
use super::{
    catalog::{filter_binding, get, ident, offset},
    query::value_search::{rows, Column, COLUMNS, META_LIMIT},
    query_error, required_text, valid_identifier, Manager, SqlClient,
};
use crate::{
    column_mask::ColumnMask,
    foreign_key_picker::MAX_PARTS,
    relations::{preview_column, RelatedPage, Relation, RelationInput, MAX_COLUMNS, PAGE_SIZE},
    table_query::{FilterOperand, FilterValue},
    Cell, Result,
};
use tiberius::{Row, ToSql};

const STALE: &str =
    "SQL Server 외래 키 또는 조회 권한이 바뀌었습니다. 관계 목록을 다시 불러오세요.";
const TOO_WIDE: &str = "SQL Server 참조 정보가 조회 한도를 초과했습니다.";
const PREVIEW: usize = 256;

// Keep the ordinals of disallowed columns. A denied component must never
// reduce a composite relationship to a valid-looking prefix.
const LINKS: &str = "
    SELECT TOP (@P2) f.object_id, k.constraint_column_id,
           (SELECT COUNT(*) FROM sys.foreign_key_columns AS pc WHERE pc.constraint_object_id = f.object_id),
           a.object_id, sa.name, a.name, ca.name, TYPE_NAME(ca.system_type_id),
           b.object_id, sb.name, b.name, cb.name, TYPE_NAME(cb.system_type_id),
           CONVERT(bit, CASE WHEN ca.is_hidden = 0 AND cb.is_hidden = 0
               AND ca.is_computed = 0 AND cb.is_computed = 0
               AND ca.is_masked = 0 AND cb.is_masked = 0
               AND ca.encryption_type IS NULL AND cb.encryption_type IS NULL
               AND ca.generated_always_type = 0 AND cb.generated_always_type = 0
               AND HAS_PERMS_BY_NAME(QUOTENAME(sa.name) + N'.' + QUOTENAME(a.name), 'OBJECT', 'SELECT', ca.name, 'COLUMN') = 1
               AND HAS_PERMS_BY_NAME(QUOTENAME(sb.name) + N'.' + QUOTENAME(b.name), 'OBJECT', 'SELECT', cb.name, 'COLUMN') = 1
               THEN 1 ELSE 0 END)
    FROM sys.foreign_keys AS f
    JOIN sys.foreign_key_columns AS k ON k.constraint_object_id = f.object_id
    JOIN sys.tables AS a ON a.object_id = f.parent_object_id
    JOIN sys.schemas AS sa ON sa.schema_id = a.schema_id
    JOIN sys.tables AS b ON b.object_id = f.referenced_object_id
    JOIN sys.schemas AS sb ON sb.schema_id = b.schema_id
    LEFT JOIN sys.columns AS ca ON ca.object_id = a.object_id AND ca.column_id = k.parent_column_id
    LEFT JOIN sys.columns AS cb ON cb.object_id = b.object_id AND cb.column_id = k.referenced_column_id
    WHERE (f.parent_object_id = @P1 OR f.referenced_object_id = @P1)
      AND f.is_disabled = 0 AND f.is_ms_shipped = 0
      AND a.is_ms_shipped = 0 AND a.is_filetable = 0 AND a.is_remote_data_archive_enabled = 0
      AND b.is_ms_shipped = 0 AND b.is_filetable = 0 AND b.is_remote_data_archive_enabled = 0
      AND NOT EXISTS (SELECT 1 FROM sys.external_tables AS x WHERE x.object_id IN (a.object_id, b.object_id))
      AND HAS_PERMS_BY_NAME(QUOTENAME(sa.name) + N'.' + QUOTENAME(a.name), 'OBJECT', 'SELECT') = 1
      AND HAS_PERMS_BY_NAME(QUOTENAME(sb.name) + N'.' + QUOTENAME(b.name), 'OBJECT', 'SELECT') = 1
    ORDER BY f.object_id, k.constraint_column_id";

#[derive(Clone, PartialEq, Eq)]
struct Side {
    object: i32,
    schema: String,
    table: String,
}
#[derive(Clone)]
struct Part {
    id: i32,
    ordinal: i32,
    count: i32,
    child: Side,
    parent: Side,
    from: String,
    to: String,
    allowed: bool,
}

fn supported(ty: &str) -> bool {
    matches!(
        ty,
        "char"
            | "varchar"
            | "nchar"
            | "nvarchar"
            | "tinyint"
            | "smallint"
            | "int"
            | "bigint"
            | "decimal"
            | "numeric"
            | "money"
            | "smallmoney"
            | "real"
            | "float"
            | "date"
            | "time"
            | "datetime"
            | "smalldatetime"
            | "datetime2"
            | "datetimeoffset"
            | "bit"
            | "uniqueidentifier"
    )
}

fn decode(row: &Row) -> Result<Part> {
    let side = |i: usize| -> Result<Side> {
        Ok(Side {
            object: get(row, i)?,
            schema: required_text(row, i + 1)?.to_owned(),
            table: required_text(row, i + 2)?.to_owned(),
        })
    };
    let optional = |i: usize| {
        row.try_get::<&str, _>(i)
            .map(|v| v.unwrap_or_default())
            .map_err(query_error)
    };
    Ok(Part {
        id: get(row, 0)?,
        ordinal: get(row, 1)?,
        count: get(row, 2)?,
        child: side(3)?,
        parent: side(8)?,
        from: optional(6)?.to_owned(),
        to: optional(11)?.to_owned(),
        allowed: get::<bool>(row, 13)? && supported(optional(7)?) && supported(optional(12)?),
    })
}

fn collect(object: i32, parts: &[Part]) -> Vec<Relation> {
    let mut result = Vec::new();
    for group in parts.chunk_by(|a, b| a.id == b.id) {
        let first = &group[0];
        if group.len() > MAX_PARTS
            || group.iter().enumerate().any(|(i, p)| {
                !p.allowed
                    || ColumnMask::current().any([p.from.as_str(), p.to.as_str()])
                    || p.ordinal != i as i32 + 1
                    || p.count != group.len() as i32
                    || p.child != first.child
                    || p.parent != first.parent
                    || !valid_identifier(&p.from)
                    || !valid_identifier(&p.to)
                    || group[..i]
                        .iter()
                        .any(|other| p.from == other.from || p.to == other.to)
            })
        {
            continue;
        }
        for (direction, source, target) in [
            ("parent", &first.child, &first.parent),
            ("child", &first.parent, &first.child),
        ] {
            if object != source.object
                || target.object <= 0
                || !valid_identifier(&target.schema)
                || !valid_identifier(&target.table)
            {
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
                id: first.id.to_string(),
                direction: direction.into(),
                schema: target.schema.clone(),
                table: target.table.clone(),
                object: Some(i64::from(target.object)),
                columns,
                target_columns,
            });
        }
    }
    result
}

fn links(object: i32, rows: &[Row]) -> Result<Vec<Relation>> {
    if rows.len() > META_LIMIT {
        return Err(TOO_WIDE.into());
    }
    let parts = rows.iter().map(decode).collect::<Result<Vec<_>>>()?;
    Ok(collect(object, &parts))
}

impl Manager {
    pub async fn relations(&self, id: &str, object: i32) -> Result<Vec<Relation>> {
        let rows = self
            .rows(id, LINKS, &[&object, &((META_LIMIT + 1) as i32)])
            .await?;
        links(object, &rows)
    }

    pub async fn related_page(
        &self,
        id: &str,
        object: i32,
        request: &str,
        input: RelationInput,
    ) -> Result<RelatedPage> {
        input.validate()?;
        if input.values.iter().any(|value| value.kind != "text") {
            return Err("SQL Server 참조 키의 원본 값을 확인하세요.".into());
        }
        self.cancellable_read(id, request, async |client| {
            page(client, object, &input).await
        })
        .await
    }
}

async fn require_link(client: &mut SqlClient, object: i32, request: &Relation) -> Result<()> {
    let rows = rows(client, LINKS, &[&object, &((META_LIMIT + 1) as i32)])
        .await
        .map_err(query_error)?;
    if !links(object, &rows)?.contains(request) {
        return Err(STALE.into());
    }
    Ok(())
}

struct Plan {
    sql: String,
    params: Vec<String>,
    columns: Vec<String>,
    more_columns: bool,
}

fn plan(columns: &[Column], input: &RelationInput) -> Result<Plan> {
    let relation = &input.relation;
    let keys = &relation.target_columns;
    let mut fields = columns
        .iter()
        .filter(|col| preview_column(&col.name, keys))
        .filter_map(|c| {
            c.expression().map(|expr| {
                (
                    c,
                    format!(
                        "LEFT({expr} COLLATE Latin1_General_100_CI_AS_SC, {})",
                        PREVIEW + 1
                    ),
                )
            })
        })
        .collect::<Vec<_>>();
    if fields.len() > MAX_COLUMNS {
        fields.sort_by_key(|(column, _)| !keys.contains(&column.name));
        fields.truncate(MAX_COLUMNS);
    }
    let mut params = Vec::new();
    let mut filters = Vec::new();
    for (name, value) in keys.iter().zip(&input.values) {
        let (column, _) = fields
            .iter()
            .find(|(c, _)| &c.name == name && supported(&c.native))
            .ok_or(STALE)?;
        let bound = filter_binding(
            &column.native,
            &FilterValue::Text(value.value.clone()),
            FilterOperand::Comparison,
            &mut params,
        )?;
        filters.push(format!("sp_source.{} = {bound}", ident(name)));
    }

    let table = format!("{}.{}", ident(&relation.schema), ident(&relation.table));
    let first = params.len() + 1;
    params.push(table.clone());
    // Both IDs are numeric catalog values; the source and table identity are
    // checked again in the same statement that reads the projected values.
    let (from, to) = if relation.direction == "parent" {
        (first + 1, first + 2)
    } else {
        (first + 2, first + 1)
    };
    let target = first + 2;
    let key = first + 3;
    filters.push(format!(
        "OBJECT_ID(@P{first}, N'U') = @P{target} AND EXISTS (
        SELECT 1 FROM sys.foreign_keys AS f WHERE f.object_id = @P{key} AND f.is_disabled = 0
          AND f.parent_object_id = @P{from} AND f.referenced_object_id = @P{to})"
    ));
    let mut primary = columns.iter().filter(|c| c.key > 0).collect::<Vec<_>>();
    primary.sort_by_key(|c| c.key);
    let order = if !primary.is_empty()
        && primary
            .iter()
            .enumerate()
            .all(|(i, c)| c.key == i as i32 + 1 && c.expression().is_some())
    {
        primary
            .iter()
            .map(|c| format!("sp_source.{}", ident(&c.name)))
            .collect::<Vec<_>>()
    } else {
        // With no usable PK, order by exact preview bytes, including trailing
        // spaces. Ties yield indistinguishable displayed rows.
        fields
            .iter()
            .map(|(_, expr)| format!("CONVERT(varbinary(max), {expr})"))
            .collect::<Vec<_>>()
    };
    let sql = format!(
        "SELECT {} FROM {table} AS sp_source WHERE {}
        ORDER BY {} OFFSET @P{} ROWS FETCH NEXT {} ROWS ONLY",
        fields
            .iter()
            .map(|(_, expr)| expr.as_str())
            .collect::<Vec<_>>()
            .join(", "),
        filters.join(" AND "),
        order.join(", "),
        first + 4,
        PAGE_SIZE + 1
    );
    Ok(Plan {
        sql,
        params,
        columns: fields.iter().map(|(c, _)| c.name.clone()).collect(),
        more_columns: fields.len() < columns.len(),
    })
}

fn cell(text: Option<&str>) -> Cell {
    let Some(text) = text else {
        return Cell {
            kind: "null",
            display: String::new(),
            truncated: false,
            lossy_text: false,
        };
    };
    let mut chars = text.chars();
    Cell {
        kind: "text",
        display: chars.by_ref().take(PREVIEW).collect(),
        truncated: chars.next().is_some(),
        lossy_text: false,
    }
}

async fn page(client: &mut SqlClient, object: i32, input: &RelationInput) -> Result<RelatedPage> {
    let relation = &input.relation;
    let target = i32::try_from(relation.object.ok_or(STALE)?).map_err(|_| STALE)?;
    require_link(client, object, relation).await?;
    let meta = rows(client, COLUMNS, &[&target, &((META_LIMIT + 1) as i32)])
        .await
        .map_err(query_error)?;
    if meta.len() > META_LIMIT {
        return Err(TOO_WIDE.into());
    }
    let columns = meta
        .iter()
        .map(Column::decode)
        .collect::<Result<Vec<_>>>()?;
    let plan = plan(&columns, input)?;
    let skip = offset(input.page, PAGE_SIZE);
    let mut params: Vec<&dyn ToSql> = plan.params.iter().map(|s| s as &dyn ToSql).collect();
    let key = relation.id.parse::<i32>().map_err(|_| STALE)?;
    params.push(&object);
    params.push(&target);
    params.push(&key);
    params.push(&skip);
    let result = rows(client, &plan.sql, &params)
        .await
        .map_err(query_error)?;
    require_link(client, object, relation).await?;
    let rows = result
        .iter()
        .take(PAGE_SIZE)
        .map(|row| {
            (0..plan.columns.len())
                .map(|i| row.try_get::<&str, _>(i).map(cell).map_err(query_error))
                .collect::<Result<Vec<_>>>()
        })
        .collect::<Result<Vec<_>>>()?;
    Ok(RelatedPage {
        columns: plan.columns,
        rows,
        has_next: result.len() > PAGE_SIZE,
        more_columns: plan.more_columns,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ForeignKeyValue;

    fn parts() -> [Part; 2] {
        let first = Part {
            id: 42,
            ordinal: 1,
            count: 2,
            child: Side {
                object: 1,
                schema: "catalog".into(),
                table: "sales".into(),
            },
            parent: Side {
                object: 2,
                schema: "a]b".into(),
                table: "account]list".into(),
            },
            from: "account_id".into(),
            to: "id".into(),
            allowed: true,
        };
        let second = Part {
            ordinal: 2,
            from: "tenant".into(),
            to: "tenant]name".into(),
            ..first.clone()
        };
        [first, second]
    }

    fn input(object: i32) -> RelationInput {
        RelationInput {
            relation: collect(object, &parts()).remove(0),
            values: ["9223372036854775807", "  O'Brien 😀  "]
                .map(|value| ForeignKeyValue {
                    kind: "text".into(),
                    value: value.into(),
                })
                .into(),
            page: 0,
        }
    }

    fn column(name: &str, native: &str, key: i32) -> Column {
        Column {
            name: name.into(),
            native: native.into(),
            hidden: false,
            allowed: true,
            key,
        }
    }

    #[test]
    fn composite_and_self_references_retain_both_directions() {
        let parent = input(1).relation;
        let child = input(2).relation;
        assert_eq!(parent.direction, "parent");
        assert_eq!(parent.object, Some(2));
        assert_eq!(parent.columns, ["account_id", "tenant"]);
        assert_eq!(child.direction, "child");
        assert_eq!(child.object, Some(1));
        assert_eq!(child.columns, ["id", "tenant]name"]);
        assert_eq!(child.target_columns, parent.columns);
        assert_eq!(parent.target_columns, child.columns);
        let mut parts = parts();
        for part in &mut parts {
            part.child = part.parent.clone();
        }
        let both = collect(2, &parts);
        assert_eq!(both.len(), 2);
        assert_eq!(both[0].id, both[1].id);
        assert_ne!(both[0].direction, both[1].direction);
    }

    #[test]
    fn incomplete_or_denied_parts_never_become_partial_predicates() {
        let mut parts = parts();
        assert!(collect(1, &parts[..1]).is_empty());
        parts[1].allowed = false;
        assert!(collect(1, &parts).is_empty());
        parts[1].allowed = true;
        parts[1].ordinal = 3;
        assert!(collect(2, &parts).is_empty());
        parts[1].ordinal = 2;
        parts[1].to = "id".into();
        assert!(collect(1, &parts).is_empty());
    }

    #[test]
    fn exact_typed_bindings_and_identity_guards_follow_the_direction() {
        let columns = [
            column("tenant]name", "nvarchar", 1),
            column("id", "bigint", 2),
            column("password_hint", "nvarchar", 0),
            column("payload", "varbinary", 0),
            Column {
                allowed: false,
                ..column("denied", "int", 0)
            },
        ];
        let mut request = input(1);
        let parent = plan(&columns, &request).unwrap();
        assert_eq!(parent.columns, ["tenant]name", "id"]);
        assert!(parent.more_columns);
        assert_eq!(
            parent.params,
            [
                "9223372036854775807",
                "  O'Brien 😀  ",
                "[a]]b].[account]]list]"
            ]
        );
        assert!(!parent.sql.contains("O'Brien"));
        assert!(!parent.sql.contains("922337"));
        assert!(parent
            .sql
            .contains("FROM [a]]b].[account]]list] AS sp_source"));
        assert!(parent.sql.contains(
            "sp_source.[id] = CONVERT(decimal(19,0), @P1) AND sp_source.[tenant]]name] = @P2"
        ));
        assert!(parent
            .sql
            .contains("f.parent_object_id = @P4 AND f.referenced_object_id = @P5"));
        assert!(parent.sql.contains("ORDER BY sp_source.[tenant]]name], sp_source.[id] OFFSET @P7 ROWS FETCH NEXT 51 ROWS ONLY"));
        request.values[0].value = "bad integer".into();
        assert!(plan(&columns, &request).is_err());

        let child = plan(
            &[
                column("account_id", "bigint", 0),
                column("tenant", "nvarchar", 0),
            ],
            &input(2),
        )
        .unwrap();
        assert!(child
            .sql
            .contains("f.parent_object_id = @P5 AND f.referenced_object_id = @P4"));
        assert!(child.sql.contains("ORDER BY CONVERT(varbinary(max)"));
    }

    #[test]
    fn late_keys_are_preserved_but_masked_keys_fail_closed() {
        let mut columns = (0..MAX_COLUMNS)
            .map(|i| column(&format!("field{i}"), "int", 0))
            .collect::<Vec<_>>();
        columns.push(column("id", "bigint", 1));
        columns.push(column("tenant]name", "nvarchar", 2));
        let page = plan(&columns, &input(1)).unwrap();
        assert_eq!(page.columns.len(), MAX_COLUMNS);
        assert_eq!(page.columns[..2], ["id", "tenant]name"]);
        assert!(page.more_columns);
        columns.last_mut().unwrap().allowed = false;
        assert!(plan(&columns, &input(1)).is_err());
    }

    #[test]
    fn preview_distinguishes_null_empty_and_unicode_truncation() {
        assert_eq!(cell(None).kind, "null");
        assert_eq!(cell(Some("")).kind, "text");
        let value = "🚀".repeat(PREVIEW);
        assert!(!cell(Some(&value)).truncated);
        let longer = cell(Some(&format!("{value}한")));
        assert_eq!(longer.display, value);
        assert!(longer.truncated);
    }
}
