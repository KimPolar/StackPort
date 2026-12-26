//! A chooser can identify a catalog relationship but cannot supply an arbitrary
//! projection. Each driver compares the request to live metadata before reading.
use crate::Result;
use serde::{Deserialize, Serialize};

pub const PAGE_SIZE: usize = 30;
pub const MAX_PARTS: usize = 16;
pub const MAX_LABELS: usize = 3;
pub const MAX_KEY_BYTES: usize = 4096;
pub const LABEL_CHARS: usize = 120;

// Cosmetic ranking only. Server permissions and the FK mapping remain the
// authority for every projection. Avoid suggesting secret-like display fields.
pub(crate) fn label_rank(name: &str) -> Option<u8> {
    if crate::column_mask::ColumnMask::current().matches(name) {
        return None;
    }
    let compact: String = name
        .to_lowercase()
        .chars()
        .filter(|c| c.is_alphanumeric())
        .collect();
    let has = |candidates: &[&str]| candidates.iter().any(|word| compact.contains(word));
    if compact.is_empty()
        || matches!(compact.as_str(), "pin" | "pw" | "pass" | "ssn" | "cvv")
        || has(&[
            "password",
            "passwd",
            "pwd",
            "passphrase",
            "credential",
            "token",
            "secret",
            "privatekey",
            "apikey",
            "accesskey",
            "authkey",
            "encryptionkey",
            "cookie",
            "비밀번호",
            "패스워드",
            "인증키",
            "인증번호",
            "암호",
            "토큰",
            "주민등록",
        ])
    {
        None
    } else if has(&["name", "title", "label", "이름", "명칭", "제목"]) || compact.ends_with('명')
    {
        Some(0)
    } else if has(&["code", "number", "코드", "번호"]) {
        Some(1)
    } else {
        Some(2)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ForeignKeyReference {
    pub id: String,
    pub schema: String,
    pub table: String,
    pub columns: Vec<String>,
    pub target_columns: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ForeignKeyInput {
    pub reference: ForeignKeyReference,
    pub term: String,
    pub page: u32,
}

impl ForeignKeyInput {
    pub fn validate(&self) -> Result<()> {
        let fk = &self.reference;
        let invalid = |name: &str| name.is_empty() || name.len() > 1024 || name.contains('\0');
        if invalid(&fk.id)
            || invalid(&fk.schema)
            || invalid(&fk.table)
            || !(1..=MAX_PARTS).contains(&fk.columns.len())
            || fk.target_columns.len() != fk.columns.len()
            || fk
                .columns
                .iter()
                .chain(&fk.target_columns)
                .any(|s| invalid(s))
            || fk
                .columns
                .iter()
                .enumerate()
                .any(|(i, s)| fk.columns[..i].contains(s))
        {
            return Err("외래 키 정보가 올바르지 않습니다. 편집 창을 다시 여세요.".into());
        }
        if crate::column_mask::ColumnMask::current()
            .any(fk.columns.iter().chain(&fk.target_columns).map(String::as_str))
        {
            return Err("마스킹한 키를 사용하는 외래 키는 조회할 수 없습니다.".into());
        }
        if self.term.contains('\0') || self.term.chars().take(129).count() > 128 {
            return Err("참조 행 검색어는 128자까지 입력하세요.".into());
        }
        if self.page > 100_000 {
            return Err("참조 행 검색 범위를 좁혀 주세요.".into());
        }
        Ok(())
    }
}

#[derive(Debug, Default, Serialize)]
pub struct ForeignKeyPage {
    pub labels: Vec<String>,
    pub rows: Vec<ForeignKeyRow>,
    pub has_next: bool,
    pub skipped: usize,
}

#[derive(Debug, Serialize)]
pub struct ForeignKeyRow {
    pub values: Vec<ForeignKeyValue>,
    pub labels: Vec<Option<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ForeignKeyValue {
    pub kind: String,
    pub value: String,
}

impl ForeignKeyValue {
    pub fn validate(&self) -> Result<()> {
        if self.value.len() > MAX_KEY_BYTES
            || self.value.contains('\0')
            || !matches!(self.kind.as_str(), "text" | "integer" | "real")
        {
            return Err("참조 키를 편집 값으로 사용할 수 없습니다.".into());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prefers_meaningful_labels_without_suggesting_known_secret_fields() {
        for name in [
            "API-Key",
            "access_token",
            "password_hash",
            "비밀 번호",
            "privateKey",
        ] {
            assert_eq!(label_rank(name), None);
        }
        assert_eq!(label_rank("customerName"), Some(0));
        assert_eq!(label_rank("상품명"), Some(0));
        assert_eq!(label_rank("item_code"), Some(1));
        assert_eq!(label_rank("memo"), Some(2));
    }

    #[test]
    fn picker_input_checks_key_shape_unicode_and_page_bounds() {
        let mut input = ForeignKeyInput {
            reference: ForeignKeyReference {
                id: "0".into(),
                schema: "main".into(),
                table: "주문".into(),
                columns: vec!["site".into(), "customer".into()],
                target_columns: vec!["office".into(), "id".into()],
            },
            term: "🍊".repeat(128),
            page: 0,
        };
        assert!(input.validate().is_ok());
        input.term.push('X');
        assert!(input.validate().is_err());
        input.term.clear();
        input.page = u32::MAX;
        assert!(input.validate().is_err());
        input.page = 1;
        input.reference.columns[1] = "site".into();
        assert!(input.validate().is_err());
        input.reference.columns.pop();
        assert!(input.validate().is_err());
    }

    #[test]
    fn values_keep_empty_text_and_never_shorten_a_large_key() {
        let mut input = ForeignKeyValue {
            kind: "text".into(),
            value: String::new(),
        };
        assert!(input.validate().is_ok());
        input.value = "🍊".repeat(MAX_KEY_BYTES / 4);
        assert!(input.validate().is_ok());
        input.value.push('a');
        assert!(input.validate().is_err());
        input.value = "bad\0value".into();
        assert!(input.validate().is_err());
        input.value.clear();
        input.kind = "blob".into();
        assert!(input.validate().is_err());
    }
}
