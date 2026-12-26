//! Row-to-row navigation. Every driver resolves the full mapping again on the
//! same connection that reads the page, before interpolating any identifier.
use crate::{foreign_key_picker::MAX_PARTS, Cell, ForeignKeyValue, Result};
use serde::{Deserialize, Serialize};

pub const PAGE_SIZE: usize = 50;
pub const MAX_COLUMNS: usize = 64;

// Keep the key needed for navigation, but do not pull secret-like columns
// into a related preview just because the account can read the whole table.
pub(crate) fn preview_column(name: &str, keys: &[String]) -> bool {
    if keys.iter().any(|key| key == name) {
        !crate::column_mask::ColumnMask::current().matches(name)
    } else {
        crate::foreign_key_picker::label_rank(name).is_some()
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Relation {
    pub id: String,
    pub direction: String,
    pub schema: String,
    pub table: String,
    pub object: Option<i64>,
    pub columns: Vec<String>,
    pub target_columns: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RelationInput {
    pub relation: Relation,
    pub values: Vec<ForeignKeyValue>,
    pub page: u32,
}

impl RelationInput {
    pub fn validate(&self) -> Result<()> {
        let relation = &self.relation;
        let invalid = |name: &str| name.is_empty() || name.len() > 1024 || name.contains('\0');
        let bad_columns = |names: &[String]| {
            names
                .iter()
                .enumerate()
                .any(|(i, name)| invalid(name) || names[..i].contains(name))
        };
        if !matches!(relation.direction.as_str(), "parent" | "child")
            || relation.id.is_empty()
            || relation.id.len() > 4096
            || relation.id.contains('\0')
            || invalid(&relation.schema)
            || invalid(&relation.table)
            || relation
                .object
                .is_some_and(|oid| !(1..=u32::MAX as i64).contains(&oid))
            || !(1..=MAX_PARTS).contains(&relation.columns.len())
            || self.values.len() != relation.columns.len()
            || relation.columns.len() != relation.target_columns.len()
            || bad_columns(&relation.columns)
            || bad_columns(&relation.target_columns)
        {
            return Err("참조 관계가 올바르지 않습니다. 관계 목록을 다시 불러오세요.".into());
        }
        if crate::column_mask::ColumnMask::current()
            .any(relation.columns.iter().chain(&relation.target_columns).map(String::as_str))
        {
            return Err("마스킹한 키를 사용하는 참조 행은 조회할 수 없습니다.".into());
        }
        if self.page > 100_000 {
            return Err("관련 행의 조회 범위를 초과했습니다.".into());
        }
        for value in &self.values {
            value.validate()?;
            let valid = match value.kind.as_str() {
                "integer" => value.value.parse::<i64>().is_ok(),
                "real" => value.value.parse::<f64>().is_ok_and(f64::is_finite),
                "text" => true,
                _ => false,
            };
            if !valid {
                return Err("원본 키 값을 확인할 수 없습니다. 표를 새로 고치세요.".into());
            }
        }
        Ok(())
    }
}

#[derive(Debug, Default, Serialize)]
pub struct RelatedPage {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<Cell>>,
    pub has_next: bool,
    pub more_columns: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request() -> RelationInput {
        RelationInput {
            relation: Relation {
                id: "child:4:주문".into(),
                direction: "child".into(),
                schema: "main".into(),
                table: "주문".into(),
                object: None,
                columns: vec!["tenant".into(), "number".into()],
                target_columns: vec!["t".into(), "ref".into()],
            },
            values: vec![
                ForeignKeyValue {
                    kind: "text".into(),
                    value: "".into(),
                },
                ForeignKeyValue {
                    kind: "text".into(),
                    value: "18446744073709551615".into(),
                },
            ],
            page: 0,
        }
    }

    #[test]
    fn validates_shape_and_bounds_for_both_directions() {
        let mut input = request();
        input.validate().unwrap();
        input.relation.direction = "parent".into();
        input.page = 100_000;
        input.validate().unwrap();
        input.page += 1;
        assert!(input.validate().is_err());
        let mut input = request();
        input.relation.target_columns[1] = "t".into();
        assert!(input.validate().is_err());
        let mut input = request();
        input.values.pop();
        assert!(input.validate().is_err());
        let mut input = request();
        input.relation.direction = "lateral".into();
        assert!(input.validate().is_err());
    }

    #[test]
    fn never_coerces_partial_keys_or_nonfinite_sqlite_numbers() {
        for (kind, value) in [
            ("null", "NULL"),
            ("blob", "dead"),
            ("text", "ok\0bad"),
            ("real", "NaN"),
            ("real", "1e999"),
            ("integer", "9223372036854775808"),
        ] {
            let mut input = request();
            input.values[0] = ForeignKeyValue {
                kind: kind.into(),
                value: value.into(),
            };
            assert!(input.validate().is_err());
        }
    }
}
