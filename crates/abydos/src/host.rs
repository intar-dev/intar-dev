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

use std::collections::HashMap;
use std::future::Future as _;
use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

use axum::Json;
use axum::body::Body;
use axum::extract::connect_info::{ConnectInfo, Connected};
use axum::extract::{DefaultBodyLimit, Form, Path, Request, State};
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
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::TcpListener;
use tokio::sync::{OwnedSemaphorePermit, Semaphore, mpsc};
use tokio_rustls::TlsAcceptor;
use tokio_rustls::server::TlsStream;

use crate::invite::{HostIdentity, same_secret};
use crate::relay::Relays;
use crate::workshop::{Refusal, Workshop};

/// Joins the host takes per minute from one address, right or wrong.
const JOINS_PER_MINUTE: u32 = 20;
/// Wrong codes the host takes per minute from everyone together. Past it,
/// nobody joins until the minute is over: guessing the 26-bit secret from
/// many addresses would otherwise take hours, not years. A stranger can hold
/// the door shut this way, but only by guessing all the time.
const WRONG_PER_MINUTE: u32 = 120;
/// Attendees one address may have in the room at once; the host removes old
/// ones to make room.
const SEATS_PER_PEER: usize = 3;
/// Connections open at once, from everyone and from one address. Each
/// attendee holds a few: its pulls, its reports and the idle relay.
const MAX_CONNECTIONS: usize = 1024;
const MAX_CONNECTIONS_PER_PEER: usize = 32;
/// The largest request body: a report of a lab's machines is far smaller.
const MAX_BODY: usize = 512 * 1024;
/// A TLS handshake that takes longer is dropped.
const HANDSHAKE: Duration = Duration::from_secs(10);
/// How long a connection may stay open without showing an attendee's token.
/// Idle ones from someone without the code would otherwise hold every place
/// under the caps; an attendee's connections, the relay among them, show
/// their token with their first request.
const UNTRUSTED: Duration = if cfg!(test) {
    Duration::from_secs(1)
} else {
    Duration::from_secs(30)
};
/// How long requests under way get to finish when the host stops.
const DRAIN: Duration = Duration::from_secs(5);
/// How often a changed roster is written.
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

/// A running host. Dropping it does not stop the server: [`Running::stop`]
/// does, and writes the roster a last time.
pub struct Running {
    pub address: SocketAddr,
    /// The workshop as it changes, for the host's roster.
    pub workshop: Arc<Mutex<Workshop>>,
    /// The attendees' idle connections, for the host's shell.
    pub relays: Arc<Relays>,
    pub task: tokio::task::JoinHandle<()>,
    host: Arc<Host>,
    closing: Arc<tokio::sync::Notify>,
}

impl Running {
    /// What tells the server that the roster changed outside a request.
    pub fn saver(&self) -> Saver {
        Saver(self.host.clone())
    }

    /// Stops serving, then writes the roster as it is now. Requests under
    /// way get [`DRAIN`] to finish first, so what they answered is written.
    pub async fn stop(mut self) {
        self.closing.notify_one();
        if tokio::time::timeout(DRAIN, &mut self.task).await.is_err() {
            self.task.abort();
            let _ = (&mut self.task).await;
        }
        self.host.changed();
        self.host.flush().await;
    }
}

/// Marks the roster for the server's next write: the server is its only
/// writer, so a change made beside it is never written over by an older copy.
#[derive(Clone)]
pub struct Saver(Arc<Host>);

impl Saver {
    pub fn changed(&self) {
        self.0.changed();
    }

    /// Writes the roster now, as for a change that must outlast the app
    /// quitting within the next write's two seconds.
    pub async fn save_now(&self) {
        self.0.changed();
        self.0.flush().await;
    }
}

struct Host {
    workshop: Arc<Mutex<Workshop>>,
    secret: u32,
    blobs: PathBuf,
    roster: Option<PathBuf>,
    /// The roster changed since it was last written.
    dirty: std::sync::atomic::AtomicBool,
    /// Each copy of the roster's number, in the order they were taken, and
    /// the newest one written: a write never replaces a newer one, even from
    /// a flush cancelled after its copy was taken.
    copies: std::sync::atomic::AtomicU64,
    written: Arc<Mutex<u64>>,
    doors: Mutex<Doors>,
    relays: Arc<Relays>,
}

/// Who may try to join.
#[derive(Default)]
struct Doors {
    /// Each address's joins this minute: since when, and how many.
    tries: HashMap<IpAddr, (Instant, u32)>,
    /// Wrong codes from everyone this minute.
    wrong: Option<(Instant, u32)>,
    /// The attendees each address brought in.
    seats: HashMap<IpAddr, Vec<String>>,
}

impl Doors {
    /// Counts a join from `peer`; the refusal when it may not try now.
    fn admit(&mut self, peer: IpAddr) -> Result<(), Refusal> {
        let minute = Duration::from_secs(60);
        self.tries.retain(|_, (since, _)| since.elapsed() <= minute);
        if self
            .wrong
            .is_some_and(|(since, _)| since.elapsed() > minute)
        {
            self.wrong = None;
        }
        let busy = |message: &str| Refusal {
            status: 429,
            code: "too_many_joins",
            message: message.into(),
            run: None,
        };
        if self
            .wrong
            .is_some_and(|(_, wrong)| wrong >= WRONG_PER_MINUTE)
        {
            return Err(busy("too many wrong codes were tried here; wait a minute"));
        }
        let tried = self.tries.entry(peer).or_insert((Instant::now(), 0));
        tried.1 += 1;
        if tried.1 > JOINS_PER_MINUTE {
            return Err(busy("too many joins from this computer; wait a minute"));
        }
        Ok(())
    }

    fn wrong_code(&mut self) {
        self.wrong.get_or_insert((Instant::now(), 0)).1 += 1;
    }

    /// Whether `peer` may bring one more attendee, with `present` saying
    /// which of those it brought are still in the room.
    fn seat_free(&mut self, peer: IpAddr, present: impl Fn(&str) -> bool) -> bool {
        let seats = self.seats.entry(peer).or_default();
        seats.retain(|id| present(id));
        seats.len() < SEATS_PER_PEER
    }
}

/// Writes `bytes` to `path` whole, readable by this user only: a roster
/// holds every attendee's refresh token.
fn write_private(path: &std::path::Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write as _;
    let part = path.with_extension("part");
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(&part)?;
    // A part file left by an older host keeps its mode through `open`.
    #[cfg(unix)]
    file.set_permissions(std::os::unix::fs::PermissionsExt::from_mode(0o600))?;
    file.write_all(bytes)?;
    drop(file);
    std::fs::rename(&part, path)
}

impl Host {
    fn workshop(&self) -> std::sync::MutexGuard<'_, Workshop> {
        // A panic while holding the lock leaves the roster as it was.
        self.workshop
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Marks the roster for the next write, at most [`SAVE_EVERY`] away.
    fn changed(&self) {
        self.dirty.store(true, std::sync::atomic::Ordering::Release);
    }

    /// Writes the roster if it changed: copied under the lock, written
    /// outside it and off the server's workers.
    async fn flush(&self) {
        let Some(path) = self.roster.clone() else {
            return;
        };
        if !self.dirty.swap(false, std::sync::atomic::Ordering::AcqRel) {
            return;
        }
        let (copy, bytes) = {
            let workshop = self.workshop();
            let copy = self
                .copies
                .fetch_add(1, std::sync::atomic::Ordering::AcqRel)
                + 1;
            (copy, workshop.save())
        };
        let Ok(bytes) = bytes else {
            return;
        };
        let newest = self.written.clone();
        let written = tokio::task::spawn_blocking(move || {
            let mut newest = newest
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if *newest >= copy {
                return Ok(());
            }
            write_private(&path, &bytes)?;
            *newest = copy;
            Ok::<(), std::io::Error>(())
        })
        .await;
        if !matches!(written, Ok(Ok(()))) {
            // Tried again at the next tick.
            self.changed();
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
        dirty: std::sync::atomic::AtomicBool::new(false),
        copies: std::sync::atomic::AtomicU64::new(0),
        written: Arc::new(Mutex::new(0)),
        doors: Mutex::new(Doors::default()),
        relays: relays.clone(),
    });
    let app = router(host.clone());
    let saving_host = host.clone();
    let closing = Arc::new(tokio::sync::Notify::new());
    let closed = closing.clone();
    let tls = TlsListener::start(listener, TlsAcceptor::from(Arc::new(config)), address);
    let task = tokio::spawn(async move {
        let saving = async {
            let mut tick = tokio::time::interval(SAVE_EVERY);
            loop {
                tick.tick().await;
                saving_host.flush().await;
            }
        };
        tokio::select! {
            // Closing takes no new connections and lets requests under way
            // finish; idle connections close, and relays are no requests.
            _ = axum::serve(tls, app.into_make_service_with_connect_info::<Peer>())
                .with_graceful_shutdown(async move { closed.notified().await }) => {}
            () = saving => {}
        }
    });
    Ok(Running {
        address,
        workshop,
        relays,
        task,
        host,
        closing,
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
        .layer(DefaultBodyLimit::max(MAX_BODY))
        .layer(axum::middleware::from_fn_with_state(host.clone(), trust))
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

async fn join(
    State(host): State<Arc<Host>>,
    ConnectInfo(Peer { ip: peer, .. }): ConnectInfo<Peer>,
    Json(body): Json<Join>,
) -> Response {
    let mut doors = host
        .doors
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Err(refusal) = doors.admit(peer) {
        return refused(refusal);
    }
    if !same_secret(body.secret, host.secret) {
        doors.wrong_code();
        return refused(Refusal {
            status: 403,
            code: "wrong_code",
            message: "that is not this workshop's code".into(),
            run: None,
        });
    }
    let mut workshop = host.workshop();
    if !doors.seat_free(peer, |id| {
        workshop.attendees().any(|attendee| attendee.id == id)
    }) {
        return refused(Refusal {
            status: 409,
            code: "too_many_seats",
            message: "this computer already has its places in the workshop; ask the host to remove old ones".into(),
            run: None,
        });
    }
    let joined = workshop.join(&body.name);
    drop(workshop);
    if let Ok((attendee, _)) = &joined {
        doors.seats.entry(peer).or_default().push(attendee.clone());
    }
    drop(doors);
    host.changed();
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
    // Nothing to save: a refresh keeps the refresh token, and access tokens
    // are not kept on disk.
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
    host.changed();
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
    host.changed();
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
    host.changed();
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
    host.changed();
    run_answer(reported.map(|(run, _)| run))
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
    host.changed();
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
    host.changed();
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

/// The address a request came from.
#[derive(Clone, Debug)]
struct Peer {
    ip: IpAddr,
    /// Its connection showed an attendee's token.
    trusted: Arc<AtomicBool>,
}

impl Connected<axum::serve::IncomingStream<'_, TlsListener>> for Peer {
    fn connect_info(stream: axum::serve::IncomingStream<'_, TlsListener>) -> Peer {
        Peer {
            ip: stream.remote_addr().ip(),
            trusted: stream.io().trusted.clone(),
        }
    }
}

/// Marks the connection of a request with an attendee's token as trusted:
/// it may then stay open, idle, for as long as it likes.
async fn trust(
    State(host): State<Arc<Host>>,
    ConnectInfo(peer): ConnectInfo<Peer>,
    request: Request,
    next: axum::middleware::Next,
) -> Response {
    if !peer.trusted.load(Ordering::Acquire) && host.caller(request.headers()).is_ok() {
        peer.trusted.store(true, Ordering::Release);
    }
    next.run(request).await
}

/// A TLS connection that holds its places under the caps until it closes,
/// and is closed [`UNTRUSTED`] after it opened unless it was trusted by then.
struct Conn {
    tls: TlsStream<tokio::net::TcpStream>,
    _places: [OwnedSemaphorePermit; 2],
    trusted: Arc<AtomicBool>,
    deadline: Pin<Box<tokio::time::Sleep>>,
}

impl AsyncRead for Conn {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        if self.expired(cx) {
            return Poll::Ready(Err(std::io::ErrorKind::TimedOut.into()));
        }
        Pin::new(&mut self.tls).poll_read(cx, buf)
    }
}

impl Conn {
    /// Whether an untrusted connection is past its deadline. Checked on
    /// every read, write, flush and shutdown: a client that pipelines
    /// requests and never reads the answers stalls hyper in a write.
    fn expired(&mut self, cx: &mut Context<'_>) -> bool {
        !self.trusted.load(Ordering::Acquire) && self.deadline.as_mut().poll(cx).is_ready()
    }
}

impl AsyncWrite for Conn {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        if self.expired(cx) {
            return Poll::Ready(Err(std::io::ErrorKind::TimedOut.into()));
        }
        Pin::new(&mut self.tls).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        if self.expired(cx) {
            return Poll::Ready(Err(std::io::ErrorKind::TimedOut.into()));
        }
        Pin::new(&mut self.tls).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        if self.expired(cx) {
            return Poll::Ready(Err(std::io::ErrorKind::TimedOut.into()));
        }
        Pin::new(&mut self.tls).poll_shutdown(cx)
    }

    fn poll_write_vectored(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bufs: &[std::io::IoSlice<'_>],
    ) -> Poll<std::io::Result<usize>> {
        if self.expired(cx) {
            return Poll::Ready(Err(std::io::ErrorKind::TimedOut.into()));
        }
        Pin::new(&mut self.tls).poll_write_vectored(cx, bufs)
    }

    fn is_write_vectored(&self) -> bool {
        self.tls.is_write_vectored()
    }
}

/// Accepts TCP connections and finishes their TLS handshakes apart, so a slow
/// or silent client holds up nobody else. A connection over the caps is
/// closed at once, before its handshake.
struct TlsListener {
    accepted: mpsc::Receiver<(Conn, SocketAddr)>,
    address: SocketAddr,
}

impl TlsListener {
    fn start(listener: TcpListener, acceptor: TlsAcceptor, address: SocketAddr) -> TlsListener {
        let (sender, accepted) = mpsc::channel(64);
        let everyone = Arc::new(Semaphore::new(MAX_CONNECTIONS));
        // ponytail: one entry per address ever seen, never pruned; a LAN
        // holds few. Prune idle entries if a room ever has thousands.
        let mut peers: HashMap<IpAddr, Arc<Semaphore>> = HashMap::new();
        tokio::spawn(async move {
            loop {
                // The server stopped taking connections: so does the port.
                let accepted = tokio::select! {
                    () = sender.closed() => return,
                    accepted = listener.accept() => accepted,
                };
                let Ok((stream, peer)) = accepted else {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    continue;
                };
                let own = peers
                    .entry(peer.ip())
                    .or_insert_with(|| Arc::new(Semaphore::new(MAX_CONNECTIONS_PER_PEER)))
                    .clone();
                let (Ok(own), Ok(all)) = (
                    own.try_acquire_owned(),
                    everyone.clone().try_acquire_owned(),
                ) else {
                    continue;
                };
                let (acceptor, sender) = (acceptor.clone(), sender.clone());
                tokio::spawn(async move {
                    if let Ok(Ok(tls)) =
                        tokio::time::timeout(HANDSHAKE, acceptor.accept(stream)).await
                    {
                        let conn = Conn {
                            tls,
                            _places: [own, all],
                            trusted: Arc::new(AtomicBool::new(false)),
                            deadline: Box::pin(tokio::time::sleep(UNTRUSTED)),
                        };
                        let _ = sender.send((conn, peer)).await;
                    }
                });
            }
        });
        TlsListener { accepted, address }
    }
}

impl axum::serve::Listener for TlsListener {
    type Io = Conn;
    type Addr = SocketAddr;

    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        match self.accepted.recv().await {
            Some(accepted) => accepted,
            // The acceptor's task ends only once this listener is gone.
            None => std::future::pending().await,
        }
    }

    fn local_addr(&self) -> std::io::Result<Self::Addr> {
        Ok(self.address)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_doors_limit_each_address_and_wrong_codes_from_everyone() {
        let mut doors = Doors::default();
        let (stranger, attendee) = (IpAddr::from([10, 0, 0, 9]), IpAddr::from([10, 0, 0, 7]));
        for _ in 0..JOINS_PER_MINUTE {
            assert!(doors.admit(stranger).is_ok());
        }
        assert!(doors.admit(stranger).is_err());
        assert!(doors.admit(attendee).is_ok());
        // Wrong codes from many addresses together close the door for a minute.
        for _ in 0..WRONG_PER_MINUTE {
            doors.wrong_code();
        }
        assert!(doors.admit(IpAddr::from([10, 0, 1, 1])).is_err());
        // One address brings at most a few attendees; a removed one frees a seat.
        let mut doors = Doors::default();
        for seat in 0..SEATS_PER_PEER {
            assert!(doors.seat_free(attendee, |_| true));
            doors
                .seats
                .entry(attendee)
                .or_default()
                .push(format!("a{seat}"));
        }
        assert!(!doors.seat_free(attendee, |_| true));
        assert!(doors.seat_free(attendee, |id| id != "a0"));
    }

    /// A connection that never shows a token is closed, and gives its
    /// places under the caps back.
    #[tokio::test]
    async fn a_silent_connection_is_closed() {
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
        let _ = rustls::crypto::ring::default_provider().install_default();
        let identity = HostIdentity::generate().expect("identity");
        let pin = identity.invite().pin;
        let blobs = tempfile::tempdir().expect("blobs");
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.expect("listen");
        let running = serve(
            listener,
            HostOptions {
                identity,
                workshop: Workshop::new(crate::workshop::tests::bundle()),
                blobs: blobs.path().to_owned(),
                roster: None,
            },
        )
        .expect("serve");
        let tcp = tokio::net::TcpStream::connect(running.address)
            .await
            .expect("connect");
        let connector = tokio_rustls::TlsConnector::from(Arc::new(
            crate::tls::client_config(pin).expect("tls"),
        ));
        let name = rustls::pki_types::ServerName::try_from("workshop").expect("name");
        let mut tls = connector
            .connect(name.clone(), tcp)
            .await
            .expect("handshake");
        let mut byte = [0u8; 1];
        let closed = tokio::time::timeout(UNTRUSTED * 5, tls.read(&mut byte)).await;
        assert!(matches!(closed, Ok(Ok(0) | Err(_))), "{closed:?}");

        // Nor one that pipelines requests and never reads the answers: the
        // server stalls in a flush, and is closed there.
        let tcp = tokio::net::TcpStream::connect(running.address)
            .await
            .expect("connect");
        let mut tls = connector.connect(name, tcp).await.expect("handshake");
        let requests = "GET /v2/x HTTP/1.1\r\nhost: w\r\n\r\n".repeat(1000);
        let flood = async {
            loop {
                if tls.write_all(requests.as_bytes()).await.is_err() {
                    return;
                }
            }
        };
        assert!(
            tokio::time::timeout(UNTRUSTED * 10, flood).await.is_ok(),
            "the connection stayed open"
        );
        running.stop().await;
    }

    #[test]
    fn the_roster_is_readable_by_its_owner_only() {
        use std::os::unix::fs::PermissionsExt as _;
        let dir = tempfile::tempdir().expect("dir");
        let path = dir.path().join("roster.json");
        std::fs::write(path.with_extension("part"), b"old").expect("part");
        write_private(&path, b"{}").expect("write");
        let mode = std::fs::metadata(&path)
            .expect("roster")
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }
}
