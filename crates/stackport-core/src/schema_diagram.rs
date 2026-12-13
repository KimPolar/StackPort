use super::{db_error, open_schema_db, ForeignKeyInfo, Result, Store};
use crate::{model_ddl::{sqlite_catalog_index, sqlite_catalog_unique_constraints, sqlite_identity_column, DdlConstraint, DdlIndex, SQLITE_INDEX_SQL_LIMIT}, schema_model::ModelIdentity};
use rusqlite::{Connection, OptionalExtension};
use serde::Serialize;
use std::{collections::{BTreeMap, HashMap, HashSet}, path::Path};

const TABLE_LIMIT: usize = 512;
const FIELD_LIMIT: usize = 30_000;
const VIOLATION_LIMIT: usize = 100;

#[derive(Debug, Serialize)]
pub struct DiagramColumn {
    pub name: String,
    pub declared_type: String,
    pub primary_key_position: i64,
    pub not_null: bool,
    pub default_sql: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub comment: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub has_unmodeled_options: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub identity: Option<ModelIdentity>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub snowflake_identity: Option<crate::schema_model::SnowflakeIdentity>,
}

#[derive(Debug, Serialize)]
pub struct DiagramTable {
    pub name: String,
    pub columns: Vec<DiagramColumn>,
    pub foreign_keys: Vec<ForeignKeyInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub primary_key_name: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) constraints: Vec<DdlConstraint>,
    #[serde(skip_serializing_if = "is_zero")]
    pub(crate) unmodeled_unique_keys: usize,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) indexes: Vec<DdlIndex>,
    #[serde(skip_serializing_if = "is_zero")]
    pub(crate) unmodeled_indexes: usize,
}

fn is_zero(count: &usize) -> bool { *count == 0 }

#[derive(Serialize)]
pub struct SqliteModelBaseline {
    tables: Vec<DiagramTable>,
    restricted_tables: Vec<String>,
    indexable_tables: Vec<String>,
    occupied_names: Vec<String>,
    pub review_token: String,
}

#[derive(Serialize)]
pub struct SqliteForeignKeyCheck {
    table: String,
    violations: Vec<ForeignKeyViolation>,
    limited: bool,
    timed_out: bool,
}

#[derive(Serialize)]
struct ForeignKeyViolation {
    row_id: Option<String>,
    parent: String,
    key_id: i64,
}

impl Store {
    pub fn schema_diagram(&self, profile_id: &str) -> Result<Vec<DiagramTable>> {
        let profile = self.profile(profile_id)?;
        let db = open_schema_db(Path::new(&profile.path))?;
        Self::schema_diagram_on(&db)
    }

    pub fn check_table_foreign_keys(&self, profile_id: &str, table: &str) -> Result<SqliteForeignKeyCheck> {
        let profile = self.profile(profile_id)?;
        let db = open_schema_db(Path::new(&profile.path))?;
        if Self::schema_object_names(&db, false, Some(table), 1)?.is_empty() {
            return Err("외래 키를 검사할 테이블을 찾을 수 없습니다.".into());
        }
        let mut query = db.prepare("SELECT rowid, parent, fkid FROM pragma_foreign_key_check(?1, 'main') LIMIT ?2").map_err(db_error)?;
        let mut rows = query.query(rusqlite::params![table, VIOLATION_LIMIT + 1]).map_err(db_error)?;
        let mut report = SqliteForeignKeyCheck { table: table.into(), violations: Vec::new(), limited: false, timed_out: false };
        loop {
            let row = match rows.next() {
                Ok(Some(row)) => row,
                Ok(None) => break,
                Err(error) if error.sqlite_error_code() == Some(rusqlite::ErrorCode::OperationInterrupted) => {
                    report.timed_out = true;
                    break;
                }
                Err(error) => return Err(db_error(error)),
            };
            if report.violations.len() == VIOLATION_LIMIT {
                report.limited = true;
                break;
            }
            let row_id: Option<i64> = row.get(0).map_err(db_error)?;
            report.violations.push(ForeignKeyViolation { row_id: row_id.map(|id| id.to_string()), parent: row.get(1).map_err(db_error)?, key_id: row.get(2).map_err(db_error)? });
        }
        Ok(report)
    }

    pub fn sqlite_model_baseline(
        &self,
        project_id: &str,
        profile_id: &str,
    ) -> Result<SqliteModelBaseline> {
        let profile = self.profile(profile_id)?;
        if profile.project_id != project_id
            || crate::workspace_resume::active_project_name(&self.connect()?, project_id)?.is_none()
        {
            return Err("같은 프로젝트의 SQLite 연결을 선택하세요.".into());
        }
        let file = crate::schema_sync::identity(&profile.path)?;
        let db = open_schema_db(Path::new(&profile.path))?;
        let tables = Self::schema_diagram_on(&db)?;
        let mut restricted = db.prepare(
            "SELECT name, type = 'table', strict <> 0 FROM pragma_table_list WHERE schema = 'main'",
        ).map_err(db_error)?;
        let table_kinds = restricted.query_map([], |row| Ok((row.get::<_, String>(0)?, (row.get::<_, bool>(1)?, row.get::<_, bool>(2)?))))
            .map_err(db_error)?.collect::<rusqlite::Result<HashMap<_, _>>>().map_err(db_error)?;
        let restricted_tables = tables.iter().filter(|table| table_kinds.get(&table.name) != Some(&(true, false)))
            .map(|table| table.name.clone()).collect();
        let indexable_tables = tables.iter().filter(|table| table_kinds.get(&table.name).is_some_and(|(regular, _)| *regular))
            .map(|table| table.name.clone()).collect();
        let mut catalog = db.prepare("SELECT name FROM main.sqlite_schema WHERE type IN ('table', 'view', 'index') ORDER BY name")
            .map_err(db_error)?;
        let occupied_names = catalog.query_map([], |row| row.get(0)).map_err(db_error)?
            .collect::<rusqlite::Result<Vec<_>>>().map_err(db_error)?;
        let review_token = self.record_sqlite_model_baseline(profile, file, &db)?;
        Ok(SqliteModelBaseline {
            tables,
            restricted_tables,
            indexable_tables,
            occupied_names,
            review_token,
        })
    }

    fn schema_diagram_on(db: &Connection) -> Result<Vec<DiagramTable>> {
        let names = Self::schema_object_names(db, false, None, TABLE_LIMIT + 1)?;
        if names.len() > TABLE_LIMIT {
            return Err(format!(
                "관계도는 테이블을 최대 {TABLE_LIMIT}개까지 열 수 있습니다."
            ));
        }

        let mut fields = db
            .prepare(
                "SELECT name, type, pk, \"notnull\", substr(dflt_value, 1, ?3) FROM pragma_table_xinfo(?1, 'main')
             WHERE hidden <> 1 ORDER BY cid LIMIT ?2",
            )
            .map_err(db_error)?;
        let mut table_definition = db.prepare(
            "SELECT substr(sql, 1, ?2) FROM main.sqlite_schema WHERE type = 'table' AND name = ?1 AND sql IS NOT NULL",
        ).map_err(db_error)?;
        let mut index_definitions = db.prepare("SELECT name, substr(sql, 1, ?3) FROM main.sqlite_schema
            WHERE type = 'index' AND tbl_name = ?1 AND sql IS NOT NULL ORDER BY name LIMIT ?2").map_err(db_error)?;
        let mut remaining = FIELD_LIMIT;
        let mut tables = Vec::with_capacity(names.len());
        for name in names {
            let mut columns = fields
                .query_map(
                    rusqlite::params![
                        name,
                        remaining + 1,
                        crate::schema_model::DEFAULT_SQL_LIMIT + 1
                    ],
                    |row| {
                        Ok(DiagramColumn {
                            name: row.get(0)?,
                            declared_type: row.get(1)?,
                            primary_key_position: row.get(2)?,
                            not_null: row.get(3)?,
                            default_sql: row.get(4)?,
                            comment: None,
                            has_unmodeled_options: None,
                            identity: None,
                            snowflake_identity: None,
                        })
                    },
                )
                .map_err(db_error)?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(db_error)?;
            let definition: Option<String> = table_definition.query_row(rusqlite::params![name, SQLITE_INDEX_SQL_LIMIT + 1], |row| row.get(0)).optional().map_err(db_error)?;
            if let Some(identity) = definition.as_deref().filter(|sql| sql.len() <= SQLITE_INDEX_SQL_LIMIT && sql.to_ascii_uppercase().contains("AUTOINCREMENT"))
                .and_then(sqlite_identity_column) {
                if let Some(column) = columns.iter_mut().find(|column| column.name.eq_ignore_ascii_case(&identity)) {
                    column.identity = Some(ModelIdentity::ByDefault);
                }
            }
            remaining = remaining.checked_sub(columns.len()).ok_or_else(|| {
                "관계도로 표시할 수 있는 열과 외래 키의 합계를 초과했습니다.".to_owned()
            })?;
            let foreign_keys = Self::object_foreign_keys(db, &name, (remaining + 1) as i64)?;
            remaining = remaining.checked_sub(foreign_keys.len()).ok_or_else(|| {
                "관계도로 표시할 수 있는 열과 외래 키의 합계를 초과했습니다.".to_owned()
            })?;
            let column_names: HashMap<_, _> = columns.iter().map(|column| (column.name.to_ascii_lowercase(), &column.name)).collect();
            let (constraints, unmodeled_unique_keys) = sqlite_unique_constraints(db, &name, definition.as_deref(), &column_names, &mut remaining)?;
            let mut indexes = Vec::new();
            let mut unmodeled_indexes = 0;
            let mut rows = index_definitions.query(rusqlite::params![name, remaining + 1, SQLITE_INDEX_SQL_LIMIT + 1]).map_err(db_error)?;
            while let Some(row) = rows.next().map_err(db_error)? {
                let index_name: String = row.get(0).map_err(db_error)?;
                let sql: String = row.get(1).map_err(db_error)?;
                let mut index = sqlite_catalog_index(&sql, &index_name, &name).and_then(|mut definition| {
                    for part in &mut definition.columns {
                        part.column = (*column_names.get(&part.column.to_ascii_lowercase())?).clone();
                    }
                    Some(definition)
                });
                if index.is_some() && db.query_row(
                    "SELECT EXISTS(SELECT 1 FROM pragma_index_xinfo(?1, 'main') WHERE \"key\" = 1 AND upper(COALESCE(coll, '')) <> 'BINARY')",
                    [&index_name], |row| row.get::<_, bool>(0),
                ).map_err(db_error)? {
                    index = None;
                }
                let count = index.as_ref().map_or(1, |index| index.columns.len() + 1);
                remaining = remaining.checked_sub(count).ok_or("관계도로 표시할 수 있는 열·외래 키·인덱스의 합계를 초과했습니다.")?;
                if let Some(index) = index { indexes.push(index); } else { unmodeled_indexes += 1; }
            }
            tables.push(DiagramTable {
                name,
                columns,
                foreign_keys,
                primary_key_name: None,
                constraints,
                unmodeled_unique_keys,
                indexes,
                unmodeled_indexes,
            });
        }
        Ok(tables)
    }
}

fn sqlite_unique_constraints(
    db: &Connection, table: &str, sql: Option<&str>, canonical_names: &HashMap<String, &String>, remaining: &mut usize,
) -> Result<(Vec<DdlConstraint>, usize)> {
    let mut query = db.prepare_cached(
        "SELECT l.name, x.name, x.coll FROM pragma_index_list(?1, 'main') l
           JOIN pragma_index_xinfo(l.name, 'main') x WHERE l.origin = 'u' AND x.\"key\" = 1
         ORDER BY l.name COLLATE BINARY, x.seqno LIMIT ?2",
    ).map_err(db_error)?;
    let mut rows = query.query(rusqlite::params![table, *remaining + 1]).map_err(db_error)?;
    let mut indexes = BTreeMap::<String, Vec<Option<String>>>::new();
    while let Some(row) = rows.next().map_err(db_error)? {
        *remaining = remaining.checked_sub(1).ok_or("관계도의 열·외래 키·고유 키 합계를 초과했습니다.")?;
        let name: Option<String> = row.get(1).map_err(db_error)?;
        let collation: Option<String> = row.get(2).map_err(db_error)?;
        let column = name.as_ref().and_then(|name| canonical_names.get(&name.to_ascii_lowercase()))
            .filter(|_| collation.is_some_and(|value| value.eq_ignore_ascii_case("BINARY")));
        indexes.entry(row.get(0).map_err(db_error)?).or_default().push(column.map(|name| (*name).clone()));
    }
    let mut parsed_names = HashMap::new();
    for constraint in sql.map(sqlite_catalog_unique_constraints).unwrap_or_default() {
        if let DdlConstraint::Unique { name: Some(name), columns } = constraint {
            if !name.trim().is_empty() && name.chars().count() <= 256 && !name.chars().any(char::is_control) {
                parsed_names.entry(columns.iter().map(|name| name.to_ascii_lowercase()).collect::<Vec<_>>()).or_insert(name);
            }
        }
    }
    let mut emitted = HashSet::new();
    let mut omitted = 0;
    let constraints = indexes.into_values().filter_map(|parts| {
        let columns = parts.into_iter().collect::<Option<Vec<_>>>();
        let Some(columns) = columns.filter(|keys| keys.iter().collect::<HashSet<_>>().len() == keys.len()) else {
            omitted += 1;
            return None;
        };
        let key: Vec<_> = columns.iter().map(|name| name.to_ascii_lowercase()).collect();
        let name = parsed_names.remove(&key).filter(|name| emitted.insert(name.to_ascii_lowercase()));
        Some(DdlConstraint::Unique { name, columns })
    }).collect();
    Ok((constraints, omitted))
}
