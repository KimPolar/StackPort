use tauri::Url;

// Accept only the exact, canonical web destination displayed by the review dialog.
// Never pass terminal text to a command interpreter or an arbitrary URI handler.
fn reviewed_url(value: &str) -> Option<Url> {
    if value.len() > 4096
        || value.bytes().any(|byte| !byte.is_ascii_graphic())
        || value.contains(['\\', '"', '<', '>'])
    {
        return None;
    }
    let decoded = percent_encoding::percent_decode_str(value)
        .decode_utf8()
        .ok()?;
    if decoded.chars().any(|ch| {
        ch.is_control()
            || matches!(ch, '\u{061c}' | '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}' | '\u{fffd}')
    }) {
        return None;
    }
    let url = Url::parse(value).ok()?;
    (matches!(url.scheme(), "http" | "https")
        && url.host().is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && url.as_str() == value)
        .then_some(url)
}

#[tauri::command]
pub async fn open_terminal_link(url: String) -> Result<(), String> {
    let destination = reviewed_url(&url).ok_or("웹 주소를 확인하세요.")?;
    launch(&destination)
}

#[cfg(windows)]
fn launch(destination: &Url) -> Result<(), String> {
    use std::ptr::null;
    use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};

    let uri: Vec<u16> = destination.as_str().encode_utf16().chain([0]).collect();
    // SAFETY: NUL-terminated UTF-16 data stays live throughout the synchronous
    // ShellExecuteW call. No parameters, working directory or parent window.
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            windows_sys::core::w!("open"),
            uri.as_ptr(),
            null(),
            null(),
            SW_SHOWNORMAL,
        )
    };
    if result as isize <= 32 {
        return Err("기본 브라우저를 열지 못했습니다. 주소를 복사해 직접 여세요.".into());
    }
    Ok(())
}

#[cfg(not(windows))]
fn launch(_: &Url) -> Result<(), String> {
    Err("이 환경에서는 주소를 복사해 브라우저에서 직접 여세요.".into())
}

#[cfg(test)]
mod tests {
    use super::reviewed_url;

    #[test]
    fn accepts_exact_web_urls_including_ports_and_encoded_text() {
        for url in [
            "https://example.org/",
            "http://[::1]:3000/log?s=%ED%95%9C&filter=warn#row",
            "https://xn--3e0b707e.net/help_(1)",
        ] {
            assert_eq!(reviewed_url(url).unwrap().as_str(), url);
        }
    }

    #[test]
    fn rejects_non_web_credentials_and_changed_destinations() {
        for raw in [
            "file:///C:/temp.txt",
            "mailto:support@example.org",
            "javascript:void(0)",
            "https://user:secret@example.org/",
            "https://user@example.org/",
            "https://@example.org/",
            "https://example.org/\0rest",
            "https://example.org/\nnext",
            "https://example.org/\" next",
            "https://example.org\\other",
            "http://127.1/",
            "https://example.org/a/../b",
            "https://example.org/\u{202e}",
            "https://example.org/%0D%0A",
            "https://example.org/%E2%80%AE",
            "https://example.org/%FF",
        ] {
            assert!(reviewed_url(raw).is_none(), "{raw:?}");
        }
        assert!(reviewed_url(&format!("https://example.org/{}", "a".repeat(4096))).is_none());
    }
}
