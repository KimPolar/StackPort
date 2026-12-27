//! Typed calculation definitions only. Saved layouts never contain evaluated rows.
use super::{plain_text, Result};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

const INVALID: &str = "계산 필드의 이름, 계산 방식과 참조 열을 확인하세요.";

// Externally tagged operands have exactly one key, either column or literal.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Operand {
    Column(usize),
    Literal(String),
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Arithmetic {
    Add,
    Subtract,
    Multiply,
    Divide,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Comparison {
    Eq,
    Ne,
    Lt,
    Lte,
    Gt,
    Gte,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DatePart {
    Year,
    Quarter,
    Month,
    Day,
    Weekday,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Format {
    Number,
    Text,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Rollup {
    Sum,
    Mean,
    Min,
    Max,
    Count,
    Distinct,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum CalculatedField {
    Math {
        name: String,
        column: usize,
        op: Arithmetic,
        operand: Operand,
    },
    Condition {
        name: String,
        column: usize,
        op: Comparison,
        operand: Operand,
        yes: String,
        no: String,
    },
    Date {
        name: String,
        column: usize,
        part: DatePart,
    },
    Convert {
        name: String,
        column: usize,
        format: Format,
    },
    Window {
        name: String,
        column: usize,
        rollup: Rollup,
        #[serde(deserialize_with = "Option::deserialize")]
        partition: Option<usize>,
    },
}

impl Operand {
    fn reference(&self, divisor: bool) -> Result<Option<usize>> {
        match self {
            Self::Column(column) => Ok(Some(*column)),
            Self::Literal(value) => {
                let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
                let unsigned = value.strip_prefix('-').unwrap_or(value);
                let decimal = value.len() <= 64
                    && match unsigned.split_once('.') {
                        Some((whole, fraction)) => digits(whole) && digits(fraction),
                        None => digits(unsigned),
                    };
                if !decimal || (divisor && !unsigned.bytes().any(|b| matches!(b, b'1'..=b'9'))) {
                    return Err(INVALID.into());
                }
                Ok(None)
            }
        }
    }
}

fn label(value: &str) -> bool {
    !value.is_empty() && value.trim() == value && plain_text(value, 48)
}

pub(super) fn validate(
    fields: &[CalculatedField],
    sources: usize,
    used: &mut HashSet<usize>,
) -> Result<HashSet<usize>> {
    if fields.len() > 12 {
        return Err(INVALID.into());
    }
    let mut names = HashSet::new();
    // Source fingerprints carry no type information. Only calculated outputs
    // are known to be text before a fresh result is read.
    let mut text = HashSet::new();
    for (position, field) in fields.iter().enumerate() {
        let (name, column, other) = match field {
            CalculatedField::Math {
                name,
                column,
                op,
                operand,
            } => (
                name,
                *column,
                operand.reference(matches!(op, Arithmetic::Divide))?,
            ),
            CalculatedField::Condition {
                name,
                column,
                operand,
                yes,
                no,
                ..
            } => {
                if !label(yes) || !label(no) || yes == no {
                    return Err(INVALID.into());
                }
                (name, *column, operand.reference(false)?)
            }
            CalculatedField::Window {
                name,
                column,
                partition,
                ..
            } => (name, *column, *partition),
            CalculatedField::Date { name, column, .. }
            | CalculatedField::Convert { name, column, .. } => (name, *column, None),
        };
        // Original columns precede calculations, which may only depend on
        // earlier entries. This ordering also rules out indirect cycles.
        let available = sources + position;
        if !label(name)
            || !names.insert(name)
            || column >= available
            || other.is_some_and(|i| i >= available)
        {
            return Err(INVALID.into());
        }
        match field {
            CalculatedField::Math { .. } | CalculatedField::Condition { .. } => {
                if text.contains(&column) || other.is_some_and(|i| text.contains(&i)) {
                    return Err(INVALID.into());
                }
            }
            CalculatedField::Window {
                rollup: Rollup::Sum | Rollup::Mean | Rollup::Min | Rollup::Max,
                ..
            } if text.contains(&column) => return Err(INVALID.into()),
            _ => {}
        }
        if matches!(
            field,
            CalculatedField::Condition { .. }
                | CalculatedField::Date { .. }
                | CalculatedField::Convert {
                    format: Format::Text,
                    ..
                }
        ) {
            text.insert(available);
        }
        used.insert(column);
        used.extend(other);
    }
    Ok(text)
}
