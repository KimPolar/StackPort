use rusqlite::Connection;
use stackport_core::{
    DatabaseFolderEngine as Engine, RedisSettings, ResumeDatabaseRef, ResumeDatabaseSelection,
    ResumeDatabaseTab, ResumeDirection, ResumeLayout, ResumeLocalShell, ResumeRdpClient,
    ResumeSftpSelection, ResumeSqlTab, ResumeSqlTabSet, ResumeTerminalGrid,
    ResumeTerminalGridMode as GridMode, ResumeTerminalLaunch, ResumeTerminalSelection,
    ResumeTerminalTab, ResumeTool, SqlFileEncoding, SshProfileInput, Store, WorkspaceResume,
    WorkspaceResumeWrite,
};

fn tool(tool: ResumeTool) -> ResumeLayout {
    ResumeLayout::Tool { tool }
}

fn state(explorer_open: bool) -> WorkspaceResume {
    WorkspaceResume {
        project_id: None,
        profile_id: None,
        database_selection: None,
        terminal_selection: None,
        sftp_selection: None,
        rdp_selection: None,
        sql_tabs: None,
        explorer_open,
        layout: ResumeLayout::Split {
            direction: ResumeDirection::Stack,
            size: 60,
            first: Box::new(tool(ResumeTool::Workspace)),
            second: Box::new(tool(ResumeTool::Terminal)),
        },
    }
}

fn local_terminal(number: u32) -> ResumeTerminalTab {
    ResumeTerminalTab {
        number,
        pinned: number == 1,
        launch: ResumeTerminalLaunch::Local {
            shell: ResumeLocalShell::Cmd,
        },
    }
}

fn grid(mode: GridMode, slots: &[u32]) -> ResumeTerminalGrid {
    ResumeTerminalGrid {
        mode,
        slots: slots.to_vec(),
        width: 20,
        height: 80,
    }
}

#[test]
fn terminal_grid_keeps_visual_order_independent_of_tab_order_and_reads_legacy_sessions() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("workspace.sqlite");
    let store = Store::open(&path).unwrap();
    let mut requested = state(true);
    let legacy = serde_json::json!({
        "active_number": 7,
        "tabs": [local_terminal(1), local_terminal(7), local_terminal(2), local_terminal(4)]
    });
    let mut selection: ResumeTerminalSelection = serde_json::from_value(legacy.clone()).unwrap();
    assert_eq!(selection.grid, None);
    assert_eq!(serde_json::to_value(&selection).unwrap(), legacy);

    for (revision, layout) in [
        None,
        Some(grid(GridMode::Side, &[7, 1])),
        Some(grid(GridMode::Stack, &[4, 7])),
        Some(grid(GridMode::Grid, &[4, 1, 7])),
        Some(grid(GridMode::Grid, &[4, 2, 7, 1])),
    ]
    .into_iter()
    .enumerate()
    {
        selection.grid = layout;
        requested.terminal_selection = Some(selection.clone());
        assert_eq!(
            store
                .save_workspace_resume(revision as i64, requested.clone())
                .unwrap(),
            WorkspaceResumeWrite::Saved {
                revision: revision as i64 + 1
            }
        );
        let restored = Store::open(&path).unwrap().workspace_resume().unwrap();
        assert!(!restored.recovered);
        assert_eq!(restored.state.as_ref(), Some(&requested));
    }
    let raw: String = Connection::open(&path)
        .unwrap()
        .query_row(
            "SELECT terminal_selection FROM workspace_resume WHERE slot=0",
            [],
            |row| row.get(0),
        )
        .unwrap();
    let mut expected = legacy;
    expected["grid"] = serde_json::json!({
        "mode": "grid", "slots": [4, 2, 7, 1], "width": 20, "height": 80
    });
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&raw).unwrap(),
        expected
    );
}

#[test]
fn invalid_terminal_layouts_are_discarded_without_losing_tabs_or_reverting_the_workspace() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("workspace.sqlite");
    let store = Store::open(&path).unwrap();
    let tabs: Vec<_> = (1..=5).map(local_terminal).collect();
    let mut expected = state(false);
    expected.terminal_selection = Some(ResumeTerminalSelection {
        active_number: Some(2),
        tabs: tabs.clone(),
        grid: None,
    });
    let valid = grid(GridMode::Grid, &[4, 1, 2]);
    let mut revision = 0;
    for invalid in [
        grid(GridMode::Side, &[2]),
        grid(GridMode::Stack, &[2, 3, 1]),
        grid(GridMode::Grid, &[2, 3]),
        grid(GridMode::Grid, &[1, 2, 3, 4, 5]),
        grid(GridMode::Grid, &[1, 2, 2]),
        grid(GridMode::Grid, &[1, 2, 9]),
        grid(GridMode::Grid, &[4, 1, 3]),
        ResumeTerminalGrid {
            width: 19,
            ..valid.clone()
        },
        ResumeTerminalGrid {
            height: 81,
            ..valid.clone()
        },
    ] {
        let mut requested = expected.clone();
        requested.terminal_selection.as_mut().unwrap().grid = Some(invalid);
        store.save_workspace_resume(revision, requested).unwrap();
        revision += 1;
        assert_eq!(
            store.workspace_resume().unwrap().state.as_ref(),
            Some(&expected)
        );
    }

    // Make the backup distinct. Invalid metadata must not roll back unrelated settings.
    store.save_workspace_resume(revision, state(true)).unwrap();
    store
        .save_workspace_resume(revision + 1, expected.clone())
        .unwrap();
    let db = Connection::open(&path).unwrap();
    for malformed in [
        serde_json::json!({"mode":"grid","width":55,"height":45}),
        serde_json::json!({"mode":"unknown","slots":[1,2],"width":50,"height":50}),
        serde_json::json!({"mode":"side","slots":[1,2],"width":49.5,"height":50}),
        serde_json::json!({"mode":"side","slots":[1,2],"width":50,"height":50,"command":"PRIVATE"}),
        serde_json::json!({"mode":"stack","slots":[1,2],"width":50,"height":50,"password":"PRIVATE"}),
    ] {
        let selection = serde_json::json!({"active_number": 2, "tabs": tabs, "grid": malformed});
        assert!(serde_json::from_value::<ResumeTerminalSelection>(selection.clone()).is_err());
        db.execute(
            "UPDATE workspace_resume SET terminal_selection=?1 WHERE slot=0",
            [selection.to_string()],
        )
        .unwrap();
        let record = store.workspace_resume().unwrap();
        assert!(!record.recovered);
        assert_eq!(record.revision, revision + 2);
        assert_eq!(record.state.as_ref(), Some(&expected));
    }
}

#[test]
fn archived_ssh_profiles_compact_the_grid_without_promoting_background_tabs() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("workspace.sqlite");
    let store = Store::open(&path).unwrap();
    let mut tabs = vec![local_terminal(1)];
    let mut projects = Vec::new();
    for number in 2..=4 {
        let project = store.create_project(&format!("SSH {number}")).unwrap();
        let profile = store
            .create_ssh_profile(
                &project.id,
                SshProfileInput {
                    name: "Test SSH".into(),
                    host: "127.0.0.1".into(),
                    port: 22,
                    username: "test".into(),
                    environment: "DEV".into(),
                },
            )
            .unwrap();
        tabs.push(ResumeTerminalTab {
            number,
            pinned: false,
            launch: ResumeTerminalLaunch::Ssh {
                project_id: project.id.clone(),
                profile_id: profile.id,
                name: profile.name,
                hop_ids: vec![],
                with_files: true,
            },
        });
        projects.push(project.id);
    }
    tabs.push(local_terminal(5));
    let mut requested = state(true);
    requested.terminal_selection = Some(ResumeTerminalSelection {
        active_number: Some(3),
        tabs,
        grid: Some(grid(GridMode::Grid, &[2, 4, 1, 3])),
    });
    store.save_workspace_resume(0, requested.clone()).unwrap();
    let mut expected = requested.terminal_selection.unwrap();
    for (id, (active, layout)) in projects.iter().zip([
        (3, Some(grid(GridMode::Grid, &[4, 1, 3]))),
        (1, Some(grid(GridMode::Side, &[4, 1]))),
        (1, None),
    ]) {
        store.archive_project(id).unwrap();
        expected.tabs.remove(1);
        expected.grid = layout;
        expected.active_number = Some(active);
        let restored = Store::open(&path).unwrap().workspace_resume().unwrap();
        assert_eq!(
            restored.state.unwrap().terminal_selection.as_ref(),
            Some(&expected)
        );
    }
}

#[test]
fn configured_terminal_tabs_restore_only_the_shell_kind() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("workspace.sqlite");
    let store = Store::open(&path).unwrap();
    let mut requested = state(true);
    let mut tabs = Vec::new();
    for (i, shell) in ["git-bash", "wsl", "custom", "cmd", "powershell"]
        .iter()
        .enumerate()
    {
        let value = serde_json::json!({
            "number": i+1, "pinned": i==0, "launch": {"kind": "configured", "shell": shell},
        });
        let tab = serde_json::from_value::<ResumeTerminalTab>(value.clone()).unwrap();
        assert_eq!(serde_json::to_value(&tab).unwrap(), value);
        tabs.push(tab);
        for extra in [
            "environment",
            "pathEntries",
            "distribution",
            "executable",
            "directory",
        ] {
            let mut invalid = value.clone();
            invalid["launch"][extra] = serde_json::json!("PRIVATE");
            assert!(serde_json::from_value::<ResumeTerminalTab>(invalid).is_err());
        }
    }
    assert!(
        serde_json::from_str::<ResumeTerminalLaunch>(r#"{"kind":"local","shell":"custom"}"#)
            .is_err()
    );
    requested.terminal_selection = Some(ResumeTerminalSelection {
        active_number: Some(2),
        grid: None,
        tabs,
    });
    store.save_workspace_resume(0, requested.clone()).unwrap();
    let restored = Store::open(&path).unwrap().workspace_resume().unwrap();
    assert_eq!(
        restored.state.unwrap().terminal_selection,
        requested.terminal_selection
    );
}

#[test]
fn remembers_sql_file_order_and_encoding_without_reading_files() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("workspace.sqlite");
    let store = Store::open(&path).unwrap();
    let project = store.create_project("Current project").unwrap();
    let selected = store.create_project("Selected project").unwrap();
    let db_path = directory.path().join("fixture.sqlite");
    Connection::open(&db_path)
        .unwrap()
        .execute_batch("CREATE TABLE sample (id INTEGER)")
        .unwrap();
    let profile = store
        .create_sqlite_profile(
            &project.id,
            "Current connection",
            db_path.to_str().unwrap(),
            "DEV",
        )
        .unwrap();
    let file = |number, path: &str, encoding| ResumeSqlTab {
        number,
        path: path.into(),
        encoding,
    };
    let first = file(
        4,
        directory.path().join("unread.sql").to_str().unwrap(),
        SqlFileEncoding::Utf16Le,
    );
    let second = file(
        7,
        directory.path().join("moved.sql").to_str().unwrap(),
        SqlFileEncoding::EucKr,
    );
    let sql = ResumeSqlTabSet {
        project_id: project.id.clone(),
        profile_id: profile.id,
        project_name: "Old project".into(),
        profile_name: "Old connection".into(),
        active_number: Some(7),
        tabs: vec![
            first.clone(),
            file(5, "relative.sql", SqlFileEncoding::Utf8),
            first.clone(),
            second.clone(),
        ],
    };
    let mut requested = state(false);
    requested.project_id = Some(selected.id.clone());
    requested.sql_tabs = Some(vec![
        ResumeSqlTabSet {
            project_id: selected.id,
            ..sql.clone()
        },
        sql.clone(),
    ]);
    store.save_workspace_resume(0, requested.clone()).unwrap();
    store.save_workspace_resume(1, requested).unwrap();
    Connection::open(&path)
        .unwrap()
        .execute(
            "UPDATE workspace_resume SET sql_tabs='damaged' WHERE slot=0",
            [],
        )
        .unwrap();

    let record = Store::open(&path).unwrap().workspace_resume().unwrap();
    assert!(record.recovered);
    assert_eq!(
        record.state.unwrap().sql_tabs,
        Some(vec![ResumeSqlTabSet {
            project_name: project.name,
            profile_name: profile.name,
            tabs: vec![first, second],
            ..sql
        }])
    );
    store.archive_project(&project.id).unwrap();
    assert!(store
        .workspace_resume()
        .unwrap()
        .state
        .unwrap()
        .sql_tabs
        .is_none());
}

#[test]
fn keeps_valid_rdp_settings_in_order_without_credentials_or_runtime_state() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("workspace.sqlite");
    let store = Store::open(&path).unwrap();
    let request = |port| {
        serde_json::json!({
            "host": "127.0.0.1", "port": port, "username": "operator", "domain": "LAB",
            "display": { "mode": "window", "width": 1280, "height": 800 }, "color_depth": 24,
            "admin": false, "clipboard": false, "printers": false, "smart_cards": false, "drives": "",
            "keyboard": "local", "dynamic_resolution": true, "reconnect": false,
        })
    };
    let first = ResumeRdpClient {
        id: uuid::Uuid::new_v4(),
        request: serde_json::from_value(request(3389)).unwrap(),
    };
    let second = ResumeRdpClient {
        id: uuid::Uuid::new_v4(),
        request: serde_json::from_value(request(3390)).unwrap(),
    };
    let invalid = ResumeRdpClient {
        id: second.id,
        request: serde_json::from_value(request(0)).unwrap(),
    };
    let mut with_password = request(3389);
    with_password["password"] = "synthetic-unused".into();
    assert!(serde_json::from_value::<stackport_core::RdpRequest>(with_password).is_err());

    let mut requested = state(true);
    requested.rdp_selection = Some(vec![first.clone(), invalid, second.clone(), first.clone()]);
    store.save_workspace_resume(0, requested.clone()).unwrap();
    store.save_workspace_resume(1, requested).unwrap();
    Connection::open(&path)
        .unwrap()
        .execute(
            "UPDATE workspace_resume SET rdp_selection='damaged' WHERE slot=0",
            [],
        )
        .unwrap();
    let restored = Store::open(&path).unwrap().workspace_resume().unwrap();
    assert!(restored.recovered);
    assert_eq!(
        restored.state.unwrap().rdp_selection,
        Some(vec![first, second])
    );
}

#[test]
fn restores_terminal_and_file_connections_across_projects_and_drops_stale_routes() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("workspace.sqlite");
    let store = Store::open(&path).unwrap();
    let project = store.create_project("Selected").unwrap();
    let other = store.create_project("SSH project").unwrap();
    let create = |id: &str, name: &str, port| {
        store
            .create_ssh_profile(
                id,
                SshProfileInput {
                    name: name.into(),
                    host: "127.0.0.1".into(),
                    port,
                    username: "test".into(),
                    environment: "DEV".into(),
                },
            )
            .unwrap()
    };
    let target = create(&other.id, "Current name", 22);
    let hop = create(&other.id, "Jump", 23);
    let unrelated = create(&project.id, "Other jump", 24);
    let ssh = |number, hop_ids| ResumeTerminalTab {
        number,
        pinned: true,
        launch: ResumeTerminalLaunch::Ssh {
            project_id: other.id.clone(),
            profile_id: target.id.clone(),
            name: "Old title".into(),
            hop_ids,
            with_files: true,
        },
    };
    let local = ResumeTerminalTab {
        number: 1,
        pinned: false,
        launch: ResumeTerminalLaunch::Local {
            shell: ResumeLocalShell::Cmd,
        },
    };
    let mut requested = state(true);
    requested.project_id = Some(project.id.clone());
    requested.terminal_selection = Some(ResumeTerminalSelection {
        active_number: Some(2),
        grid: None,
        tabs: vec![
            ssh(2, vec![hop.id.clone()]),
            ssh(3, vec![unrelated.id]),
            ssh(2, vec![]),
            local.clone(),
        ],
    });
    let mut file_connection = ResumeSftpSelection {
        project_id: other.id.clone(),
        profile_id: target.id.clone(),
        name: "Old title".into(),
        hop_ids: vec![hop.id.clone()],
    };
    requested.sftp_selection = Some(file_connection.clone());
    store.save_workspace_resume(0, requested.clone()).unwrap();
    store.save_workspace_resume(1, requested).unwrap();
    Connection::open(&path)
        .unwrap()
        .execute(
            "UPDATE workspace_resume SET terminal_selection='damaged' WHERE slot=0",
            [],
        )
        .unwrap();
    let record = Store::open(&path).unwrap().workspace_resume().unwrap();
    assert!(record.recovered);
    let mut route = ssh(2, vec![hop.id.clone()]);
    let ResumeTerminalLaunch::Ssh { name, .. } = &mut route.launch else {
        unreachable!()
    };
    *name = target.name.clone();
    file_connection.name = target.name;
    let restored = record.state.unwrap();
    assert_eq!(restored.sftp_selection, Some(file_connection.clone()));
    assert_eq!(
        restored.terminal_selection,
        Some(ResumeTerminalSelection {
            active_number: Some(2),
            grid: None,
            tabs: vec![route, local.clone()],
        })
    );
    let db = Connection::open(&path).unwrap();
    db.execute("UPDATE ssh_profiles SET port=22 WHERE id=?1", [&hop.id])
        .unwrap();
    assert!(store
        .workspace_resume()
        .unwrap()
        .state
        .unwrap()
        .sftp_selection
        .is_none());
    db.execute("UPDATE ssh_profiles SET port=23 WHERE id=?1", [&hop.id])
        .unwrap();
    assert_eq!(
        store
            .workspace_resume()
            .unwrap()
            .state
            .unwrap()
            .sftp_selection,
        Some(file_connection)
    );
    store.archive_project(&other.id).unwrap();
    let archived = store.workspace_resume().unwrap().state.unwrap();
    assert!(archived.sftp_selection.is_none());
    assert_eq!(
        archived.terminal_selection,
        Some(ResumeTerminalSelection {
            active_number: Some(1),
            grid: None,
            tabs: vec![local],
        })
    );
}

#[test]
fn restores_ordered_tabs_and_active_profile_within_the_project() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("workspace.sqlite");
    let store = Store::open(&path).unwrap();
    let project = store.create_project("Project").unwrap();
    let other = store.create_project("Other").unwrap();
    let create = |project: &str| {
        store
            .create_redis_profile(
                project,
                RedisSettings {
                    name: "Redis".into(),
                    host: "127.0.0.1".into(),
                    port: 6379,
                    username: String::new(),
                    database: 0,
                    environment: "PROD".into(),
                    tls: false,
                    ca_path: None,
                },
            )
            .unwrap()
    };
    let redis = create(&project.id);
    let unrelated = create(&other.id);
    let file = directory.path().join("local.sqlite");
    Connection::open(&file)
        .unwrap()
        .execute_batch("CREATE TABLE fixture (id INTEGER)")
        .unwrap();
    let sqlite = store
        .create_sqlite_profile(&project.id, "SQLite", file.to_str().unwrap(), "DEV")
        .unwrap();
    let tab = |engine, id: &str, pinned| ResumeDatabaseTab {
        engine,
        id: id.into(),
        pinned,
    };
    let pinned = tab(Engine::Redis, &redis.id, true);
    let local = tab(Engine::Sqlite, &sqlite.id, false);
    let active = ResumeDatabaseRef {
        engine: Engine::Redis,
        id: redis.id.clone(),
    };
    let mut requested = state(false);
    requested.project_id = Some(project.id.clone());
    requested.database_selection = Some(ResumeDatabaseSelection {
        active: Some(active.clone()),
        tabs: vec![
            pinned.clone(),
            tab(Engine::Postgres, &sqlite.id, true),
            local.clone(),
            tab(Engine::Redis, &unrelated.id, false),
            tab(Engine::Redis, &redis.id, false),
        ],
    });
    store.save_workspace_resume(0, requested.clone()).unwrap();
    store.save_workspace_resume(1, requested).unwrap();
    Connection::open(&path)
        .unwrap()
        .execute(
            "UPDATE workspace_resume SET database_selection='damaged' WHERE slot=0",
            [],
        )
        .unwrap();
    let restarted = Store::open(&path).unwrap();
    let recovered = restarted.workspace_resume().unwrap();
    assert!(recovered.recovered);
    assert_eq!(recovered.revision, 2);
    assert_eq!(
        recovered.state.unwrap().database_selection,
        Some(ResumeDatabaseSelection {
            active: Some(active),
            tabs: vec![pinned, local.clone()],
        })
    );

    Connection::open(&path)
        .unwrap()
        .execute("DELETE FROM redis_profiles WHERE id=?1", [&redis.id])
        .unwrap();
    assert_eq!(
        restarted
            .workspace_resume()
            .unwrap()
            .state
            .unwrap()
            .database_selection,
        Some(ResumeDatabaseSelection {
            active: Some(ResumeDatabaseRef {
                engine: Engine::Sqlite,
                id: sqlite.id
            }),
            tabs: vec![local],
        })
    );
    store.archive_project(&project.id).unwrap();
    assert!(restarted
        .workspace_resume()
        .unwrap()
        .state
        .unwrap()
        .database_selection
        .is_none());
}

#[test]
fn keeps_the_last_valid_snapshot_and_rejects_a_stale_writer() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("workspace.sqlite");
    let first_window = Store::open(&path).unwrap();
    let second_window = Store::open(&path).unwrap();
    assert_eq!(first_window.workspace_resume().unwrap().revision, 0);
    assert_eq!(
        first_window.save_workspace_resume(0, state(true)).unwrap(),
        WorkspaceResumeWrite::Saved { revision: 1 }
    );
    assert_eq!(
        second_window
            .save_workspace_resume(0, state(false))
            .unwrap(),
        WorkspaceResumeWrite::Conflict { revision: 1 }
    );
    assert_eq!(
        second_window
            .save_workspace_resume(1, state(false))
            .unwrap(),
        WorkspaceResumeWrite::Saved { revision: 2 }
    );
    Connection::open(&path)
        .unwrap()
        .execute(
            "UPDATE workspace_resume SET layout='damaged' WHERE slot=0",
            [],
        )
        .unwrap();
    let record = Store::open(&path).unwrap().workspace_resume().unwrap();
    assert!(record.recovered);
    assert_eq!(record.revision, 2);
    assert_eq!(record.state, Some(state(true)));

    assert_eq!(
        first_window.save_workspace_resume(2, state(false)).unwrap(),
        WorkspaceResumeWrite::Saved { revision: 3 }
    );
    let db = Connection::open(path).unwrap();
    let backup: String = db
        .query_row(
            "SELECT layout FROM workspace_resume WHERE slot=1",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        serde_json::from_str::<ResumeLayout>(&backup).unwrap(),
        state(true).layout
    );
}

#[test]
fn discards_invalid_references_and_rejects_duplicate_tools() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("workspace.sqlite");
    let store = Store::open(path).unwrap();
    let project = store.create_project("Project").unwrap();
    let other_project = store.create_project("Other").unwrap();
    let database = directory.path().join("fixture.sqlite");
    Connection::open(&database)
        .unwrap()
        .execute_batch("CREATE TABLE items (id INTEGER PRIMARY KEY)")
        .unwrap();
    let profile = store
        .create_sqlite_profile(&project.id, "DB", database.to_str().unwrap(), "DEV")
        .unwrap();
    let mut requested = state(false);
    requested.project_id = Some(other_project.id);
    requested.profile_id = Some(profile.id.clone());
    store.save_workspace_resume(0, requested.clone()).unwrap();
    assert!(store
        .workspace_resume()
        .unwrap()
        .state
        .unwrap()
        .profile_id
        .is_none());

    requested.project_id = Some(project.id.clone());
    store.save_workspace_resume(1, requested.clone()).unwrap();
    assert_eq!(
        store.workspace_resume().unwrap().state,
        Some(requested.clone())
    );
    store.archive_project(&project.id).unwrap();
    let restored = store.workspace_resume().unwrap().state.unwrap();
    assert!(restored.project_id.is_none());
    assert!(restored.profile_id.is_none());
    assert_eq!(restored.layout, requested.layout);

    requested.layout = ResumeLayout::Split {
        direction: ResumeDirection::Side,
        size: 50,
        first: Box::new(tool(ResumeTool::Workspace)),
        second: Box::new(tool(ResumeTool::Workspace)),
    };
    assert!(store.save_workspace_resume(2, requested).is_err());
    assert_eq!(store.workspace_resume().unwrap().revision, 2);
}

#[test]
fn only_one_window_can_save_the_same_revision() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("workspace.sqlite");
    let first = Store::open(&path).unwrap();
    let second = Store::open(&path).unwrap();
    let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
    let writers = [(first, true), (second, false)].map(|(store, explorer_open)| {
        let barrier = barrier.clone();
        std::thread::spawn(move || {
            barrier.wait();
            (
                explorer_open,
                store
                    .save_workspace_resume(0, state(explorer_open))
                    .unwrap(),
            )
        })
    });
    let results = writers.map(|writer| writer.join().unwrap());
    let mut winners = results
        .iter()
        .filter(|(_, result)| *result == WorkspaceResumeWrite::Saved { revision: 1 });
    let (explorer_open, _) = winners.next().unwrap();
    assert!(winners.next().is_none());
    assert!(results
        .iter()
        .any(|(_, result)| *result == WorkspaceResumeWrite::Conflict { revision: 1 }));
    let current = Store::open(&path).unwrap().workspace_resume().unwrap();
    assert_eq!(current.state, Some(state(*explorer_open)));
}
