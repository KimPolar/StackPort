use serde::Serialize;
use std::{env, ffi::OsString};
use uuid::Uuid;

const INVALID_LINK: &str = "올바른 StackPort 작업 공간 링크가 아닙니다.";
const INVALID_ARGS: &str = "작업 공간 링크는 하나만 지정하세요. --portable은 맨 앞에 둡니다.";

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkspaceLink {
    pub(crate) project_id: String,
    pub(crate) kind: String,
    pub(crate) target_id: Option<String>,
}

fn canonical_id(value: &str) -> Result<String, String> {
    let id = Uuid::parse_str(value)
        .map_err(|_| INVALID_LINK)?
        .to_string();
    if id != value {
        return Err(INVALID_LINK.into());
    }
    Ok(id)
}

/// Match the raw URI before any percent decoding or path normalization.
/// Only local identifiers cross into the workspace selection flow.
pub(crate) fn parse_link(input: &str) -> Result<WorkspaceLink, String> {
    let path = input
        .strip_prefix("stackport://open/")
        .ok_or(INVALID_LINK)?;
    let mut parts = path.split('/');
    let project_id = canonical_id(parts.next().ok_or(INVALID_LINK)?)?;
    let (kind, target_id) = match (parts.next(), parts.next(), parts.next()) {
        (None, None, None) => ("project", None),
        (
            Some(kind @ ("ssh" | "database" | "dashboard" | "query" | "backup" | "model")),
            Some(id),
            None,
        ) => (kind, Some(canonical_id(id)?)),
        _ => return Err(INVALID_LINK.into()),
    };
    Ok(WorkspaceLink {
        project_id,
        kind: kind.into(),
        target_id,
    })
}

fn link_from_args(args: &[OsString]) -> Result<Option<WorkspaceLink>, String> {
    let args = match args {
        [flag, rest @ ..] if flag == "--portable" => rest,
        _ => args,
    };
    let input = match args {
        [] => return Ok(None),
        [flag, link] if flag == "--open" => link,
        [link] => link,
        _ => return Err(INVALID_ARGS.into()),
    };
    parse_link(input.to_str().ok_or(INVALID_LINK)?).map(Some)
}

pub(crate) fn startup_link() -> Result<Option<WorkspaceLink>, String> {
    link_from_args(&env::args_os().skip(1).collect::<Vec<_>>())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const PROJECT: &str = "492ad915-c653-4314-b1ae-cc8e0e790d85";
    const TARGET: &str = "75805aab-f131-457e-937c-8d890864ea56";

    fn args(values: &[&str]) -> Result<Option<WorkspaceLink>, String> {
        link_from_args(
            &values
                .iter()
                .copied()
                .map(OsString::from)
                .collect::<Vec<_>>(),
        )
    }

    #[test]
    fn serializes_only_project_kind_and_local_target() {
        let base = format!("stackport://open/{PROJECT}");
        let project = parse_link(&base).unwrap();
        assert_eq!(
            serde_json::to_value(project).unwrap(),
            json!({"projectId": PROJECT, "kind": "project", "targetId": null})
        );
        for kind in ["ssh", "database", "dashboard", "query", "backup", "model"] {
            let link = parse_link(&format!("{base}/{kind}/{TARGET}")).unwrap();
            assert_eq!(
                serde_json::to_value(link).unwrap(),
                json!({"projectId": PROJECT, "kind": kind, "targetId": TARGET})
            );
        }
    }

    #[test]
    fn accepts_direct_and_explicit_launch_with_optional_portable_prefix() {
        assert_eq!(args(&[]).unwrap(), None);
        assert_eq!(args(&["--portable"]).unwrap(), None);
        let uri = format!("stackport://open/{PROJECT}/query/{TARGET}");
        let uri = uri.as_str();
        let expected = Some(parse_link(uri).unwrap());
        for flags in [
            vec![uri],
            vec!["--open", uri],
            vec!["--portable", uri],
            vec!["--portable", "--open", uri],
        ] {
            assert_eq!(args(&flags).unwrap(), expected);
        }
    }

    #[test]
    fn rejects_extra_options_and_ambiguous_launches_without_echoing_input() {
        let uri = format!("stackport://open/{PROJECT}");
        let uri = uri.as_str();
        for flags in [
            vec!["--open"],
            vec!["--open", ""],
            vec!["--open", "--portable", uri],
            vec![uri, "--portable"],
            vec!["--portable", "--portable", uri],
            vec!["--open", uri, uri],
            vec![uri, uri],
            vec!["--open", uri, "private"],
            vec!["--unrecognized", uri],
            vec!["--open", "file:///private"],
        ] {
            let error = args(&flags).unwrap_err();
            assert!(error == INVALID_ARGS || error == INVALID_LINK);
        }
    }

    #[test]
    #[cfg(windows)]
    fn rejects_invalid_utf16_arguments() {
        use std::os::windows::ffi::OsStringExt;
        let invalid = OsString::from_wide(&[0xd800]);
        assert_eq!(
            link_from_args(&["--open".into(), invalid]).unwrap_err(),
            INVALID_LINK
        );
    }

    #[test]
    fn rejects_noncanonical_ids_and_uri_rewrites_without_echoing_input() {
        let base = format!("stackport://open/{PROJECT}");
        for bad in [
            String::new(),
            format!("https://open/{PROJECT}"),
            format!("stackport://user:private@open/{PROJECT}"),
            format!("stackport://open:443/{PROJECT}"),
            format!("stackport://other/{PROJECT}"),
            format!("stackport://open/{}", PROJECT.to_uppercase()),
            format!("stackport://open/{}", PROJECT.replace('-', "")),
            format!("stackport://open/../{PROJECT}"),
            format!("{base}/"),
            format!("{base}/project/{TARGET}"),
            format!("{base}/ssh"),
            format!("{base}/ssh/private.example"),
            format!("{base}/ssh/{}", TARGET.to_uppercase()),
            format!("{base}/ssh/{TARGET}/.."),
            format!("{base}/%73sh/{TARGET}"),
            format!("{base}/database/%2e%2e/{TARGET}"),
            format!("{base}/query/{TARGET}?sql=private"),
            format!("{base}/backup/{TARGET}#run"),
            format!("{base}/model/{TARGET}/apply"),
            format!("{base}/dashboard/{TARGET}\n"),
            format!("{base}\\database\\{TARGET}"),
        ] {
            assert_eq!(parse_link(&bad).unwrap_err(), INVALID_LINK);
        }
    }
}
