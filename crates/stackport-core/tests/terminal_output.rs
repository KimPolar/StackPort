use stackport_core::{save_terminal_output, save_terminal_recording, TerminalOutputFormat};
use std::io::Read;

#[test]
fn writes_exact_utf8_and_leaves_existing_files_untouched() {
    let dir = tempfile::tempdir().unwrap();
    let txt = dir.path().join("output.txt");
    let ansi = dir.path().join("output.ansi");
    let text = "한글 출력\r\n";
    let styled = "\u{1b}[38;2;123;45;67m한글 출력\u{1b}[0m\r\n";
    assert_eq!(
        save_terminal_output(txt.to_str().unwrap(), TerminalOutputFormat::Txt, text).unwrap(),
        text.len()
    );
    assert_eq!(
        save_terminal_output(ansi.to_str().unwrap(), TerminalOutputFormat::Ansi, styled).unwrap(),
        styled.len()
    );
    assert!(save_terminal_output(
        txt.to_str().unwrap(),
        TerminalOutputFormat::Txt,
        "replacement"
    )
    .is_err());
    assert_eq!(std::fs::read(txt).unwrap(), text.as_bytes());
    assert_eq!(std::fs::read(ansi).unwrap(), styled.as_bytes());
    assert_eq!(dir.path().read_dir().unwrap().count(), 2);
}

#[test]
fn timestamp_logs_use_new_log_files_only() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("한글.LOG");
    let wrong = dir.path().join("other.txt");
    let text = "[2026-12-26T16:02:03.456Z] 연결 완료\r\n";
    let write = |path: &std::path::Path| {
        save_terminal_output(path.to_str().unwrap(), TerminalOutputFormat::Log, text)
    };
    assert!(write(&wrong).is_err());
    assert!(!wrong.exists());
    assert_eq!(write(&log).unwrap(), text.len());
    assert!(write(&log).is_err());
    assert_eq!(std::fs::read(&log).unwrap(), text.as_bytes());
    assert_eq!(dir.path().read_dir().unwrap().count(), 1);
}

#[test]
fn rejects_unsupported_paths_and_large_or_empty_snapshots() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("output.txt");
    let wrong = dir.path().join("output.exe");
    assert!(
        save_terminal_output(wrong.to_str().unwrap(), TerminalOutputFormat::Txt, "sample").is_err()
    );
    assert!(save_terminal_output("relative.txt", TerminalOutputFormat::Txt, "sample").is_err());
    assert!(save_terminal_output(target.to_str().unwrap(), TerminalOutputFormat::Txt, "").is_err());
    let large = "x".repeat(16 * 1024 * 1024 + 1);
    assert!(
        save_terminal_output(target.to_str().unwrap(), TerminalOutputFormat::Txt, &large).is_err()
    );
    assert_eq!(dir.path().read_dir().unwrap().count(), 0);
}

const OUTPUT: &str = "[2026-12-27T00:00:00.123Z] 작업 완료\r\n";
const EVENT: &str = "{\"at\":\"2026-12-27T00:00:00.001Z\",\"type\":\"command\"}\r\n";

#[test]
fn recording_contains_only_the_exact_reviewed_streams_even_if_one_is_empty() {
    let dir = tempfile::tempdir().unwrap();
    let events = format!(
        "{EVENT}{}{}",
        EVENT.replace("command", "interrupt"),
        EVENT.replace("command", "clear")
    );
    for (index, (output, input)) in [(OUTPUT, events.as_str()), ("", EVENT), (OUTPUT, "")]
        .into_iter()
        .enumerate()
    {
        let path = dir.path().join(format!("세션 기록 {index}.ZIP"));
        let bytes = save_terminal_recording(path.to_str().unwrap(), output, input).unwrap();
        let file = std::fs::File::open(&path).unwrap();
        assert_eq!(file.metadata().unwrap().len(), bytes as u64);
        let mut archive = zip::ZipArchive::new(file).unwrap();
        assert_eq!(archive.len(), 2);
        for (name, expected) in [("output.log", output), ("input.jsonl", input)] {
            let mut entry = archive.by_name(name).unwrap();
            assert!(entry.is_file());
            let mut actual = Vec::new();
            entry.read_to_end(&mut actual).unwrap();
            assert_eq!(actual, expected.as_bytes());
        }
    }
    assert_eq!(dir.path().read_dir().unwrap().count(), 3);
}

#[test]
fn recording_rejects_non_event_data_without_echoing_or_writing_it() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("invalid.zip");
    let save =
        |output: &str, input: &str| save_terminal_recording(path.to_str().unwrap(), output, input);
    for bad in [
        "SP-PRIVATE\r\n".to_string(),
        "[\"2026-12-27T00:00:00.000Z\",\"command\"]\r\n".to_string(),
        EVENT.replace('}', ",\"text\":\"SP-PRIVATE\"}"),
        EVENT.replace('}', ",\"type\":\"clear\"}"),
        EVENT.replace("command", "SP-PRIVATE"),
        EVENT.replace("command", "keypress"),
        EVENT.replace("at", "when"),
        EVENT.replace(".001Z", "Z"),
        EVENT.replace("12-27", "02-30"),
        EVENT.replace('Z', "+00:00"),
        EVENT.replace("\r\n", "\n"),
        EVENT.trim_end().to_string(),
        format!("{EVENT}\r\n"),
    ] {
        let error = save(OUTPUT, &bad).unwrap_err();
        assert!(!error.contains("SP-PRIVATE"));
    }
    for bad in [
        "SP-PRIVATE\r\n".to_string(),
        OUTPUT.replace("작업", "\x1b[8mSP-PRIVATE"),
        OUTPUT.replace("작업", "SP-PRIVATE\nother"),
        OUTPUT.replace("작업 완료", " "),
        OUTPUT.replace('Z', "+09:00"),
        OUTPUT.replace("12-27", "13-01"),
        OUTPUT.trim_end().to_string(),
    ] {
        let error = save(&bad, EVENT).unwrap_err();
        assert!(!error.contains("SP-PRIVATE"));
    }
    assert!(save("", "").is_err());
    assert_eq!(dir.path().read_dir().unwrap().count(), 0);
}

#[test]
fn recording_requires_a_new_absolute_zip_path() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("existing.zip");
    std::fs::write(&path, b"preserve").unwrap();
    for invalid in [
        path.clone(),
        dir.path().join("other.txt"),
        dir.path().join("missing").join("other.zip"),
        "relative.zip".into(),
    ] {
        assert!(save_terminal_recording(invalid.to_str().unwrap(), OUTPUT, EVENT).is_err());
    }
    assert_eq!(std::fs::read(path).unwrap(), b"preserve");
    assert_eq!(dir.path().read_dir().unwrap().count(), 1);
}

#[test]
fn recording_enforces_independent_line_and_byte_caps_before_export() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("limits.zip");
    let save =
        |output: &str, input: &str| save_terminal_recording(path.to_str().unwrap(), output, input);
    assert!(save(&OUTPUT.repeat(20_001), EVENT).is_err());
    assert!(save(OUTPUT, &EVENT.repeat(20_001)).is_err());
    let output = format!("[2026-12-27T00:00:00.123Z] {}\r\n", "x".repeat(4096 - 29)).repeat(2048);
    assert_eq!(output.len(), 8 * 1024 * 1024);
    assert!(save(&format!("{output}{OUTPUT}"), EVENT).is_err());
    let input = format!("{}{EVENT}", " ".repeat(2 * 1024 * 1024));
    assert!(save(OUTPUT, &input).is_err());
    assert_eq!(dir.path().read_dir().unwrap().count(), 0);
    save(&output, &EVENT.repeat(20_000)).unwrap();
    assert_eq!(dir.path().read_dir().unwrap().count(), 1);
}
