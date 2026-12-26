//! Bounded results shared by read-only database value searches.

use crate::Result;
use serde::{Deserialize, Serialize};

pub(crate) const MAX_HITS: usize = 200;
pub(crate) const MAX_TABLES: usize = 256;
pub(crate) const MAX_COLUMNS: usize = 128;
pub(crate) const MAX_KEY_CHARS: usize = 128;
pub(crate) const PREVIEW_CHARS: usize = 180;

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DataSearchInput {
    pub term: String,
    pub schema: Option<String>,
    pub table: String,
    pub column: String,
    pub case_sensitive: bool,
    pub whole: bool,
}

impl DataSearchInput {
    pub(crate) fn validate(&self) -> Result<()> {
        let invalid = |value: &str| value.contains('\0') || value.chars().take(129).count() > 128;
        if self.term.is_empty() || invalid(&self.term) {
            return Err("찾을 값은 1~128자로 입력하세요.".into());
        }
        if invalid(&self.table)
            || invalid(&self.column)
            || self
                .schema
                .as_deref()
                .is_some_and(|s| s.is_empty() || invalid(s))
        {
            return Err("검색 범위와 테이블·열 이름을 확인하세요.".into());
        }
        Ok(())
    }

    pub(crate) fn matches_table(&self, name: &str) -> bool {
        self.table.is_empty() || name.to_lowercase().contains(&self.table.to_lowercase())
    }

    pub(crate) fn matches_column(&self, name: &str) -> bool {
        self.column.is_empty() || name.to_lowercase().contains(&self.column.to_lowercase())
    }
}

#[derive(Debug, Default, Serialize)]
pub struct DataSearchReport {
    pub hits: Vec<DataSearchHit>,
    pub scanned_tables: usize,
    pub skipped_tables: usize,
    pub skipped_columns: usize,
    pub oversized_cells: usize,
    pub truncated: bool,
}

#[derive(Debug, Default, Serialize)]
pub struct DataSearchHit {
    pub schema: String,
    pub table: String,
    pub column: String,
    pub excerpt: String,
    pub keys: Vec<DataSearchKey>,
    pub schema_id: Option<i64>,
    pub object_id: Option<i64>,
    // Opaque catalog identifiers (e.g. Snowflake) must survive a round-trip to the grid.
    pub catalog_id: Option<String>,
    pub kind: String,
    pub engine: Option<String>,
}

// Empty when the complete key cannot be represented as a grid filter.
#[derive(Debug, Clone, Serialize)]
pub struct DataSearchKey {
    pub column: String,
    pub kind: String,
    pub value: String,
}
