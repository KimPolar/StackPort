use stackport_core::TerminalManager;

#[test]
fn rejects_invalid_local_startup_without_echoing_the_command() {
    let manager = TerminalManager::default();
    for (shell, command, rows, cols) in [
        ("ssh", "echo PRIVATE", 24, 80),
        ("cmd.exe", "echo PRIVATE", 24, 80),
        ("cmd", "echo PRIVATE", 0, 80),
        ("powershell", "echo PRIVATE", 24, 1001),
        ("cmd", "", 24, 80),
        ("cmd", "  ", 24, 80),
        ("cmd", " echo PRIVATE", 24, 80),
        ("cmd", "echo password=PRIVATE", 24, 80),
        ("cmd", "echo --token PRIVATE", 24, 80),
        ("powershell", "echo ghp_PRIVATE0000000000000000", 24, 80),
    ] {
        let error = manager
            .open_startup(shell, command, rows, cols)
            .unwrap_err();
        assert!(!error.contains("PRIVATE"));
    }
    for invalid in [
        '\0', '\n', '\r', '\t', '\x1b', '\x7f', '\u{85}', '\u{061c}', '\u{200b}', '\u{200f}',
        '\u{2028}', '\u{2029}', '\u{202e}', '\u{2066}', '\u{2069}', '\u{feff}', '\u{fffd}',
    ] {
        let command = format!("echo PRIVATE{invalid}echo more");
        let error = manager.open_startup("cmd", &command, 24, 80).unwrap_err();
        assert!(!error.contains("PRIVATE"));
    }
    let too_long = format!("echo {}", "한".repeat(1364));
    let error = manager.open_startup("cmd", &too_long, 24, 80).unwrap_err();
    assert!(error.contains("4,095"));
    assert!(!manager.close_finished_startup("missing").unwrap());
}

#[cfg(windows)]
mod windows {
    use super::*;
    use std::time::{Duration, Instant};

    fn wait_for_exit(manager: &TerminalManager, id: &str, code: u32, expected: &str) {
        let deadline = Instant::now() + Duration::from_secs(20);
        let mut bytes = Vec::new();
        while Instant::now() < deadline {
            let output = manager.read(id).unwrap();
            assert!(output.output_error.is_none());
            bytes.extend(output.data);
            if let Some(exit) = output.exit {
                assert!(exit.error.is_none());
                assert_eq!(exit.code, Some(code));
                if String::from_utf8_lossy(&bytes).contains(expected) {
                    return;
                }
                if output.output_closed {
                    break;
                }
            }
        }
        panic!("expected the shell exit and its exact UTF-8 output");
    }

    #[test]
    fn quoted_unicode_paths_and_nonzero_status_survive_both_shells() {
        let manager = TerminalManager::default();
        for (shell, command, expected) in [
            (
                "cmd",
                r#"echo "C:\자료 폴더\A & B\확인!" & exit /b 7"#,
                r#""C:\자료 폴더\A & B\확인!""#,
            ),
            (
                "powershell",
                r#"Write-Output "C:\자료 폴더\A & B\확인!"; exit 7"#,
                r#"C:\자료 폴더\A & B\확인!"#,
            ),
        ] {
            let info = manager.open_startup(shell, command, 24, 120).unwrap();
            assert_eq!(info.shell, shell);
            assert!(info.process_id.is_some());
            assert!(info.cwd_authority.is_none() && info.target.is_none());
            assert!(!serde_json::to_string(&info).unwrap().contains("확인"));
            wait_for_exit(&manager, &info.id, 7, expected);
            assert!(!manager.close_finished_startup(&info.id).unwrap());
            assert_eq!(manager.read(&info.id).unwrap().exit.unwrap().code, Some(7));
            manager.close(&info.id).unwrap();
        }
    }

    #[test]
    fn zero_exit_auto_closes_only_startup_sessions() {
        let manager = TerminalManager::default();
        let ordinary = manager.open("cmd", 24, 100).unwrap();
        assert!(!manager.close_finished_startup(&ordinary.id).unwrap());
        manager.write(&ordinary.id, b"exit /b 0\r").unwrap();
        wait_for_exit(&manager, &ordinary.id, 0, "");
        assert!(!manager.close_finished_startup(&ordinary.id).unwrap());

        for (shell, command, expected) in [
            (
                "cmd",
                r#"echo "%TERM%" C:\자료 폴더\"#,
                r#""xterm-256color" C:\자료 폴더\"#,
            ),
            ("powershell", "Write-Output '작업 완료'", "작업 완료"),
        ] {
            let info = manager.open_startup(shell, command, 24, 100).unwrap();
            wait_for_exit(&manager, &info.id, 0, expected);
            assert!(manager.close_finished_startup(&info.id).unwrap());
            assert!(manager.read(&info.id).is_err());
            assert!(!manager.close_finished_startup(&info.id).unwrap());
        }
        assert_eq!(
            manager.read(&ordinary.id).unwrap().exit.unwrap().code,
            Some(0)
        );
        manager.close(&ordinary.id).unwrap();
    }
}
