use stackport_core::{
    dictionary_schedule::{DictionaryPlan, DictionaryPlanSettings, DictionaryRun},
    Store,
};
use tauri::{AppHandle, Emitter, State};

fn pdf(app: &AppHandle, html: String) -> Result<Vec<u8>, String> {
    tauri::async_runtime::block_on(super::pdf_export::render_pdf(
        app.clone(),
        html,
        super::pdf_export::PdfPaper::LandscapeA4,
    ))
}

pub(crate) fn run_due(app: &AppHandle, store: &Store) {
    if let Ok(Some(run)) = store.run_due_dictionary(|html| pdf(app, html)) {
        let _ = app.emit("dictionary-run-finished", &run.plan_id);
    }
}

#[tauri::command]
pub(crate) async fn sqlite_dictionary_plans(
    store: State<'_, Store>,
    profile_id: String,
) -> Result<Vec<DictionaryPlan>, String> {
    let store = store.inner().clone();
    super::worker(move || store.sqlite_dictionary_plans(&profile_id)).await
}

#[tauri::command]
pub(crate) async fn save_sqlite_dictionary_plan(
    store: State<'_, Store>,
    profile_id: String,
    previous: Option<(String, i64)>,
    settings: DictionaryPlanSettings,
) -> Result<DictionaryPlan, String> {
    let store = store.inner().clone();
    super::worker(move || store.save_sqlite_dictionary_plan(&profile_id, previous, settings)).await
}

#[tauri::command]
pub(crate) async fn pause_sqlite_dictionary_plan(
    store: State<'_, Store>,
    id: String,
    revision: i64,
) -> Result<(), String> {
    let store = store.inner().clone();
    super::worker(move || store.pause_sqlite_dictionary_plan(&id, revision)).await
}

#[tauri::command]
pub(crate) async fn sqlite_dictionary_runs(
    store: State<'_, Store>,
    id: String,
) -> Result<Vec<DictionaryRun>, String> {
    let store = store.inner().clone();
    super::worker(move || store.sqlite_dictionary_runs(&id)).await
}

#[tauri::command]
pub(crate) async fn cancel_sqlite_dictionary_run(
    store: State<'_, Store>,
    id: String,
) -> Result<bool, String> {
    let store = store.inner().clone();
    super::worker(move || store.cancel_sqlite_dictionary_run(&id)).await
}

#[tauri::command]
pub(crate) async fn run_sqlite_dictionary_plan(
    app: AppHandle,
    store: State<'_, Store>,
    id: String,
    revision: i64,
) -> Result<DictionaryRun, String> {
    let store = store.inner().clone();
    let run = super::worker(move || {
        store.run_sqlite_dictionary_plan(&id, revision, |html| pdf(&app, html))
    })
    .await?;
    Ok(run)
}

#[tauri::command]
pub(crate) async fn choose_dictionary_directory() -> Result<Option<String>, String> {
    super::worker(move || {
        Ok(rfd::FileDialog::new()
            .set_title("데이터 사전 저장 폴더 선택")
            .pick_folder()
            .map(|path| path.to_string_lossy().into_owned()))
    })
    .await
}
