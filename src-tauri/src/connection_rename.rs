use stackport_core::{ConnectionName, ConnectionProfileTarget, ConnectionRename, Store};
use tauri::State;

#[tauri::command]
pub(crate) async fn list_connection_names(
    store: State<'_, Store>,
    project_id: String,
    targets: Vec<ConnectionProfileTarget>,
) -> Result<Vec<ConnectionName>, String> {
    let store = store.inner().clone();
    super::worker(move || store.list_connection_names(&project_id, &targets)).await
}

#[tauri::command]
pub(crate) async fn rename_connections(
    store: State<'_, Store>,
    project_id: String,
    edits: Vec<ConnectionRename>,
) -> Result<Vec<ConnectionName>, String> {
    let store = store.inner().clone();
    super::worker(move || store.rename_connections(&project_id, &edits)).await
}
