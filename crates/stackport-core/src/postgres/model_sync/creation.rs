use super::super::{
    diagram::{action, CreationScope},
    session::{field, pg_error},
};
use crate::{
    model_ddl_export::{constraints_match, ConstraintKind, CreatedConstraint, PostgresModelCreate},
    schema_model::ModelIdentity,
    Result,
};
use std::collections::{BTreeMap, BTreeSet};
use tokio_postgres::Transaction;

type TableName = (String, String);

pub(super) struct CreationPlan {
    pub(super) tables: Vec<PostgresModelCreate>,
    schemas: BTreeMap<String, u32>,
    references: BTreeMap<TableName, Reference>,
}

#[derive(PartialEq, Eq)]
struct Reference {
    oid: u32,
    columns: BTreeMap<String, i16>,
    keys: BTreeMap<Vec<i16>, BTreeSet<u32>>,
}

impl CreationPlan {
    pub(super) fn new(tables: Vec<PostgresModelCreate>, scopes: &[CreationScope]) -> Result<Self> {
        let mut schemas = BTreeMap::new();
        for table in &tables {
            let scope = scopes.iter().find(|scope| scope.name == table.schema).ok_or_else(|| {
                format!("{}을 만들려면 비교한 PostgreSQL 스키마의 USAGE와 CREATE 권한이 필요합니다.", table.label)
            })?;
            if scope.occupied_names.contains(&table.table) {
                return Err(format!(
                    "{} 이름을 사용하는 객체가 이미 있습니다.",
                    table.label
                ));
            }
            schemas.insert(scope.name.clone(), scope.id);
        }
        Ok(Self {
            tables,
            schemas,
            references: BTreeMap::new(),
        })
    }

    pub(super) async fn prepare(&mut self, tx: &Transaction<'_>) -> Result<()> {
        self.check_destinations(tx).await?;
        self.references = self.read_references(tx).await?;
        Ok(())
    }

    pub(super) async fn recheck(&self, tx: &Transaction<'_>) -> Result<()> {
        self.check_destinations(tx).await?;
        if self.read_references(tx).await? != self.references {
            return Err(
                "PostgreSQL 외래 키가 참조하는 테이블이나 열이 변경되었습니다. 다시 비교하세요."
                    .into(),
            );
        }
        Ok(())
    }

    async fn check_destinations(&self, tx: &Transaction<'_>) -> Result<()> {
        for table in &self.tables {
            let index_names: Vec<&str> = table.indexes.iter().map(|index| index.name.as_str())
                .chain(table.primary_name.as_deref())
                .chain(table.constraints.iter().filter_map(|rule| match &rule.kind {
                    ConstraintKind::Unique(_) => rule.name.as_deref(),
                    ConstraintKind::Check => None,
                })).collect();
            let row = tx.query_opt(
                "SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_class c WHERE c.relnamespace = n.oid AND c.relname = $3)
                     OR EXISTS(SELECT 1 FROM pg_catalog.pg_type t WHERE t.typnamespace = n.oid AND t.typname = $3),
                     EXISTS(SELECT 1 FROM pg_catalog.pg_class c WHERE c.relnamespace = n.oid AND c.relname::text = ANY($4::text[]))
                 FROM pg_catalog.pg_namespace n WHERE n.oid = $1 AND n.nspname = $2
                   AND pg_catalog.has_schema_privilege(n.oid, 'USAGE') AND pg_catalog.has_schema_privilege(n.oid, 'CREATE')",
                &[&self.schemas[&table.schema], &table.schema, &table.table, &index_names],
            ).await.map_err(pg_error)?.ok_or_else(|| {
                format!("{}의 대상 스키마나 CREATE 권한이 변경되었습니다. 다시 비교하세요.", table.label)
            })?;
            if field::<bool>(&row, 0)? || field::<bool>(&row, 1)? {
                return Err(format!(
                    "{}의 테이블 또는 인덱스 이름이 이미 사용 중입니다. 다시 비교하세요.",
                    table.label
                ));
            }
        }
        Ok(())
    }

    async fn read_references(
        &self,
        tx: &Transaction<'_>,
    ) -> Result<BTreeMap<TableName, Reference>> {
        let selected: BTreeSet<_> = self
            .tables
            .iter()
            .map(|table| (table.schema.clone(), table.table.clone()))
            .collect();
        let mut needed = BTreeMap::<TableName, BTreeSet<Vec<String>>>::new();
        for key in self.tables.iter().flat_map(|table| &table.foreign_keys) {
            if !selected.contains(&key.target) {
                let mut columns = key.to.clone();
                columns.sort();
                needed
                    .entry(key.target.clone())
                    .or_default()
                    .insert(columns);
            }
        }
        let mut dependencies = BTreeMap::new();
        for ((schema, table), keys) in needed {
            let columns: Vec<_> = keys.iter().flatten().collect::<BTreeSet<_>>().into_iter().collect();
            let rows = tx
                .query(
                    "SELECT c.oid, a.attname::text, a.attnum
                 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                 JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
                 WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r','p')
                   AND a.attnum > 0 AND NOT a.attisdropped AND a.attname::text = ANY($3::text[])
                   AND pg_catalog.has_schema_privilege(n.oid, 'USAGE')
                   AND pg_catalog.has_column_privilege(c.oid, a.attnum, 'REFERENCES')",
                    &[&schema, &table, &columns],
                )
                .await
                .map_err(pg_error)?;
            let Some(first) = rows.first().filter(|_| rows.len() == columns.len()) else {
                return Err(format!("{schema}.{table}의 참조 열과 REFERENCES 권한을 확인하세요. 아직 만들지 않은 테이블은 함께 선택하세요."));
            };
            let oid: u32 = field(first, 0)?;
            let columns = rows.iter().map(|row| Ok((field::<String>(row, 1)?, field::<i16>(row, 2)?))).collect::<Result<BTreeMap<_, _>>>()?;
            let mut matched: BTreeMap<_, BTreeSet<u32>> = keys.into_iter().map(|key| {
                let mut numbers: Vec<_> = key.iter().map(|column| columns[column]).collect();
                numbers.sort_unstable();
                (numbers, BTreeSet::new())
            }).collect();
            let indexes = tx.query(
                "SELECT i.indexrelid, ARRAY(SELECT part.number
                      FROM pg_catalog.unnest(i.indkey::smallint[]) WITH ORDINALITY AS part(number, position)
                      WHERE part.position <= i.indnkeyatts ORDER BY part.number)
                 FROM pg_catalog.pg_index i WHERE i.indrelid = $1 AND i.indisunique AND i.indimmediate
                   AND i.indisvalid AND i.indisready AND i.indislive AND i.indpred IS NULL AND i.indexprs IS NULL",
                &[&oid],
            ).await.map_err(pg_error)?;
            for row in &indexes {
                if let Some(candidates) = matched.get_mut(&field::<Vec<i16>>(row, 1)?) {
                    candidates.insert(field(row, 0)?);
                }
            }
            if matched.values().any(BTreeSet::is_empty) {
                return Err(format!("{schema}.{table}에 참조할 열 전체를 포함하는 유효한 기본 키나 UNIQUE 키가 없습니다. 다시 비교하세요."));
            }
            let reference = Reference { oid, columns, keys: matched };
            dependencies.insert((schema, table), reference);
        }
        Ok(dependencies)
    }

    pub(super) async fn verify(&self, tx: &Transaction<'_>) -> Result<()> {
        let mut created = BTreeMap::new();
        for table in &self.tables {
            let row = tx.query_opt(
                "SELECT oid FROM pg_catalog.pg_class WHERE relnamespace = $1 AND relname = $2 AND relkind = 'r'",
                &[&self.schemas[&table.schema], &table.table],
            ).await.map_err(pg_error)?.ok_or_else(|| format!("{}의 생성 결과를 대상 스키마에서 찾을 수 없습니다.", table.label))?;
            created.insert(
                (table.schema.clone(), table.table.clone()),
                field::<u32>(&row, 0)?,
            );
        }
        for table in &self.tables {
            let id = created[&(table.schema.clone(), table.table.clone())];
            let rows = tx.query(
                "SELECT a.attname::text, a.attnotnull, a.atthasdef, COALESCE(array_position(pk.conkey, a.attnum), 0),
                    pg_catalog.col_description(a.attrelid, a.attnum), pk.conname::text, a.attidentity::text
                 FROM pg_catalog.pg_attribute a LEFT JOIN pg_catalog.pg_constraint pk ON pk.conrelid = a.attrelid AND pk.contype = 'p'
                 WHERE a.attrelid = $1 AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum",
                &[&id],
            ).await.map_err(pg_error)?;
            let mut valid = rows.len() == table.columns.len();
            for (row, column) in rows.iter().zip(&table.columns) {
                let name = field::<String>(row, 0)?;
                let not_null = field::<bool>(row, 1)?;
                let has_default = field::<bool>(row, 2)?;
                let position = field::<i32>(row, 3)?;
                let comment = field::<Option<String>>(row, 4)?;
                let primary = field::<Option<String>>(row, 5)?;
                let identity = ModelIdentity::from_postgres(&field::<String>(row, 6)?);
                valid &= name == column.name
                    && not_null == column.not_null
                    && identity == column.identity
                    && column
                        .has_default
                        .is_none_or(|expected| expected == has_default)
                    && position == column.primary_position
                    && comment == column.comment
                    && table
                        .primary_name
                        .as_ref()
                        .is_none_or(|name| primary.as_ref() == Some(name));
            }
            if !valid {
                return Err(format!(
                    "{}의 열 또는 기본 키가 검토한 정의와 일치하지 않습니다.",
                    table.label
                ));
            }
            verify_table_constraints(tx, id, table).await?;
            verify_indexes(tx, id, table).await?;
            self.verify_keys(tx, id, table, &created).await?;
        }
        Ok(())
    }

    async fn verify_keys(
        &self,
        tx: &Transaction<'_>,
        id: u32,
        table: &PostgresModelCreate,
        created: &BTreeMap<TableName, u32>,
    ) -> Result<()> {
        let rows = tx.query(
            "SELECT k.confrelid, k.conname::text, k.confdeltype, k.confupdtype, k.confkey,
                ARRAY(SELECT a.attname::text FROM unnest(k.conkey) WITH ORDINALITY AS cols(number, pos)
                      JOIN pg_catalog.pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = cols.number ORDER BY cols.pos),
                ARRAY(SELECT a.attname::text FROM unnest(k.confkey) WITH ORDINALITY AS cols(number, pos)
                      JOIN pg_catalog.pg_attribute a ON a.attrelid = k.confrelid AND a.attnum = cols.number ORDER BY cols.pos), k.convalidated, k.conindid
             FROM pg_catalog.pg_constraint k WHERE k.conrelid = $1 AND k.contype = 'f'",
            &[&id],
        ).await.map_err(pg_error)?;
        let mut expected: Vec<_> = table.foreign_keys.iter().collect();
        for row in &rows {
            let oid = field::<u32>(row, 0)?;
            let name = field::<String>(row, 1)?;
            let delete = action(field(row, 2)?);
            let update = action(field(row, 3)?);
            let numbers = field::<Vec<i16>>(row, 4)?;
            let from = field::<Vec<String>>(row, 5)?;
            let to = field::<Vec<String>>(row, 6)?;
            let validated = field::<bool>(row, 7)?;
            let referenced_index: u32 = field(row, 8)?;
            let mut key_columns = numbers.clone();
            key_columns.sort_unstable();
            let found = expected.iter().position(|key| {
                let target_matches =
                    if let Some(created) = created.get(&key.target) {
                        *created == oid
                    } else {
                        self.references.get(&key.target).is_some_and(|target| {
                            target.oid == oid
                                && target.keys.get(&key_columns).is_some_and(|keys| keys.contains(&referenced_index))
                                && key.to.len() == numbers.len()
                                && key.to.iter().zip(&numbers).all(|(column, number)| {
                                    target.columns.get(column) == Some(number)
                                })
                        })
                    };
                validated
                    && target_matches
                    && key.from == from
                    && key.to == to
                    && key.on_delete == delete
                    && key.on_update == update
                    && key.name.as_ref().is_none_or(|expected| expected == &name)
            });
            if let Some(index) = found {
                expected.swap_remove(index);
            } else {
                return Err(format!(
                    "{}의 외래 키가 검토한 정의와 일치하지 않습니다.",
                    table.label
                ));
            }
        }
        if !expected.is_empty() {
            return Err(format!(
                "{}의 외래 키가 검토한 정의와 일치하지 않습니다.",
                table.label
            ));
        }
        Ok(())
    }
}

async fn verify_indexes(tx: &Transaction<'_>, id: u32, table: &PostgresModelCreate) -> Result<()> {
    if table.indexes.is_empty() {
        return Ok(());
    }
    let names: Vec<_> = table.indexes.iter().map(|index| index.name.as_str()).collect();
    let rows = tx.query(
        "SELECT r.relname::text, i.indisunique, i.indpred IS NOT NULL,
                 i.indisvalid AND i.indisready AND m.amname = 'btree' AND i.indnkeyatts = i.indnatts,
                 ARRAY(SELECT a.attname::text FROM unnest(i.indkey::smallint[]) WITH ORDINALITY AS cols(number, pos)
                       JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = cols.number ORDER BY cols.pos),
                 ARRAY(SELECT (value::int & 1) = 1 FROM unnest(i.indoption::smallint[]) WITH ORDINALITY AS opts(value, pos) ORDER BY pos)
         FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class r ON r.oid = i.indexrelid
         JOIN pg_catalog.pg_am m ON m.oid = r.relam
         WHERE i.indrelid = $1 AND r.relname::text = ANY($2::text[])", &[&id, &names],
    ).await.map_err(pg_error)?;
    let mismatch = || format!("{}의 인덱스가 검토한 정의와 일치하지 않습니다.", table.label);
    if rows.len() != table.indexes.len() {
        return Err(mismatch());
    }
    for row in &rows {
        let name: String = field(row, 0)?;
        let index = table.indexes.iter().find(|index| index.name == name).ok_or_else(mismatch)?;
        let columns: Vec<String> = field(row, 4)?;
        let ordering: Vec<bool> = field(row, 5)?;
        if field::<bool>(row, 1)? != index.unique || field::<bool>(row, 2)? != index.partial
            || !field::<bool>(row, 3)? || columns.len() != index.columns.len() || ordering.len() != index.columns.len()
            || !columns.into_iter().zip(ordering).eq(index.columns.iter().cloned())
        {
            return Err(mismatch());
        }
    }
    Ok(())
}

async fn verify_table_constraints(
    tx: &Transaction<'_>,
    id: u32,
    table: &PostgresModelCreate,
) -> Result<()> {
    if table.constraints.is_empty() {
        return Ok(());
    }
    let rows = tx.query(
        "SELECT c.conname::text, c.contype::text,
            ARRAY(SELECT a.attname::text FROM unnest(c.conkey) WITH ORDINALITY AS cols(number, pos)
                 JOIN pg_catalog.pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = cols.number ORDER BY cols.pos)
         FROM pg_catalog.pg_constraint c WHERE c.conrelid = $1 AND c.contype IN ('u','c') AND c.convalidated",
        &[&id],
    ).await.map_err(pg_error)?;
    let actual = rows
        .iter()
        .map(|row| {
            let kind = match field::<String>(row, 1)?.as_str() {
                "u" => ConstraintKind::Unique(field(row, 2)?),
                "c" => ConstraintKind::Check,
                _ => return Err("서버가 알 수 없는 제약 조건을 반환했습니다.".into()),
            };
            Ok(CreatedConstraint {
                name: Some(field(row, 0)?),
                kind,
            })
        })
        .collect::<Result<Vec<_>>>()?;
    if !constraints_match(&table.constraints, actual) {
        return Err(format!(
            "{}의 UNIQUE 또는 CHECK 제약이 검토한 정의와 일치하지 않습니다.",
            table.label
        ));
    }
    Ok(())
}
