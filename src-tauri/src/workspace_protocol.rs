use serde::Serialize;
use stackport::data_location::{DataLocation, DataMode};
use tauri::State;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Status {
    Available,
    Enabled,
    Conflict,
    Unsupported,
}

#[tauri::command]
pub async fn workspace_protocol_status(
    location: State<'_, DataLocation>,
) -> Result<Status, String> {
    if !matches!(location.mode, DataMode::Standard) {
        return Ok(Status::Unsupported);
    }
    #[cfg(windows)]
    return super::worker(|| association::configure(None)).await;
    #[cfg(not(windows))]
    Ok(Status::Unsupported)
}

#[tauri::command]
pub async fn set_workspace_protocol(
    location: State<'_, DataLocation>,
    enabled: bool,
) -> Result<Status, String> {
    if !matches!(location.mode, DataMode::Standard) {
        return Err("Windows 기본 작업 공간에서만 링크 연결을 변경할 수 있습니다.".into());
    }
    #[cfg(windows)]
    return super::worker(move || association::configure(Some(enabled))).await;
    #[cfg(not(windows))]
    {
        let _ = enabled;
        Ok(Status::Unsupported)
    }
}

#[cfg(windows)]
mod association {
    use super::Status;
    use std::path::Path;
    use windows::{
        core::HSTRING,
        Win32::{
            Foundation::HANDLE,
            System::Registry::{RegDeleteKeyTransactedW, HKEY},
        },
    };
    use windows_registry::{Key, Transaction, Value, CLASSES_ROOT, CURRENT_USER};

    const FAILURE: &str =
        "Windows 링크 설정을 변경하거나 읽을 수 없습니다. 현재 계정의 권한을 확인하세요.";
    const CLASSES: &str = r"Software\Classes";
    const ROOT: &str = "stackport";
    const COMMAND: &str = r"stackport\shell\open\command";
    const PATHS: [&str; 5] = [
        ROOT,
        r"stackport\DefaultIcon",
        r"stackport\shell",
        r"stackport\shell\open",
        COMMAND,
    ];

    struct Registration {
        command: String,
        icon: String,
    }

    impl Registration {
        fn for_exe(path: &Path) -> Result<Self, String> {
            let invalid = "이 앱 경로는 Windows 링크에 사용할 수 없습니다.";
            let exe = path.to_str().ok_or(invalid)?;
            let exe = exe.strip_prefix(r"\\?\").unwrap_or(exe);
            if !path.is_absolute()
                || !exe.as_bytes().get(1..3).is_some_and(|s| s == b":\\")
                || exe.contains(['"', '%'])
                || exe.chars().any(char::is_control)
            {
                return Err(invalid.into());
            }
            Ok(Self {
                command: format!(r#""{exe}" --open "%1""#),
                icon: format!(r#""{exe}",0"#),
            })
        }

        fn values(&self, path: &str) -> Vec<(&'static str, &str)> {
            match path {
                ROOT => vec![
                    ("", "URL:StackPort"),
                    ("URL Protocol", ""),
                    ("StackPortOwner", "StackPort.v1"),
                ],
                COMMAND => vec![("", &self.command)],
                r"stackport\DefaultIcon" => vec![("", &self.icon)],
                _ => vec![],
            }
        }

        // Refuse to remove or take over a handler installed by another binary,
        // or a registration that has acquired any extra values or verbs.
        fn status(&self, base: &Key, tx: &Transaction) -> Result<Status, String> {
            for path in PATHS {
                let key = match base.options().transaction(tx).read().open(path) {
                    Ok(key) => key,
                    Err(error) if error.code().0 as u32 == 0x80070002 => {
                        return Ok(if path == ROOT {
                            Status::Available
                        } else {
                            Status::Conflict
                        });
                    }
                    Err(_) => return Err(FAILURE.into()),
                };
                let values = self.values(path);
                let children = PATHS
                    .iter()
                    .filter(|p| {
                        p.rsplit_once('\\')
                            .is_some_and(|(parent, _)| parent == path)
                    })
                    .count();
                if key.keys().map_err(|_| FAILURE)?.count() != children
                    || key.values().map_err(|_| FAILURE)?.count() != values.len()
                    || values
                        .iter()
                        .any(|(name, value)| key.get_value(name).ok() != Some(Value::from(*value)))
                {
                    return Ok(Status::Conflict);
                }
            }
            Ok(Status::Enabled)
        }

        fn change(&self, base: &Key, tx: &Transaction, enable: bool) -> Result<Status, String> {
            let status = self.status(base, tx)?;
            if enable && status == Status::Available {
                for path in PATHS {
                    let key = base
                        .options()
                        .transaction(tx)
                        .read()
                        .write()
                        .create()
                        .open(path)
                        .map_err(|_| FAILURE)?;
                    for (name, value) in self.values(path) {
                        key.set_string(name, value).map_err(|_| FAILURE)?;
                    }
                }
                Ok(Status::Enabled)
            } else if !enable && status == Status::Enabled {
                for path in PATHS.into_iter().rev() {
                    // Remove only known leaf keys, never an arbitrary subtree.
                    // SAFETY: both handles outlive the synchronous registry call.
                    unsafe {
                        RegDeleteKeyTransactedW(
                            HKEY(base.as_raw()),
                            &HSTRING::from(path),
                            0,
                            None,
                            HANDLE(tx.as_raw()),
                            None,
                        )
                        .ok()
                        .map_err(|_| FAILURE)?;
                    }
                }
                Ok(Status::Available)
            } else {
                Err("링크 설정이 바뀌었습니다. 다시 확인하세요.".into())
            }
        }
    }

    fn inspect(registration: &Registration) -> Result<Status, String> {
        let tx = Transaction::new().map_err(|_| FAILURE)?;
        let base = CURRENT_USER
            .options()
            .transaction(&tx)
            .read()
            .open(CLASSES)
            .map_err(|_| FAILURE)?;
        let status = registration.status(&base, &tx)?;
        if status == Status::Available {
            match CLASSES_ROOT.open(ROOT) {
                Ok(_) => return Ok(Status::Conflict),
                Err(error) if error.code().0 as u32 == 0x80070002 => {}
                Err(_) => return Err(FAILURE.into()),
            }
        }
        Ok(status)
    }

    pub(super) fn configure(request: Option<bool>) -> Result<Status, String> {
        let path = std::env::current_exe().map_err(|_| FAILURE)?;
        let registration = Registration::for_exe(&path)?;
        let status = inspect(&registration)?;
        let Some(enabled) = request else {
            return Ok(status);
        };
        if !matches!(
            (enabled, status),
            (true, Status::Available) | (false, Status::Enabled)
        ) {
            return Ok(status);
        }
        let action = if enabled { "등록" } else { "해제" };
        let answer = rfd::MessageDialog::new()
            .set_title(format!("Windows 링크 연결 {action}"))
            .set_description(format!(
                "현재 Windows 사용자에게 stackport:// 링크를 여는 앱으로 아래 실행 파일을 {action}하시겠습니까?\n\n{}\n\n외부 링크는 앱에서 대상을 확인한 후 열립니다.",
                path.display()))
            .set_buttons(rfd::MessageButtons::OkCancel).show();
        if answer != rfd::MessageDialogResult::Ok {
            return Ok(status);
        }
        if inspect(&registration)? != status {
            return Err("링크 연결이 변경되었습니다. 다시 확인하세요.".into());
        }
        let tx = Transaction::new().map_err(|_| FAILURE)?;
        let base = CURRENT_USER
            .options()
            .transaction(&tx)
            .read()
            .write()
            .open(CLASSES)
            .map_err(|_| FAILURE)?;
        let next = registration.change(&base, &tx, enabled)?;
        drop(base);
        tx.commit().map_err(|_| FAILURE)?;
        Ok(next)
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn protocol_command_quotes_app_and_only_one_link_argument() {
            let app = Registration::for_exe(Path::new(r"C:\데스크톱 앱\StackPort.exe")).unwrap();
            assert_eq!(app.command, r#""C:\데스크톱 앱\StackPort.exe" --open "%1""#);
            for bad in [
                r"\\server\share\app.exe",
                "relative.exe",
                r"C:\%1\app.exe",
                "C:\\bad\".exe",
            ] {
                assert!(Registration::for_exe(Path::new(bad)).is_err());
            }
        }

        #[test]
        fn handler_lifecycle_is_scoped_to_exact_registration_in_rolled_back_transaction() {
            // Private scratch key, never Software\Classes. Deliberately never commit.
            let tx = Transaction::new().unwrap();
            let scratch = format!(
                r"Software\StackPort-Test-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            );
            assert!(CURRENT_USER.open(&scratch).is_err());
            let base = CURRENT_USER
                .options()
                .transaction(&tx)
                .read()
                .write()
                .create()
                .open(&scratch)
                .unwrap();
            let app = Registration::for_exe(Path::new(r"C:\Program Files\StackPort.exe")).unwrap();
            let other = Registration::for_exe(Path::new(r"C:\Other\StackPort.exe")).unwrap();
            assert_eq!(app.status(&base, &tx).unwrap(), Status::Available);
            assert_eq!(app.change(&base, &tx, true).unwrap(), Status::Enabled);
            assert_eq!(app.status(&base, &tx).unwrap(), Status::Enabled);
            assert_eq!(other.status(&base, &tx).unwrap(), Status::Conflict);
            assert!(other.change(&base, &tx, false).is_err());
            let key = base
                .options()
                .transaction(&tx)
                .read()
                .write()
                .open(ROOT)
                .unwrap();
            key.set_string("extra", "keep").unwrap();
            assert!(app.change(&base, &tx, false).is_err());
            key.remove_value("extra").unwrap();
            drop(key);
            assert_eq!(app.change(&base, &tx, false).unwrap(), Status::Available);
            assert_eq!(app.status(&base, &tx).unwrap(), Status::Available);
            drop(base);
            drop(tx);
            assert!(CURRENT_USER.open(&scratch).is_err());
        }
    }
}
