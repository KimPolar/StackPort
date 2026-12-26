//! Full-scope row counts and column statistics. Never transfer raw rows or partial
//! totals when the scan is cancelled or reaches its memory budget.

use super::{configure_query, QueryFailure, QUERY_TIMEOUT};
use crate::{db_error, open_schema_db, set_read_authorizer, Result, Store, TableQuery};
use rusqlite::{limits::Limit, params_from_iter, types::ValueRef, Rows};
use serde::Serialize;
use std::{
    cmp::{Ordering, Reverse},
    collections::{hash_map::Entry, HashMap},
    path::Path,
    time::{Duration, Instant},
};

const MAX_DISTINCT: usize = 250_000;
const MAX_BYTES: usize = 16 * 1024 * 1024;
const TOP: usize = 8;
const BIN_COUNT: i128 = 8;

#[derive(Debug, Serialize)]
pub struct SqliteColumnStatistics {
    rows: usize,
    nulls: usize,
    empty: usize,
    distinct: usize,
    numeric: usize,
    sum: Option<String>,
    mean: Option<String>,
    min: Option<String>,
    max: Option<String>,
    frequencies: Vec<Bar>,
    bins: Vec<Bar>,
    approximate: bool,
}

#[derive(Debug, Serialize)]
struct Bar {
    label: String,
    count: usize,
}

fn sql_error(error: rusqlite::Error) -> String {
    if error.sqlite_error_code() == Some(rusqlite::ErrorCode::TooBig) {
        "한 행이나 값이 16 MiB를 넘습니다. 필터로 범위를 줄여 주세요.".into()
    } else {
        db_error(error)
    }
}

impl Store {
    /// Count only on an explicit navigation request. Transfer the exact result
    /// as decimal text so the caller can check its own pagination limits.
    pub fn sqlite_record_count(
        &self,
        token: &str,
        profile_id: &str,
        request: &TableQuery,
    ) -> Result<String> {
        self.filtered_statistics(token, profile_id, request, None, |rows, _| {
            let row = rows
                .next()
                .map_err(sql_error)?
                .ok_or("행 수를 확인할 수 없습니다.")?;
            Ok(row.get::<_, i64>(0).map_err(sql_error)?.to_string())
        })
    }

    pub fn sqlite_column_statistics(
        &self,
        token: &str,
        profile_id: &str,
        request: &TableQuery,
        column: &str,
    ) -> Result<SqliteColumnStatistics> {
        self.filtered_statistics(token, profile_id, request, Some(column), |rows, check| {
            let mut scan = Scan::default();
            while let Some(row) = rows.next().map_err(sql_error)? {
                check()?;
                scan.add(row.get_ref(0).map_err(sql_error)?)?;
            }
            check()?;
            scan.finish()
        })
    }

    fn filtered_statistics<T>(
        &self,
        token: &str,
        profile_id: &str,
        request: &TableQuery,
        column: Option<&str>,
        collect: impl FnOnce(&mut Rows<'_>, &dyn Fn() -> Result<()>) -> Result<T>,
    ) -> Result<T> {
        let guard = self.queries.claim(token)?;
        if column.is_some_and(|name| crate::column_mask::ColumnMask::current().matches(name)) {
            return Err("마스킹한 열의 원본 통계는 조회할 수 없습니다.".into());
        }
        let deadline = Instant::now() + QUERY_TIMEOUT;
        let task = if column.is_some() {
            "열 통계"
        } else {
            "행 수"
        };
        let failure = |reason| match reason {
            QueryFailure::Cancelled => format!("{task} 계산을 중단했습니다."),
            QueryFailure::TimedOut => {
                format!("{task} 계산이 10초를 초과했습니다. 필터로 범위를 줄여 주세요.")
            }
            QueryFailure::Error(message) => message,
            QueryFailure::ParametersRequired(..) => "통계 필터의 매개변수를 확인하세요.".into(),
        };
        let check = || guard.control.check_deadline(deadline).map_err(failure);
        check()?;
        let profile = self.profile(profile_id)?;
        // open_schema_db begins a read transaction covering the schema and the scan.
        let db = open_schema_db(Path::new(&profile.path))?;
        db.busy_timeout(Duration::from_millis(500))
            .map_err(db_error)?;
        db.set_limit(Limit::SQLITE_LIMIT_LENGTH, MAX_BYTES as i32);
        configure_query(&db, &guard.control, deadline).map_err(failure)?;
        let generated = request.statistics_sql(&db, column);
        check()?;
        let (sql, params) = generated?;
        set_read_authorizer(&db, false);
        let result = (|| {
            let mut statement = db.prepare(&sql).map_err(sql_error)?;
            if !statement.readonly() || statement.column_count() != 1 {
                return Err("읽기 전용 열 하나만 통계를 계산할 수 있습니다.".into());
            }
            let mut rows = statement
                .query(params_from_iter(params))
                .map_err(sql_error)?;
            collect(&mut rows, &check)
        })();
        // Prefer the token's interruption reason to a generic SQLite error.
        check()?;
        guard.control.publishing().map_err(failure)?;
        result
    }
}

// Group the original bytes, before preview formatting. Equal integral REALs
// and INTEGERs share a key, without rounding large integers through f64.
#[derive(Eq, PartialEq, Hash)]
enum Key {
    Number(Number),
    Text(Box<[u8]>),
    Blob(Box<[u8]>),
}

impl Key {
    fn label(&self) -> String {
        match self {
            Self::Number(value) => value.label(),
            Self::Text(bytes) if bytes.is_empty() => "(빈 문자열)".into(),
            Self::Text(bytes) => match std::str::from_utf8(bytes) {
                Ok(text) => {
                    if text.chars().nth(64).is_some() {
                        let prefix: String = text.chars().take(48).collect();
                        let end = text.char_indices().rev().nth(15).unwrap().0;
                        let quoted =
                            serde_json::Value::String(format!("{prefix}…{}", &text[end..]));
                        format!("{quoted} ({} B)", bytes.len())
                    } else {
                        serde_json::Value::String(text.into()).to_string()
                    }
                }
                Err(_) => binary_label("UTF-8 오류", bytes),
            },
            Self::Blob(bytes) => binary_label("BLOB", bytes),
        }
    }
}

fn binary_label(kind: &str, bytes: &[u8]) -> String {
    let prefix: String = bytes.iter().take(12).map(|v| format!("{v:02X}")).collect();
    let suffix = if bytes.len() > 12 { "…" } else { "" };
    format!("{kind} · 0x{prefix}{suffix} ({} B)", bytes.len())
}

#[derive(Default)]
struct Scan {
    rows: usize,
    nulls: usize,
    empty: usize,
    bytes: usize,
    counts: HashMap<Key, (usize, usize)>, // frequency and first appearance
    numeric: usize,
    integer_sum: i128,
    real_sum: f64,
    correction: f64,
    approximate: bool,
    min: Option<Number>,
    max: Option<Number>,
    fractional: bool,
}

impl Scan {
    fn add(&mut self, cell: ValueRef<'_>) -> Result<()> {
        self.rows += 1;
        let key = match cell {
            ValueRef::Null => {
                self.nulls += 1;
                return Ok(());
            }
            ValueRef::Integer(v) => Key::Number(Number::Integer(v)),
            ValueRef::Real(v) if v.is_finite() => {
                self.approximate = true;
                Key::Number(Number::from_real(v))
            }
            ValueRef::Real(_) => return Err("무한대가 포함된 열은 집계할 수 없습니다.".into()),
            ValueRef::Text(v) => {
                self.empty += usize::from(v.is_empty());
                Key::Text(v.into())
            }
            ValueRef::Blob(v) => Key::Blob(v.into()),
        };
        if let Key::Number(value) = key {
            self.numeric += 1;
            if self.min.is_none_or(|v| value.cmp(v).is_lt()) {
                self.min = Some(value);
            }
            if self.max.is_none_or(|v| value.cmp(v).is_gt()) {
                self.max = Some(value);
            }
            match value {
                Number::Integer(v) => self.integer_sum += i128::from(v),
                Number::Real(_) => {
                    self.fractional = true;
                    self.add_real(value.real());
                }
            }
        }
        let size = self.counts.len();
        match self.counts.entry(key) {
            Entry::Occupied(mut entry) => entry.get_mut().0 += 1,
            Entry::Vacant(entry) => {
                if size == MAX_DISTINCT {
                    return Err("고유값이 250,000개를 넘습니다. 필터로 범위를 줄여 주세요.".into());
                }
                if let Key::Text(v) | Key::Blob(v) = entry.key() {
                    self.bytes += v.len();
                    if self.bytes > MAX_BYTES {
                        return Err(
                            "고유값의 크기가 16 MiB를 넘습니다. 필터로 범위를 줄여 주세요.".into(),
                        );
                    }
                }
                entry.insert((1, self.rows));
            }
        }
        Ok(())
    }

    // Neumaier summation retains small terms across cancellation.
    fn add_real(&mut self, v: f64) {
        let total = self.real_sum + v;
        self.correction += if self.real_sum.abs() >= v.abs() {
            (self.real_sum - total) + v
        } else {
            (v - total) + self.real_sum
        };
        self.real_sum = total;
    }

    fn finish(mut self) -> Result<SqliteColumnStatistics> {
        let (sum, mean) = if self.numeric == 0 {
            (None, None)
        } else if self.fractional {
            let high = self.integer_sum as f64;
            self.add_real(high);
            self.add_real((self.integer_sum - high as i128) as f64);
            let sum = self.real_sum + self.correction;
            if !sum.is_finite() {
                return Err("합계가 실수 범위를 벗어났습니다. 필터로 범위를 줄여 주세요.".into());
            }
            (
                Some(real_label(sum)),
                Some(real_label(sum / self.numeric as f64)),
            )
        } else {
            let (mean, rounded) = decimal(self.integer_sum, self.numeric as i128);
            self.approximate |= rounded;
            (Some(self.integer_sum.to_string()), Some(mean))
        };

        let mut top: Vec<_> = self.counts.iter().collect();
        let rank = |(_, &(count, first)): &(&Key, &(usize, usize))| (Reverse(count), first);
        if top.len() > TOP {
            top.select_nth_unstable_by_key(TOP, rank);
            top.truncate(TOP);
        }
        top.sort_unstable_by_key(rank);
        let frequencies = top
            .into_iter()
            .map(|(key, &(count, _))| Bar {
                label: key.label(),
                count,
            })
            .collect();
        Ok(SqliteColumnStatistics {
            rows: self.rows,
            nulls: self.nulls,
            empty: self.empty,
            distinct: self.counts.len(),
            numeric: self.numeric,
            sum,
            mean,
            min: self.min.map(Number::label),
            max: self.max.map(Number::label),
            frequencies,
            bins: self.histogram(),
            approximate: self.approximate,
        })
    }

    fn histogram(&self) -> Vec<Bar> {
        let (Some(min), Some(max)) = (self.min, self.max) else {
            return Vec::new();
        };
        if min == max {
            return vec![Bar {
                label: min.label(),
                count: self.numeric,
            }];
        }
        let mut bars = Vec::new();
        let mut start = min.label();
        let mut push = |end: String, last: bool| {
            let bound = if last { "이하" } else { "미만" };
            bars.push(Bar {
                label: format!("{start} 이상 {end} {bound}"),
                count: 0,
            });
            start = end;
        };
        if !self.fractional {
            let (Number::Integer(lo), Number::Integer(hi)) = (min, max) else {
                unreachable!()
            };
            let lo = i128::from(lo);
            let span = i128::from(hi) - lo;
            for i in 1..=BIN_COUNT {
                push(
                    decimal(lo * BIN_COUNT + span * i, BIN_COUNT).0,
                    i == BIN_COUNT,
                );
            }
            for (key, &(count, _)) in &self.counts {
                if let Key::Number(Number::Integer(v)) = key {
                    let index = (i128::from(*v) - lo) * BIN_COUNT / span;
                    bars[index.min(BIN_COUNT - 1) as usize].count += count;
                }
            }
        } else {
            let mut edges = Vec::new();
            for i in 1..BIN_COUNT {
                // Interpolate without subtracting opposite-signed extremes.
                let t = i as f64 / BIN_COUNT as f64;
                let edge = Number::from_real(min.real() * (1.0 - t) + max.real() * t);
                if edge.cmp(*edges.last().unwrap_or(&min)).is_gt() && edge.cmp(max).is_lt() {
                    edges.push(edge);
                    push(edge.label(), false);
                }
            }
            push(max.label(), true);
            for (key, &(count, _)) in &self.counts {
                if let Key::Number(value) = key {
                    let index = edges.partition_point(|edge| !edge.cmp(*value).is_gt());
                    bars[index].count += count;
                }
            }
        }
        bars
    }
}

#[derive(Clone, Copy, Eq, PartialEq, Hash)]
enum Number {
    Integer(i64),
    Real(u64),
}

impl Number {
    fn from_real(v: f64) -> Self {
        if v.fract() == 0.0 && v >= i64::MIN as f64 && v < -(i64::MIN as f64) {
            Self::Integer(v as i64)
        } else {
            Self::Real(v.to_bits())
        }
    }

    fn real(self) -> f64 {
        match self {
            Self::Integer(v) => v as f64,
            Self::Real(bits) => f64::from_bits(bits),
        }
    }

    fn cmp(self, other: Self) -> Ordering {
        if let (Self::Integer(a), Self::Integer(b)) = (self, other) {
            return a.cmp(&b);
        }
        // An integer just below 2^63 can round up to the out-of-range REAL 2^63.
        self.real()
            .total_cmp(&other.real())
            .then_with(|| matches!(self, Self::Real(_)).cmp(&matches!(other, Self::Real(_))))
    }

    fn label(self) -> String {
        match self {
            Self::Integer(v) => v.to_string(),
            Self::Real(bits) => real_label(f64::from_bits(bits)),
        }
    }
}

fn real_label(v: f64) -> String {
    let text = v.to_string();
    if text.len() > 32 {
        format!("{v:e}")
    } else {
        text
    }
}

// Keep all integer digits and use the page view's 8-place fractional rounding.
fn decimal(value: i128, divisor: i128) -> (String, bool) {
    const SCALE: i128 = 100_000_000;
    let mut whole = value.abs() / divisor;
    let remainder = (value.abs() % divisor) * SCALE;
    let rounded = remainder % divisor != 0;
    let mut fraction = (remainder + divisor / 2) / divisor;
    if fraction == SCALE {
        fraction = 0;
        whole += 1;
    }
    let sign = if value < 0 && (whole != 0 || fraction != 0) {
        "-"
    } else {
        ""
    };
    let text = format!("{sign}{whole}.{fraction:08}");
    (
        text.trim_end_matches('0').trim_end_matches('.').into(),
        rounded,
    )
}
