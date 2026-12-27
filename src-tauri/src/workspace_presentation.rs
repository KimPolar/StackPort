//! Deployment defaults for the workspace chrome. These do not grant or revoke access.
use serde::{Deserialize, Serialize};
use std::env;

const INVALID: &str =
    "작업 공간 표시 설정을 읽을 수 없습니다. STACKPORT_WORKSPACE_PROFILE 형식을 확인하세요.";
const TOOLS: [&str; 6] = ["workspace", "terminal", "files", "rdp", "network", "models"];

#[derive(Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Presentation {
    branding: Option<Branding>,
    hidden: Option<Vec<String>>,
    startup: Option<String>,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
struct Branding {
    name: String,
    message: String,
    logo: String,
}

fn valid_text(value: &str, limit: usize, multiline: bool) -> bool {
    value.encode_utf16().count() <= limit && !value.chars().any(|ch| {
        (ch.is_control() && !(multiline && ch == '\n'))
            || matches!(ch, '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
    })
}

// The renderer additionally verifies the decoded PNG format and dimensions.
fn valid_logo(value: &str) -> bool {
    if value.is_empty() {
        return true;
    }
    let Some(encoded) = value.strip_prefix("data:image/png;base64,") else {
        return false;
    };
    let body = encoded.trim_end_matches('=');
    !body.is_empty()
        && encoded.len() % 4 == 0
        && encoded.len() - body.len() <= 2
        && body
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/'))
}

fn parse(input: &str) -> Result<Presentation, &'static str> {
    if input.len() > 64 * 1024 {
        return Err(INVALID);
    }
    // Serde accepts positional arrays for structs. Require named objects, then
    // deserialize the original text so duplicate keys are also rejected.
    let json: serde_json::Value = serde_json::from_str(input).map_err(|_| INVALID)?;
    if !json.is_object()
        || json
            .get("branding")
            .is_some_and(|v| !v.is_null() && !v.is_object())
    {
        return Err(INVALID);
    }
    let mut profile: Presentation = serde_json::from_str(input).map_err(|_| INVALID)?;
    if let Some(branding) = &mut profile.branding {
        if !valid_text(&branding.name, 32, false)
            || !valid_text(&branding.message, 280, true)
            || !valid_logo(&branding.logo)
        {
            return Err(INVALID);
        }
        branding.name = branding.name.trim().to_owned();
        branding.message = branding.message.trim().to_owned();
    }
    if let Some(hidden) = &profile.hidden {
        if hidden.len() >= TOOLS.len()
            || hidden
                .iter()
                .enumerate()
                .any(|(i, id)| !TOOLS.contains(&id.as_str()) || hidden[..i].contains(id))
        {
            return Err(INVALID);
        }
    }
    if profile
        .startup
        .as_deref()
        .is_some_and(|id| id != "restore" && !TOOLS.contains(&id))
    {
        return Err(INVALID);
    }
    Ok(profile)
}

#[tauri::command]
pub(crate) fn get_workspace_presentation() -> Result<Presentation, String> {
    match env::var("STACKPORT_WORKSPACE_PROFILE") {
        Ok(input) => parse(&input).map_err(str::to_owned),
        Err(env::VarError::NotPresent) => Ok(Presentation::default()),
        Err(env::VarError::NotUnicode(_)) => Err(INVALID.into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn defaults_and_explicit_empty_values_are_distinct() {
        let empty = json!({"branding":null,"hidden":null,"startup":null});
        assert_eq!(
            serde_json::to_value(Presentation::default()).unwrap(),
            empty
        );
        assert_eq!(serde_json::to_value(parse("{}").unwrap()).unwrap(), empty);
        let profile =
            parse(r#"{"branding":{"message":"  업무\n안내  "},"hidden":[],"startup":"restore"}"#)
                .unwrap();
        assert_eq!(
            serde_json::to_value(profile).unwrap(),
            json!({
                "branding":{"name":"","message":"업무\n안내","logo":""},"hidden":[],"startup":"restore"
            })
        );
    }

    #[test]
    fn checks_utf16_limits_and_valid_tool_selections() {
        let mut json = json!({
            "branding":{"name":"🧰".repeat(16),"message":"한".repeat(280),"logo":"data:image/png;base64,YQ=="},
            "hidden":["network","terminal","files","rdp","models"], "startup":"workspace"
        });
        assert!(parse(&json.to_string()).is_ok());
        json["branding"]["name"] = json!("🧰".repeat(17));
        assert_eq!(parse(&json.to_string()).err(), Some(INVALID));
        json["branding"]["name"] = json!("개발");
        json["branding"]["message"] = json!("한".repeat(281));
        assert_eq!(parse(&json.to_string()).err(), Some(INVALID));
    }

    #[test]
    fn malformed_presets_never_echo_values() {
        for input in [
            "private",
            "[]",
            r#"{"branding":[]}"#,
            r#"{"branding":{"path":"private"}}"#,
            r#"{"startup":"rdp","startup":"terminal"}"#,
            r#"{"extra":"private"}"#,
            r#"{"branding":{"name":"\nprivate"}}"#,
            r#"{"branding":{"message":"\u202eprivate"}}"#,
            r#"{"branding":{"message":"private\r"}}"#,
            r#"{"branding":{"logo":"https://private"}}"#,
            r#"{"branding":{"logo":"data:image/png;base64,=xxx"}}"#,
            r#"{"hidden":["workspace","terminal","files","rdp","network","models"]}"#,
            r#"{"hidden":["rdp","rdp"]}"#,
            r#"{"hidden":["restore"]}"#,
            r#"{"startup":"unknown"}"#,
        ] {
            assert_eq!(parse(input).err(), Some(INVALID));
        }
        assert_eq!(
            parse(&format!("{}{}", " ".repeat(65535), "{}")).err(),
            Some(INVALID)
        );
    }
}
