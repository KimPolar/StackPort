use super::{same_default, same_type, OracleDiagramTable, OracleModelBaseline};
use crate::{
    model_ddl::DdlConstraint,
    model_ddl_export::{
        constraints_match, ConstraintKind, CreatedConstraint, OracleColumnShape, OracleDdlEffect,
        OracleDdlStep,
    },
    schema_diagram::DiagramColumn,
};
use std::collections::BTreeMap;

impl OracleModelBaseline {
    pub(super) fn table(&self, schema: &str, name: &str) -> Option<&OracleDiagramTable> {
        self.tables
            .iter()
            .find(|table| table.source.schema == schema && table.source.name == name)
    }

    pub(super) fn verifies(
        &self,
        schema: &str,
        step: &OracleDdlStep,
        previous_id: Option<i64>,
    ) -> bool {
        let Some(table) = self.table(schema, &step.table) else {
            return false;
        };
        if previous_id.is_some_and(|id| id != table.id) {
            return false;
        }
        let column = |name: &str| {
            table
                .table
                .columns
                .iter()
                .find(|column| column.name == name)
        };
        match &step.effect {
            OracleDdlEffect::CreateTable {
                columns,
                primary,
                primary_name,
                constraints,
            } => {
                let mut observed_primary = table
                    .table
                    .columns
                    .iter()
                    .filter(|column| column.primary_key_position > 0)
                    .collect::<Vec<_>>();
                observed_primary.sort_by_key(|column| column.primary_key_position);
                let observed_constraints = table
                    .table
                    .constraints
                    .iter()
                    .map(|rule| match rule {
                        DdlConstraint::Unique { name, columns } => CreatedConstraint {
                            name: name.clone(),
                            kind: ConstraintKind::Unique(columns.clone()),
                        },
                        DdlConstraint::Check { name, .. } => CreatedConstraint {
                            name: name.clone(),
                            kind: ConstraintKind::Check,
                        },
                    })
                    .collect();
                table.table.columns.len() == columns.len()
                    && columns
                        .iter()
                        .zip(&table.table.columns)
                        .all(|(expected, actual)| column_matches(actual, expected))
                    && observed_primary
                        .iter()
                        .map(|column| &column.name)
                        .eq(primary)
                    && primary_name
                        .as_ref()
                        .is_none_or(|name| table.table.primary_key_name.as_ref() == Some(name))
                    && !table.unknown_primary_key
                    && !table.unknown_checks
                    && table.table.unmodeled_unique_keys == 0
                    && constraints_match(constraints, observed_constraints)
            }
            OracleDdlEffect::AddColumn(expected) => {
                column(&expected.name).is_some_and(|actual| column_matches(actual, expected))
            }
            OracleDdlEffect::Default {
                column: name,
                value,
            } => column(name).is_some_and(|actual| {
                !actual.has_unmodeled_options.unwrap_or(false)
                    && same_default(actual.default_sql.as_deref(), value.as_deref())
            }),
            OracleDdlEffect::CreateIndex(expected) => table.table.indexes.contains(expected),
            OracleDdlEffect::DropIndex(name) => self
                .scope
                .as_ref()
                .is_some_and(|scope| !scope.occupied_indexes.contains(name)),
            OracleDdlEffect::ForeignKey {
                name,
                target_schema,
                target_table,
                columns,
                on_delete,
            } => {
                let Some(target) = self.table(target_schema, target_table) else {
                    return false;
                };
                let mut keys = BTreeMap::<_, Vec<_>>::new();
                for key in &table.table.foreign_keys {
                    if key.target_table == target.table.name
                        && &key.on_delete == on_delete
                        && name
                            .as_ref()
                            .is_none_or(|name| key.name.as_ref() == Some(name))
                        && table.reference_states.get(&key.id).is_some_and(|state| {
                            !state.disabled && state.validated && !state.unmodeled
                        })
                    {
                        keys.entry(key.id).or_default().push(key);
                    }
                }
                keys.values_mut().any(|fields| {
                    fields.sort_by_key(|key| key.sequence);
                    fields.len() == columns.len()
                        && fields.iter().zip(columns).all(|(field, (source, target))| {
                            &field.from_column == source && field.to_column.as_ref() == Some(target)
                        })
                })
            }
            OracleDdlEffect::Comment { column: name, text } => {
                column(name).is_some_and(|actual| actual.comment.as_deref().unwrap_or("") == text)
            }
        }
    }
}

fn column_matches(actual: &DiagramColumn, expected: &OracleColumnShape) -> bool {
    actual.name == expected.name
        && actual.not_null == expected.required
        && actual.identity == expected.identity
        && type_matches(&actual.declared_type, &expected.data_type)
        && same_default(
            actual.default_sql.as_deref(),
            expected.default_sql.as_deref(),
        )
}

fn type_matches(actual: &str, expected: &str) -> bool {
    if same_type(actual, expected) {
        return true;
    }
    if actual.contains('"') || expected.contains('"') {
        return false;
    }
    let compact = |value: &str| {
        value
            .split_whitespace()
            .collect::<String>()
            .to_ascii_uppercase()
    };
    let actual = compact(actual);
    let mut expected = compact(expected);
    if matches!(expected.as_str(), "INT" | "INTEGER" | "SMALLINT") {
        expected = "NUMBER(38,0)".into();
    } else if let Some((base, args)) = expected.split_once('(') {
        if matches!(base, "DEC" | "DECIMAL" | "NUMERIC") {
            expected = format!("NUMBER({args}");
        }
    }
    if same_type(&actual, &expected) {
        return true;
    }
    // A character length without a unit takes the execution session's length semantics.
    (expected.starts_with("VARCHAR2(") || expected.starts_with("CHAR("))
        && actual
            .strip_suffix("BYTE)")
            .or_else(|| actual.strip_suffix("CHAR)"))
            .is_some_and(|prefix| expected == format!("{prefix})"))
}
