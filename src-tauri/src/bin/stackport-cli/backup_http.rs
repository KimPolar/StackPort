use http_body_util::{BodyExt, Full, Limited};
use hyper::{
    body::{Bytes, Incoming},
    header,
    server::conn::http1,
    service::service_fn,
    Method, Request, Response, StatusCode,
};
use hyper_util::rt::{TokioIo, TokioTimer};
use serde::{Deserialize, Serialize};
use serde_json::json;
use stackport_core::{
    backup_schedule::{BackupBatchInput, BackupGrant, BackupScope, MAX_CONCURRENT_BACKUPS},
    Result, Store,
};
use std::{cell::RefCell, convert::Infallible, net::Ipv4Addr, sync::Arc, time::Duration};
use tokio::{
    net::TcpListener,
    sync::{oneshot, Semaphore},
    task::spawn_blocking,
    time::{sleep, timeout},
};
use uuid::Uuid;
use zeroize::Zeroizing;

type Reply = Response<Full<Bytes>>;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_BODY: usize = 4096;
const MAX_BATCH_BODY: usize = 64 * 1024;
const MAX_CONNECTIONS: usize = 32;

struct Server {
    store: Store,
    host: String,
    jobs: Arc<Semaphore>,
}

enum Route {
    Plans,
    Start(StartTarget),
    Status(Job),
    Cancel(Job),
}

enum StartTarget {
    Run(String),
    Batch,
}

enum Job {
    Run(String),
    Batch(String),
}

impl Route {
    fn parse(request: &Request<Incoming>) -> Option<Self> {
        if request.uri().query().is_some() || request.uri().authority().is_some() {
            return None;
        }
        let segments = request.uri().path().split('/').collect::<Vec<_>>();
        match (request.method(), segments.as_slice()) {
            (&Method::GET, ["", "v1", "backup", "plans"]) => Some(Self::Plans),
            (&Method::POST, ["", "v1", "backup", "plans", id, "runs"]) => {
                Some(Self::Start(StartTarget::Run(uuid(id)?)))
            }
            (&Method::GET, ["", "v1", "backup", "runs", id]) => {
                Some(Self::Status(Job::Run(uuid(id)?)))
            }
            (&Method::POST, ["", "v1", "backup", "runs", id, "cancel"]) => {
                Some(Self::Cancel(Job::Run(uuid(id)?)))
            }
            (&Method::POST, ["", "v1", "backup", "batches"]) => {
                Some(Self::Start(StartTarget::Batch))
            }
            (&Method::GET, ["", "v1", "backup", "batches", id]) => {
                Some(Self::Status(Job::Batch(uuid(id)?)))
            }
            (&Method::POST, ["", "v1", "backup", "batches", id, "cancel"]) => {
                Some(Self::Cancel(Job::Batch(uuid(id)?)))
            }
            _ => None,
        }
    }

    fn scope(&self) -> BackupScope {
        match self {
            Self::Plans | Self::Status(_) => BackupScope::Read,
            Self::Start(_) => BackupScope::Start,
            Self::Cancel(_) => BackupScope::Cancel,
        }
    }
}

fn uuid(value: &str) -> Option<String> {
    (value.len() == 36)
        .then(|| Uuid::parse_str(value).ok())
        .flatten()
        .map(|id| id.to_string())
}

pub(super) fn serve(store: Store, port: u16) -> Result<()> {
    store.recover_automation_backup_runs()?;
    store.recover_automation_backup_batches()?;
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .map_err(|error| error.to_string())?
        .block_on(listen(store, port))
}

async fn listen(store: Store, port: u16) -> Result<()> {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, port))
        .await
        .map_err(|error| format!("백업 API의 로컬 소켓을 열 수 없습니다. {error}"))?;
    let host = listener
        .local_addr()
        .map_err(|error| error.to_string())?
        .to_string();
    let server = Arc::new(Server {
        store,
        host,
        jobs: Arc::new(Semaphore::new(usize::from(MAX_CONCURRENT_BACKUPS))),
    });
    let connections = Arc::new(Semaphore::new(MAX_CONNECTIONS));
    let shutdown = tokio::signal::ctrl_c();
    tokio::pin!(shutdown);
    super::json(&json!({ "address": format!("http://{}", server.host) }))?;
    let maintenance = server.store.clone();
    tokio::spawn(async move {
        loop {
            sleep(Duration::from_secs(5)).await;
            let store = maintenance.clone();
            let _ = spawn_blocking(move || {
                let _ = store.recover_automation_backup_runs();
                let _ = store.recover_automation_backup_batches();
            })
            .await;
        }
    });
    loop {
        let (stream, _) = tokio::select! {
            signal = &mut shutdown => return signal.map_err(|error| error.to_string()),
            incoming = listener.accept() => incoming.map_err(|error| error.to_string())?,
        };
        let Ok(permit) = connections.clone().try_acquire_owned() else {
            continue;
        };
        let server = server.clone();
        tokio::spawn(async move {
            let _permit = permit;
            let service = service_fn(move |request| {
                let server = server.clone();
                async move { Ok::<_, Infallible>(server.handle(request).await) }
            });
            let _ = http1::Builder::new()
                .keep_alive(false)
                .max_headers(32)
                .max_buf_size(16 * 1024)
                .timer(TokioTimer::new())
                .header_read_timeout(REQUEST_TIMEOUT)
                .serve_connection(TokioIo::new(stream), service)
                .await;
        });
    }
}

impl Server {
    async fn handle(&self, request: Request<Incoming>) -> Reply {
        // Accept only requests for the literal bound address. Browser origins get no API access.
        if single_header(&request, header::HOST) != Some(self.host.as_str())
            || request.headers().contains_key(header::ORIGIN)
            || request.headers().contains_key("sec-fetch-site")
        {
            return error(StatusCode::FORBIDDEN, "local_client_required");
        }
        let Some(route) = Route::parse(&request) else {
            return missing();
        };
        let Some(credential) = single_header(&request, header::AUTHORIZATION).and_then(bearer)
        else {
            return unauthorized();
        };
        let store = self.store.clone();
        let credential = Zeroizing::new(credential.to_owned());
        let grant = match spawn_blocking(move || store.authenticate_backup_token(&credential)).await
        {
            Ok(Ok(Some(grant))) => grant,
            Ok(Ok(None)) => return unauthorized(),
            _ => return unavailable(),
        };
        if !grant.allows(route.scope()) {
            return error(StatusCode::FORBIDDEN, "scope_required");
        }
        let store = self.store.clone();
        match route {
            Route::Start(target) => self.start(request, target, grant).await,
            Route::Plans => {
                match spawn_blocking(move || store.list_approved_backup_plans(&grant)).await {
                    Ok(Ok(plans)) => response(StatusCode::OK, &plans),
                    _ => unavailable(),
                }
            }
            Route::Status(job) => spawn_blocking(move || match job {
                Job::Run(id) => status_reply(store.approved_backup_status(&grant, &id)),
                Job::Batch(id) => status_reply(store.approved_backup_batch_status(&grant, &id)),
            })
            .await
            .unwrap_or_else(|_| unavailable()),
            Route::Cancel(job) => {
                let conflict = match &job {
                    Job::Run(_) => "run_not_cancellable",
                    Job::Batch(_) => "batch_not_cancellable",
                };
                let cancelled = spawn_blocking(move || match job {
                    Job::Run(id) => store.cancel_approved_backup(&grant, &id),
                    Job::Batch(id) => store.cancel_approved_backup_batch(&grant, &id),
                })
                .await;
                match cancelled {
                    Ok(Ok(Some(true))) => {
                        response(StatusCode::ACCEPTED, &json!({ "requested": true }))
                    }
                    Ok(Ok(Some(false))) => error(StatusCode::CONFLICT, conflict),
                    Ok(Ok(None)) => missing(),
                    _ => unavailable(),
                }
            }
        }
    }

    async fn start(
        &self,
        request: Request<Incoming>,
        target: StartTarget,
        grant: BackupGrant,
    ) -> Reply {
        let content_type = single_header(&request, header::CONTENT_TYPE).unwrap_or_default();
        if !content_type
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .eq_ignore_ascii_case("application/json")
        {
            return error(StatusCode::UNSUPPORTED_MEDIA_TYPE, "json_required");
        }
        let is_batch = matches!(target, StartTarget::Batch);
        let max_body = if is_batch { MAX_BATCH_BODY } else { MAX_BODY };
        let body = match timeout(
            REQUEST_TIMEOUT,
            Limited::new(request.into_body(), max_body).collect(),
        )
        .await
        {
            Ok(Ok(body)) => body.to_bytes(),
            Ok(Err(problem)) if problem.is::<http_body_util::LengthLimitError>() => {
                return error(StatusCode::PAYLOAD_TOO_LARGE, "body_too_large");
            }
            Ok(Err(_)) => return error(StatusCode::BAD_REQUEST, "invalid_body"),
            Err(_) => return error(StatusCode::REQUEST_TIMEOUT, "body_timeout"),
        };
        let Some(work) = StartWork::parse(target, &body) else {
            return error(StatusCode::BAD_REQUEST, "invalid_backup_request");
        };
        let Ok(permit) = self.jobs.clone().try_acquire_owned() else {
            return unavailable();
        };
        let store = self.store.clone();
        let (send, admitted) = oneshot::channel::<Option<String>>();
        spawn_blocking(move || {
            let _permit = permit;
            if send.is_closed() {
                return;
            }
            let sender = RefCell::new(Some(send));
            let accepted = |id: &str| {
                if let Some(send) = sender.borrow_mut().take() {
                    let _ = send.send(Some(id.to_owned()));
                }
            };
            match work {
                StartWork::Run(profile_id, input) => {
                    let _ = store.run_approved_automation_backup_plan(
                        &grant,
                        &profile_id,
                        input.revision,
                        input.confirmation.as_deref().unwrap_or_default(),
                        &accepted,
                    );
                }
                StartWork::Batch(input) => {
                    let _ = store.run_approved_backup_batch(
                        &grant,
                        input.batch,
                        input.confirmation.as_deref().unwrap_or_default(),
                        accepted,
                    );
                }
            }
            if let Some(send) = sender.into_inner() {
                let _ = send.send(None);
            }
        });
        match admitted.await {
            Ok(Some(id)) => {
                let (field, collection) = if is_batch {
                    ("batch_id", "batches")
                } else {
                    ("run_id", "runs")
                };
                let mut reply = response(StatusCode::ACCEPTED, &json!({ (field): id }));
                reply.headers_mut().insert(
                    header::LOCATION,
                    format!("/v1/backup/{collection}/{id}")
                        .parse()
                        .expect("UUID path"),
                );
                reply
            }
            Ok(None) => error(
                StatusCode::CONFLICT,
                if is_batch {
                    "batch_not_admitted"
                } else {
                    "backup_not_admitted"
                },
            ),
            Err(_) => unavailable(),
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct StartRun {
    revision: i64,
    confirmation: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct StartBatch {
    batch: BackupBatchInput,
    confirmation: Option<String>,
}

enum StartWork {
    Run(String, StartRun),
    Batch(StartBatch),
}

impl StartWork {
    fn parse(target: StartTarget, body: &[u8]) -> Option<Self> {
        match target {
            StartTarget::Run(profile) => {
                let input: StartRun = serde_json::from_slice(body).ok()?;
                (input.revision > 0 && matches!(input.confirmation.as_deref(), None | Some("PROD")))
                    .then_some(Self::Run(profile, input))
            }
            StartTarget::Batch => {
                let input: StartBatch = serde_json::from_slice(body).ok()?;
                matches!(input.confirmation.as_deref(), None | Some("PROD"))
                    .then_some(Self::Batch(input))
            }
        }
    }
}

fn status_reply(result: Result<Option<impl Serialize>>) -> Reply {
    match result {
        Ok(Some(status)) => response(StatusCode::OK, &status),
        Ok(None) => missing(),
        Err(_) => unavailable(),
    }
}

fn single_header(request: &Request<Incoming>, name: header::HeaderName) -> Option<&str> {
    let mut values = request.headers().get_all(name).iter();
    let value = values.next()?.to_str().ok()?;
    values.next().is_none().then_some(value)
}

fn bearer(value: &str) -> Option<&str> {
    let (scheme, credential) = value.split_once(' ')?;
    (scheme.eq_ignore_ascii_case("Bearer") && credential.len() == 80).then_some(credential)
}

fn unauthorized() -> Reply {
    let mut reply = error(StatusCode::UNAUTHORIZED, "invalid_token");
    reply.headers_mut().insert(
        header::WWW_AUTHENTICATE,
        header::HeaderValue::from_static("Bearer"),
    );
    reply
}

fn missing() -> Reply {
    error(StatusCode::NOT_FOUND, "not_found")
}

fn unavailable() -> Reply {
    error(StatusCode::SERVICE_UNAVAILABLE, "backup_api_unavailable")
}

fn error(status: StatusCode, code: &'static str) -> Reply {
    response(status, &json!({ "error": code }))
}

fn response(status: StatusCode, value: &impl Serialize) -> Reply {
    let (status, bytes) = match serde_json::to_vec(value) {
        Ok(bytes) => (status, Bytes::from(bytes)),
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Bytes::from_static(br#"{"error":"serialization_failed"}"#),
        ),
    };
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CACHE_CONTROL, "no-store")
        .header("x-content-type-options", "nosniff")
        .body(Full::new(bytes))
        .expect("static response headers")
}
