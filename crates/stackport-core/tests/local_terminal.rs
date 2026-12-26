use serde_json::json;
use stackport_core::{local_terminal_catalog, LocalTerminalOptions};

#[test]
fn launch_options_are_typed_and_reject_extra_commands_or_arguments() {
    let input = json!({
        "shell": "cmd", "directory": null, "distribution": null, "executable": null,
        "pathEntries": [], "environment": [{"name": "SP_MODE", "value": "demo"}],
    });
    let parsed: LocalTerminalOptions = serde_json::from_value(input.clone()).unwrap();
    assert_eq!(parsed.environment[0].name, "SP_MODE");
    for extra in ["command", "args", "save", "path_entries"] {
        let mut invalid = input.clone();
        invalid[extra] = json!("echo ignored");
        assert!(serde_json::from_value::<LocalTerminalOptions>(invalid).is_err());
    }
    let mut invalid = input;
    invalid["environment"][0]["script"] = json!("echo ignored");
    assert!(serde_json::from_value::<LocalTerminalOptions>(invalid).is_err());
    let catalog = serde_json::to_value(local_terminal_catalog()).unwrap();
    assert_eq!(catalog.as_object().unwrap().len(), 2);
    assert!(catalog["wslDistributions"].is_array());
    assert!(catalog["gitBash"].is_null() || catalog["gitBash"].is_string());
}

#[cfg(windows)]
mod windows {
    use super::*;
    use stackport_core::{LocalTerminalVariable, TerminalManager};
    use std::{
        env, fs,
        path::{Path, PathBuf},
        time::{Duration, Instant},
    };

    fn options(shell: &str) -> LocalTerminalOptions {
        serde_json::from_value(json!({ "shell": shell })).unwrap()
    }

    fn variable(name: &str, value: &str) -> LocalTerminalVariable {
        LocalTerminalVariable {
            name: name.into(),
            value: value.into(),
        }
    }

    fn system_cmd() -> PathBuf {
        physical_path(&PathBuf::from(env::var_os("SystemRoot").unwrap()).join(r"System32\cmd.exe"))
    }

    fn physical_path(path: &Path) -> PathBuf {
        let path = path.canonicalize().unwrap();
        let path = path.to_str().unwrap();
        PathBuf::from(path.strip_prefix(r"\\?\").unwrap_or(path))
    }

    fn rejected(input: LocalTerminalOptions) {
        let manager = TerminalManager::default();
        let error = manager.open_local(input, 24, 120).unwrap_err();
        assert!(!error.contains("PRIVATE"));
        assert!(!error.contains(r":\"));
    }

    #[test]
    fn accepts_only_matching_shell_options_and_local_executable_paths() {
        rejected(options("bash -i"));
        rejected(options("custom"));
        rejected(options("wsl"));
        let cmd = system_cmd().to_str().unwrap().to_owned();
        for shell in ["cmd", "powershell", "git-bash", "wsl"] {
            let mut input = options(shell);
            input.executable = Some(cmd.clone());
            rejected(input);
        }
        for path in [
            "cmd.exe",
            r".\cmd.exe",
            r"\\host\share\PRIVATE.exe",
            r"\\?\C:\Windows\System32\cmd.exe",
            r"C:\Windows\System32\cmd.exe:PRIVATE",
            "cmd.exe /c echo PRIVATE",
            &format!("{cmd} /C echo PRIVATE"),
            &format!("\"{cmd}\""),
        ] {
            let mut input = options("custom");
            input.executable = Some(path.into());
            rejected(input);
        }
        for path in ["", ".", r"C:PRIVATE", r"\\host\share", &cmd] {
            let mut input = options("cmd");
            input.directory = Some(path.into());
            rejected(input);
        }
        let mut input = options("cmd");
        input.distribution = Some("PRIVATE".into());
        rejected(input);
        let mut input = options("wsl");
        input.distribution = Some("--exec PRIVATE".into());
        rejected(input);
        let mut input = options("wsl");
        input.environment.push(variable("SP_TEST", "PRIVATE"));
        rejected(input);
        let mut input = options("wsl");
        input.path_entries.push(r"C:\".into());
        rejected(input);
    }

    #[test]
    fn rejects_duplicate_injected_and_sensitive_overrides_without_echoing_values() {
        for name in [
            "",
            "9X",
            "A B",
            "A=B",
            "B\nC",
            "PaTh",
            "PathExt",
            "COMSPEC",
            "windir",
            "SystemRoot",
            "HOME",
            "USERPROFILE",
            "MSYS2_PATH_TYPE",
            "CHERE_INVOKING",
            "original_path",
            "BASH_ENV",
            "ENV",
            "PROMPT_COMMAND",
            "PS1",
            "PSModulePath",
            "PSExecutionPolicyPreference",
            "GIT_SSH_COMMAND",
            "Git_Config_Count",
            "LD_PRELOAD",
            "NODE_OPTIONS",
            "PYTHONSTARTUP",
            "DOTNET_STARTUP_HOOKS",
            "DB_Password",
            "api_key",
            "auth_token",
            "PRIVATE_KEY",
        ] {
            let mut input = options("cmd");
            input.environment.push(variable(name, "PRIVATE"));
            rejected(input);
        }
        for value in [
            "\x1bPRIVATE",
            "a\r\nPRIVATE",
            "x\u{202e}PRIVATE",
            "password=PRIVATE",
            "postgres://user:PRIVATE@host/db",
            &"한".repeat(1366),
        ] {
            let mut input = options("cmd");
            input.environment.push(variable("SP_MODE", value));
            rejected(input);
        }
        let mut input = options("cmd");
        input.environment = vec![variable("mode", "ok"), variable("MODE", "PRIVATE")];
        rejected(input);
        let root = tempfile::tempdir().unwrap();
        let here = root.path().to_str().unwrap();
        let mut input = options("cmd");
        input.path_entries = vec![here.into(), here.to_uppercase()];
        rejected(input);
        let joined = root.path().join("PRIVATE;extra");
        fs::create_dir(&joined).unwrap();
        let mut input = options("cmd");
        input.path_entries = vec![joined.to_str().unwrap().into()];
        rejected(input);
    }

    fn wait_for(manager: &TerminalManager, id: &str, expected: &[&str]) {
        let deadline = Instant::now() + Duration::from_secs(30);
        let mut data = Vec::new();
        while Instant::now() < deadline {
            let output = manager.read(id).unwrap();
            assert!(output.output_error.is_none());
            data.extend(output.data);
            let text = String::from_utf8_lossy(&data);
            if expected.iter().all(|value| text.contains(*value)) {
                return;
            }
            if output.output_closed {
                break;
            }
        }
        panic!("local shell did not report the requested workspace settings");
    }

    fn configured(shell: &str, base: &Path) -> LocalTerminalOptions {
        let mut input = options(shell);
        input.directory = Some(base.to_str().unwrap().into());
        input.path_entries = vec![base.join("tools").to_str().unwrap().into()];
        input.environment = vec![variable("SP_LOCAL_TEST_VALUE", "child-only")];
        input
    }

    #[test]
    fn cmd_and_powershell_inherit_the_selected_directory_and_private_path_prefix() {
        let root = tempfile::tempdir().unwrap();
        let folder = root.path().join("한글 작업");
        let tools = folder.join("tools");
        fs::create_dir_all(&tools).unwrap();
        let folder = physical_path(&folder);
        let tools = physical_path(&tools);
        let original_path = env::var_os("PATH");
        let original_mode = env::var_os("SP_LOCAL_TEST_VALUE");
        let manager = TerminalManager::default();
        for shell in ["cmd", "powershell"] {
            let info = manager
                .open_local(configured(shell, &folder), 30, 600)
                .unwrap();
            assert!(info.target.is_none() && info.environment.is_none());
            assert_eq!(info.shell, shell);
            if shell == "powershell" {
                let authority = info.cwd_authority.as_deref().unwrap();
                wait_for(
                    &manager,
                    &info.id,
                    &[&format!("\x1b]7;file://{authority}/")],
                );
                manager.write(&info.id, b"Write-Output ('SP_VALUE=' + $env:SP_LOCAL_TEST_VALUE); Write-Output ('SP_PATH=' + $env:Path.Split(';')[0]); Write-Output ('SP_CWD=' + $pwd.Path)\r").unwrap();
            } else {
                assert!(info.cwd_authority.is_none());
                let length = tools.to_str().unwrap().encode_utf16().count();
                let echo = format!("echo SP_VALUE=%SP_LOCAL_TEST_VALUE%\recho SP_PATH=%PATH:~0,{length}%\recho SP_CWD=%CD%\r");
                manager.write(&info.id, echo.as_bytes()).unwrap();
            }
            wait_for(
                &manager,
                &info.id,
                &[
                    "SP_VALUE=child-only",
                    &format!("SP_PATH={}", tools.display()),
                    &format!("SP_CWD={}", folder.display()),
                ],
            );
            manager.close(&info.id).unwrap();
            assert_eq!(env::var_os("PATH"), original_path);
            assert_eq!(env::var_os("SP_LOCAL_TEST_VALUE"), original_mode);
        }
        if original_mode.is_none() {
            let ordinary = manager.open("cmd", 24, 120).unwrap();
            manager
                .write(
                    &ordinary.id,
                    b"if not defined SP_LOCAL_TEST_VALUE echo SP_%TERM%\r",
                )
                .unwrap();
            wait_for(&manager, &ordinary.id, &["SP_xterm-256color"]);
            manager.close(&ordinary.id).unwrap();
        }
    }

    #[test]
    fn explicitly_selected_local_executable_has_no_implicit_command_arguments() {
        let manager = TerminalManager::default();
        let mut input = options("custom");
        let cmd = system_cmd();
        input.executable = Some(cmd.to_str().unwrap().into());
        let info = manager.open_local(input, 24, 500).unwrap();
        assert_eq!(info.shell, "custom");
        assert!(info.target.is_none());
        manager
            .write(&info.id, b"echo SP_EXE=[%CMDCMDLINE%]\r")
            .unwrap();
        wait_for(
            &manager,
            &info.id,
            &[&format!("SP_EXE=[{}]", cmd.display())],
        );
        manager.close(&info.id).unwrap();
    }

    #[test]
    fn installed_git_bash_inherits_the_local_folder_and_can_find_unix_tools() {
        let Some(executable) = local_terminal_catalog().git_bash else {
            return;
        };
        assert!(executable.to_ascii_lowercase().ends_with(r"\bin\bash.exe"));
        let root = tempfile::tempdir().unwrap();
        let folder = root.path().join("sp work");
        fs::create_dir_all(folder.join("tools")).unwrap();
        let manager = TerminalManager::default();
        let mut input = configured("git-bash", &folder);
        input.executable = Some(executable);
        input.environment.push(variable("HISTFILE", "/dev/null"));
        let info = manager.open_local(input, 30, 500).unwrap();
        assert_eq!(info.shell, "git-bash");
        assert!(info.target.is_none() && info.cwd_authority.is_none());
        let check = r#"unset HISTFILE; printf 'SP_VALUE=%s\nSP_DIR=%s\n' "$SP_LOCAL_TEST_VALUE" "$PWD"; case ":$PATH:" in *":$PWD/tools:"*) printf 'SP_PATH=%s\n' ok;; esac; command -v grep awk sed >/dev/null && printf 'SP_TOOLS=%s\n' ok"#;
        manager
            .write(&info.id, format!("{check}\r").as_bytes())
            .unwrap();
        wait_for(
            &manager,
            &info.id,
            &[
                "SP_VALUE=child-only",
                "/sp work",
                "SP_PATH=ok",
                "SP_TOOLS=ok",
            ],
        );
        manager.close(&info.id).unwrap();
    }
}
