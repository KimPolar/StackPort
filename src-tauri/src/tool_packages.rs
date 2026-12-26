use crate::{worker, DataLocation};
use serde::Deserialize;
use stackport_core::tool_packages::{self as packages, Candidate, Install, Selection, Snapshot};
use std::sync::Mutex;
use tauri::State;

#[derive(Default)]
pub struct ToolPicker(Mutex<Option<Candidate>>);

#[tauri::command]
pub async fn list_terminal_tools(location: State<'_, DataLocation>) -> Result<Snapshot, String> {
    let data = location.directory.clone();
    worker(move || packages::list(&data)).await
}

// A source can only enter this state through the native chooser. The WebView
// cannot give the installer an arbitrary file path to read or copy.
#[tauri::command]
pub async fn choose_terminal_tool(
    picker: State<'_, ToolPicker>,
) -> Result<Option<Candidate>, String> {
    *picker
        .0
        .lock()
        .map_err(|_| "선택한 파일을 확인할 수 없습니다.")? = None;
    let candidate = worker(|| {
        rfd::FileDialog::new()
            .set_title("명령줄 도구 선택")
            .add_filter("독립 실행형 Windows 도구", &["exe"])
            .pick_file()
            .map(|path| packages::inspect(&path))
            .transpose()
    })
    .await?;
    *picker
        .0
        .lock()
        .map_err(|_| "선택한 파일을 확인할 수 없습니다.")? = candidate.clone();
    Ok(candidate)
}

#[tauri::command]
pub fn discard_terminal_tool(picker: State<'_, ToolPicker>) -> Result<(), String> {
    picker
        .0
        .lock()
        .map_err(|_| "선택한 파일을 해제할 수 없습니다.")?
        .take();
    Ok(())
}

#[tauri::command]
pub async fn install_terminal_tool(
    location: State<'_, DataLocation>,
    picker: State<'_, ToolPicker>,
    request: Install,
    confirmed: bool,
) -> Result<Snapshot, String> {
    if !confirmed {
        return Err("설치할 실행 파일과 버전을 확인하세요.".into());
    }
    let candidate = picker
        .0
        .lock()
        .map_err(|_| "실행 파일을 다시 선택하세요.")?
        .take()
        .ok_or("설치할 실행 파일을 다시 선택하세요.")?;
    let data = location.directory.clone();
    worker(move || packages::install(&data, &candidate, request)).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ToolAction {
    Rollback,
    Remove,
    Cleanup,
}

#[tauri::command]
pub async fn change_terminal_tool(
    location: State<'_, DataLocation>,
    action: ToolAction,
    revision: String,
    id: String,
    confirmed: bool,
) -> Result<Snapshot, String> {
    if !confirmed {
        return Err("변경할 도구와 작업을 확인하세요.".into());
    }
    let data = location.directory.clone();
    worker(move || match action {
        ToolAction::Rollback => packages::rollback(&data, &revision, &id),
        ToolAction::Remove => packages::remove(&data, &revision, &id),
        ToolAction::Cleanup => packages::cleanup(&data, &revision),
    })
    .await
}

#[tauri::command]
pub async fn verify_terminal_tools(
    location: State<'_, DataLocation>,
    selection: Selection,
) -> Result<(), String> {
    let data = location.directory.clone();
    worker(move || packages::with_verified_paths(&data, &selection, |_| Ok(()))).await
}
