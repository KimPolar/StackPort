#[path = "stackport-cli/backup_http.rs"]
mod backup_http;

use serde::{de::DeserializeOwned, Serialize};
use stackport::data_location::DataLocation;
use stackport_core::{
    backup_schedule::{preview_backup_batch_in_workspace, BackupHistoryCursor, BackupHistoryFilter, BackupScope, BackupToken},
    Result, Store,
};
use std::{
    env,
    fs::File,
    io,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::ExitCode,
};

const USAGE: &str = "StackPort CLI\n\
    사용법: stackport-cli [--data-dir 폴더 | --portable] backup <명령>\n\
    --data-dir에는 데스크톱 앱이 만든 workspace.sqlite가 있는 폴더를 지정하세요.\n\
      plans                                  저장된 백업 계획 조회\n\
      run PROFILE_ID --revision N [--confirm PROD]\n\
                                             백업 실행 후 결과 출력\n\
      history [--status STATUS] [--before STARTED_AT ROWID]\n\
                                             실행 이력 조회\n\
      status RUN_ID                           개별 실행 상태 조회\n\
      cancel PROFILE_ID RUN_ID               실행 중단 요청\n\
      batch run --file FILE [--confirm PROD]  여러 백업 계획 실행\n\
      batch preview --file FILE              배치 계획과 예상 저장 위치 검사\n\
      batch list [--before ROWID]             배치 실행 기록 조회\n\
      batch status BATCH_ID                   항목별 입력과 결과 조회\n\
      batch cancel BATCH_ID                   배치 중단 요청\n\
      batch resume BATCH_ID [--confirm PROD]  시작하지 않은 항목을 이어서 실행\n\
      variables list                          작업 공간의 일반 변수 조회\n\
      variables replace --revision N --file FILE\n\
                                              JSON으로 작업 공간 변수 전체 저장\n\
      template list                           저장된 배치 템플릿 목록\n\
      template save --file FILE               배치 입력 JSON을 템플릿으로 저장\n\
      template update ID --revision N --file FILE\n\
                                             검토한 구성으로 새 버전 저장\n\
      template show ID [--revision N]         구성 조회\n\
      template history ID                     버전 이력 조회\n\
      template duplicate ID --revision N --name NAME\n\
                                             지정한 버전 복제\n\
      template export ID --revision N [--output FILE]\n\
                                             가져오기용 JSON 출력 또는 저장\n\
      template import --file FILE             내보낸 JSON을 검토 대기로 가져오기\n\
      template run ID --revision N [--confirm PROD]\n\
                                             검토된 템플릿 실행\n\
      serve --port PORT                      승인된 로컬 HTTP 백업 API 시작\n\
      token issue PROJECT_ID --scopes read,start,cancel --expires-in SECONDS\n\
                                             프로젝트 토큰 발급\n\
      token list                             토큰 승인 목록\n\
      token revoke TOKEN_ID                  토큰 회수\n\
    --help                                    도움말\n\
    --version                                 버전\n\
    명령 결과는 JSON입니다. 종료 코드 0은 성공, 1은 실패, 2는 잘못된 인수,\n\
    3은 중단을 요청할 수 없는 상태를 뜻합니다.";

enum Command {
    Plans,
    Run {
        profile_id: String,
        revision: i64,
        confirmation: String,
    },
    History {
        filter: BackupHistoryFilter,
        before: Option<BackupHistoryCursor>,
    },
    Status(String),
    Cancel {
        profile_id: String,
        run_id: String,
    },
    Serve(u16),
    Issue {
        project_id: String,
        scopes: Vec<BackupScope>,
        lifetime: i64,
    },
    Tokens,
    Revoke(String),
    RunBatch {
        file: PathBuf,
        production: bool,
    },
    PreviewBatch(PathBuf),
    ListBatches(Option<i64>),
    BatchStatus(String),
    CancelBatch(String),
    ResumeBatch {
        id: String,
        production: bool,
    },
    ListVariables,
    ReplaceVariables {
        revision: i64,
        file: PathBuf,
    },
    Template(TemplateCommand),
}

enum TemplateCommand {
    List,
    Save {
        previous: Option<(String, i64)>,
        file: PathBuf,
    },
    Read {
        id: String,
        revision: Option<i64>,
    },
    History(String),
    Duplicate {
        id: String,
        revision: i64,
        name: String,
    },
    Export {
        id: String,
        revision: i64,
        destination: Option<PathBuf>,
    },
    Import(PathBuf),
    Run {
        id: String,
        revision: i64,
        production: bool,
    },
}

#[derive(Serialize)]
struct TokenOutput<'a> {
    #[serde(flatten)]
    metadata: &'a BackupToken,
    token: &'a str,
}

fn main() -> ExitCode {
    let mut args = env::args_os().skip(1).peekable();
    let (portable, directory) = match args.peek().and_then(|value| value.to_str()) {
        Some("--data-dir") => {
            args.next();
            match args.next() {
                Some(path) if !path.is_empty() => (false, Some(path)),
                _ => return error(2, "--data-dir 뒤에 데이터 폴더를 지정하세요."),
            }
        }
        Some("--portable") => {
            args.next();
            (true, env::var_os("STACKPORT_DATA_DIR"))
        }
        _ => (false, env::var_os("STACKPORT_DATA_DIR")),
    };
    let args = match args
        .map(|arg| arg.into_string())
        .collect::<std::result::Result<Vec<_>, _>>()
    {
        Ok(args) => args,
        Err(_) => return error(2, "명령 인수를 읽을 수 없습니다."),
    };
    let arguments = args.iter().map(String::as_str).collect::<Vec<_>>();
    match arguments.as_slice() {
        [] | ["--help"] | ["backup", "--help"] => {
            println!("{USAGE}");
            return ExitCode::SUCCESS;
        }
        ["--version"] => {
            println!("StackPort CLI {}", env!("CARGO_PKG_VERSION"));
            return ExitCode::SUCCESS;
        }
        _ => {}
    }
    let command = match parse(&arguments) {
        Ok(command) => command,
        Err(message) => return error(2, &message),
    };
    let result = DataLocation::resolve_with(portable, directory, standard_data_dir)
        .map_err(|failure| failure.to_string())
        .and_then(|location| {
            let metadata = workspace_file(&location.directory)?;
            match command {
                Command::PreviewBatch(file) => {
                    json(&preview_backup_batch_in_workspace(&metadata, read_backup_json(&file)?)?)?;
                    Ok(0)
                }
                command => execute(&Store::open_existing(metadata)?, command),
            }
        });
    match result {
        Ok(code) => ExitCode::from(code),
        Err(message) => error(1, &message),
    }
}

fn workspace_file(directory: &Path) -> Result<PathBuf> {
    let path = directory.join("workspace.sqlite");
    let hint = "데스크톱 앱에서 작업 공간을 먼저 열고 --data-dir에 workspace.sqlite가 있는 폴더를 지정하세요.";
    match path.metadata() {
        Ok(info) if !info.is_file() || info.len() == 0 => Err(format!(
            "[WORKSPACE_INVALID] workspace.sqlite가 일반 파일이 아니거나 비어 있습니다. {hint}"
        )),
        Ok(_) => Ok(path),
        // Windows can report NotFound for a child path under a regular file.
        Err(error) if error.kind() == io::ErrorKind::NotADirectory
            || (error.kind() == io::ErrorKind::NotFound && directory.is_file()) => Err(
            "[WORKSPACE_NOT_DIRECTORY] --data-dir에는 workspace.sqlite 파일이 들어 있는 상위 폴더를 지정하세요.".into(),
        ),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Err(format!(
            "[WORKSPACE_NOT_FOUND] 데이터 폴더에 workspace.sqlite가 없습니다. {hint}"
        )),
        Err(error) => Err(format!(
            "[WORKSPACE_UNAVAILABLE] workspace.sqlite를 확인할 수 없습니다. 데이터 폴더의 접근 권한과 저장 장치 연결을 확인하세요. {error}"
        )),
    }
}

fn error(code: u8, message: &str) -> ExitCode {
    eprintln!("{message}");
    ExitCode::from(code)
}

fn standard_data_dir() -> io::Result<PathBuf> {
    let config: serde_json::Value = serde_json::from_str(include_str!("../../tauri.conf.json"))?;
    let identifier = config["identifier"]
        .as_str()
        .ok_or_else(|| io::Error::other("앱 식별자를 확인할 수 없습니다."))?;
    dirs::data_dir()
        .map(|folder| folder.join(identifier))
        .ok_or_else(|| io::Error::other("기본 작업 공간 폴더를 확인할 수 없습니다."))
}

fn parse(args: &[&str]) -> Result<Command> {
    match args {
        ["backup", "plans"] => Ok(Command::Plans),
        ["backup", "run", id, "--revision", revision] => parse_run(id, revision, ""),
        ["backup", "run", id, "--revision", revision, "--confirm", "PROD"] => {
            parse_run(id, revision, "PROD")
        }
        ["backup", "history", options @ ..] => parse_history(options),
        ["backup", "status", id] => Ok(Command::Status((*id).into())),
        ["backup", "cancel", profile_id, run_id] => Ok(Command::Cancel {
            profile_id: (*profile_id).into(),
            run_id: (*run_id).into(),
        }),
        ["backup", "batch", "run", "--file", file] => Ok(Command::RunBatch {
            file: (*file).into(),
            production: false,
        }),
        ["backup", "batch", "run", "--file", file, "--confirm", "PROD"] => Ok(Command::RunBatch {
            file: (*file).into(),
            production: true,
        }),
        ["backup", "batch", "preview", "--file", file] => Ok(Command::PreviewBatch((*file).into())),
        ["backup", "batch", "list"] => Ok(Command::ListBatches(None)),
        ["backup", "batch", "list", "--before", rowid] => Ok(Command::ListBatches(Some(
            rowid
                .parse()
                .map_err(|_| "--before는 배치 기록 번호입니다.")?,
        ))),
        ["backup", "batch", "status", id] => Ok(Command::BatchStatus((*id).into())),
        ["backup", "batch", "cancel", id] => Ok(Command::CancelBatch((*id).into())),
        ["backup", "batch", "resume", id] => Ok(Command::ResumeBatch {
            id: (*id).into(),
            production: false,
        }),
        ["backup", "batch", "resume", id, "--confirm", "PROD"] => Ok(Command::ResumeBatch {
            id: (*id).into(),
            production: true,
        }),
        ["backup", "variables", "list"] => Ok(Command::ListVariables),
        ["backup", "variables", "replace", "--revision", revision, "--file", file] => {
            Ok(Command::ReplaceVariables {
                revision: revision
                    .parse()
                    .map_err(|_| "변수 설정의 버전을 확인하세요.")?,
                file: (*file).into(),
            })
        }
        ["backup", "template", arguments @ ..] => Ok(Command::Template(parse_template(arguments)?)),
        ["backup", "serve", "--port", port] => Ok(Command::Serve(
            port.parse()
                .map_err(|_| "--port는 0~65535 사이의 정수입니다.")?,
        )),
        ["backup", "token", "list"] => Ok(Command::Tokens),
        ["backup", "token", "revoke", id] => Ok(Command::Revoke((*id).into())),
        ["backup", "token", "issue", project, "--scopes", scopes, "--expires-in", seconds] => {
            Ok(Command::Issue {
                project_id: (*project).into(),
                scopes: scopes.split(',').map(str::parse).collect::<Result<_>>()?,
                lifetime: seconds
                    .parse()
                    .map_err(|_| "--expires-in은 초 단위 정수입니다.")?,
            })
        }
        _ => Err("명령 인수를 확인하세요. --help에서 사용법을 볼 수 있습니다.".into()),
    }
}

fn parse_run(id: &str, revision: &str, confirmation: &str) -> Result<Command> {
    Ok(Command::Run {
        profile_id: id.into(),
        revision: positive_revision(revision)?,
        confirmation: confirmation.into(),
    })
}

fn positive_revision(revision: &str) -> Result<i64> {
    revision
        .parse::<i64>()
        .ok()
        .filter(|value| *value > 0)
        .ok_or_else(|| "--revision에 양의 정수 버전을 입력하세요.".into())
}

fn parse_template(arguments: &[&str]) -> Result<TemplateCommand> {
    let command = match arguments {
        ["list"] => TemplateCommand::List,
        ["save", "--file", file] => TemplateCommand::Save {
            previous: None,
            file: (*file).into(),
        },
        ["update", id, "--revision", revision, "--file", file] => TemplateCommand::Save {
            previous: Some(((*id).into(), positive_revision(revision)?)),
            file: (*file).into(),
        },
        ["show", id] => TemplateCommand::Read {
            id: (*id).into(),
            revision: None,
        },
        ["show", id, "--revision", revision] => TemplateCommand::Read {
            id: (*id).into(),
            revision: Some(positive_revision(revision)?),
        },
        ["history", id] => TemplateCommand::History((*id).into()),
        ["duplicate", id, "--revision", revision, "--name", name] => TemplateCommand::Duplicate {
            id: (*id).into(),
            revision: positive_revision(revision)?,
            name: (*name).into(),
        },
        ["export", id, "--revision", revision] => TemplateCommand::Export {
            id: (*id).into(),
            revision: positive_revision(revision)?,
            destination: None,
        },
        ["export", id, "--revision", revision, "--output", file] => TemplateCommand::Export {
            id: (*id).into(),
            revision: positive_revision(revision)?,
            destination: Some((*file).into()),
        },
        ["import", "--file", file] => TemplateCommand::Import((*file).into()),
        ["run", id, "--revision", revision]
        | ["run", id, "--revision", revision, "--confirm", "PROD"] => TemplateCommand::Run {
            id: (*id).into(),
            revision: positive_revision(revision)?,
            production: arguments.len() == 6,
        },
        _ => {
            return Err("템플릿 명령 인수를 확인하세요. --help에서 사용법을 볼 수 있습니다.".into())
        }
    };
    Ok(command)
}

fn parse_history(mut options: &[&str]) -> Result<Command> {
    let mut filter = BackupHistoryFilter::default();
    let mut before = None;
    while !options.is_empty() {
        options = match options {
            ["--status", value, rest @ ..] if filter.status.is_none() => {
                filter.status = Some((*value).into());
                rest
            }
            ["--before", started_at, rowid, rest @ ..] if before.is_none() => {
                before = Some(BackupHistoryCursor {
                    started_at: started_at
                        .parse()
                        .map_err(|_| "--before에는 시작 시각과 행 번호가 필요합니다.")?,
                    rowid: rowid
                        .parse()
                        .map_err(|_| "--before에는 시작 시각과 행 번호가 필요합니다.")?,
                });
                rest
            }
            _ => {
                return Err("이력 옵션은 --status STATUS와 --before STARTED_AT ROWID입니다.".into())
            }
        };
    }
    Ok(Command::History { filter, before })
}

fn execute(store: &Store, command: Command) -> Result<u8> {
    match command {
        Command::Plans => json(&store.list_automation_backup_plans()?)?,
        Command::History { filter, before } => {
            store.recover_automation_backup_runs()?;
            json(&store.list_backup_history(filter, before)?)?;
        }
        Command::Status(id) => {
            store.recover_automation_backup_runs()?;
            json(&store.automation_backup_status(&id)?)?;
        }
        Command::Run {
            profile_id,
            revision,
            confirmation,
        } => {
            let run = store.run_automation_backup_plan(&profile_id, revision, &confirmation)?;
            json(&run)?;
            return Ok(u8::from(run.status != "succeeded"));
        }
        Command::Cancel { profile_id, run_id } => {
            let requested = store.cancel_backup_plan_run(&profile_id, &run_id)?;
            json(&serde_json::json!({ "run_id": run_id, "requested": requested }))?;
            return Ok(if requested { 0 } else { 3 });
        }
        Command::Serve(port) => backup_http::serve(store.clone(), port)?,
        Command::Issue {
            project_id,
            scopes,
            lifetime,
        } => {
            let issued = store.issue_backup_token(&project_id, &scopes, lifetime)?;
            json(&TokenOutput {
                metadata: &issued.metadata,
                token: issued.credential(),
            })?;
        }
        Command::Tokens => json(&store.list_backup_tokens()?)?,
        Command::Revoke(id) => {
            let revoked = store.revoke_backup_token(&id)?;
            json(&serde_json::json!({ "id": id, "revoked": revoked }))?;
            return Ok(if revoked { 0 } else { 1 });
        }
        Command::RunBatch { file, production } => {
            let input = read_backup_json(&file)?;
            let run = store.run_backup_batch(
                input,
                if production { "PROD" } else { "" },
                None,
                |_| {},
            )?;
            json(&run)?;
            return Ok(u8::from(run.summary.status != "succeeded"));
        }
        Command::ListBatches(before) => json(&store.list_backup_batches(before)?)?,
        Command::PreviewBatch(_) => unreachable!("batch preview uses a read-only connection"),
        Command::BatchStatus(id) => json(&store.backup_batch_status(&id)?)?,
        Command::CancelBatch(id) => {
            let requested = store.cancel_backup_batch(&id)?;
            json(&serde_json::json!({ "batch_id": id, "requested": requested }))?;
            return Ok(if requested { 0 } else { 3 });
        }
        Command::ResumeBatch { id, production } => {
            let run = store.resume_backup_batch(
                &id,
                if production { "PROD" } else { "" },
                None,
                |_| {},
            )?;
            json(&run)?;
            return Ok(u8::from(run.summary.status != "succeeded"));
        }
        Command::ListVariables => json(&store.backup_workspace_variables()?)?,
        Command::ReplaceVariables { revision, file } => {
            json(&store.save_backup_workspace_variables(revision, read_backup_json(&file)?)?)?;
        }
        Command::Template(command) => return execute_template(store, command),
    }
    Ok(0)
}

fn execute_template(store: &Store, command: TemplateCommand) -> Result<u8> {
    match command {
        TemplateCommand::List => json(&store.list_backup_batch_templates()?)?,
        TemplateCommand::Save { previous, file } => {
            let previous = previous
                .as_ref()
                .map(|(id, revision)| (id.as_str(), *revision));
            json(&store.save_backup_batch_template(previous, read_backup_json(&file)?)?)?;
        }
        TemplateCommand::Read { id, revision } => {
            json(&store.read_backup_batch_template(&id, revision)?)?
        }
        TemplateCommand::History(id) => json(&store.backup_batch_template_history(&id)?)?,
        TemplateCommand::Duplicate { id, revision, name } => {
            json(&store.duplicate_backup_batch_template(&id, revision, name)?)?
        }
        TemplateCommand::Export {
            id,
            revision,
            destination,
        } => {
            if let Some(destination) = destination {
                let destination =
                    std::path::absolute(destination).map_err(|error| error.to_string())?;
                let path = destination
                    .to_str()
                    .ok_or("템플릿 저장 경로를 읽을 수 없습니다.")?;
                store.export_backup_batch_template_file(&id, revision, path)?;
                json(&serde_json::json!({ "path": path }))?;
            } else {
                json(
                    &store
                        .read_backup_batch_template(&id, Some(revision))?
                        .definition,
                )?;
            }
        }
        TemplateCommand::Import(file) => json(&store.import_backup_batch_template_file(&file)?)?,
        TemplateCommand::Run {
            id,
            revision,
            production,
        } => {
            let run = store.run_backup_batch_template(
                &id,
                revision,
                if production { "PROD" } else { "" },
                None,
                |_| {},
            )?;
            json(&run)?;
            return Ok(u8::from(run.summary.status != "succeeded"));
        }
    }
    Ok(0)
}

fn read_backup_json<T: DeserializeOwned>(path: &Path) -> Result<T> {
    const LIMIT: usize = 64 * 1024;
    let file = File::open(path)
        .map_err(|error| format!("백업 JSON 입력 파일을 열 수 없습니다. {error}"))?;
    let mut bytes = Vec::new();
    file.take((LIMIT + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("백업 JSON 입력 파일을 읽을 수 없습니다. {error}"))?;
    if bytes.len() > LIMIT {
        return Err("백업 JSON 입력은 64KiB 이하여야 합니다.".into());
    }
    let input = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&bytes);
    serde_json::from_slice(input).map_err(|error| format!("백업 JSON 입력을 확인하세요. {error}"))
}

fn json(value: &impl Serialize) -> Result<()> {
    let mut stdout = io::stdout().lock();
    serde_json::to_writer(&mut stdout, value).map_err(|failure| failure.to_string())?;
    stdout
        .write_all(b"\n")
        .and_then(|()| stdout.flush())
        .map_err(|failure| failure.to_string())
}
