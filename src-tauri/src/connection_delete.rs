use stackport_core::{
    ConnectionDeleteOutcome, ConnectionDeletePreview, ConnectionDeleteTarget, Store,
};
use tauri::State;

#[tauri::command]
pub(crate) async fn preview_connection_delete(
    store: State<'_, Store>,
    project_id: String,
    targets: Vec<ConnectionDeleteTarget>,
) -> Result<ConnectionDeletePreview, String> {
    let store = store.inner().clone();
    super::worker(move || store.preview_connection_delete(&project_id, &targets)).await
}

#[tauri::command]
pub(crate) async fn delete_reviewed_connections(
    store: State<'_, Store>,
    project_id: String,
    targets: Vec<ConnectionDeleteTarget>,
    fingerprint: String,
) -> Result<Vec<ConnectionDeleteOutcome>, String> {
    let store = store.inner().clone();
    super::worker(move || store.delete_reviewed_connections(&project_id, &targets, &fingerprint))
        .await
}
