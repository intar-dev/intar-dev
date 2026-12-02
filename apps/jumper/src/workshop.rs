//! Workshop mode (#584) as the app uses it: a host prepares lectures picked
//! from its catalog while online, keeps them, and serves them on the local
//! network (`abydos::host`), again later without a network; an attendee
//! joins with the six-word code and then talks to the host as it would to
//! intar.

use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use abydos::host::{HostOptions, serve};
use abydos::invite::{HostIdentity, Invite};
use abydos::relay::Relays;
use abydos::workshop::Workshop;
use subspace::contract::{LocalRunMachineV1, WorkshopBundleV1, WorkshopPickV1};
use subspace::{Subspace, Tokens};
use url::Url;
use zpm::machine::Cache;

use crate::local::Reachable;
use crate::terminal::{RunKey, Target};

/// How long an attendee listens for hosts.
const ASK: Duration = Duration::from_millis(1500);

/// The app's workshop files: `<data>/intar/jumper/workshop`.
pub fn home() -> PathBuf {
    dirs::data_local_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join("intar")
        .join("jumper")
        .join("workshop")
}

fn cache() -> PathBuf {
    home().with_file_name("cache")
}

/// One attendee as the host's roster shows them.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RosterRow {
    pub id: String,
    pub name: String,
    /// A lab runs that the host's shell can open.
    pub shell: bool,
    /// The lecture they run a lab of.
    pub lecture: Option<String>,
    pub passed: usize,
    pub tasks: usize,
    pub solved: bool,
    pub seen_seconds_ago: u64,
}

pub fn roster(workshop: &Workshop) -> Vec<RosterRow> {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0);
    workshop
        .attendees()
        .map(|attendee| {
            let learning = attendee
                .run
                .as_ref()
                .and_then(|run| workshop.learning_of(run).ok());
            let lecture = attendee.run.as_ref().and_then(|run| {
                workshop
                    .bundle
                    .course
                    .lectures
                    .iter()
                    .find(|lecture| lecture.lecture_id == run.lecture_id)
                    .map(|lecture| lecture.title.clone())
            });
            let checks = learning.as_ref().map(|learning| &learning.checks);
            RosterRow {
                id: attendee.id.clone(),
                shell: workshop.shell_machine(&attendee.id).is_some(),
                name: attendee.name.clone(),
                lecture,
                passed: checks.map_or(0, |checks| {
                    checks
                        .iter()
                        .filter(|check| check.status == "verified")
                        .count()
                }),
                tasks: checks.map_or(0, Vec::len),
                solved: learning.is_some_and(|learning| learning.solved),
                seen_seconds_ago: now.saturating_sub(attendee.last_seen_ms) / 1000,
            }
        })
        .collect()
}

/// The roster as CSV, for the host to keep after the workshop.
pub fn roster_csv(rows: &[RosterRow]) -> String {
    let field = |text: &str| {
        // An attendee picks their name: one a spreadsheet would run as a
        // formula is kept as text.
        let text = if text.starts_with(['=', '+', '-', '@', '\t', '\r']) {
            format!("'{text}")
        } else {
            text.to_owned()
        };
        format!("\"{}\"", text.replace('"', "\"\""))
    };
    let mut csv = String::from("name,lecture,tasks passed,tasks,solved\n");
    for row in rows {
        csv.push_str(&format!(
            "{},{},{},{},{}\n",
            field(&row.name),
            field(row.lecture.as_deref().unwrap_or("")),
            row.passed,
            row.tasks,
            row.solved
        ));
    }
    csv
}

/// A prepared workshop kept on this computer, to host again offline.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SavedWorkshop {
    pub id: String,
    pub title: String,
    pub lectures: usize,
}

/// The workshops prepared on this computer, by title.
pub fn saved() -> Vec<SavedWorkshop> {
    saved_in(&home())
}

fn saved_in(home: &Path) -> Vec<SavedWorkshop> {
    let mut saved: Vec<SavedWorkshop> = std::fs::read_dir(home)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let id = entry.file_name().into_string().ok()?;
            let bundle = load_in(home, &id).ok()?;
            Some(SavedWorkshop {
                id,
                title: bundle.course.title,
                lectures: bundle.course.lectures.len(),
            })
        })
        .collect();
    saved.sort_by(|one, other| one.title.cmp(&other.title).then(one.id.cmp(&other.id)));
    saved
}

/// A workshop's directory under `home`; its id is the bundle's course id,
/// which intar makes, and never names another place.
fn dir_in(home: &Path, id: &str) -> Result<PathBuf, String> {
    let plain = !id.is_empty()
        && id
            .chars()
            .all(|letter| letter.is_ascii_alphanumeric() || letter == '-');
    plain
        .then(|| home.join(id))
        .ok_or_else(|| format!("{id:?} is not a workshop"))
}

fn load_in(home: &Path, id: &str) -> Result<WorkshopBundleV1, String> {
    let bytes = std::fs::read(dir_in(home, id)?.join("bundle.json"))
        .map_err(|error| format!("The workshop could not be read: {error}"))?;
    serde_json::from_slice(&bytes)
        .map_err(|error| format!("The workshop could not be read: {error}"))
}

fn save_in(home: &Path, bundle: &WorkshopBundleV1) -> Result<(), String> {
    let dir = dir_in(home, &bundle.course.course_id)?;
    let failed = |error: std::io::Error| format!("The workshop could not be kept: {error}");
    private_dir(&dir).map_err(failed)?;
    let bytes = serde_json::to_vec(bundle).map_err(|error| error.to_string())?;
    // It holds the labs' solutions: for this computer's user alone.
    write_private(&dir.join("bundle.json"), &bytes).map_err(failed)
}

/// Deletes a prepared workshop, its code and its roster. The images stay:
/// other workshops share them.
pub fn forget(id: &str) -> Result<(), String> {
    std::fs::remove_dir_all(dir_in(&home(), id)?)
        .map_err(|error| format!("The workshop could not be deleted: {error}"))
}

/// Fetches the picked lectures as one workshop and everything its labs boot
/// from, and keeps both, so it can be hosted again without a network.
/// `tell` hears each image's progress.
pub async fn prepare(
    channel: &Subspace,
    title: &str,
    picks: &[WorkshopPickV1],
    tell: &dyn Fn(u64, u64),
) -> Result<WorkshopBundleV1, String> {
    let bundle = channel
        .workshop_bundle(title, picks)
        .await
        .map_err(|error| match error {
            subspace::Error::Refused { status: 404, .. } => {
                "A lecture you picked can no longer be hosted; pick again.".to_owned()
            }
            error => error.to_string(),
        })?;
    let cache = Cache::new(cache());
    for lab in bundle
        .course
        .lectures
        .iter()
        .filter_map(|lecture| lecture.lab.as_ref())
    {
        for machine in &lab.machines {
            let machine = LocalRunMachineV1 {
                name: machine.name.clone(),
                runtime_name: None,
                image: machine.image.clone(),
                spec: machine.spec.clone(),
                kino: machine.kino.clone(),
                mode: "learn".to_owned(),
                cpu_millis: machine.cpu_millis,
                memory_mib: machine.memory_mib,
                disk_mib: machine.disk_mib,
                egress: machine.egress,
                terminal: machine.terminal,
                peers: machine.peers.clone(),
            };
            crate::pull::pull(channel, &cache, &machine, true, tell).await?;
        }
    }
    save_in(&home(), &bundle)?;
    Ok(bundle)
}

/// A workshop being served: on its own thread and runtime, so serving images
/// to a room never slows the app's own engine.
pub struct Hosting {
    /// The kept workshop served, by its id.
    pub id: String,
    pub code: String,
    pub address: SocketAddr,
    pub workshop: Arc<Mutex<Workshop>>,
    relays: Arc<Relays>,
    saver: abydos::host::Saver,
    /// What the host's shell logs in with; every attendee machine lets it in.
    key: RunKey,
    stop: Option<tokio::sync::oneshot::Sender<()>>,
    /// Answered once the server has stopped and written its roster.
    stopped: Option<tokio::sync::oneshot::Receiver<()>>,
}

impl Hosting {
    /// Opens a way to the SSH of `attendee`'s lab machine: its name, and
    /// where to log in.
    pub async fn shell(&self, attendee: &str) -> Result<(String, Target), String> {
        let machine = self
            .workshop
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .shell_machine(attendee)
            .ok_or("This attendee has no lab running.")?;
        let (stream, host_keys) = self.relays.open(attendee, &machine).await?;
        Ok((machine, Target::over(stream, &self.key, host_keys)))
    }

    /// Sends `attendee` away: their app is signed out of the workshop at its
    /// next call, and a restarted host does not take them back.
    pub async fn remove(&self, attendee: &str) {
        self.workshop
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(attendee);
        self.relays.forget(attendee);
        // Written at once: the app may quit before the next write.
        self.saver.save_now().await;
    }
}

impl Hosting {
    /// Stops serving and waits until the roster is written, so a hosting of
    /// the same course that follows starts from it.
    pub async fn stop(mut self) {
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
        if let Some(stopped) = self.stopped.take() {
            let _ = stopped.await;
        }
    }
}

impl Drop for Hosting {
    fn drop(&mut self) {
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
    }
}

/// The host's identity for a workshop, made once and kept, so a
/// restarted host keeps its code and its attendees.
fn identity(dir: &Path) -> std::io::Result<HostIdentity> {
    let (certificate, key, secret) = (
        dir.join("cert.der"),
        dir.join("key.der"),
        dir.join("secret"),
    );
    if let (Ok(certificate), Ok(key), Ok(secret)) = (
        std::fs::read(&certificate),
        std::fs::read(&key),
        std::fs::read_to_string(&secret),
    ) && let Ok(secret) = secret.trim().parse()
    {
        return Ok(HostIdentity {
            certificate,
            key,
            secret,
        });
    }
    let identity = HostIdentity::generate().map_err(std::io::Error::other)?;
    private_dir(dir)?;
    std::fs::write(&certificate, &identity.certificate)?;
    write_private(&key, &identity.key)?;
    write_private(&secret, identity.secret.to_string().as_bytes())?;
    Ok(identity)
}

/// A workshop's directory, readable by this computer's user alone.
fn private_dir(dir: &Path) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(dir)
}

fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write as _;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(path)?.write_all(bytes)
}

/// Starts serving the prepared workshop `id` to the local network.
pub async fn host(id: &str) -> Result<(String, Hosting), String> {
    let home = home();
    let bundle = load_in(&home, id)?;
    let title = bundle.course.title.clone();
    let hosting = host_in(dir_in(&home, id)?, cache().join("oci"), bundle)
        .await
        .map_err(|error| format!("The workshop could not be served on this network: {error}"))?;
    Ok((title, hosting))
}

/// [`host`] with the workshop's files in `dir` and the blobs in `blobs`.
/// The server gets its own runtime on its own thread: the engine's two
/// workers would starve it, and a runtime cannot be started or dropped from
/// inside another.
async fn host_in(
    dir: PathBuf,
    blobs: PathBuf,
    bundle: WorkshopBundleV1,
) -> std::io::Result<Hosting> {
    let identity = identity(&dir)?;
    let code = identity.invite().code();
    let roster = dir.join("roster.json");
    // Kept beside the identity, so a restarted host still opens shells in
    // labs started before.
    let kept = dir.join("shell-key");
    let key = match std::fs::read_to_string(&kept)
        .ok()
        .and_then(|text| RunKey::from_openssh(&text).ok())
    {
        Some(key) => key,
        None => {
            let key = RunKey::generate().map_err(std::io::Error::other)?;
            let text = key.to_openssh().map_err(std::io::Error::other)?;
            private_dir(&dir)?;
            write_private(&kept, text.as_bytes())?;
            key
        }
    };
    let id = bundle.course.course_id.clone();
    let mut workshop = Workshop::new(bundle);
    workshop.host_key = Some(key.public_openssh.clone());
    if let Ok(saved) = std::fs::read(&roster) {
        // A roster that cannot be read starts the room empty.
        let _ = workshop.restore(&saved);
    }
    raise_file_limit();
    // The port the last hosting of this course had, so attendees whose host
    // restarted find it where they left it.
    let remembered = dir.join("port");
    let last = std::fs::read_to_string(&remembered)
        .ok()
        .and_then(|port| port.trim().parse::<u16>().ok());
    let options = HostOptions {
        identity,
        workshop,
        blobs,
        roster: Some(roster),
    };
    let (started, served) = tokio::sync::oneshot::channel();
    let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
    let (done, finished) = tokio::sync::oneshot::channel::<()>();
    std::thread::Builder::new()
        .name("jumper-workshop".into())
        .spawn(move || {
            let runtime = match tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()
            {
                Ok(runtime) => runtime,
                Err(error) => {
                    let _ = started.send(Err(error));
                    return;
                }
            };
            runtime.block_on(async move {
                let (listener, discovery) = bind(last).await;
                let running = listener.and_then(|listener| {
                    let port = listener.local_addr()?.port();
                    Ok((port, serve(listener, options)?))
                });
                let (port, running) = match running {
                    Ok(running) => running,
                    Err(error) => {
                        let _ = started.send(Err(error));
                        return;
                    }
                };
                if let Some(discovery) = discovery {
                    tokio::spawn(abydos::discovery::answer(discovery, port));
                }
                let shared = (
                    port,
                    running.workshop.clone(),
                    running.relays.clone(),
                    running.saver(),
                );
                if started.send(Ok(shared)).is_ok() {
                    let _ = stopped.await;
                }
                running.stop().await;
                let _ = done.send(());
            });
        })?;
    let (port, workshop, relays, saver) = served
        .await
        .map_err(|_| std::io::Error::other("the workshop's server did not start"))??;
    let _ = std::fs::write(&remembered, port.to_string());
    Ok(Hosting {
        id,
        code,
        address: SocketAddr::new(local_address().unwrap_or([127, 0, 0, 1].into()), port),
        workshop,
        relays,
        saver,
        key,
        stop: Some(stop),
        stopped: Some(finished),
    })
}

/// The server's listener, on port `last` when it is free again, and the
/// discovery socket when no other host on this computer holds it (attendees
/// can still join with the address).
async fn bind(
    last: Option<u16>,
) -> (
    std::io::Result<tokio::net::TcpListener>,
    Option<tokio::net::UdpSocket>,
) {
    // A server stopped a moment ago may still hold its ports.
    let mut listener = None;
    let mut discovery = None;
    for _ in 0..10 {
        if listener.is_none()
            && let Some(port) = last
        {
            listener = tokio::net::TcpListener::bind(("0.0.0.0", port)).await.ok();
        }
        if discovery.is_none() {
            discovery = tokio::net::UdpSocket::bind(("0.0.0.0", abydos::discovery::PORT))
                .await
                .ok();
        }
        if (listener.is_some() || last.is_none()) && discovery.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let listener = match listener {
        Some(listener) => Ok(listener),
        None => tokio::net::TcpListener::bind(("0.0.0.0", 0)).await,
    };
    (listener, discovery)
}

/// Raises this process's open-file limit as far as macOS lets it: a room's
/// connections and the blobs they read would pass the default 256.
fn raise_file_limit() {
    use rustix::process::{Resource, getrlimit, setrlimit};
    // macOS refuses more than OPEN_MAX for an unlimited hard limit.
    const OPEN_MAX: u64 = 10_240;
    let mut limit = getrlimit(Resource::Nofile);
    let most = limit
        .maximum
        .map_or(OPEN_MAX, |maximum| maximum.min(OPEN_MAX));
    if limit.current.is_some_and(|current| current < most) {
        limit.current = Some(most);
        // A limit that stays low leaves the server's caps to hold the line.
        let _ = setrlimit(Resource::Nofile, limit);
    }
}

/// This computer's address on the local network: the one a packet to the
/// outside would leave from. Nothing is sent.
fn local_address() -> Option<std::net::IpAddr> {
    let socket = std::net::UdpSocket::bind(("0.0.0.0", 0)).ok()?;
    socket.connect(("192.0.2.1", 9)).ok()?;
    Some(socket.local_addr().ok()?.ip())
}

/// An HTTP client that trusts only the certificate `invite` pins.
fn pinned(invite: &Invite) -> Result<reqwest::Client, String> {
    let tls = abydos::tls::client_config(invite.pin).map_err(|error| error.to_string())?;
    reqwest::Client::builder()
        .tls_backend_preconfigured(tls)
        // An image over busy wifi takes as long as it takes; a host that
        // stops sending is given up on. The relay's upgraded connections
        // are past both.
        .connect_timeout(Duration::from_secs(10))
        .read_timeout(Duration::from_secs(30))
        .build()
        .map_err(|error| error.to_string())
}

/// A workshop this app joined.
pub struct Joined {
    pub channel: Subspace,
    /// The host's address.
    pub host: String,
    /// The client that pins the host's certificate, and the host's URL.
    http: reqwest::Client,
    base: Url,
}

impl Joined {
    /// What [`attend`] dials the host with.
    pub fn dialer(&self) -> (reqwest::Client, Url) {
        (self.http.clone(), self.base.clone())
    }
}

/// Joins the workshop `code` names as `name`: at `address` when given, else
/// at whichever host on the network shows the pinned certificate.
pub async fn join(code: &str, name: &str, address: Option<&str>) -> Result<Joined, String> {
    let invite = Invite::parse(code).map_err(|error| error.to_string())?;
    let http = pinned(&invite)?;
    let candidates: Vec<String> = match address.map(str::trim).filter(|address| !address.is_empty())
    {
        Some(address) => vec![address.to_owned()],
        None => abydos::discovery::ask(abydos::discovery::broadcast(), ASK)
            .await
            .map_err(|error| {
                format!("This computer could not look for workshops on the network: {error}")
            })?
            .into_iter()
            .map(|server| server.to_string())
            .collect(),
    };
    if candidates.is_empty() {
        return Err("No workshop answered on this network. Check that the host's app is open and that you are on \
                    the same wifi; guest networks often keep devices apart. You can also enter the host's address."
            .to_owned());
    }
    // Every candidate is tried at once: one that answers slowly, or is not
    // the host, holds up none of the others. Only the pinned host's TLS
    // succeeds, so at most one join happens.
    let mut tries = tokio::task::JoinSet::new();
    for candidate in candidates {
        let (http, name, secret) = (http.clone(), name.to_owned(), invite.secret);
        tries.spawn(async move {
            tokio::time::timeout(TRY, try_join(http, candidate, secret, name))
                .await
                .unwrap_or(Err(None))
        });
    }
    let mut refusal = None;
    while let Some(tried) = tries.join_next().await {
        match tried {
            Ok(Ok(joined)) => return Ok(joined),
            Ok(Err(Some(reason))) => refusal = Some(reason),
            Ok(Err(None)) | Err(_) => {}
        }
    }
    Err(refusal.unwrap_or_else(|| {
        "No host on this network showed this workshop's certificate. Check the six words with the host.".to_owned()
    }))
}

/// How long one candidate host gets to answer a join.
const TRY: Duration = Duration::from_secs(10);

/// Joins at `candidate`: `Err(None)` when it is not the host (or did not
/// answer), `Err(Some(_))` when the host refused.
async fn try_join(
    http: reqwest::Client,
    candidate: String,
    secret: u32,
    name: String,
) -> Result<Joined, Option<String>> {
    let base = Url::parse(&format!("https://{candidate}")).map_err(|_| None)?;
    let url = base.join("/workshop/join").map_err(|_| None)?;
    // A host whose certificate is not the pinned one fails here.
    let response = http
        .post(url)
        .json(&serde_json::json!({ "secret": secret, "name": name }))
        .send()
        .await
        .map_err(|_| None)?;
    let status = response.status();
    let answer: serde_json::Value = response.json().await.unwrap_or_default();
    if !status.is_success() {
        return Err(Some(match status.as_u16() {
            403 => "That code is not this workshop's. Check the six words.".to_owned(),
            429 => "Too many joins were tried from this computer. Wait a minute and try again."
                .to_owned(),
            _ => answer["error"]
                .as_str()
                .unwrap_or("The host refused to let you join.")
                .to_owned(),
        }));
    }
    let access = answer["access_token"].as_str().ok_or(None)?;
    let tokens = Tokens {
        access_token: access.to_owned(),
        refresh_token: answer["refresh_token"].as_str().map(str::to_owned),
        expires_at: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|elapsed| elapsed.as_secs())
            .unwrap_or(0)
            + answer["expires_in"].as_u64().unwrap_or(0),
    };
    Ok(Joined {
        channel: Subspace::new(http.clone(), base.clone(), tokens),
        host: candidate,
        http,
        base,
    })
}

/// How long the attendee waits before it dials the host again.
const REDIAL: Duration = Duration::from_secs(2);

/// Keeps an idle connection at the host for its shell, until aborted, and
/// carries each one the host takes to the machine it names, when this app
/// runs it (`reachable`). `shells` hears how many are open.
pub async fn attend(
    dialer: (reqwest::Client, Url),
    channel: Arc<Subspace>,
    reachable: Reachable,
    shells: impl Fn(usize) + Send + Sync + 'static,
) {
    let (http, base) = dialer;
    let open = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let shells = Arc::new(shells);
    loop {
        let token = channel.tokens().await.access_token;
        let io = match abydos::relay::dial(&http, &base, &token).await {
            Ok(io) => io,
            Err(_) => {
                // An expired token is refreshed by a call that is refused;
                // the host's history is the cheapest. Offline, it fails too.
                let _ = channel.history().await;
                tokio::time::sleep(REDIAL).await;
                continue;
            }
        };
        let Ok((io, machine)) = abydos::relay::taken(io).await else {
            tokio::time::sleep(REDIAL).await;
            continue;
        };
        let found = reachable
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .as_ref()
            .filter(|(name, _, _)| *name == machine)
            .map(|(_, port, keys)| (*port, keys.clone()));
        let (open, shells) = (open.clone(), shells.clone());
        tokio::spawn(async move {
            let counted = found.is_some();
            if counted {
                shells(open.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1);
            }
            let _ = abydos::relay::carry(io, found).await;
            if counted {
                shells(open.fetch_sub(1, std::sync::atomic::Ordering::SeqCst) - 1);
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Called from inside a runtime, as the engine calls it: the server's own
    /// runtime starts on its own thread, and an attendee joins it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_host_serves_from_inside_the_engines_runtime() {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let dir = tempfile::tempdir().expect("dir");
        // As intar answers today; one before kept `organizationId`, which
        // is read past.
        let bundle: WorkshopBundleV1 = serde_json::from_value(serde_json::json!({
            "protocol": 1, "organizationId": "org", "expiresAtUnixMs": 1,
            "course": { "courseId": "course", "title": "Course", "bodyMarkdown": "", "lectures": [{
                "lectureId": "intro", "title": "Intro", "bodyMarkdown": "Theory.", "lab": null
            }]}
        }))
        .expect("bundle");
        // Kept, it is listed, and hosted again from what was kept.
        save_in(dir.path(), &bundle).expect("save");
        {
            use std::os::unix::fs::PermissionsExt as _;
            let mode =
                |path: PathBuf| std::fs::metadata(path).expect("kept").permissions().mode() & 0o777;
            assert_eq!(mode(dir.path().join("course")), 0o700);
            assert_eq!(mode(dir.path().join("course").join("bundle.json")), 0o600);
        }
        assert_eq!(
            saved_in(dir.path()),
            [SavedWorkshop {
                id: "course".into(),
                title: "Course".into(),
                lectures: 1
            }]
        );
        assert!(dir_in(dir.path(), "../elsewhere").is_err());
        let bundle_again = load_in(dir.path(), "course").expect("load");
        let hosting = host_in(dir.path().join("course"), dir.path().join("oci"), bundle)
            .await
            .expect("host");
        let address = format!("127.0.0.1:{}", hosting.address.port());
        let joined = join(&hosting.code, "Ada", Some(&address))
            .await
            .expect("join");
        assert_eq!(joined.host, address);
        assert_eq!(
            roster(&hosting.workshop.lock().expect("roster"))
                .iter()
                .map(|row| row.name.as_str())
                .collect::<Vec<_>>(),
            ["Ada"]
        );
        // The port is remembered for the next hosting of this course.
        assert_eq!(
            std::fs::read_to_string(dir.path().join("course").join("port")).expect("port"),
            hosting.address.port().to_string()
        );
        // Hosting it again right after stopping keeps who joined, though the
        // roster's two seconds were not up.
        let key = hosting.key.public_openssh.clone();
        hosting.stop().await;
        let again = host_in(
            dir.path().join("course"),
            dir.path().join("oci"),
            bundle_again,
        )
        .await
        .expect("host again");
        // The same shell key, so labs started before still let it in.
        assert_eq!(again.key.public_openssh, key);
        assert_eq!(
            roster(&again.workshop.lock().expect("roster"))
                .iter()
                .map(|row| row.name.as_str())
                .collect::<Vec<_>>(),
            ["Ada"]
        );
    }

    #[test]
    fn the_roster_reads_back_as_csv() {
        let row = RosterRow {
            id: "a".into(),
            name: "Ada \"the\" Lovelace, Countess".into(),
            shell: false,
            lecture: Some("Web".into()),
            passed: 1,
            tasks: 2,
            solved: false,
            seen_seconds_ago: 0,
        };
        assert_eq!(
            roster_csv(&[row]),
            "name,lecture,tasks passed,tasks,solved\n\"Ada \"\"the\"\" Lovelace, Countess\",\"Web\",1,2,false\n"
        );
        // A name a spreadsheet would run is kept as text.
        let row = RosterRow {
            id: "b".into(),
            name: "=HYPERLINK(\"x\")".into(),
            shell: false,
            lecture: None,
            passed: 0,
            tasks: 0,
            solved: false,
            seen_seconds_ago: 0,
        };
        assert!(roster_csv(&[row]).contains("\"'=HYPERLINK(\"\"x\"\")\""));
    }
}
