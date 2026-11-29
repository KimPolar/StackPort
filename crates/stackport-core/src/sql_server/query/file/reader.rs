use crate::{
    sql_file::{detect_sql_encoding, open_sql_stream},
    Result, SqlFileEncoding,
};
use encoding_rs::{Decoder, DecoderResult};
use std::path::Path;
use tokio::{fs::File, io::AsyncReadExt};

use super::super::batches::{go, Lex};

const WINDOW: usize = 64 * 1024;
const MAX_BATCH: usize = 32 * 1024 * 1024;
const BATCH_TOO_LARGE: &str =
    "SQL Server 배치 하나는 UTF-8 기준 32 MiB 이하여야 합니다. GO로 나누세요.";

#[derive(Debug)]
pub(super) struct Batch {
    pub(super) sql: String,
    pub(super) first_line: u64,
    pub(super) repeat: usize,
}

pub(super) struct Reader {
    file: File,
    raw: Vec<u8>,
    decoded: String,
    offset: usize,
    decoder: Decoder,
    eof: bool,
    pub(super) bytes: u64,
    pub(super) total: u64,
    pub(super) line: u64,
}

impl Reader {
    pub(super) async fn open(path: &Path, encoding: Option<SqlFileEncoding>) -> Result<Self> {
        let (mut file, total) = open_sql_stream(path).await?;
        let mut prefix = [0; 4];
        let prefix = &mut prefix[..total.min(4) as usize];
        file.read_exact(prefix)
            .await
            .map_err(|_| "SQL 파일을 읽을 수 없습니다.")?;
        let (encoding, skip) = detect_sql_encoding(prefix, encoding)?;
        let mut reader = Self {
            file,
            raw: vec![0; WINDOW],
            decoded: String::new(),
            offset: 0,
            decoder: encoding.codec().new_decoder_without_bom_handling(),
            eof: false,
            bytes: prefix.len() as u64,
            total,
            line: 1,
        };
        decode(
            &mut reader.decoder,
            &prefix[skip..],
            &mut reader.decoded,
            false,
        )?;
        Ok(reader)
    }

    pub(super) async fn next(&mut self) -> Result<Option<Batch>> {
        let mut lex = Lex::default();
        let mut line = String::new();
        let mut sql = String::new();
        let mut first_line = self.line;
        let mut has_sql = false;
        while self.read_line(&mut line).await? {
            if lex.is_plain() {
                if sqlcmd_directive(&line) {
                    return Err(
                        "GO 이외의 sqlcmd 지시문은 SQL 파일 실행에서 지원하지 않습니다.".into(),
                    );
                }
                if let Some(repeat) = go(&line)? {
                    self.line += 1;
                    if has_sql {
                        return Ok(Some(Batch {
                            sql,
                            first_line,
                            repeat,
                        }));
                    }
                    sql.clear();
                    first_line = self.line;
                    continue;
                }
            }
            has_sql |= lex.scan(&line);
            if sql.len() + line.len() > MAX_BATCH {
                return Err(BATCH_TOO_LARGE.into());
            }
            sql.push_str(&line);
            self.line += 1;
        }
        if !lex.is_plain() {
            return Err("SQL 파일의 문자열, 식별자 또는 블록 주석이 닫히지 않았습니다.".into());
        }
        Ok(has_sql.then_some(Batch {
            sql,
            first_line,
            repeat: 1,
        }))
    }

    async fn read_line(&mut self, line: &mut String) -> Result<bool> {
        line.clear();
        loop {
            if self.offset == self.decoded.len() {
                if self.eof {
                    return Ok(!line.is_empty());
                }
                self.refill().await?;
                continue;
            }
            let remaining = &self.decoded[self.offset..];
            let newline = remaining.find('\n');
            let count = newline.map_or(remaining.len(), |position| position + 1);
            if line.len() + count > MAX_BATCH {
                return Err(BATCH_TOO_LARGE.into());
            }
            line.push_str(&remaining[..count]);
            self.offset += count;
            if newline.is_some() {
                return Ok(true);
            }
        }
    }

    async fn refill(&mut self) -> Result<()> {
        let count = self
            .file
            .read(&mut self.raw)
            .await
            .map_err(|_| "SQL 파일을 읽을 수 없습니다.")?;
        self.bytes += count as u64;
        self.eof = count == 0;
        if self.bytes > self.total || (self.eof && self.bytes != self.total) {
            return Err("실행 중에 SQL 파일 크기가 변경되었습니다.".into());
        }
        self.offset = 0;
        self.decoded.clear();
        decode(
            &mut self.decoder,
            &self.raw[..count],
            &mut self.decoded,
            self.eof,
        )
    }
}

fn decode(decoder: &mut Decoder, bytes: &[u8], out: &mut String, last: bool) -> Result<()> {
    let capacity = decoder
        .max_utf8_buffer_length_without_replacement(bytes.len())
        .ok_or("SQL 파일에서 읽은 데이터를 디코딩할 수 없습니다.")?;
    out.reserve(capacity);
    let (result, _) = decoder.decode_to_string_without_replacement(bytes, out, last);
    if result != DecoderResult::InputEmpty {
        return Err(format!(
            "{} SQL 파일로 읽을 수 없습니다. 파일 인코딩을 확인하세요.",
            decoder.encoding().name()
        ));
    }
    if out.contains('\0') {
        return Err("SQL 파일에 NUL 문자가 있습니다. 파일 인코딩과 내용을 확인하세요.".into());
    }
    Ok(())
}

fn sqlcmd_directive(line: &str) -> bool {
    let tail = line.trim_start().as_bytes();
    tail.starts_with(b"!!")
        || tail.first() == Some(&b':')
            && tail
                .get(1)
                .is_some_and(|byte| byte.is_ascii_alphabetic() || *byte == b'!')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn finds_go_after_multiline_tsql_across_utf16_chunk_boundaries() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("dump.sql");
        let filler = "x".repeat(WINDOW / 2 - 9);
        let first = format!(
            "SELECT N'{filler}🦀\r\nGO\r\n끝';\r\n/* outer\r\n/* nested */\r\nGO\r\n*/\r\n"
        );
        let script = format!("{first}  gO 2 /* repeat */ -- note\r\nSELECT N'완료';");
        let encoded = [0xff, 0xfe]
            .into_iter()
            .chain(script.encode_utf16().flat_map(u16::to_le_bytes))
            .collect::<Vec<_>>();
        tokio::fs::write(&path, &encoded).await.unwrap();
        let mut reader = Reader::open(&path, None).await.unwrap();
        let batch = reader.next().await.unwrap().unwrap();
        assert_eq!((batch.first_line, batch.repeat, batch.sql), (1, 2, first));
        let batch = reader.next().await.unwrap().unwrap();
        assert_eq!(
            (batch.first_line, batch.repeat, batch.sql.as_str()),
            (9, 1, "SELECT N'완료';")
        );
        assert!(reader.next().await.unwrap().is_none());
        assert_eq!(reader.bytes, encoded.len() as u64);
    }

    #[tokio::test]
    async fn reuses_explicit_encodings_and_rejects_non_sqlcmd_go_commands() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("legacy.sql");
        tokio::fs::write(
            &path,
            b"-- outer\nGO\nSELECT N'caf\xe9';\nGO\n:r another.sql\n",
        )
        .await
        .unwrap();
        let mut reader = Reader::open(&path, Some(SqlFileEncoding::Windows1252))
            .await
            .unwrap();
        let batch = reader.next().await.unwrap().unwrap();
        assert_eq!(
            (batch.first_line, batch.sql.as_str()),
            (3, "SELECT N'café';\n")
        );
        assert!(reader.next().await.unwrap_err().contains("sqlcmd"));
        assert_eq!(reader.line, 5);
        assert!(Reader::open(&path, None)
            .await
            .unwrap()
            .next()
            .await
            .is_err());
    }

    #[tokio::test]
    async fn rejects_invalid_repeat_counts_unclosed_tokens_and_truncated_utf16() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("invalid.sql");
        for (input, expected) in [
            (b"SELECT 1;\nGO 0".as_slice(), "반복 횟수"),
            (b"SELECT N'unclosed\nGO", "닫히지 않았습니다"),
            (b"\xff\xfeS\0X", "인코딩"),
        ] {
            tokio::fs::write(&path, input).await.unwrap();
            assert!(Reader::open(&path, None)
                .await
                .unwrap()
                .next()
                .await
                .unwrap_err()
                .contains(expected));
        }
    }
}
