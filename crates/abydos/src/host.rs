//! The host's server on the local network: intar's desktop channel for the
//! workshop's attendees, over TLS with the workshop's certificate.
//!
//! An attendee's app points its `subspace::Subspace` here, so the routes and
//! answers are intar's own: `/api/local/*`, the OAuth refresh at
//! `/api/auth/oauth2/token`, and the registry at `/v2`. Only joining
//! (`/workshop/join`) is new. `/heliopolis/token` answers 404, which sends
//! the app's image pulls to `/v2` here; the registry serves any blob of the
//! host's store by digest, and the attendee checks each against the digest
//! its run names.

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::Json;
use axum::body::Body;
use axum::extract::{Form, Path, Request, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use intar_contracts::run_cli::{
    RUN_CLI_PROTOCOL_VERSION, RunCliErrorCodeV1, RunCliErrorV1, RunCliRequestV1, RunCliResponseV1,
    RunCliResultV1,
};
use serde::Deserialize;
use subspace::contract::{
    LocalRunAnswerV1, LocalRunHistoryV1, LocalRunLearningAnswerV1, LocalRunReportV1, RevealHintV1,
    SUBSPACE_PROTOCOL_VERSION, StartLocalRunV1,
};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio_rustls::TlsAcceptor;
use tokio_rustls::server::TlsStream;

use crate::invite::{HostIdentity, same_secret};
use crate::relay::Relays;
use crate::workshop::{Refusal, Workshop};

/// Failed joins the host takes per minute, from everyone together.
const JOIN_FAILURES_PER_MINUTE: u32 = 20;
/// A TLS handshake that takes longer is dropped.
const HANDSHAKE: Duration = Duration::from_secs(10);
/// The roster is written at most this often.
const SAVE_EVERY: Duration = Duration::from_secs(2);

/// What the host serves.
pub struct HostOptions {
    pub identity: HostIdentity,
    pub workshop: Workshop,
    /// The store of blobs by digest: `<blobs>/<sha256 hex>`.
    pub blobs: PathBuf,
    /// Where the roster is kept, so a restarted host takes everyone back.
    pub roster: Option<PathBuf>,
}

/// A running host. Dropping it does not stop the server; abort `task`.
pub struct Running {
    pub address: SocketAddr,
    /// The workshop as it changes, for the host's roster.
    pub workshop: Arc<Mutex<Workshop>>,
    /// The attendees' idle connections, for the host's shell.
    pub relays: Arc<Relays>,
    pub task: tokio::task::JoinHandle<()>,
}

struct Host {
    workshop: Arc<Mutex<Workshop>>,
    secret: u32,
    blobs: PathBuf,
    roster: Option<PathBuf>,
    saved: Mutex<Option<Instant>>,
    failures: Mutex<(Instant, u32)>,
    relays: Arc<Relays>,
}

impl Host {
    fn workshop(&self) -> std::sync::MutexGuard<'_, Workshop> {
        // A panic while holding the lock leaves the roster as it was.
        self.workshop
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Writes the roster when it was last written a while ago, or `now`.
    fn save(&self, now: bool) {
        let Some(path) = &self.roster else { return };
        let mut saved = self
            .saved
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if !now && saved.is_some_and(|at| at.elapsed() < SAVE_EVERY) {
            return;
        }
        let Ok(bytes) = self.workshop().save() else {
            return;
        };
        let part = path.with_extension("part");
        if std::fs::write(&part, bytes)
            .and_then(|()| std::fs::rename(&part, path))
            .is_ok()
        {
            *saved = Some(Instant::now());
        }
    }

    /// The attendee behind the request's bearer token.
    fn caller(&self, headers: &HeaderMap) -> Result<String, Refusal> {
        headers
            .get(header::AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.strip_prefix("Bearer "))
            .and_then(|token| self.workshop().caller(token.trim()))
            .ok_or_else(|| Refusal {
                status: 401,
                code: "signed_out",
                message: "not in this workshop".into(),
                run: None,
            })
    }
}

fn refused(refusal: Refusal) -> Response {
    let status = StatusCode::from_u16(refusal.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    let mut body = serde_json::json!({
        "error": refusal.message,
        "code": refusal.code,
        "protocol": SUBSPACE_PROTOCOL_VERSION,
    });
    if let Some(run) = refusal.run {
        body["run"] = serde_json::to_value(run).unwrap_or_default();
    }
    (status, Json(body)).into_response()
}

fn answer<T: serde::Serialize>(result: Result<T, Refusal>) -> Response {
    match result {
        Ok(value) => Json(value).into_response(),
        Err(refusal) => refused(refusal),
    }
}

fn run_answer(result: Result<subspace::contract::LocalRunV1, Refusal>) -> Response {
    answer(result.map(|run| LocalRunAnswerV1 {
        protocol: SUBSPACE_PROTOCOL_VERSION,
        run,
        reused: None,
    }))
}

fn learning_answer(result: Result<subspace::contract::LocalRunLearningV1, Refusal>) -> Response {
    answer(result.map(|learning| LocalRunLearningAnswerV1 {
        protocol: SUBSPACE_PROTOCOL_VERSION,
        learning,
    }))
}

/// Starts serving on `listener` and returns at once.
pub fn serve(listener: TcpListener, options: HostOptions) -> std::io::Result<Running> {
    let address = listener.local_addr()?;
    let config = crate::tls::server_config(&options.identity)
        .map_err(|error| std::io::Error::other(error.to_string()))?;
    let workshop = Arc::new(Mutex::new(options.workshop));
    let relays = Arc::new(Relays::default());
    let host = Arc::new(Host {
        workshop: workshop.clone(),
        secret: options.identity.secret,
        blobs: options.blobs,
        roster: options.roster,
        saved: Mutex::new(None),
        failures: Mutex::new((Instant::now(), 0)),
        relays: relays.clone(),
    });
    let app = router(host);
    let tls = TlsListener::start(listener, TlsAcceptor::from(Arc::new(config)), address);
    let task = tokio::spawn(async move {
        let _ = axum::serve(tls, app).await;
    });
    Ok(Running {
        address,
        workshop,
        relays,
        task,
    })
}

fn router(host: Arc<Host>) -> axum::Router {
    axum::Router::new()
        .route("/workshop/join", post(join))
        .route("/api/auth/oauth2/token", post(refresh))
        .route("/heliopolis/token", get(|| async { StatusCode::NOT_FOUND }))
        .route("/api/local/catalog", get(catalog))
        .route(
            "/api/local/courses/{course}/lectures/{lecture}",
            get(lecture),
        )
        .route(
            "/api/local/courses/{course}/lectures/{lecture}/complete",
            post(complete),
        )
        .route("/api/local/runs", post(start).get(history))
        .route("/api/local/runs/{run}", get(run))
        .route("/api/local/runs/{run}/end", post(end))
        .route("/api/local/runs/{run}/report", post(report))
        .route("/api/local/runs/{run}/learning", get(learning))
        .route("/api/local/runs/{run}/hints/reveal", post(reveal_hint))
        .route(
            "/api/local/runs/{run}/solution/reveal",
            post(reveal_solution),
        )
        .route(
            "/api/local/runs/{run}/machines/{machine}/cli",
            post(run_cli),
        )
        .route("/v2/{*path}", get(blob))
        .route(crate::relay::PATH, get(relay))
        .with_state(host)
}

/// An attendee's idle connection for the host's shell (`crate::relay`).
async fn relay(State(host): State<Arc<Host>>, mut request: Request) -> Response {
    let id = match host.caller(request.headers()) {
        Ok(id) => id,
        Err(refusal) => return refused(refusal),
    };
    let asked = request
        .headers()
        .get(header::UPGRADE)
        .is_some_and(|value| value.as_bytes() == crate::relay::PROTOCOL.as_bytes());
    if !asked {
        return StatusCode::UPGRADE_REQUIRED.into_response();
    }
    let upgrade = hyper::upgrade::on(&mut request);
    tokio::spawn(async move {
        if let Ok(upgraded) = upgrade.await {
            host.relays.park(id, hyper_util::rt::TokioIo::new(upgraded));
        }
    });
    (
        StatusCode::SWITCHING_PROTOCOLS,
        [
            (header::CONNECTION, "upgrade"),
            (header::UPGRADE, crate::relay::PROTOCOL),
        ],
    )
        .into_response()
}

#[derive(Deserialize)]
struct Join {
    secret: u32,
    name: String,
}

async fn join(State(host): State<Arc<Host>>, Json(body): Json<Join>) -> Response {
    {
        let mut failures = host
            .failures
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if failures.0.elapsed() > Duration::from_secs(60) {
            *failures = (Instant::now(), 0);
        }
        if failures.1 >= JOIN_FAILURES_PER_MINUTE {
            return refused(Refusal {
                status: 429,
                code: "too_many_joins",
                message: "too many wrong codes; wait a minute".into(),
                run: None,
            });
        }
        if !same_secret(body.secret, host.secret) {
            failures.1 += 1;
            return refused(Refusal {
                status: 403,
                code: "wrong_code",
                message: "that is not this workshop's code".into(),
                run: None,
            });
        }
    }
    let joined = host.workshop().join(&body.name);
    host.save(true);
    answer(joined.map(|(attendee, issued)| {
        serde_json::json!({
            "attendee_id": attendee,
            "access_token": issued.access_token,
            "refresh_token": issued.refresh_token,
            "expires_in": issued.expires_in,
        })
    }))
}

#[derive(Deserialize)]
struct RefreshForm {
    grant_type: String,
    refresh_token: Option<String>,
}

async fn refresh(State(host): State<Arc<Host>>, Form(form): Form<RefreshForm>) -> Response {
    let refreshed = match (form.grant_type.as_str(), form.refresh_token) {
        ("refresh_token", Some(token)) => host.workshop().refresh(&token),
        _ => Err(Refusal {
            status: 400,
            code: "unsupported_grant_type",
            message: "only refresh tokens".into(),
            run: None,
        }),
    };
    host.save(true);
    answer(refreshed)
}

async fn catalog(State(host): State<Arc<Host>>, headers: HeaderMap) -> Response {
    match host.caller(&headers) {
        Ok(id) => answer(host.workshop().catalog(&id)),
        Err(refusal) => refused(refusal),
    }
}

async fn lecture(
    State(host): State<Arc<Host>>,
    headers: HeaderMap,
    Path((_course, lecture)): Path<(String, String)>,
) -> Response {
    match host.caller(&headers) {
        Ok(id) => answer(host.workshop().lecture(&id, &lecture, false)),
        Err(refusal) => refused(refusal),
    }
}

async fn complete(
    State(host): State<Arc<Host>>,
    headers: HeaderMap,
    Path((_course, lecture)): Path<(String, String)>,
) -> Response {
    let id = match host.caller(&headers) {
        Ok(id) => id,
        Err(refusal) => return refused(refusal),
    };
    let done = host.workshop().lecture(&id, &lecture, true);
    host.save(true);
    answer(done)
}

async fn start(
    State(host): State<Arc<Host>>,
    headers: HeaderMap,
    Json(body): Json<StartLocalRunV1>,
) -> Response {
    let id = match host.caller(&headers) {
        Ok(id) => id,
        Err(refusal) => return refused(refusal),
    };
    let started = host.workshop().start(&id, &body.scenario_id);
    host.save(true);
    match started {
        Ok((run, reused)) => (
            if reused {
                StatusCode::OK
            } else {
                StatusCode::CREATED
            },
            Json(LocalRunAnswerV1 {
                protocol: SUBSPACE_PROTOCOL_VERSION,
                run,
                reused: Some(reused),
            }),
        )
            .into_response(),
        Err(refusal) => refused(refusal),
    }
}

/// A workshop keeps no history; the app's history page is simply empty.
async fn history(State(host): State<Arc<Host>>, headers: HeaderMap) -> Response {
    match host.caller(&headers) {
        Ok(_) => Json(LocalRunHistoryV1 {
            protocol: SUBSPACE_PROTOCOL_VERSION,
            runs: Vec::new(),
        })
        .into_response(),
        Err(refusal) => refused(refusal),
    }
}

async fn run(
    State(host): State<Arc<Host>>,
    headers: HeaderMap,
    Path(run): Path<String>,
) -> Response {
    match host.caller(&headers) {
        Ok(id) => run_answer(host.workshop().run(&id, &run)),
        Err(refusal) => refused(refusal),
    }
}

async fn end(
    State(host): State<Arc<Host>>,
    headers: HeaderMap,
    Path(run): Path<String>,
) -> Response {
    let id = match host.caller(&headers) {
        Ok(id) => id,
        Err(refusal) => return refused(refusal),
    };
    let ended = host.workshop().end(&id, &run);
    host.save(true);
    run_answer(ended)
}

async fn report(
    State(host): State<Arc<Host>>,
    headers: HeaderMap,
    Path(run): Path<String>,
    Json(body): Json<LocalRunReportV1>,
) -> Response {
    let id = match host.caller(&headers) {
        Ok(id) => id,
        Err(refusal) => return refused(refusal),
    };
    let reported = host.workshop().report(&id, &run, body.vms);
    host.save(false);
    run_answer(reported)
}

async fn learning(
    State(host): State<Arc<Host>>,
    headers: HeaderMap,
    Path(run): Path<String>,
) -> Response {
    match host.caller(&headers) {
        Ok(id) => learning_answer(host.workshop().learning(&id, &run)),
        Err(refusal) => refused(refusal),
    }
}

async fn reveal_hint(
    State(host): State<Arc<Host>>,
    headers: HeaderMap,
    Path(run): Path<String>,
    Json(body): Json<RevealHintV1>,
) -> Response {
    let id = match host.caller(&headers) {
        Ok(id) => id,
        Err(refusal) => return refused(refusal),
    };
    let revealed = host.workshop().reveal_hint(&id, &run, &body.hint_key);
    host.save(true);
    learning_answer(revealed)
}

async fn reveal_solution(
    State(host): State<Arc<Host>>,
    headers: HeaderMap,
    Path(run): Path<String>,
) -> Response {
    let id = match host.caller(&headers) {
        Ok(id) => id,
        Err(refusal) => return refused(refusal),
    };
    let revealed = host.workshop().reveal_solution(&id, &run);
    host.save(true);
    learning_answer(revealed)
}

/// The guest's `intar` command. ponytail: a workshop answers it with a
/// pointer to the app's panel; answer status and hints here if attendees
/// miss it.
async fn run_cli(
    State(host): State<Arc<Host>>,
    headers: HeaderMap,
    Json(body): Json<RunCliRequestV1>,
) -> Response {
    if let Err(refusal) = host.caller(&headers) {
        return refused(refusal);
    }
    Json(RunCliResponseV1 {
        protocol_version: RUN_CLI_PROTOCOL_VERSION,
        request_id: body.request_id,
        result: RunCliResultV1::Error {
            error: RunCliErrorV1 {
                code: RunCliErrorCodeV1::Unavailable,
                message: "In a workshop, checks, hints and the solution are in the app's panel."
                    .into(),
                retryable: false,
            },
        },
    })
    .into_response()
}

/// Any blob of the store, by the digest that ends the path:
/// `/v2/machines/<hex>/{manifests,blobs}/<digest>`, `/v2/specs/blobs/<digest>`,
/// `/v2/kino/{manifests,blobs}/<digest>`.
async fn blob(
    State(host): State<Arc<Host>>,
    headers: HeaderMap,
    Path(path): Path<String>,
) -> Response {
    if let Err(refusal) = host.caller(&headers) {
        return refused(refusal);
    }
    let hex = path
        .rsplit('/')
        .next()
        .and_then(|digest| digest.strip_prefix("sha256:"))
        .filter(|hex| {
            hex.len() == 64
                && hex
                    .bytes()
                    .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
        });
    let Some(hex) = hex else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Ok(file) = tokio::fs::File::open(host.blobs.join(hex)).await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let content_type = if path.contains("/manifests/") {
        "application/vnd.oci.image.manifest.v1+json"
    } else {
        "application/octet-stream"
    };
    (
        [(header::CONTENT_TYPE, content_type)],
        Body::from_stream(tokio_util::io::ReaderStream::new(file)),
    )
        .into_response()
}

/// Accepts TCP connections and finishes their TLS handshakes apart, so a slow
/// or silent client holds up nobody else.
struct TlsListener {
    accepted: mpsc::Receiver<(TlsStream<tokio::net::TcpStream>, SocketAddr)>,
    address: SocketAddr,
}

impl TlsListener {
    fn start(listener: TcpListener, acceptor: TlsAcceptor, address: SocketAddr) -> TlsListener {
        let (sender, accepted) = mpsc::channel(64);
        tokio::spawn(async move {
            loop {
                let Ok((stream, peer)) = listener.accept().await else {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    continue;
                };
                let (acceptor, sender) = (acceptor.clone(), sender.clone());
                tokio::spawn(async move {
                    if let Ok(Ok(tls)) =
                        tokio::time::timeout(HANDSHAKE, acceptor.accept(stream)).await
                    {
                        let _ = sender.send((tls, peer)).await;
                    }
                });
            }
        });
        TlsListener { accepted, address }
    }
}

impl axum::serve::Listener for TlsListener {
    type Io = TlsStream<tokio::net::TcpStream>;
    type Addr = SocketAddr;

    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        match self.accepted.recv().await {
            Some(accepted) => accepted,
            // The acceptor's task never ends while the listener lives.
            None => std::future::pending().await,
        }
    }

    fn local_addr(&self) -> std::io::Result<Self::Addr> {
        Ok(self.address)
    }
}
