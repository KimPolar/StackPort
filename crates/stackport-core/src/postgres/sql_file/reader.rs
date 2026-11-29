use crate::{
    postgres::sql_range::{self, FilePiece},
    Result,
};
use bytes::Bytes;
use std::path::Path;
use tokio::{
    fs::{File, OpenOptions},
    io::{AsyncBufReadExt, BufReader},
};

const WINDOW: usize = 64 * 1024;
const MAX_STATEMENT: usize = 8 * 1024 * 1024;

pub(super) struct Reader {
    source: BufReader<File>,
    buffer: Vec<u8>,
    start: usize,
    eof: bool,
    restriction: Option<String>,
    copy_line_start: bool,
    pub(super) bytes: u64,
    pub(super) total: u64,
    pub(super) line: u64,
}

pub(super) struct Statement {
    pub(super) text: String,
    pub(super) line: u64,
}

impl Reader {
    pub(super) async fn open(path: &Path) -> Result<Self> {
        if !path.is_absolute()
            || !path
                .extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| ext.eq_ignore_ascii_case("sql"))
        {
            return Err(".sql 파일의 절대 경로를 지정하세요.".into());
        }
        let mut opts = OpenOptions::new();
        opts.read(true);
        #[cfg(windows)]
        opts.share_mode(windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ);
        let file = opts
            .open(path)
            .await
            .map_err(|_| "SQL 파일을 읽기 전용으로 열 수 없습니다.")?;
        let metadata = file
            .metadata()
            .await
            .map_err(|_| "SQL 파일의 크기를 확인할 수 없습니다.")?;
        if !metadata.is_file() || metadata.len() == 0 {
            return Err("내용이 있는 일반 SQL 파일을 선택하세요.".into());
        }
        let mut reader = Self {
            source: BufReader::with_capacity(WINDOW, file),
            buffer: Vec::new(),
            start: 0,
            eof: false,
            restriction: None,
            copy_line_start: true,
            bytes: 0,
            total: metadata.len(),
            line: 1,
        };
        reader.fill(3).await?;
        if reader.available().starts_with(b"\xef\xbb\xbf") {
            reader.advance(3);
        }
        Ok(reader)
    }

    pub(super) async fn next(&mut self) -> Result<Option<Statement>> {
        loop {
            if self.available().len() < 4 {
                self.fill(WINDOW).await?;
            }
            let input = self.available();
            let text = match std::str::from_utf8(input) {
                Ok(text) => text,
                Err(error) if !self.eof && error.error_len().is_none() => {
                    std::str::from_utf8(&input[..error.valid_up_to()])
                        .map_err(|_| "UTF-8 SQL 파일을 선택하세요.")?
                }
                Err(_) => return Err("UTF-8 SQL 파일을 선택하세요.".into()),
            };
            match sql_range::file_piece(text, self.eof)? {
                FilePiece::Sql { span, consumed } => {
                    let line = self.line + line_breaks(&input[..span.start]);
                    let text = text[span].to_owned();
                    if text.contains('\0') {
                        return Err("SQL 문장에 NUL 문자가 있습니다.".into());
                    }
                    self.advance(consumed);
                    return Ok(Some(Statement { text, line }));
                }
                FilePiece::Meta { span, consumed } => {
                    let (command, key) = dump_wrapper(&text[span])?;
                    match command {
                        "\\restrict" if self.restriction.is_none() => {
                            self.restriction = Some(key.to_owned())
                        }
                        "\\unrestrict" if self.restriction.as_deref() == Some(key) => {
                            self.restriction = None
                        }
                        _ => {
                            return Err(
                                "PostgreSQL 덤프의 restrict 경계와 키가 일치하지 않습니다.".into()
                            )
                        }
                    }
                    self.advance(consumed);
                }
                FilePiece::End => {
                    if self.restriction.is_some() {
                        return Err("PostgreSQL 덤프의 restrict 경계가 닫히지 않았습니다.".into());
                    }
                    self.advance(input.len());
                    return Ok(None);
                }
                FilePiece::NeedMore => {
                    let len = input.len();
                    if len >= MAX_STATEMENT {
                        return Err(
                            "SQL 문장과 앞선 주석은 각각 합쳐 8 MiB까지 읽을 수 있습니다.".into(),
                        );
                    }
                    self.fill(len.saturating_mul(2).clamp(WINDOW, MAX_STATEMENT))
                        .await?;
                }
            }
        }
    }

    pub(super) async fn begin_copy(&mut self) -> Result<()> {
        self.fill(WINDOW).await?;
        let input = self.available();
        let newline = input
            .iter()
            .position(|&byte| byte == b'\n')
            .ok_or("COPY 데이터가 다음 줄에서 시작해야 합니다.")?;
        if !input[..newline].iter().all(u8::is_ascii_whitespace) {
            return Err("COPY 문장의 세미콜론 뒤 줄바꿈부터 데이터를 배치하세요.".into());
        }
        self.advance(newline + 1);
        self.copy_line_start = true;
        Ok(())
    }

    // Only the marker needs lookahead. A single COPY row can span any number of buffers.
    pub(super) async fn copy_chunk(&mut self) -> Result<Option<Bytes>> {
        if self.available().len() < 4 {
            self.fill(WINDOW).await?;
        }
        let input = self.available();
        let mut row_start = self.copy_line_start;
        for index in 0..input.len() {
            if row_start && input[index] == b'\\' {
                let rest = &input[index..];
                let marker = if rest.starts_with(b"\\.\r\n") {
                    4
                } else if rest.starts_with(b"\\.\n") {
                    3
                } else if self.eof && rest == b"\\." {
                    2
                } else {
                    0
                };
                if marker > 0 && index == 0 {
                    self.advance(marker);
                    return Ok(None);
                }
                if marker > 0 || (!self.eof && rest.len() < 4) {
                    return Ok(Some(self.take_copy(index, true)));
                }
            }
            row_start = input[index] == b'\n';
        }
        if input.is_empty() {
            return Err("COPY 데이터가 \\. 종료 줄 없이 끝났습니다.".into());
        }
        Ok(Some(self.take_copy(input.len(), row_start)))
    }

    fn take_copy(&mut self, count: usize, next_row_start: bool) -> Bytes {
        let bytes = Bytes::copy_from_slice(&self.available()[..count]);
        self.advance(count);
        self.copy_line_start = next_row_start;
        bytes
    }

    fn advance(&mut self, count: usize) {
        self.line += line_breaks(&self.available()[..count]);
        self.start += count;
        self.bytes += count as u64;
    }

    fn available(&self) -> &[u8] {
        &self.buffer[self.start..]
    }

    async fn fill(&mut self, target: usize) -> Result<()> {
        if self.eof || self.available().len() >= target {
            return Ok(());
        }
        if self.start > 0 {
            self.buffer.drain(..self.start);
            self.start = 0;
        }
        while self.buffer.len() < target {
            let available = self
                .source
                .fill_buf()
                .await
                .map_err(|_| "SQL 파일을 읽을 수 없습니다.")?;
            if available.is_empty() {
                self.eof = true;
                break;
            }
            let count = available.len().min(target - self.buffer.len());
            self.buffer.extend_from_slice(&available[..count]);
            self.source.consume(count);
        }
        Ok(())
    }
}

fn line_breaks(bytes: &[u8]) -> u64 {
    bytes.iter().filter(|&&byte| byte == b'\n').count() as u64
}

fn dump_wrapper(line: &str) -> Result<(&str, &str)> {
    let mut fields = line.split_ascii_whitespace();
    let (Some(command @ ("\\restrict" | "\\unrestrict")), Some(key), None) =
        (fields.next(), fields.next(), fields.next())
    else {
        return Err(
            "SQL 파일에서는 PostgreSQL 덤프의 restrict 경계 외에 psql 명령을 사용할 수 없습니다."
                .into(),
        );
    };
    if key.len() > 128 || !key.bytes().all(|byte| byte.is_ascii_alphanumeric()) {
        return Err("PostgreSQL 덤프의 restrict 키가 올바르지 않습니다.".into());
    }
    Ok((command, key))
}
