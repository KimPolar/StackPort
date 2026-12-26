use stackport::data_location::{DataLocation, DataMode};
use tauri::{
    ipc::Invoke, webview::NewWindowResponse, AppHandle, Emitter, Manager, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder,
};

const MAIN: &str = "main";
const PREFIX: &str = "terminal-";
const FULLSCREEN: &str = "toggle_terminal_fullscreen";

// Window creation on Windows must run outside the UI thread. Serialize the
// check + build with focus/close so a pending window cannot escape cleanup.
static OPERATIONS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn valid_token(token: &str) -> bool {
    token.len() == 32
        && token
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn token_of(label: &str) -> Option<&str> {
    label
        .strip_prefix(PREFIX)
        .filter(|token| valid_token(token))
}

fn label_of(token: &str) -> Result<String, String> {
    if !valid_token(token) {
        return Err("분리할 터미널 창을 확인할 수 없습니다.".into());
    }
    Ok(format!("{PREFIX}{token}"))
}

fn command_allowed(label: &str, command: &str) -> bool {
    label == MAIN || (command == FULLSCREEN && token_of(label).is_some())
}

// Tauri capabilities alone do not gate application-defined commands. Check
// the invoking WebView here, before dispatching any existing or future handler.
pub fn restrict_commands(handler: impl Fn(Invoke) -> bool) -> impl Fn(Invoke) -> bool {
    move |invoke| {
        if command_allowed(
            invoke.message.webview_ref().label(),
            invoke.message.command(),
        ) {
            handler(invoke)
        } else {
            invoke
                .resolver
                .reject("이 창에서는 해당 작업을 수행할 수 없습니다.");
            true
        }
    }
}

fn window_title(title: &str) -> String {
    let clean: String = title
        .chars()
        .filter(|c| {
            !c.is_control()
                && !matches!(
                    c,
                    '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}'
                )
        })
        .take(120)
        .collect();
    let name = clean.trim();
    let name = if name.is_empty() { "터미널" } else { name };
    format!("{name} — StackPort")
}

#[tauri::command]
pub async fn open_terminal_window(
    window: WebviewWindow,
    token: String,
    title: String,
) -> Result<(), String> {
    let label = label_of(&token)?;
    let _guard = OPERATIONS.lock().await;
    let app = window.app_handle();
    if app.get_webview_window(&label).is_some() {
        return Err("이미 분리된 터미널 창입니다.".into());
    }
    // Only the random handoff token is in the fragment. Never put a command,
    // endpoint, shell output or a backend terminal id in the URL.
    let path = format!("index.html#terminal-window={token}");
    let allowed = window
        .url()
        .ok()
        .and_then(|url| url.join(&path).ok())
        .ok_or("작업 공간의 주소를 확인할 수 없습니다.")?;
    let mut builder = WebviewWindowBuilder::new(app, label, WebviewUrl::App(path.into()))
        .title(window_title(&title))
        .inner_size(980., 640.)
        .min_inner_size(420., 260.)
        .resizable(true)
        .on_navigation(move |url| url == &allowed)
        .on_new_window(|_, _| NewWindowResponse::Deny);
    let location = app.state::<DataLocation>();
    if location.mode == DataMode::Portable {
        builder = builder.data_directory(location.directory.join("webview"));
    }
    let child = builder.build().map_err(|_| "터미널 창을 열 수 없습니다.")?;
    // The workspace may have closed while WebView2 was initializing. Such
    // windows were not visible to the Destroyed handler yet.
    if app.get_webview_window(MAIN).is_none() {
        let _ = child.destroy();
        return Err("작업 공간이 닫혔습니다.".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn focus_terminal_window(app: AppHandle, token: String) -> Result<(), String> {
    let label = label_of(&token)?;
    let _guard = OPERATIONS.lock().await;
    let child = app
        .get_webview_window(&label)
        .ok_or("터미널 창이 닫혔습니다.")?;
    if child.is_minimized().unwrap_or(false) {
        child
            .unminimize()
            .map_err(|_| "터미널 창을 복원할 수 없습니다.")?;
    }
    child
        .set_focus()
        .map_err(|_| "터미널 창으로 이동할 수 없습니다.".into())
}

#[tauri::command]
pub async fn close_terminal_window(app: AppHandle, token: String) -> Result<(), String> {
    let label = label_of(&token)?;
    let _guard = OPERATIONS.lock().await;
    if let Some(child) = app.get_webview_window(&label) {
        child
            .destroy()
            .map_err(|_| "터미널 창을 닫을 수 없습니다.")?;
    }
    Ok(())
}

#[tauri::command]
pub async fn toggle_terminal_fullscreen(window: WebviewWindow) -> Result<bool, String> {
    let _guard = OPERATIONS.lock().await;
    let fullscreen = !window
        .is_fullscreen()
        .map_err(|_| "창 상태를 읽을 수 없습니다.")?;
    window
        .set_fullscreen(fullscreen)
        .map_err(|_| "전체 화면을 전환할 수 없습니다.")?;
    Ok(fullscreen)
}

pub fn destroyed(app: &AppHandle, label: &str) {
    if label == MAIN {
        // The main window owns the PTY readers and the app's exit confirmation.
        for (name, child) in app.webview_windows() {
            if token_of(&name).is_some() {
                let _ = child.destroy();
            }
        }
    } else if let Some(token) = token_of(label) {
        let _ = app.emit_to(MAIN, "terminal-window-closed", token);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TOKEN: &str = "0123456789abcdef0123456789abcdef";

    #[test]
    fn lifecycle_only_recognizes_canonical_terminal_window_labels() {
        assert_eq!(token_of(&label_of(TOKEN).unwrap()), Some(TOKEN));
        for invalid in [
            "",
            "main",
            &TOKEN[..31],
            &TOKEN.to_uppercase(),
            &format!("{TOKEN}0"),
            "0123456789abcdef0123456789abcde/",
            "0123456789abcdef0123456789abcde#",
        ] {
            assert!(label_of(invalid).is_err());
            assert!(token_of(&format!("terminal-{invalid}")).is_none());
        }
        assert!(token_of("main").is_none());
        assert!(token_of(&format!("print-{TOKEN}")).is_none());
    }

    #[test]
    fn detached_windows_can_only_toggle_their_own_fullscreen_state() {
        let child = label_of(TOKEN).unwrap();
        assert!(command_allowed(&child, FULLSCREEN));
        assert!(command_allowed(MAIN, FULLSCREEN));
        for command in [
            "open_terminal_window",
            "close_terminal_window",
            "focus_terminal_window",
            "read_terminal",
            "write_terminal",
            "get_runtime_info",
            "future_command",
        ] {
            assert!(command_allowed(MAIN, command));
            assert!(!command_allowed(&child, command));
        }
        assert!(!command_allowed("print-test", FULLSCREEN));
        assert!(!command_allowed("terminal-bad", FULLSCREEN));
    }

    #[test]
    fn title_has_no_line_breaks_controls_or_direction_overrides() {
        assert_eq!(
            window_title(" \0 PROD\r\n\u{202e}서버\u{2066} "),
            "PROD서버 — StackPort"
        );
        assert_eq!(window_title("\u{2028}\0\n"), "터미널 — StackPort");
        assert_eq!(
            window_title(&"가".repeat(125)),
            format!("{} — StackPort", "가".repeat(120))
        );
    }
}
