//! SQL clauses for database object browsers. Identifiers come from a schema snapshot,
//! operators are fixed, and filter values are bound separately.

use super::{quote_identifier, Result, Store};
use rusqlite::{types::Value, Connection};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

#[derive(Deserialize)]
pub struct TableQuery {
    object: String,
    #[serde(flatten)]
    clauses: TableQueryClauses,
}

#[derive(Default, Deserialize, Serialize)]
pub struct TableQueryClauses {
    filters: Vec<Filter>,
    conjunction: Conjunction,
    sort: Vec<Sort>,
}

#[derive(Deserialize, Serialize)]
struct Filter {
    column: String,
    condition: Condition,
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum Condition {
    Eq { value: FilterValue },
    Ne { value: FilterValue },
    Lt { value: FilterValue },
    Le { value: FilterValue },
    Gt { value: FilterValue },
    Ge { value: FilterValue },
    Between { from: FilterValue, to: FilterValue },
    Contains { value: String },
    IsNull,
    IsNotNull,
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "kind", content = "value", rename_all = "snake_case")]
pub(crate) enum FilterValue {
    Text(String),
    Date(String),
    Integer(String),
    Real(String),
}

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Conjunction {
    #[default]
    All,
    Any,
}

#[derive(Deserialize, Serialize)]
struct Sort {
    column: String,
    direction: SortDirection,
    nulls: NullOrder,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum SortDirection {
    Asc,
    Desc,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum NullOrder {
    Default,
    First,
    Last,
}

pub(crate) enum TableQueryDialect {
    Sqlite,
    Postgres,
    Mysql,
    SqlServer,
    Oracle,
    Snowflake,
}

pub(crate) enum FilterOperand {
    Comparison,
    Contains,
}

impl TableQueryDialect {
    fn identifier(&self, name: &str) -> String {
        match self {
            Self::Mysql => crate::mysql::quoted(name),
            Self::SqlServer => format!("[{}]", name.replace(']', "]]")),
            Self::Sqlite | Self::Postgres | Self::Oracle | Self::Snowflake => {
                quote_identifier(name)
            }
        }
    }

    fn contains(&self, column: &str, parameter: &str) -> String {
        match self {
            Self::Sqlite => format!("instr({column}, {parameter}) > 0"),
            Self::Postgres => {
                format!("pg_catalog.strpos({column}::pg_catalog.text, {parameter}) > 0")
            }
            Self::Mysql => format!("LOCATE({parameter}, {column}) > 0"),
            Self::SqlServer => {
                format!("CHARINDEX({parameter}, CONVERT(nvarchar(max), {column})) > 0")
            }
            Self::Oracle => format!("INSTR({column}, {parameter}) > 0"),
            Self::Snowflake => format!("CONTAINS({column}, {parameter})"),
        }
    }

    fn order(&self, column: &str, direction: &str, nulls: &NullOrder) -> String {
        match (self, nulls) {
            (_, NullOrder::Default) => format!("{column} {direction}"),
            (Self::Mysql, NullOrder::First) => {
                format!("{column} IS NULL DESC, {column} {direction}")
            }
            (Self::Mysql, NullOrder::Last) => format!("{column} IS NULL ASC, {column} {direction}"),
            (Self::SqlServer, NullOrder::First) => {
                format!("CASE WHEN {column} IS NULL THEN 0 ELSE 1 END ASC, {column} {direction}")
            }
            (Self::SqlServer, NullOrder::Last) => {
                format!("CASE WHEN {column} IS NULL THEN 1 ELSE 0 END ASC, {column} {direction}")
            }
            (_, NullOrder::First) => format!("{column} {direction} NULLS FIRST"),
            (_, NullOrder::Last) => format!("{column} {direction} NULLS LAST"),
        }
    }
}

impl TableQuery {
    pub(crate) fn all_rows(object: String) -> Self {
        Self { object, clauses: TableQueryClauses::default() }
    }

    /// Use the browser's validated filter, without sorting or paging the scan.
    /// A missing column requests COUNT(*) so NULL rows are counted as well.
    pub(crate) fn statistics_sql(
        &self,
        db: &Connection,
        column: Option<&str>,
    ) -> Result<(String, Vec<Value>)> {
        let object = Store::read_object(db, &self.object)?;
        let columns = Store::object_columns(db, &object.name)?;
        let names: HashSet<_> = columns
            .iter()
            .filter(|item| item.hidden != 1)
            .map(|item| item.name.as_str())
            .collect();
        let select = match column {
            Some(name) if names.contains(name) => format!("sp_source.{}", quote_identifier(name)),
            Some(_) => return Err("테이블 또는 뷰에 표시되는 열을 선택하세요.".into()),
            None => "COUNT(*)".into(),
        };
        self.clauses.validate_saved(true)?;
        self.clauses.validate_sort(|name| names.contains(name))?;
        let (predicate, params) = self.clauses.sqlite_predicate(names)?;
        let mut sql = format!(
            "SELECT {select} FROM main.{} AS sp_source",
            quote_identifier(&object.name)
        );
        // A bare COUNT(*) lets SQLite use its unfiltered table count fast path.
        if !self.clauses.filters.is_empty() {
            sql.push_str(" WHERE ");
            sql.push_str(&predicate);
        }
        Ok((sql, params))
    }

    pub(crate) fn sql(&self, db: &Connection) -> Result<(String, Vec<Value>)> {
        let object = Store::read_object(db, &self.object)?;
        let columns = Store::object_columns(db, &object.name)?;
        let names = columns
            .iter()
            .filter(|column| column.hidden != 1)
            .map(|column| column.name.as_str());
        let mut keys: Vec<_> = columns
            .iter()
            .filter(|column| column.primary_key_position > 0 && column.hidden != 1)
            .collect();
        keys.sort_by_key(|column| column.primary_key_position);
        let mut params = Vec::new();
        let suffix = self.clauses.suffix(
            TableQueryDialect::Sqlite,
            "sp_source",
            names,
            keys.into_iter().map(|column| column.name.as_str()),
            |_, value, _| {
                params.push(value.sqlite_value()?);
                Ok("?".into())
            },
        )?;
        Ok((
            format!(
                "SELECT sp_source.*\nFROM main.{} AS sp_source{suffix}",
                quote_identifier(&object.name)
            ),
            params,
        ))
    }
}

impl TableQueryClauses {
    /// Counts retain the original typed predicates but do not order the rows.
    pub(crate) fn without_sort(mut self) -> Self {
        self.sort.clear();
        self
    }

    pub(crate) fn validate_preset(&self, sqlite: bool) -> Result<()> {
        if self.filters.is_empty() && self.sort.is_empty() {
            return Err("저장할 필터 또는 정렬을 추가하세요.".into());
        }
        self.validate_saved(sqlite)
    }

    pub(crate) fn validate_saved(&self, sqlite: bool) -> Result<()> {
        let mut seen = HashSet::new();
        self.validate_count()?;
        let validate = |value: &FilterValue| -> Result<()> {
            bounded_filter_text(value.text())?;
            if sqlite {
                value.sqlite_value()?;
            }
            Ok(())
        };
        for filter in &self.filters {
            if filter.column.contains('\0') {
                return Err("필터 열 이름을 확인하세요.".into());
            }
            use Condition::*;
            match &filter.condition {
                Eq { value }
                | Ne { value }
                | Lt { value }
                | Le { value }
                | Gt { value }
                | Ge { value } => validate(value)?,
                Between { from, to } => {
                    matching_range(from, to)?;
                    validate(from)?;
                    validate(to)?;
                }
                Contains { value } => bounded_filter_text(value)?,
                IsNull | IsNotNull => {}
            }
        }
        for sort in &self.sort {
            if sort.column.contains('\0') || !seen.insert(sort.column.as_str()) {
                return Err("중복되거나 잘못된 정렬 열을 확인하세요.".into());
            }
        }
        Ok(())
    }

    fn validate_count(&self) -> Result<()> {
        if self.filters.len() > 16 || self.sort.len() > 8 {
            return Err("필터는 최대 16개, 정렬 열은 최대 8개까지 선택할 수 있습니다.".into());
        }
        Ok(())
    }

    pub(crate) fn suffix<'a>(
        &self,
        dialect: TableQueryDialect,
        qualifier: &str,
        columns: impl IntoIterator<Item = &'a str>,
        primary_keys: impl IntoIterator<Item = &'a str>,
        bind: impl FnMut(&str, &FilterValue, FilterOperand) -> Result<String>,
    ) -> Result<String> {
        self.suffix_with_key_order(
            dialect,
            qualifier,
            columns,
            primary_keys
                .into_iter()
                .map(|name| (name, SortDirection::Asc)),
            bind,
        )
    }

    pub(crate) fn validate_sort(&self, sortable: impl Fn(&str) -> bool) -> Result<()> {
        self.validate_count()?;
        for column in &self.sort {
            if !sortable(&column.column) {
                return Err(format!(
                    "{} 열의 형식은 정렬을 지원하지 않습니다.",
                    column.column
                ));
            }
        }
        Ok(())
    }

    pub(crate) fn suffix_with_key_order<'a>(
        &self,
        dialect: TableQueryDialect,
        qualifier: &str,
        columns: impl IntoIterator<Item = &'a str>,
        primary_keys: impl IntoIterator<Item = (&'a str, SortDirection)>,
        mut bind: impl FnMut(&str, &FilterValue, FilterOperand) -> Result<String>,
    ) -> Result<String> {
        self.validate_count()?;
        let columns: HashSet<_> = columns.into_iter().collect();
        let source_column = |name: &str| {
            if !columns.contains(name) {
                return Err(
                    "테이블 또는 뷰에 표시되는 열만 필터와 정렬에 사용할 수 있습니다.".into(),
                );
            }
            Ok::<_, String>(format!("{qualifier}.{}", dialect.identifier(name)))
        };
        let mut sql = String::new();
        if let Some(predicate) = self.predicate(&dialect, &source_column, &mut bind)? {
            sql.push_str("\nWHERE ");
            sql.push_str(&predicate);
        }

        let mut seen = HashSet::new();
        let mut order = Vec::new();
        for sort in &self.sort {
            let column = source_column(&sort.column)?;
            if !seen.insert(sort.column.as_str()) {
                return Err("같은 열을 두 번 정렬할 수 없습니다.".into());
            }
            order.push(dialect.order(&column, sort.direction.sql(), &sort.nulls));
        }
        // An available primary key resolves ties in the requested sort and
        // also gives plain table browsing a predictable default order.
        for (key, direction) in primary_keys {
            if !seen.contains(key) {
                order.push(format!(
                    "{qualifier}.{} {}",
                    dialect.identifier(key),
                    direction.sql()
                ));
            }
        }
        if !order.is_empty() {
            sql.push_str("\nORDER BY ");
            sql.push_str(&order.join(", "));
        }
        Ok(sql)
    }

    pub(crate) fn sqlite_filter_expression<'a>(
        &self,
        columns: impl IntoIterator<Item = &'a str>,
    ) -> Result<(String, Vec<Value>)> {
        self.validate_count()?;
        if !self.sort.is_empty() {
            return Err("동기화 범위에는 필터만 지정할 수 있습니다.".into());
        }
        self.sqlite_predicate(columns.into_iter().collect())
    }

    fn sqlite_predicate(&self, columns: HashSet<&str>) -> Result<(String, Vec<Value>)> {
        let mut params = Vec::new();
        let predicate = self.predicate(
            &TableQueryDialect::Sqlite,
            &|name| {
                if !columns.contains(name) {
                    return Err("테이블에 있는 열을 필터로 선택하세요.".into());
                }
                Ok(quote_identifier(name))
            },
            &mut |_, value, _| {
                params.push(value.sqlite_value()?);
                Ok("?".into())
            },
        )?;
        Ok((predicate.unwrap_or_else(|| "1".into()), params))
    }

    fn predicate(
        &self,
        dialect: &TableQueryDialect,
        column: &impl Fn(&str) -> Result<String>,
        bind: &mut impl FnMut(&str, &FilterValue, FilterOperand) -> Result<String>,
    ) -> Result<Option<String>> {
        if self.filters.is_empty() {
            return Ok(None);
        }
        let conditions: Vec<_> = self
            .filters
            .iter()
            .map(|filter| {
                filter.condition.sql(&column(&filter.column)?, dialect, |value, operand| {
                    bind(&filter.column, value, operand)
                })
            })
            .collect::<Result<_>>()?;
        let separator = match self.conjunction {
            Conjunction::All => " AND ",
            Conjunction::Any => " OR ",
        };
        Ok(Some(conditions.join(separator)))
    }
}

impl SortDirection {
    fn sql(&self) -> &'static str {
        match self {
            Self::Asc => "ASC",
            Self::Desc => "DESC",
        }
    }
}

impl Condition {
    fn sql(
        &self,
        column: &str,
        dialect: &TableQueryDialect,
        mut bind: impl FnMut(&FilterValue, FilterOperand) -> Result<String>,
    ) -> Result<String> {
        let (operator, value) = match self {
            Self::Eq { value } => ("=", value),
            Self::Ne { value } => ("<>", value),
            Self::Lt { value } => ("<", value),
            Self::Le { value } => ("<=", value),
            Self::Gt { value } => (">", value),
            Self::Ge { value } => (">=", value),
            Self::Between { from, to } => {
                matching_range(from, to)?;
                return Ok(format!(
                    "{column} BETWEEN {} AND {}",
                    bind(from, FilterOperand::Comparison)?,
                    bind(to, FilterOperand::Comparison)?
                ));
            }
            Self::Contains { value } => {
                let parameter = bind(&FilterValue::Text(value.clone()), FilterOperand::Contains)?;
                return Ok(dialect.contains(column, &parameter));
            }
            Self::IsNull => return Ok(format!("{column} IS NULL")),
            Self::IsNotNull => return Ok(format!("{column} IS NOT NULL")),
        };
        Ok(format!(
            "{column} {operator} {}",
            bind(value, FilterOperand::Comparison)?
        ))
    }
}

impl FilterValue {
    pub(crate) fn text(&self) -> &str {
        match self {
            Self::Text(value) | Self::Date(value) | Self::Integer(value) | Self::Real(value) => {
                value
            }
        }
    }

    pub(crate) fn sqlite_value(&self) -> Result<Value> {
        match self {
            Self::Text(value) | Self::Date(value) => text_value(value),
            Self::Integer(value) => value
                .trim()
                .parse::<i64>()
                .map(Value::Integer)
                .map_err(|_| "필터 값에 64비트 정수를 입력하세요.".into()),
            Self::Real(value) => value
                .trim()
                .parse::<f64>()
                .ok()
                .filter(|number| number.is_finite())
                .map(Value::Real)
                .ok_or_else(|| "필터 값에 유한한 실수를 입력하세요.".into()),
        }
    }
}

fn matching_range(from: &FilterValue, to: &FilterValue) -> Result<()> {
    if std::mem::discriminant(from) != std::mem::discriminant(to) {
        return Err("범위의 시작 값과 끝 값은 형식이 같아야 합니다.".into());
    }
    Ok(())
}

pub(crate) fn bounded_filter_text(value: &str) -> Result<()> {
    if value.contains('\0') || value.chars().take(4097).count() > 4096 {
        return Err("필터 값은 NUL 문자 없이 4096자 이하여야 합니다.".into());
    }
    Ok(())
}

fn text_value(value: &str) -> Result<Value> {
    if value.chars().take(4097).count() > 4096 {
        return Err("텍스트 필터 값은 4096자까지 입력할 수 있습니다.".into());
    }
    Ok(Value::Text(value.into()))
}
