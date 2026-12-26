//! Read both sides of an ordinary SQLite foreign key on a single snapshot.
use super::{
    configure_query,
    foreign_keys::{ordinary_table, table_references, valid_name},
    QueryFailure, SqlParameterValue, QUERY_TIMEOUT,
};
use crate::{
    db_error, display_value, open_schema_db, quote_identifier as quote,
    relations::{preview_column, RelatedPage, Relation, RelationInput, MAX_COLUMNS, PAGE_SIZE},
    set_read_authorizer, ColumnInfo, ForeignKeyReference, Result, Store,
};
use rusqlite::{limits::Limit, params_from_iter, types::Value, Connection};
use std::{
    path::Path,
    time::{Duration, Instant},
};

const STALE: &str = "참조 관계가 변경되었거나 사용할 수 없습니다. 원본 테이블을 다시 여세요.";

impl Store {
    pub fn sqlite_relations(&self, id: &str, table: &str) -> Result<Vec<Relation>> {
        let deadline = Instant::now() + QUERY_TIMEOUT;
        let db = open_schema_db(Path::new(&self.profile(id)?.path))?;
        let Some(source) = ordinary_table(&db, table)? else {
            return Ok(Vec::new());
        };
        let mut links = Vec::new();
        for fk in table_references(&db, &source, None)? {
            if fk.table == source {
                links.push(relation(&source, fk.clone(), true));
            }
            links.push(relation(&source, fk, false));
        }

        // SQLite has no reverse FK index. Scan each ordinary table's declaration
        // once and only load columns for constraints pointing to this source.
        let mut list = db.prepare("PRAGMA main.table_list").map_err(db_error)?;
        let mut tables = list.query([]).map_err(db_error)?;
        while let Some(row) = tables.next().map_err(db_error)? {
            if Instant::now() >= deadline {
                return Err(interrupted(QueryFailure::TimedOut));
            }
            let name: String = row.get("name").map_err(db_error)?;
            if row.get::<_, String>("type").map_err(db_error)? != "table"
                || name == source
                || !valid_name(&name)
                || name.to_ascii_lowercase().starts_with("sqlite_")
            {
                continue;
            }
            for fk in table_references(&db, &name, Some(&source))? {
                links.push(relation(&name, fk, true));
            }
        }
        links.sort_by(|a, b| b.direction.cmp(&a.direction).then(a.table.cmp(&b.table)));
        Ok(links)
    }

    pub fn sqlite_related_page(
        &self,
        id: &str,
        table: &str,
        request: &str,
        input: RelationInput,
    ) -> Result<RelatedPage> {
        let guard = self.queries.claim(request)?;
        let deadline = Instant::now() + QUERY_TIMEOUT;
        let check = || guard.control.check_deadline(deadline).map_err(interrupted);
        check()?;
        input.validate()?;
        let db = open_schema_db(Path::new(&self.profile(id)?.path))?;
        db.busy_timeout(Duration::from_millis(500))
            .map_err(db_error)?;
        db.set_limit(Limit::SQLITE_LIMIT_LENGTH, 16 * 1024 * 1024);
        configure_query(&db, &guard.control, deadline).map_err(interrupted)?;
        let result = read_page(&db, table, input, &check);
        check()?;
        guard.control.publishing().map_err(interrupted)?;
        result
    }
}

fn interrupted(reason: QueryFailure) -> String {
    match reason {
        QueryFailure::Cancelled => "관련 행 조회를 중단했습니다.".into(),
        QueryFailure::TimedOut => "관련 행 조회가 10초를 초과했습니다.".into(),
        _ => "관련 행을 조회할 수 없습니다.".into(),
    }
}

fn relation(child: &str, fk: ForeignKeyReference, reverse: bool) -> Relation {
    let mut link = Relation {
        id: format!("parent:{}", fk.id),
        direction: "parent".into(),
        schema: fk.schema,
        table: fk.table,
        object: None,
        columns: fk.columns,
        target_columns: fk.target_columns,
    };
    if reverse {
        link.id = format!("child:{}:{child}", fk.id);
        link.direction = "child".into();
        link.table = child.to_owned();
        std::mem::swap(&mut link.columns, &mut link.target_columns);
    }
    link
}

fn ordering(columns: &[ColumnInfo], projection: &[String]) -> String {
    let mut primary: Vec<_> = columns
        .iter()
        .filter(|c| c.primary_key_position > 0)
        .collect();
    primary.sort_by_key(|c| c.primary_key_position);
    let mut order: Vec<_> = primary
        .iter()
        .map(|c| format!("t.{}", quote(&c.name)))
        .collect();
    // WITHOUT ROWID primary keys are always NOT NULL. On rowid tables
    // nullable composite keys may have ties, and any alias can be shadowed.
    if primary.is_empty() || primary.iter().any(|c| !c.not_null) {
        if let Some(alias) = ["rowid", "_rowid_", "oid"]
            .into_iter()
            .find(|alias| !columns.iter().any(|c| c.name.eq_ignore_ascii_case(alias)))
        {
            order.push(format!("t.{alias}"));
        } else {
            for field in projection {
                order.push(format!("{field} COLLATE BINARY, typeof({field})"));
            }
        }
    }
    order.join(", ")
}

fn read_page(
    db: &Connection,
    table: &str,
    input: RelationInput,
    check: &impl Fn() -> Result<()>,
) -> Result<RelatedPage> {
    let source = ordinary_table(db, table)?.ok_or(STALE)?;
    let target = ordinary_table(db, &input.relation.table)?.ok_or(STALE)?;
    let reverse = input.relation.direction == "child";
    let (child, parent) = if reverse {
        (&target, &source)
    } else {
        (&source, &target)
    };
    let link = table_references(db, child, Some(parent))?
        .into_iter()
        .map(|fk| relation(child, fk, reverse))
        .find(|link| *link == input.relation)
        .ok_or(STALE)?;

    let info = Store::object_columns(db, &target)?;
    // Preserve table order, reserving space for every related key component.
    let mut extra = MAX_COLUMNS - link.target_columns.len();
    let mut columns = Vec::new();
    let mut more_columns = false;
    for col in &info {
        if col.hidden != 0
            || !valid_name(&col.name)
            || !preview_column(&col.name, &link.target_columns)
        {
            more_columns = true;
            continue;
        }
        if !link.target_columns.contains(&col.name) {
            if extra == 0 {
                more_columns = true;
                continue;
            }
            extra -= 1;
        }
        columns.push(col.name.clone());
    }
    let projection: Vec<_> = columns
        .iter()
        .map(|name| format!("t.{}", quote(name)))
        .collect();
    let order = ordering(&info, &projection);
    let mut from = format!("main.{} AS t", quote(&target));
    let mut filters = Vec::new();
    if reverse {
        // SQLite FKs always compare using the parent's collation and affinity.
        // Leave identical types indexable. For different types, unary + removes
        // the child's affinity while preserving its value. ANY may have different
        // affinities on strict vs ordinary tables even with the same spelling.
        let parent_info = Store::object_columns(db, parent)?;
        let pairs = link
            .columns
            .iter()
            .zip(&link.target_columns)
            .map(|(p, c)| {
                let same_type = parent_info
                    .iter()
                    .find(|col| col.name == *p)
                    .zip(info.iter().find(|col| col.name == *c))
                    .is_some_and(|(a, b)| {
                        a.declared_type.eq_ignore_ascii_case(&b.declared_type)
                            && !a.declared_type.trim().eq_ignore_ascii_case("ANY")
                    });
                let prefix = if same_type { "" } else { "+" };
                format!("p.{} = {prefix}t.{}", quote(p), quote(c))
            })
            .collect::<Vec<_>>();
        from.push_str(&format!(
            " JOIN main.{} AS p ON {}",
            quote(parent),
            pairs.join(" AND ")
        ));
        for name in &link.columns {
            filters.push(format!("p.{} = ?", quote(name)));
        }
    } else {
        for name in &link.target_columns {
            filters.push(format!("t.{} = ?", quote(name)));
        }
    }
    let sql = format!(
        "SELECT {} FROM {from} WHERE {} ORDER BY {order} LIMIT ? OFFSET ?",
        projection.join(", "),
        filters.join(" AND "),
    );
    let mut params = Vec::new();
    for key in input.values {
        let parameter = match key.kind.as_str() {
            "integer" => SqlParameterValue::Integer(key.value),
            "real" => SqlParameterValue::Real(key.value),
            "text" => SqlParameterValue::Text(key.value),
            _ => return Err(STALE.into()),
        };
        params.push(parameter.sqlite_value()?);
    }
    params.push(Value::Integer((PAGE_SIZE + 1) as i64));
    params.push(Value::Integer(i64::from(input.page) * PAGE_SIZE as i64));
    set_read_authorizer(db, false);
    let mut stmt = db.prepare(&sql).map_err(db_error)?;
    if !stmt.readonly() || stmt.parameter_count() != params.len() {
        return Err(STALE.into());
    }
    let mut rows = Vec::new();
    let mut cursor = stmt.query(params_from_iter(params)).map_err(db_error)?;
    let mut has_next = false;
    while let Some(row) = cursor.next().map_err(db_error)? {
        check()?;
        if rows.len() == PAGE_SIZE {
            has_next = true;
            break;
        }
        let mut cells = Vec::with_capacity(columns.len());
        for i in 0..columns.len() {
            cells.push(display_value(row.get_ref(i).map_err(db_error)?));
        }
        rows.push(cells);
    }
    Ok(RelatedPage {
        columns,
        rows,
        has_next,
        more_columns,
    })
}
