use super::super::Session;
use super::{query_error, read_diagram, rows, Manager, OracleDiagramTable, SCOPE};
use crate::{
    model_ddl_export::{
        check_expression, engine_dialect, oracle_change_plan, oracle_generation, OracleChangePlan,
    },
    ModelDdlChange, ModelDefinition, ModelEngine, Result,
};
use oracledb::Connection;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    sync::Arc,
};
use uuid::Uuid;

mod apply;
mod verify;
pub(in crate::oracle) use apply::State as ModelSyncState;
pub use apply::{OracleModelSyncPreview, OracleModelSyncReport};

const SNAPSHOT_CHANGED: &str = "Oracle 대상의 구조 또는 연결 범위가 달라졌습니다. 다시 비교하세요.";
const NAME_LIMIT: usize = 32_000;
const HIDDEN_COLUMN_LIMIT: usize = 16_000;
const ENGINE: ModelEngine = ModelEngine::Oracle;

#[derive(Serialize)]
pub struct OracleModelBaseline {
    tables: Vec<OracleDiagramTable>,
    scope: Option<OwnedScope>,
    fingerprint: String,
}

#[derive(Default, Serialize)]
struct OwnedScope {
    occupied_objects: BTreeSet<String>,
    occupied_indexes: BTreeSet<String>,
    occupied_constraints: BTreeSet<String>,
    hidden_columns: BTreeMap<String, BTreeSet<String>>,
    protected_indexes: BTreeMap<String, BTreeSet<String>>,
}

impl Manager {
    pub async fn model_baseline(
        &self,
        id: &str,
        project: &str,
        schema: String,
    ) -> Result<OracleModelBaseline> {
        oracle_generation::validate_identifier(&schema, "Oracle 스키마")?;
        self.validate_model_session(id, project).await?;
        let session = id.to_owned();
        self.read(id, move |connection| {
            read_baseline(connection, &session, &schema)
        })
        .await
    }

    async fn validate_model_session(&self, id: &str, project: &str) -> Result<Arc<Session>> {
        let session = self.session(id)?;
        let profile = session.profile.clone();
        if profile.project_id != project {
            return Err("같은 프로젝트에서 연결된 Oracle 데이터베이스를 선택하세요.".into());
        }
        let store = self.store.clone();
        tokio::task::spawn_blocking(move || -> Result<()> {
            let saved = store.oracle_profile(&profile.id, profile.revision)?;
            if crate::workspace_resume::active_project_name(&store.connect()?, &profile.project_id)?
                .is_none()
                || saved.project_id != profile.project_id
                || saved.settings != profile.settings
            {
                return Err("현재 프로젝트의 Oracle 연결을 다시 여세요.".into());
            }
            Ok(())
        })
        .await
        .map_err(|_| "Oracle 연결 설정을 읽을 수 없습니다.")??;
        Ok(session)
    }

    pub async fn preview_model_changes(
        &self,
        id: &str,
        project: &str,
        schema: String,
        fingerprint: &str,
        document: ModelDefinition,
        changes: Vec<ModelDdlChange>,
    ) -> Result<String> {
        if fingerprint.len() != 64 || !fingerprint.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err(SNAPSHOT_CHANGED.into());
        }
        let baseline = self.model_baseline(id, project, schema.clone()).await?;
        baseline.checked_change_sql(&schema, fingerprint, document, &changes)
    }
}

fn read_baseline(
    connection: &Connection,
    session: &str,
    schema: &str,
) -> Result<OracleModelBaseline> {
    let identity = rows(
        connection,
        "SELECT SYS_CONTEXT('USERENV', 'SESSION_USER'),
        SYS_CONTEXT('USERENV', 'DB_UNIQUE_NAME'), SYS_CONTEXT('USERENV', 'CON_NAME'),
        SYS_CONTEXT('USERENV', 'SERVICE_NAME') FROM dual",
        &[],
    )?;
    let identity = identity.first().ok_or(SNAPSHOT_CHANGED)?;
    let identity: Vec<Option<String>> = (0..4)
        .map(|index| identity.get(index).map_err(query_error))
        .collect::<Result<_>>()?;
    let tables = read_diagram(connection, schema, None)?;
    let scope = if identity[0].as_deref() == Some(schema) {
        read_scope(connection, schema, &tables)?
    } else {
        None
    };
    let encoded = serde_json::to_vec(&(session, schema, &identity, &tables, &scope))
        .map_err(|_| "Oracle 비교 기준을 기록할 수 없습니다.")?;
    let fingerprint = format!("{:x}", Sha256::digest(encoded));
    Ok(OracleModelBaseline {
        tables,
        scope,
        fingerprint,
    })
}

fn read_scope(
    connection: &Connection,
    schema: &str,
    tables: &[OracleDiagramTable],
) -> Result<Option<OwnedScope>> {
    let names = rows(
        connection,
        &format!(
            "
        SELECT kind, name FROM (
            SELECT 'OBJECT' AS kind, object_name AS name FROM user_objects
            WHERE subobject_name IS NULL AND object_type IN ('TABLE', 'VIEW', 'SEQUENCE', 'SYNONYM',
                'PROCEDURE', 'FUNCTION', 'PACKAGE', 'TYPE', 'OPERATOR', 'MATERIALIZED VIEW')
            UNION
            SELECT 'INDEX', index_name FROM user_indexes
            UNION
            SELECT 'CONSTRAINT', constraint_name FROM user_constraints
        ) ORDER BY kind, name FETCH FIRST {} ROWS ONLY",
            NAME_LIMIT + 1
        ),
        &[],
    )?;
    if names.len() > NAME_LIMIT {
        return Ok(None);
    }
    let mut scope = OwnedScope::default();
    for row in &names {
        let names = match row.get::<&str>(0).map_err(query_error)? {
            "OBJECT" => &mut scope.occupied_objects,
            "INDEX" => &mut scope.occupied_indexes,
            "CONSTRAINT" => &mut scope.occupied_constraints,
            _ => return Err(SNAPSHOT_CHANGED.into()),
        };
        names.insert(row.get(1).map_err(query_error)?);
    }
    let hidden = rows(
        connection,
        &format!(
            "{SCOPE}
        SELECT c.table_name, c.column_name FROM all_tab_cols c
        JOIN roots r ON r.owner = c.owner AND r.table_name = c.table_name
        WHERE c.hidden_column = 'YES'
        ORDER BY c.table_name, c.column_name FETCH FIRST {} ROWS ONLY",
            HIDDEN_COLUMN_LIMIT + 1
        ),
        &[&schema, &Option::<i64>::None],
    )?;
    if hidden.len() > HIDDEN_COLUMN_LIMIT {
        return Ok(None);
    }
    for row in &hidden {
        scope
            .hidden_columns
            .entry(row.get(0).map_err(query_error)?)
            .or_default()
            .insert(row.get(1).map_err(query_error)?);
    }
    for table in tables.iter().filter(|table| table.source.schema == schema) {
        let protected = referencing_indexes(table);
        if !protected.is_empty() {
            scope
                .protected_indexes
                .insert(table.source.name.clone(), protected);
        }
    }
    Ok(Some(scope))
}

fn referencing_indexes(table: &OracleDiagramTable) -> BTreeSet<String> {
    let mut fields: HashMap<_, HashSet<&str>> = HashMap::new();
    for link in &table.table.foreign_keys {
        fields.entry(link.id).or_default().insert(&link.from_column);
    }
    table
        .table
        .indexes
        .iter()
        .filter(|index| {
            fields.values().any(|field| {
                index.columns.len() >= field.len()
                    && index
                        .columns
                        .iter()
                        .take(field.len())
                        .all(|part| field.contains(part.column.as_str()))
            })
        })
        .map(|index| index.name.clone())
        .collect()
}

impl OracleModelBaseline {
    fn checked_change_sql(
        &self,
        schema: &str,
        fingerprint: &str,
        document: ModelDefinition,
        changes: &[ModelDdlChange],
    ) -> Result<String> {
        self.checked_change_plan(schema, fingerprint, document, changes)?
            .script()
    }

    fn checked_change_plan(
        &self,
        schema: &str,
        fingerprint: &str,
        mut document: ModelDefinition,
        changes: &[ModelDdlChange],
    ) -> Result<OracleChangePlan> {
        if self.fingerprint != fingerprint {
            return Err(SNAPSHOT_CHANGED.into());
        }
        let scope = self
            .scope
            .as_ref()
            .ok_or("변경 SQL을 준비하려면 Oracle 연결 계정이 소유한 스키마를 고르세요.")?;
        if changes.is_empty() || changes.len() > 30_000 {
            return Err("Oracle 변경 항목을 선택하세요.".into());
        }
        for entity in &mut document.entities {
            entity.schema.get_or_insert_with(|| schema.to_owned());
        }
        document.encode(false)?;
        if document.engine.is_some_and(|engine| engine != ENGINE) {
            return Err("Oracle 모델을 선택하세요.".into());
        }

        let entities = document
            .entities
            .iter()
            .map(|entity| (entity.id, entity))
            .collect::<HashMap<_, _>>();
        let tables = self
            .tables
            .iter()
            .map(|table| {
                (
                    (table.source.schema.as_str(), table.source.name.as_str()),
                    table,
                )
            })
            .collect::<HashMap<_, _>>();
        let added = changes
            .iter()
            .filter_map(|change| match change {
                ModelDdlChange::AddColumn { entity, column } => Some((*entity, *column)),
                _ => None,
            })
            .collect::<HashSet<_>>();
        for change in changes {
            let entity_id = match change {
                ModelDdlChange::CreateTable { entity }
                | ModelDdlChange::AddColumn { entity, .. }
                | ModelDdlChange::ChangeDefault { entity, .. }
                | ModelDdlChange::SetIndex { entity, .. }
                | ModelDdlChange::DropIndex { entity, .. } => entity,
            };
            let entity = entities
                .get(entity_id)
                .filter(|entity| entity.schema.as_deref() == Some(schema))
                .ok_or("비교한 Oracle 스키마에서 변경할 모델 테이블을 선택하세요.")?;
            let live = tables.get(&(schema, entity.name.as_str()));
            if matches!(change, ModelDdlChange::CreateTable { .. }) {
                scope.check_creation(&document, entity)?;
                continue;
            }
            let live = live
                .filter(|table| table.ordinary_table)
                .ok_or("비교에서 확인한 Oracle 일반 테이블을 선택하세요.")?;
            match change {
                ModelDdlChange::AddColumn { column, .. }
                | ModelDdlChange::ChangeDefault { column, .. } => {
                    let column = entity
                        .columns
                        .iter()
                        .find(|item| item.id == *column)
                        .ok_or("변경할 열을 찾을 수 없습니다.")?;
                    let previous = live
                        .table
                        .columns
                        .iter()
                        .find(|item| item.name == column.name);
                    if matches!(change, ModelDdlChange::AddColumn { .. }) {
                        if previous.is_some()
                            || scope
                                .hidden_columns
                                .get(&entity.name)
                                .is_some_and(|names| names.contains(&column.name))
                        {
                            return Err(format!(
                                "{} 테이블에 {} 열 이름이 이미 사용 중입니다.",
                                entity.name, column.name
                            ));
                        }
                    } else {
                        let previous = previous
                            .ok_or("비교 기준에서 기본값을 변경할 열을 찾을 수 없습니다.")?;
                        if previous.has_unmodeled_options.unwrap_or(false)
                            || previous.identity.is_some()
                            || previous.default_sql.as_ref().is_some_and(|value| {
                                value.chars().count() > crate::schema_model::DEFAULT_SQL_LIMIT
                            })
                            || !same_type(&previous.declared_type, &column.data_type)
                            || previous.not_null != (column.required || column.primary_key)
                            || (previous.primary_key_position > 0) != column.primary_key
                        {
                            return Err(format!("{}.{} 열의 자료형·필수 여부 또는 자동 증가와 별개로 기본값만 바꿀 수 있는지 확인하세요.", entity.name, column.name));
                        }
                        if same_default(
                            previous.default_sql.as_deref(),
                            column.default_sql.as_deref(),
                        ) {
                            return Err(format!(
                                "{}.{} 열의 기본값이 이미 같습니다.",
                                entity.name, column.name
                            ));
                        }
                    }
                }
                ModelDdlChange::SetIndex { index, replace, .. } => {
                    let index = entity
                        .indexes
                        .iter()
                        .find(|item| item.id == *index)
                        .ok_or("모델 인덱스를 찾을 수 없습니다.")?;
                    if *replace {
                        scope.check_drop(live, &index.name)?;
                    } else if scope.occupied_indexes.contains(&index.name) {
                        return Err(format!("{} 인덱스 이름이 이미 사용 중입니다.", index.name));
                    }
                    for part in &index.columns {
                        let column = entity
                            .columns
                            .iter()
                            .find(|column| column.id == part.column)
                            .ok_or("인덱스 열을 찾을 수 없습니다.")?;
                        if !live
                            .table
                            .columns
                            .iter()
                            .any(|entry| entry.name == column.name)
                            && !added.contains(&(*entity_id, column.id))
                        {
                            return Err(format!(
                                "{} 인덱스가 사용하는 {} 열 추가를 함께 선택하세요.",
                                index.name, column.name
                            ));
                        }
                    }
                }
                ModelDdlChange::DropIndex { name, .. } => scope.check_drop(live, name)?,
                ModelDdlChange::CreateTable { .. } => unreachable!("validated above"),
            }
        }
        let existing_keys = entities
            .values()
            .filter_map(|entity| {
                let table = tables.get(&(entity.schema.as_deref()?, entity.name.as_str()))?;
                Some((entity.id, visible_keys(table, entity)))
            })
            .collect();
        oracle_change_plan(&document, changes, &existing_keys)
    }
}

impl OwnedScope {
    fn check_creation(
        &self,
        document: &ModelDefinition,
        entity: &crate::schema_model::ModelEntity,
    ) -> Result<()> {
        use crate::schema_model::ModelTableConstraint;
        if self.occupied_objects.contains(&entity.name) {
            return Err(format!("{} 테이블 이름이 이미 사용 중입니다.", entity.name));
        }
        let key_names = entity.primary_key_name.iter().map(String::as_str).chain(
            entity.constraints.iter().filter_map(|rule| match rule {
                ModelTableConstraint::Unique { name, .. } => name.as_deref(),
                _ => None,
            }),
        );
        for name in key_names.chain(entity.indexes.iter().map(|index| index.name.as_str())) {
            if self.occupied_indexes.contains(name) {
                return Err(format!("{name} 인덱스 이름이 이미 사용 중입니다."));
            }
        }
        for name in entity
            .primary_key_name
            .iter()
            .map(String::as_str)
            .chain(
                entity
                    .constraints
                    .iter()
                    .filter_map(ModelTableConstraint::name),
            )
            .chain(
                document
                    .relationships
                    .iter()
                    .filter(|link| link.source == entity.id)
                    .filter_map(|link| link.name.as_deref()),
            )
        {
            if self.occupied_constraints.contains(name) {
                return Err(format!("{name} 제약 이름이 이미 사용 중입니다."));
            }
        }
        Ok(())
    }

    fn check_drop(&self, table: &OracleDiagramTable, name: &str) -> Result<()> {
        if self
            .protected_indexes
            .get(&table.source.name)
            .is_some_and(|names| names.contains(name))
            || !table.table.indexes.iter().any(|item| item.name == name)
        {
            return Err(format!(
                "{name}은 교체·삭제를 지원하는 Oracle 일반 인덱스로 확인되지 않았습니다."
            ));
        }
        Ok(())
    }
}

fn visible_keys(
    table: &OracleDiagramTable,
    entity: &crate::schema_model::ModelEntity,
) -> Vec<Vec<Uuid>> {
    use crate::model_ddl::DdlConstraint;
    let columns = entity
        .columns
        .iter()
        .filter(|column| {
            table.table.columns.iter().any(|seen| {
                seen.name == column.name && same_type(&seen.declared_type, &column.data_type)
            })
        })
        .map(|column| (column.name.as_str(), column.id))
        .collect::<HashMap<_, _>>();
    let mut primary = table
        .table
        .columns
        .iter()
        .filter(|column| column.primary_key_position > 0)
        .collect::<Vec<_>>();
    primary.sort_by_key(|column| column.primary_key_position);
    let primary = (!table.unknown_primary_key && !primary.is_empty())
        .then(|| {
            primary
                .iter()
                .map(|column| columns.get(column.name.as_str()).copied())
                .collect::<Option<Vec<_>>>()
        })
        .flatten();
    primary
        .into_iter()
        .chain(table.table.constraints.iter().filter_map(|rule| {
            match rule {
                DdlConstraint::Unique { columns: names, .. } => names
                    .iter()
                    .map(|name| columns.get(name.as_str()).copied())
                    .collect(),
                _ => None,
            }
        }))
        .collect()
}

fn same_type(left: &str, right: &str) -> bool {
    let number = |value: &str| {
        let (name, args) = value.trim().strip_suffix(')')?.split_once('(')?;
        if !name.trim().eq_ignore_ascii_case("NUMBER") {
            return None;
        }
        let (precision, scale) = args.split_once(',').unwrap_or((args, "0"));
        let scale = scale.trim().parse::<i16>().ok()?;
        let precision = precision.trim();
        let precision = if precision == "*" {
            None
        } else {
            Some(precision.parse::<u16>().ok()?)
        };
        Some((precision, scale))
    };
    left.trim() == right.trim() || number(left).is_some_and(|left| number(right) == Some(left))
}

fn same_default(left: Option<&str>, right: Option<&str>) -> bool {
    let expression = |value: Option<&str>| {
        value
            .filter(|value| !value.trim().eq_ignore_ascii_case("NULL"))
            .and_then(|value| check_expression(value, ENGINE, engine_dialect(ENGINE)))
    };
    expression(left) == expression(right)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        model_ddl::{DdlIndex, DdlIndexColumn},
        schema_diagram::{DiagramColumn, DiagramTable},
        ForeignKeyInfo,
    };
    use serde_json::json;

    fn table() -> OracleDiagramTable {
        let column = |name: &str, data_type: &str, key, default: Option<&str>| DiagramColumn {
            name: name.into(),
            declared_type: data_type.into(),
            primary_key_position: key,
            not_null: key != 0,
            identity: None,
            snowflake_identity: None,
            comment: None,
            has_unmodeled_options: None,
            default_sql: default.map(str::to_owned),
        };
        OracleDiagramTable {
            id: 42,
            source: super::super::Source {
                schema: "App".into(),
                name: "Parent".into(),
            },
            label: "App.Parent".into(),
            ordinary_table: true,
            unmodeled_options: 0,
            unknown_primary_key: false,
            unknown_checks: false,
            reference_states: BTreeMap::new(),
            table: DiagramTable {
                name: "42".into(),
                columns: vec![
                    column("ID", "NUMBER(12,0)", 1, None),
                    column("NOTE", "VARCHAR2(60 CHAR)", 0, Some("'old'")),
                ],
                primary_key_name: Some("PK_PARENT".into()),
                constraints: Vec::new(),
                foreign_keys: vec![ForeignKeyInfo {
                    id: 1,
                    sequence: 0,
                    target_table: "42".into(),
                    from_column: "NOTE".into(),
                    to_column: Some("NOTE".into()),
                    on_delete: "NO ACTION".into(),
                    on_update: "NO ACTION".into(),
                    name: Some("FK_EXISTING".into()),
                }],
                indexes: ["IX_LINK", "IX_OLD"]
                    .into_iter()
                    .map(|name| DdlIndex {
                        name: name.into(),
                        unique: false,
                        columns: vec![DdlIndexColumn {
                            column: if name == "IX_LINK" { "NOTE" } else { "ID" }.into(),
                            descending: false,
                        }],
                        where_sql: None,
                        include: Vec::new(),
                    })
                    .collect(),
                unmodeled_unique_keys: 0,
                unmodeled_indexes: 0,
            },
        }
    }

    #[test]
    fn prepares_scoped_oracle_ddl_and_rejects_stale_or_unconfirmed_changes() {
        let (parent, child, id, note, extra, ref_id, index) = (
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
        );
        let doc = || {
            serde_json::from_value::<ModelDefinition>(json!({
          "format": 2, "kind": "physical", "engine": "oracle", "name": "Oracle change",
          "entities": [{"id": parent, "name": "Parent", "primary_key_name": "PK_PARENT", "columns": [
              {"id": id, "name": "ID", "data_type": "NUMBER(12)", "primary_key": true, "required": true},
              {"id": note, "name": "NOTE", "data_type": "VARCHAR2(60 CHAR)", "primary_key": false, "required": false},
              {"id": extra, "name": "EXTRA", "data_type": "VARCHAR2(20 CHAR)", "primary_key": false, "required": false}],
              "indexes": [{"id": index, "name": "IX_OLD", "unique": false, "columns": [{"column": extra, "descending": true}]}]},
            {"id": child, "schema": "App", "name": "Entry", "columns": [{"id": ref_id, "name": "PARENT_ID",
                "data_type": "NUMBER(12,0)", "primary_key": false, "required": false, "comment": "부모 참조"}]}],
          "relationships": [{"id": Uuid::new_v4(), "source": child, "target": parent, "name": "FK_PARENT", "cardinality": "many_to_one",
              "identifying": false, "optional": true, "fields": [{"source": ref_id, "target": id}]}]
        })).unwrap()
        };
        let live = table();
        let scope = OwnedScope {
            occupied_objects: BTreeSet::from(["Parent".into(), "OldView".into()]),
            occupied_indexes: BTreeSet::from([
                "PK_PARENT".into(),
                "IX_LINK".into(),
                "IX_OLD".into(),
            ]),
            occupied_constraints: BTreeSet::from(["PK_PARENT".into(), "FK_EXISTING".into()]),
            protected_indexes: BTreeMap::from([("Parent".into(), referencing_indexes(&live))]),
            hidden_columns: BTreeMap::from([(
                "Parent".into(),
                BTreeSet::from(["INVISIBLE".into()]),
            )]),
        };
        let mut baseline = OracleModelBaseline {
            tables: vec![live],
            scope: Some(scope),
            fingerprint: "before".into(),
        };
        let changes = [
            ModelDdlChange::CreateTable { entity: child },
            ModelDdlChange::AddColumn {
                entity: parent,
                column: extra,
            },
            ModelDdlChange::ChangeDefault {
                entity: parent,
                column: note,
            },
            ModelDdlChange::SetIndex {
                entity: parent,
                index,
                replace: true,
            },
        ];
        let sql = baseline
            .checked_change_sql("App", "before", doc(), &changes)
            .unwrap();
        let add = sql
            .find("ALTER TABLE \"App\".\"Parent\" ADD (\"EXTRA\" VARCHAR2(20 CHAR));")
            .unwrap();
        let drop = sql.find("DROP INDEX \"App\".\"IX_OLD\";").unwrap();
        let index_sql = sql
            .find("CREATE INDEX \"App\".\"IX_OLD\" ON \"App\".\"Parent\" (\"EXTRA\" DESC);")
            .unwrap();
        assert!(add < drop && drop < index_sql);
        assert!(sql.contains("ALTER TABLE \"App\".\"Parent\" MODIFY (\"NOTE\" DEFAULT NULL);"));
        let create = sql.find("CREATE TABLE \"App\".\"Entry\"").unwrap();
        let foreign = sql.find("ALTER TABLE \"App\".\"Entry\" ADD CONSTRAINT \"FK_PARENT\" FOREIGN KEY (\"PARENT_ID\") REFERENCES \"App\".\"Parent\" (\"ID\");").unwrap();
        assert!(create < foreign);
        assert!(sql.contains("COMMENT ON COLUMN \"App\".\"Entry\".\"PARENT_ID\" IS '부모 참조'"));
        let plan = baseline
            .checked_change_plan("App", "before", doc(), &changes)
            .unwrap();
        let clear_default = plan
            .steps
            .iter()
            .find(|step| {
                matches!(
                    step.effect,
                    crate::model_ddl_export::OracleDdlEffect::Default { .. }
                )
            })
            .unwrap();
        assert!(!baseline.verifies("App", clear_default, Some(42)));
        baseline.tables[0].table.columns[1].default_sql = Some("NULL".into());
        assert!(baseline.verifies("App", clear_default, Some(42)));
        assert!(!baseline.verifies("App", clear_default, Some(41)));
        assert!(baseline
            .checked_change_sql("App", "stale", doc(), &changes)
            .unwrap_err()
            .contains("다시 비교"));
        assert!(baseline
            .checked_change_sql("App", "before", doc(), &changes[3..])
            .unwrap_err()
            .contains("열 추가"));
        assert!(baseline
            .checked_change_sql(
                "App",
                "before",
                doc(),
                &[ModelDdlChange::DropIndex {
                    entity: parent,
                    name: "IX_LINK".into()
                }]
            )
            .is_err());
        let mut invisible = doc();
        invisible.entities[0].columns[2].name = "INVISIBLE".into();
        assert!(baseline
            .checked_change_sql("App", "before", invisible, &changes[1..2])
            .unwrap_err()
            .contains("이미 사용 중"));
        baseline.tables[0].unknown_primary_key = true;
        assert!(baseline
            .checked_change_sql("App", "before", doc(), &changes[..1])
            .unwrap_err()
            .contains("전체 기본 키"));
        baseline.scope = None;
        assert!(baseline
            .checked_change_sql("App", "before", doc(), &changes)
            .unwrap_err()
            .contains("소유"));
    }
}
