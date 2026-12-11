use crate::schema_model::{ModelEntity, ModelTableConstraint};
use std::collections::HashMap;

#[derive(PartialEq, Eq)]
pub(crate) enum ConstraintKind {
    Unique(Vec<String>),
    Check,
}

pub(crate) struct CreatedConstraint {
    pub(crate) name: Option<String>,
    pub(crate) kind: ConstraintKind,
}

pub(super) fn expected(entity: &ModelEntity) -> Vec<CreatedConstraint> {
    let names: HashMap<_, _> = entity
        .columns
        .iter()
        .map(|column| (column.id, &column.name))
        .collect();
    entity
        .constraints
        .iter()
        .map(|rule| CreatedConstraint {
            name: rule.name().map(str::to_owned),
            kind: match rule {
                ModelTableConstraint::Unique { columns, .. } => {
                    ConstraintKind::Unique(columns.iter().map(|id| names[id].clone()).collect())
                }
                ModelTableConstraint::Check { .. } => ConstraintKind::Check,
            },
        })
        .collect()
}

pub(crate) fn constraints_match(
    expected: &[CreatedConstraint],
    mut catalog: Vec<CreatedConstraint>,
) -> bool {
    if expected.len() != catalog.len() {
        return false;
    }
    let ordered = expected
        .iter()
        .filter(|rule| rule.name.is_some())
        .chain(expected.iter().filter(|rule| rule.name.is_none()));
    for rule in ordered {
        let Some(index) = catalog.iter().position(|actual| {
            rule.kind == actual.kind
                && rule
                    .name
                    .as_ref()
                    .is_none_or(|name| actual.name.as_ref() == Some(name))
        }) else {
            return false;
        };
        catalog.swap_remove(index);
    }
    true
}
