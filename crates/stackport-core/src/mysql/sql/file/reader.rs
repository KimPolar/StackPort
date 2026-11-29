use crate::{
    mysql::sql::{script, SqlMode},
    sql_file::open_sql_stream,
    Result,
};
use std::path::Path;
use tokio::{fs::File, io::AsyncReadExt};

const WINDOW: usize = 64 * 1024;
const LOOKAHEAD: usize = 48;
const MAX_STATEMENT: usize = 32 * 1024 * 1024;
const DELIMITER: &[u8] = b"DELIMITER";
const SANDBOX_MARKERS: [&[u8]; 2] = [
    b"/*M!999999\\- enable the sandbox mode */",
    b"/*!999999\\- enable the sandbox mode */",
];

pub(super) struct Reader {
    source: File,
    buffer: Vec<u8>,
    start: usize,
    end: usize,
    eof: bool,
    line_start: bool,
    delimiter: String,
    pub(super) bytes: u64,
    pub(super) total: u64,
    pub(super) line: u64,
}

#[derive(Debug)]
pub(super) struct Statement {
    pub(super) text: String,
    pub(super) line: u64,
    pub(super) inspect_session: bool,
}

#[derive(Clone, Copy)]
enum State {
    Normal,
    LineComment,
    BlockComment,
    Quoted { quote: u8, escape: bool },
}

impl Reader {
    pub(super) async fn open(path: &Path) -> Result<Self> {
        let (source, total) = open_sql_stream(path).await?;
        let mut reader = Self {
            source,
            buffer: vec![0; WINDOW + LOOKAHEAD],
            start: 0,
            end: 0,
            eof: false,
            line_start: true,
            delimiter: ";".into(),
            bytes: 0,
            total,
            line: 1,
        };
        reader.refill().await?;
        if reader.available().starts_with(b"\xef\xbb\xbf") {
            reader.start += 3;
            reader.bytes += 3;
        }
        // Current mariadb-dump files begin with a CLI-only sandbox marker.
        if let Some(marker) = SANDBOX_MARKERS.iter().find(|marker| reader.available().starts_with(marker)) {
            reader.consume(marker.len());
        }
        Ok(reader)
    }

    pub(super) async fn next(&mut self, mode: SqlMode) -> Result<Option<Statement>> {
        let mut text = Vec::new();
        let mut line = None;
        let mut conditional = false;
        let mut state = State::Normal;
        while self.end - self.start >= LOOKAHEAD || self.refill().await? {
            let tail = self.available();
            let byte = tail[0];
            let width = match state {
                State::Normal => {
                    if line.is_none() && self.line_start && delimiter_command(tail) {
                        self.change_delimiter().await?;
                        continue;
                    }
                    if tail.starts_with(self.delimiter.as_bytes()) {
                        self.consume(self.delimiter.len());
                        if line.is_some() {
                            break;
                        }
                        continue;
                    }
                    if byte == b'#' || dash_comment(tail) {
                        state = State::LineComment;
                        1
                    } else if tail.starts_with(b"/*") {
                        state = State::BlockComment;
                        if tail.starts_with(b"/*!") || tail.starts_with(b"/*M!") {
                            line.get_or_insert(self.line);
                            conditional = true;
                        }
                        2
                    } else if matches!(byte, b'\'' | b'"' | 0x60) {
                        line.get_or_insert(self.line);
                        state = State::Quoted {
                            quote: byte,
                            escape: !mode.no_backslash && (byte == b'\'' || byte == b'"' && !mode.ansi_quotes),
                        };
                        1
                    } else {
                        if !byte.is_ascii_whitespace() {
                            line.get_or_insert(self.line);
                        }
                        1
                    }
                }
                State::LineComment => {
                    if byte == b'\n' {
                        state = State::Normal;
                    }
                    1
                }
                State::BlockComment => {
                    if tail.starts_with(b"*/") {
                        state = State::Normal;
                        2
                    } else {
                        1
                    }
                }
                State::Quoted { quote, escape } => match tail.get(1) {
                    Some(_) if escape && byte == b'\\' => 2,
                    Some(next) if byte == quote && *next == quote => 2,
                    _ if byte == quote => {
                        state = State::Normal;
                        1
                    }
                    _ => 1,
                },
            };
            if line.is_some() {
                if text.len() + width > MAX_STATEMENT {
                    return Err("SQL 실행 단위의 크기가 32 MiB를 초과했습니다.".into());
                }
                text.extend_from_slice(&tail[..width]);
            }
            self.consume(width);
        }
        if matches!(state, State::BlockComment | State::Quoted { .. }) {
            return Err("SQL 파일의 문자열, 식별자 또는 블록 주석이 닫히지 않았습니다.".into());
        }
        let Some(line) = line else { return Ok(None); };
        let mut text = String::from_utf8(text).map_err(|_| "UTF-8 SQL 파일을 선택하세요.")?;
        text.truncate(text.trim_end_matches(|ch: char| ch.is_ascii_whitespace()).len());
        let word = text.split(|ch: char| !ch.is_ascii_alphabetic()).next().unwrap_or_default();
        let inspect_session = conditional || self.delimiter != ";"
            || ["SET", "CALL", "EXECUTE"].iter().any(|keyword| word.eq_ignore_ascii_case(keyword));
        Ok(Some(Statement { text, line, inspect_session }))
    }

    fn available(&self) -> &[u8] {
        &self.buffer[self.start..self.end]
    }

    async fn refill(&mut self) -> Result<bool> {
        let remaining = self.end - self.start;
        if remaining >= LOOKAHEAD || self.eof {
            return Ok(remaining > 0);
        }
        self.buffer.copy_within(self.start..self.end, 0);
        self.start = 0;
        self.end = remaining;
        while self.end < LOOKAHEAD && !self.eof {
            let read = self.source.read(&mut self.buffer[self.end..]).await
                .map_err(|_| "SQL 파일을 읽을 수 없습니다.")?;
            let current = self.bytes + (self.end + read) as u64;
            if current > self.total || (read == 0 && current != self.total) {
                return Err("실행 중에 SQL 파일 크기가 변경되었습니다.".into());
            }
            if self.buffer[self.end..self.end + read].contains(&0) {
                return Err("SQL 파일에 NUL 문자가 있습니다. UTF-8 파일을 선택하세요.".into());
            }
            self.eof = read == 0;
            self.end += read;
        }
        Ok(self.end > 0)
    }

    fn consume(&mut self, size: usize) {
        for byte in &self.buffer[self.start..self.start + size] {
            if *byte == b'\n' {
                self.line += 1;
                self.line_start = true;
            } else if !byte.is_ascii_whitespace() {
                self.line_start = false;
            }
        }
        self.start += size;
        self.bytes += size as u64;
    }

    async fn change_delimiter(&mut self) -> Result<()> {
        self.consume(DELIMITER.len());
        self.skip_delimiter_spacing().await?;
        let mut token = Vec::with_capacity(script::DELIMITER_LIMIT);
        while self.refill().await? && !self.available()[0].is_ascii_whitespace() {
            if token.len() == script::DELIMITER_LIMIT {
                return Err("DELIMITER 구분 기호는 16바이트 이하여야 합니다.".into());
            }
            token.push(self.available()[0]);
            self.consume(1);
        }
        self.skip_delimiter_spacing().await?;
        if self.refill().await? && self.available()[0] != b'\n' {
            return Err("DELIMITER 뒤에 구분 기호 하나를 입력하세요.".into());
        }
        let token = std::str::from_utf8(&token).map_err(|_| "DELIMITER 구분 기호를 확인하세요.")?;
        self.delimiter = script::validate_delimiter(token)?.into();
        Ok(())
    }

    async fn skip_delimiter_spacing(&mut self) -> Result<()> {
        while self.refill().await? && self.available()[0].is_ascii_whitespace() && self.available()[0] != b'\n' {
            self.consume(1);
        }
        Ok(())
    }
}

fn delimiter_command(tail: &[u8]) -> bool {
    tail.get(..DELIMITER.len()).is_some_and(|word| word.eq_ignore_ascii_case(DELIMITER))
        && tail.get(DELIMITER.len()).is_none_or(u8::is_ascii_whitespace)
}

fn dash_comment(tail: &[u8]) -> bool {
    tail.starts_with(b"--")
        && tail.get(2).is_none_or(|byte| byte.is_ascii_whitespace() || byte.is_ascii_control())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn streams_delimiters_comments_and_utf8_across_buffer_boundaries() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("dump.sql");
        let mut source = b"\xef\xbb\xbf/*M!999999\\- enable the sandbox mode */\r\n# heading\n".to_vec();
        source.resize(WINDOW - 4, b' ');
        source.extend_from_slice("DELIMITER $$\r\nCREATE PROCEDURE p()\nBEGIN\n  SELECT '한글;$$', 'escaped\\'quote';\nEND$$\nDELIMITER ;\n/*!40101 SET @value = 'ok;p' */;\nSELECT 2--3;".as_bytes());
        tokio::fs::write(&path, &source).await.unwrap();
        let mut reader = Reader::open(&path).await.unwrap();
        let first = reader.next(SqlMode::default()).await.unwrap().unwrap();
        assert_eq!(first.line, 4);
        assert!(first.text.ends_with("END"));
        assert!(first.text.contains("'한글;$$'"));
        let second = reader.next(SqlMode::default()).await.unwrap().unwrap();
        assert_eq!(second.text, "/*!40101 SET @value = 'ok;p' */");
        assert!(second.inspect_session);
        assert_eq!(reader.next(SqlMode::default()).await.unwrap().unwrap().text, "SELECT 2--3");
        assert!(reader.next(SqlMode::default()).await.unwrap().is_none());
        assert_eq!(reader.bytes, source.len() as u64);
    }

    #[tokio::test]
    async fn observes_session_modes_and_rejects_unclosed_input() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("mode.sql");
        tokio::fs::write(&path, b"SELECT 'one\\'; SELECT \"named\\\"; /* unfinished").await.unwrap();
        let mut reader = Reader::open(&path).await.unwrap();
        let mode = SqlMode::parse("NO_BACKSLASH_ESCAPES,ANSI_QUOTES");
        assert_eq!(reader.next(mode).await.unwrap().unwrap().text, "SELECT 'one\\'");
        assert_eq!(reader.next(mode).await.unwrap().unwrap().text, "SELECT \"named\\\"");
        assert!(reader.next(mode).await.unwrap_err().contains("닫히지 않았습니다"));
    }
}
