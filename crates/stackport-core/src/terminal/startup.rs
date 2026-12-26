//! One reviewed, local shell invocation. No persistent launch configuration.

use super::{
    shell_command, terminal_size, CommandBuilder, ProcessJob, TerminalInfo, TerminalManager,
};
use crate::{terminal_macros::sensitive, Result};

fn validate(command: &str) -> Result<()> {
    if command.is_empty()
        || command.len() > 4095
        || command.starts_with(char::is_whitespace)
        || command.chars().any(|c| {
            c.is_control()
                || matches!(c, '\u{00ad}' | '\u{061c}' | '\u{180e}' | '\u{200b}'..='\u{200f}'
                    | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}' | '\u{fffd}')
        })
    {
        return Err("시작 명령은 첫 공백과 제어 문자 없이 UTF-8 기준 4,095바이트 이내의 한 줄로 입력하세요.".into());
    }
    if sensitive(command) {
        return Err("시작 명령에 암호나 토큰 등 민감한 정보가 포함되어 있는지 확인하세요.".into());
    }
    Ok(())
}

// portable-pty uses Windows argv quoting, but cmd /C reads a raw command line.
// /S strips the wrapping quotes. Expand only the characters argv would escape,
// leaving normal %VARIABLE% references for cmd and keeping delayed expansion off.
fn cmd_argument(shell: &mut CommandBuilder, command: &str) -> Result<String> {
    fn symbol(shell: &mut CommandBuilder, command: &str, mut name: String, value: &str) -> String {
        while shell.get_env(&name).is_some() || command.contains(&name) {
            name.push('_');
        }
        shell.env(&name, value);
        format!("%{name}%")
    }
    let mut text = command.to_owned();
    if text.contains('"') {
        let quote = symbol(shell, &command.to_ascii_uppercase(), "_SPQ".into(), "\"");
        text = text.replace('"', &quote);
    }
    if text.contains(' ') && text.ends_with('\\') {
        let slash = symbol(shell, &command.to_ascii_uppercase(), "_SPB".into(), "\\");
        text.pop();
        text.push_str(&slash);
    }
    // Refuse an unusually quote-heavy command rather than let cmd truncate it.
    if text.encode_utf16().count() > 8191 {
        return Err("따옴표를 처리한 시작 명령이 CMD의 최대 길이를 초과했습니다.".into());
    }
    Ok(text)
}

impl TerminalManager {
    pub fn open_startup(
        &self,
        shell: &str,
        command: &str,
        rows: u16,
        cols: u16,
    ) -> Result<TerminalInfo> {
        if !matches!(shell, "cmd" | "powershell") {
            return Err("시작 명령은 CMD 또는 Windows PowerShell에서 실행하세요.".into());
        }
        let size = terminal_size(rows, cols)?;
        validate(command)?;
        let mut process = shell_command(shell, None)?;
        if shell == "cmd" {
            let argument = cmd_argument(&mut process, command)?;
            process.args(["/V:OFF", "/S", "/C", &argument]);
        } else {
            process.args(["-Command", command]);
        }
        // Native spawn errors can include the complete command line.
        self.launch_pty(shell, None, process, size, None, true)
            .map_err(|_| "시작 명령을 실행할 터미널을 열 수 없습니다.".into())
    }

    /// A normal close kills the whole Windows job. Only auto-close a successful
    /// one-shot process after positively confirming that its job is now empty.
    pub fn close_finished_startup(&self, id: &str) -> Result<bool> {
        let mut sessions = self
            .sessions
            .lock()
            .map_err(|_| "터미널 상태를 사용할 수 없습니다.")?;
        let Some(session) = sessions.get(id) else {
            return Ok(false);
        };
        if !session.state.startup
            || !session.state.exit.lock().is_ok_and(|exit| {
                exit.as_ref()
                    .is_some_and(|e| e.code == Some(0) && e.error.is_none())
            })
            || !session
                .state
                .output_error
                .lock()
                .is_ok_and(|error| error.is_none())
            || !session
                .job
                .lock()
                .is_ok_and(|job| job.as_ref().is_some_and(ProcessJob::is_empty))
        {
            return Ok(false);
        }
        let session = sessions.remove(id);
        drop(sessions);
        if let Some(session) = session {
            session.shutdown();
            Ok(true)
        } else {
            Ok(false)
        }
    }
}

impl ProcessJob {
    #[cfg(windows)]
    fn is_empty(&self) -> bool {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::System::JobObjects::{
            JobObjectBasicAccountingInformation, QueryInformationJobObject,
            JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
        };

        let mut info = std::mem::MaybeUninit::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>::uninit();
        let size = std::mem::size_of_val(&info) as u32;
        let mut written = 0;
        // SAFETY: the job handle remains owned for the call and the writable
        // output buffer has exactly the type and size of this information class.
        let ok = unsafe {
            QueryInformationJobObject(
                self.0.as_raw_handle(),
                JobObjectBasicAccountingInformation,
                info.as_mut_ptr().cast(),
                size,
                &mut written,
            )
        };
        if ok == 0 || written != size {
            return false;
        }
        // SAFETY: the full fixed-size record was returned above.
        let info = unsafe { info.assume_init() };
        info.TotalProcesses > 0 && info.ActiveProcesses == 0
    }

    #[cfg(not(windows))]
    fn is_empty(&self) -> bool {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn startup_limit_counts_utf8_bytes_including_the_whole_command() {
        let exact = format!("echo x{}", "한".repeat(1363));
        assert_eq!(exact.len(), 4095);
        assert!(validate(&exact).is_ok());
        assert!(validate(&(exact + "x")).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn an_unassigned_or_live_job_cannot_be_auto_closed() {
        assert!(!ProcessJob::new().unwrap().is_empty());
        let manager = TerminalManager::default();
        let info = manager.open("cmd", 24, 80).unwrap();
        let session = manager.session(&info.id).unwrap();
        assert!(!session.job.lock().unwrap().as_ref().unwrap().is_empty());
        manager.write(&info.id, b"exit /b 0\r").unwrap();
        manager.close(&info.id).unwrap();
    }
}
