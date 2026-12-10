use stackport_core::{
    dictionary_schedule::{
        DictionaryEngine, DictionaryPlan, DictionaryPlanSettings, DictionaryRun,
    },
    oracle, snowflake, sql_server, MysqlManager, PostgresManager, SshTunnelManager, Store,
};
use tauri::{AppHandle, Emitter, Manager, State};

fn pdf(app: &AppHandle, html: String) -> Result<Vec<u8>, String> {
    tauri::async_runtime::block_on(super::pdf_export::render_pdf(
        app.clone(),
        html,
        super::pdf_export::PdfPaper::LandscapeA4,
    ))
}

pub(crate) fn run_due(app: &AppHandle, store: &Store) {
    if let Ok(Some(run)) = store
        .run_due_dictionary_with_tunnels(Some(app.state::<SshTunnelManager>().inner()), |html| {
            pdf(app, html)
        })
    {
        let _ = app.emit("dictionary-run-finished", &run.plan_id);
    }
}

#[tauri::command]
pub(crate) async fn dictionary_plans(
    store: State<'_, Store>,
    engine: DictionaryEngine,
    profile_id: String,
) -> Result<Vec<DictionaryPlan>, String> {
    let store = store.inner().clone();
    super::worker(move || store.dictionary_plans(engine, &profile_id)).await
}

#[derive(serde::Deserialize)]
#[serde(tag = "engine", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum DictionarySource {
    Sqlite {
        profile_id: String,
    },
    Postgres {
        session_id: String,
        schema: i64,
    },
    Mysql {
        session_id: String,
        database: String,
    },
    SqlServer {
        session_id: String,
        schema: String,
    },
    Oracle {
        session_id: String,
        schema: String,
    },
    Snowflake {
        session_id: String,
        schema: String,
    },
}

#[tauri::command]
pub(crate) async fn save_dictionary_plan(
    app: AppHandle,
    store: State<'_, Store>,
    source: DictionarySource,
    previous: Option<(String, i64)>,
    settings: DictionaryPlanSettings,
) -> Result<DictionaryPlan, String> {
    let store = store.inner().clone();
    let reviewed = match source {
        DictionarySource::Sqlite { profile_id } => {
            return super::worker(move || {
                store.save_sqlite_dictionary_plan(&profile_id, previous, settings)
            })
            .await
        }
        DictionarySource::Postgres { session_id, schema } => {
            app.state::<PostgresManager>()
                .review_dictionary_source(&session_id, schema, settings.object.clone())
                .await?
        }
        DictionarySource::Mysql {
            session_id,
            database,
        } => {
            app.state::<MysqlManager>()
                .review_dictionary_source(&session_id, database, settings.object.clone())
                .await?
        }
        DictionarySource::SqlServer { session_id, schema } => {
            app.state::<sql_server::Manager>()
                .review_dictionary_source(&session_id, schema, settings.object.clone())
                .await?
        }
        DictionarySource::Oracle { session_id, schema } => {
            app.state::<oracle::Manager>()
                .review_dictionary_source(&session_id, schema, settings.object.clone())
                .await?
        }
        DictionarySource::Snowflake { session_id, schema } => {
            app.state::<snowflake::Manager>()
                .review_dictionary_source(&session_id, schema, settings.object.clone())
                .await?
        }
    };
    super::worker(move || store.save_reviewed_dictionary_plan(reviewed, previous, settings)).await
}

#[tauri::command]
pub(crate) async fn pause_dictionary_plan(
    store: State<'_, Store>,
    id: String,
    revision: i64,
) -> Result<(), String> {
    let store = store.inner().clone();
    super::worker(move || store.pause_dictionary_plan(&id, revision)).await
}

#[tauri::command]
pub(crate) async fn dictionary_runs(
    store: State<'_, Store>,
    id: String,
) -> Result<Vec<DictionaryRun>, String> {
    let store = store.inner().clone();
    super::worker(move || store.dictionary_runs(&id)).await
}

#[tauri::command]
pub(crate) async fn cancel_dictionary_run(
    store: State<'_, Store>,
    id: String,
) -> Result<bool, String> {
    let store = store.inner().clone();
    super::worker(move || store.cancel_dictionary_run(&id)).await
}

#[tauri::command]
pub(crate) async fn run_dictionary_plan(
    app: AppHandle,
    store: State<'_, Store>,
    id: String,
    revision: i64,
) -> Result<DictionaryRun, String> {
    let store = store.inner().clone();
    let run = super::worker(move || {
        store.run_dictionary_plan(
            &id,
            revision,
            Some(app.state::<SshTunnelManager>().inner()),
            |html| pdf(&app, html),
        )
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
