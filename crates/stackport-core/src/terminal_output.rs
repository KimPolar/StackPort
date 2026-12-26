//! Explicit, atomic exports of rendered terminal output and session recordings.

use crate::{
    local_file::{write_new_file, NewFile},
    Result,
};
use chrono::DateTime;
use serde::Deserialize;
use std::io::Write;
use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

const MAX_OUTPUT_BYTES: usize = 16 * 1024 * 1024;
const MAX_LOG_BYTES: usize = 8 * 1024 * 1024;
const MAX_EVENT_BYTES: usize = 2 * 1024 * 1024;
const MAX_RECORDING_ROWS: usize = 20_000;

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TerminalOutputFormat {
    Txt,
    Ansi,
    Log,
}

pub fn save_terminal_output(
    destination: &str,
    format: TerminalOutputFormat,
    text: &str,
) -> Result<usize> {
    let extension = match format {
        TerminalOutputFormat::Txt => "txt",
        TerminalOutputFormat::Ansi => "ansi",
        TerminalOutputFormat::Log => "log",
    };
    if text.is_empty() || text.len() > MAX_OUTPUT_BYTES {
        return Err("비어 있지 않은 16 MiB 이하의 터미널 출력만 저장할 수 있습니다.".into());
    }
    write_new_file(
        destination,
        Some(extension),
        ".stackport-terminal-",
        text.as_bytes(),
    )
}

// Never accept command text, arguments or raw keys in the event stream.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct InputEvent<'a> {
    at: &'a str,
    #[serde(rename = "type")]
    kind: &'a str,
}

fn utc_millis(value: &str) -> bool {
    value.len() == 24
        && value.as_bytes()[10] == b'T'
        && value.as_bytes()[19] == b'.'
        && value.ends_with('Z')
        && DateTime::parse_from_rfc3339(value).is_ok()
}

fn valid_event(line: &str) -> bool {
    // Serde can also decode a struct from an array. Require a JSON object.
    line.trim_start().starts_with('{')
        && serde_json::from_str::<InputEvent>(line).is_ok_and(|event| {
            utc_millis(event.at) && matches!(event.kind, "command" | "interrupt" | "clear")
        })
}

fn valid_output(line: &str) -> bool {
    line.strip_prefix('[')
        .and_then(|line| line.split_once("] "))
        .is_some_and(|(at, text)| utc_millis(at) && !text.trim().is_empty())
}

fn valid_stream(text: &str, valid_row: fn(&str) -> bool) -> bool {
    text.is_empty()
        || (text.ends_with("\r\n")
            && text.split_terminator("\r\n").enumerate().all(|(i, row)| {
                i < MAX_RECORDING_ROWS
                    && !row.chars().any(|ch| ch.is_control() && ch != '\t')
                    && valid_row(row)
            }))
}

/// Publish both reviewed streams together. Preserve the exact UTF-8 bytes,
/// including empty members, without deriving any ZIP names from user input.
pub fn save_terminal_recording(destination: &str, output: &str, input: &str) -> Result<usize> {
    if output.is_empty() && input.is_empty() {
        return Err("저장할 세션 기록이 없습니다.".into());
    }
    if output.len() > MAX_LOG_BYTES || input.len() > MAX_EVENT_BYTES {
        return Err("출력 로그는 8 MiB, 입력 이벤트는 2 MiB까지 저장할 수 있습니다.".into());
    }
    if !valid_stream(output, valid_output) || !valid_stream(input, valid_event) {
        return Err(
            "세션 기록의 형식이 올바르지 않거나 각 기록의 2만 줄 한도를 초과했습니다.".into(),
        );
    }

    let staged = NewFile::stage(destination, Some("zip"), ".stackport-recording-")?;
    let mut zip = ZipWriter::new(staged.writer()?);
    let options = SimpleFileOptions::default()
        .compression_method(CompressionMethod::Deflated)
        .unix_permissions(0o600);
    for (name, text) in [("output.log", output), ("input.jsonl", input)] {
        zip.start_file(name, options)
            .map_err(|_| "세션 ZIP 항목을 만들 수 없습니다.")?;
        zip.write_all(text.as_bytes())
            .map_err(|_| "세션 ZIP 파일에 기록할 수 없습니다.")?;
    }
    let file = zip
        .finish()
        .map_err(|_| "세션 ZIP 파일을 완성할 수 없습니다.")?;
    let size = file
        .metadata()
        .map_err(|_| "세션 ZIP 파일의 크기를 확인할 수 없습니다.")?
        .len();
    drop(file);
    staged.publish()?;
    Ok(size as usize)
}
