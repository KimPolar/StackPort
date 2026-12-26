//! Per-launch Windows shell settings. Paths and overrides belong only to the
//! child process, never to a saved terminal or to StackPort's own environment.

use super::{TerminalInfo, TerminalManager};
use crate::Result;
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LocalTerminalOptions {
    pub shell: String,
    pub executable: Option<String>,
    pub distribution: Option<String>,
    pub directory: Option<String>,
    #[serde(default)]
    pub path_entries: Vec<String>,
    #[serde(default)]
    pub environment: Vec<LocalTerminalVariable>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LocalTerminalVariable {
    pub name: String,
    pub value: String,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalTerminalCatalog {
    pub git_bash: Option<String>,
    pub wsl_distributions: Vec<String>,
}

pub fn local_terminal_catalog() -> LocalTerminalCatalog {
    #[cfg(windows)]
    {
        LocalTerminalCatalog {
            git_bash: windows::find_git().and_then(|path| path.into_os_string().into_string().ok()),
            wsl_distributions: windows::distributions(),
        }
    }
    #[cfg(not(windows))]
    LocalTerminalCatalog::default()
}

impl TerminalManager {
    pub fn open_local(
        &self,
        options: LocalTerminalOptions,
        rows: u16,
        cols: u16,
    ) -> Result<TerminalInfo> {
        self.open_local_with_tools(options, rows, cols, &[])
    }

    pub fn open_local_with_tools(
        &self,
        options: LocalTerminalOptions,
        rows: u16,
        cols: u16,
        tools: &[String],
    ) -> Result<TerminalInfo> {
        if !tools.is_empty() && !matches!(options.shell.as_str(), "cmd" | "powershell" | "git-bash")
        {
            return Err("도구 패키지는 CMD, PowerShell, Git Bash에서 사용할 수 있습니다.".into());
        }
        let size = super::terminal_size(rows, cols)?;
        #[cfg(windows)]
        {
            let (process, authority) = windows::configure(&options, tools)?;
            // CreateProcess diagnostics can contain the executable and cwd.
            let mut info = self
                .launch_pty(&options.shell, None, process, size, None, false)
                .map_err(|_| "로컬 터미널을 열 수 없습니다. 실행 파일과 시작 폴더를 확인하세요.")?;
            info.cwd_authority = authority;
            Ok(info)
        }
        #[cfg(not(windows))]
        {
            let _ = (options, size);
            Err("로컬 터미널은 현재 Windows에서만 지원합니다.".into())
        }
    }
}

#[cfg(windows)]
mod windows {
    use super::super::{shell_command, CommandBuilder};
    use super::{LocalTerminalOptions, Result};
    use crate::{terminal_macros::sensitive, windows_system::system_directory};
    use std::{
        collections::HashSet,
        env,
        mem::size_of_val,
        os::windows::ffi::OsStrExt,
        path::PathBuf,
        ptr::{null, null_mut},
    };
    use uuid::Uuid;
    use windows_sys::{
        core::w,
        Win32::{
            Foundation::ERROR_SUCCESS,
            Storage::FileSystem::GetDriveTypeW,
            System::{
                Registry::{
                    RegCloseKey, RegEnumKeyExW, RegGetValueW, RegOpenKeyExW, HKEY_CURRENT_USER,
                    KEY_READ, KEY_WOW64_64KEY, RRF_RT_REG_SZ,
                },
                WindowsProgramming::{DRIVE_CDROM, DRIVE_FIXED, DRIVE_RAMDISK, DRIVE_REMOVABLE},
            },
        },
    };

    fn forbidden(c: char) -> bool {
        c.is_control()
            || matches!(c, '\u{061c}' | '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}'
                | '\u{2060}'..='\u{206f}' | '\u{feff}' | '\u{fffd}')
    }

    fn local_drive(text: &str) -> bool {
        let [drive, b':', b'\\' | b'/', ..] = text.as_bytes() else {
            return false;
        };
        if !drive.is_ascii_alphabetic() || text[2..].contains(':') {
            return false;
        }
        let root = [*drive as u16, b':' as u16, b'\\' as u16, 0];
        // SAFETY: a NUL-terminated drive root is valid for this call.
        matches!(
            unsafe { GetDriveTypeW(root.as_ptr()) },
            DRIVE_FIXED | DRIVE_REMOVABLE | DRIVE_RAMDISK | DRIVE_CDROM
        )
    }

    fn local_path(text: &str) -> Option<PathBuf> {
        if text.chars().any(forbidden)
            || text.contains(['"', '*', '?', '<', '>', '|'])
            || !local_drive(text)
        {
            return None;
        }
        // Check both the supplied root and the destination of any junctions.
        // Use a conventional drive path for Windows shells, MSYS and WSL.
        let path = std::fs::canonicalize(text).ok()?;
        let resolved = path.to_str()?;
        let resolved = resolved.strip_prefix(r"\\?\").unwrap_or(resolved);
        (local_drive(resolved) && !resolved.chars().any(forbidden)).then(|| PathBuf::from(resolved))
    }

    fn folder(text: &str) -> Result<PathBuf> {
        local_path(text)
            .filter(|path| path.is_dir())
            .ok_or_else(|| "로컬 드라이브에 있는 폴더의 절대 경로를 지정하세요.".into())
    }

    fn executable(text: &str) -> Option<PathBuf> {
        let path = local_path(text)?;
        (path.is_file() && path.extension()?.eq_ignore_ascii_case("exe")).then_some(path)
    }

    fn git_installation(text: &str) -> Option<PathBuf> {
        let bash = executable(text)?;
        let bin = bash.parent()?;
        let root = bin.parent()?;
        if !bash.file_name()?.eq_ignore_ascii_case("bash.exe")
            || !bin.file_name()?.eq_ignore_ascii_case("bin")
            || !root.join(r"usr\bin\bash.exe").is_file()
            || !root.join(r"cmd\git.exe").is_file()
        {
            return None;
        }
        Some(bash)
    }

    // Do not probe PATH or run a candidate to discover its version.
    pub(super) fn find_git() -> Option<PathBuf> {
        [
            ("ProgramW6432", "Git"),
            ("ProgramFiles", "Git"),
            ("ProgramFiles(x86)", "Git"),
            ("LOCALAPPDATA", r"Programs\Git"),
        ]
        .into_iter()
        .find_map(|(base, subdir)| {
            let bash = PathBuf::from(env::var_os(base)?)
                .join(subdir)
                .join(r"bin\bash.exe");
            git_installation(bash.to_str()?)
        })
    }

    fn wsl() -> Option<PathBuf> {
        let path = system_directory().ok()?.join("wsl.exe");
        path.is_file().then_some(path)
    }

    // Opening the catalog must never start WSL or trigger an installer.
    pub(super) fn distributions() -> Vec<String> {
        if wsl().is_none() {
            return Vec::new();
        }
        let mut key = null_mut();
        // SAFETY: valid constant root, terminated subkey, writable handle.
        let status = unsafe {
            RegOpenKeyExW(
                HKEY_CURRENT_USER,
                w!(r"Software\Microsoft\Windows\CurrentVersion\Lxss"),
                0,
                KEY_READ | KEY_WOW64_64KEY,
                &mut key,
            )
        };
        if status != ERROR_SUCCESS {
            return Vec::new();
        }
        let mut names = Vec::new();
        for index in 0..u32::MAX {
            let mut subkey = [0u16; 256];
            let mut length = subkey.len() as u32;
            // SAFETY: key remains open and the buffer size is in UTF-16 units.
            let status = unsafe {
                RegEnumKeyExW(
                    key,
                    index,
                    subkey.as_mut_ptr(),
                    &mut length,
                    null(),
                    null_mut(),
                    null_mut(),
                    null_mut(),
                )
            };
            if status != ERROR_SUCCESS {
                break;
            }
            if Uuid::parse_str(&String::from_utf16_lossy(&subkey[..length as usize])).is_err() {
                continue;
            }
            let mut value = [0u16; 256];
            let mut size = size_of_val(&value) as u32;
            // SAFETY: the subkey and value names are terminated; RegGetValueW
            // receives the buffer size in bytes and only accepts REG_SZ here.
            let status = unsafe {
                RegGetValueW(
                    key,
                    subkey.as_ptr(),
                    w!("DistributionName"),
                    RRF_RT_REG_SZ,
                    null_mut(),
                    value.as_mut_ptr().cast(),
                    &mut size,
                )
            };
            if status != ERROR_SUCCESS || size < 4 || size % 2 != 0 {
                continue;
            }
            if let Ok(name) = String::from_utf16(&value[..size as usize / 2 - 1]) {
                if name.trim() == name
                    && !name.starts_with(['-', '/'])
                    && !name.contains(['"', '\\', '/'])
                    && !name.chars().any(forbidden)
                {
                    names.push(name);
                }
            }
        }
        // SAFETY: the handle was opened successfully above and is no longer used.
        unsafe { RegCloseKey(key) };
        names.sort_by_key(|name| name.to_lowercase());
        names.dedup_by(|left, right| left.eq_ignore_ascii_case(right));
        names
    }

    fn reserved(name: &str) -> bool {
        matches!(
            name,
            "PATH"
                | "PATHEXT"
                | "ORIGINAL_PATH"
                | "SYSTEMROOT"
                | "WINDIR"
                | "COMSPEC"
                | "HOME"
                | "HOMEDRIVE"
                | "HOMEPATH"
                | "USERPROFILE"
                | "APPDATA"
                | "LOCALAPPDATA"
                | "PROGRAMFILES"
                | "PROGRAMDATA"
                | "TEMP"
                | "TMP"
                | "TMPDIR"
                | "SHELL"
                | "ENV"
                | "TERM"
                | "COLORTERM"
                | "TERMINFO"
                | "CHERE_INVOKING"
                | "MSYSTEM"
                | "SYSCONFDIR"
                | "BASHOPTS"
                | "SHELLOPTS"
                | "INPUTRC"
                | "IFS"
                | "CDPATH"
                | "ZDOTDIR"
                | "FPATH"
                | "PROMPT"
                | "PROMPT_COMMAND"
                | "PS1"
                | "PS2"
                | "PS3"
                | "PS4"
                | "PSMODULEPATH"
                | "PSEXECUTIONPOLICYPREFERENCE"
                | "__COMPAT_LAYER"
                | "NODE_OPTIONS"
                | "NODE_PATH"
                | "_JAVA_OPTIONS"
                | "JAVA_TOOL_OPTIONS"
                | "JDK_JAVA_OPTIONS"
                | "PYTHONSTARTUP"
                | "PYTHONPATH"
                | "PYTHONHOME"
                | "RUBYOPT"
                | "RUBYLIB"
                | "PERL5OPT"
                | "PERL5LIB"
        ) || [
            "BASH_",
            "MSYS",
            "MINGW_",
            "WSL",
            "GIT_",
            "SSH_",
            "LD_",
            "DYLD_",
            "DOTNET_",
            "CORECLR_",
            "COMPLUS_",
            "COR_",
            "POWERSHELL_",
        ]
        .iter()
        .any(|&prefix| name.starts_with(prefix))
    }

    fn secret(name: &str, value: &str) -> bool {
        let compact = name.replace('_', "");
        [
            "PASSWORD",
            "PASSWD",
            "PASSPHRASE",
            "TOKEN",
            "SECRET",
            "CREDENTIAL",
            "AUTHORIZATION",
            "APIKEY",
            "ACCESSKEY",
            "PRIVATEKEY",
            "AUTHKEY",
            "COOKIE",
            "SESSIONID",
            "REDISCLIAUTH",
        ]
        .iter()
        .any(|&part| compact.contains(part))
            || matches!(
                name.rsplit('_').next(),
                Some("PASS" | "PWD" | "PW" | "PIN" | "OTP" | "JWT")
            )
            || sensitive(value)
    }

    fn overrides(
        command: &mut CommandBuilder,
        options: &LocalTerminalOptions,
        tools: &[String],
    ) -> Result<()> {
        if options.environment.len() > 64 || options.path_entries.len() > 32 {
            return Err("환경 변수는 64개, PATH 폴더는 32개까지 지정하세요.".into());
        }
        let mut names = HashSet::new();
        for variable in &options.environment {
            let name = &variable.name;
            if name.is_empty()
                || name.len() > 64
                || name.as_bytes()[0].is_ascii_digit()
                || !name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
                || variable.value.len() > 4095
                || variable.value.chars().any(forbidden)
            {
                return Err("환경 변수 이름은 영문, 숫자, 밑줄 1~64자로 지정하고 값은 한 줄 4,095바이트 이내로 입력하세요.".into());
            }
            let upper = name.to_ascii_uppercase();
            if reserved(&upper) || secret(&upper, &variable.value) {
                return Err(
                    "시스템과 셸 설정을 바꾸는 변수나 인증 정보는 지정할 수 없습니다.".into(),
                );
            }
            if !names.insert(upper) {
                return Err("같은 이름의 환경 변수가 있습니다.".into());
            }
            command.env(name, &variable.value);
        }
        if !options.path_entries.is_empty() || !tools.is_empty() {
            let mut paths = Vec::new();
            let mut seen = HashSet::new();
            for entry in &options.path_entries {
                let path = folder(entry)?;
                let key = path.to_string_lossy().to_lowercase();
                if key.contains(';') || !seen.insert(key) {
                    return Err(
                        "PATH에서 중복된 폴더와 세미콜론이 들어간 경로를 제거하세요.".into(),
                    );
                }
                paths.push(path);
            }
            let mut path = env::join_paths(paths).map_err(|_| "PATH 폴더를 확인하세요.")?;
            if let Some(original) = command.get_env("PATH").filter(|path| !path.is_empty()) {
                if !path.is_empty() {
                    path.push(";");
                }
                path.push(original);
            }
            // Keep existing command resolution intact. Verified packages are
            // available only to this local PTY, after the inherited PATH.
            for entry in tools {
                let dir = folder(entry)?;
                let key = dir.to_string_lossy().to_lowercase();
                if key.contains(';') || !seen.insert(key) {
                    return Err("도구 폴더와 직접 지정한 PATH가 겹치거나 유효하지 않습니다.".into());
                }
                if !path.is_empty() {
                    path.push(";");
                }
                path.push(dir);
            }
            if path.encode_wide().count() >= 32767 {
                return Err("폴더를 추가한 PATH가 너무 깁니다.".into());
            }
            command.env("PATH", path);
        }
        Ok(())
    }

    pub(super) fn configure(
        options: &LocalTerminalOptions,
        tools: &[String],
    ) -> Result<(CommandBuilder, Option<String>)> {
        let shell = options.shell.as_str();
        if (options.executable.is_some() && !matches!(shell, "custom" | "git-bash"))
            || (shell != "wsl" && options.distribution.is_some())
        {
            return Err("선택한 셸의 실행 파일과 배포판 설정을 확인하세요.".into());
        }
        let authority = (shell == "powershell").then(|| Uuid::new_v4().to_string());
        let mut command = match shell {
            "cmd" | "powershell" => shell_command(shell, authority.as_deref())?,
            "git-bash" => {
                let path = match options.executable.as_deref() {
                    None => find_git(),
                    Some(path) => git_installation(path),
                }
                .ok_or("Git for Windows 설치 폴더의 bin\\bash.exe를 확인하세요.")?;
                let mut git = CommandBuilder::new(path);
                git.args(["--login", "-i"]);
                git.env("CHERE_INVOKING", "1");
                git.env("MSYS2_PATH_TYPE", "inherit");
                git
            }
            "wsl" => {
                if !options.path_entries.is_empty() || !options.environment.is_empty() {
                    return Err("WSL의 PATH와 환경 변수는 배포판 안에서 설정하세요.".into());
                }
                let name = options
                    .distribution
                    .as_ref()
                    .filter(|name| distributions().contains(name))
                    .ok_or("등록된 WSL 배포판을 선택하세요.")?;
                let mut command =
                    CommandBuilder::new(wsl().ok_or("WSL 실행 파일을 찾을 수 없습니다.")?);
                command.args(["-d", name.as_str()]);
                command
            }
            "custom" => {
                let path = options
                    .executable
                    .as_deref()
                    .and_then(executable)
                    .ok_or("로컬 드라이브에서 실행할 .exe 파일을 선택하세요.")?;
                CommandBuilder::new(path)
            }
            _ => return Err("지원하지 않는 로컬 셸입니다.".into()),
        };
        if let Some(path) = &options.directory {
            command.cwd(folder(path)?);
        }
        command.env("TERM", "xterm-256color");
        command.env("COLORTERM", "truecolor");
        overrides(&mut command, options, tools)?;
        Ok((command, authority))
    }
}
