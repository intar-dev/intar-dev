//! Workshop mode (#584) as the app uses it: a host prepares one of its
//! organization's courses and serves it on the local network
//! (`abydos::host`), and an attendee joins with the six-word code and then
//! talks to the host as it would to intar.

use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use abydos::host::{HostOptions, serve};
use abydos::invite::{HostIdentity, Invite};
use abydos::relay::Relays;
use abydos::workshop::Workshop;
use subspace::contract::{LocalRunMachineV1, WorkshopBundleV1};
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
    let field = |text: &str| format!("\"{}\"", text.replace('"', "\"\""));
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

/// Fetches one of the organization's courses and everything its labs boot
/// from, kept as it came for attendees. `tell` hears each image's progress.
pub async fn prepare(
    channel: &Subspace,
    organization_id: &str,
    course_id: &str,
    tell: &dyn Fn(u64, u64),
) -> Result<WorkshopBundleV1, String> {
    let bundle = channel
        .workshop_bundle(organization_id, course_id)
        .await
        .map_err(|error| match error {
            subspace::Error::Refused { code, .. } if code == "workshop_unavailable" => {
                "Hosting workshops is not available for your account yet.".to_owned()
            }
            subspace::Error::Refused { status: 404, .. } => {
                "Only an owner or admin of the organization can host its courses.".to_owned()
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
    Ok(bundle)
}

/// A workshop being served: on its own thread and runtime, so serving images
/// to a room never slows the app's own engine.
pub struct Hosting {
    pub code: String,
    pub address: SocketAddr,
    pub workshop: Arc<Mutex<Workshop>>,
    relays: Arc<Relays>,
    /// What the host's shell logs in with; every attendee machine lets it in.
    key: RunKey,
    stop: Option<tokio::sync::oneshot::Sender<()>>,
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
}

impl Drop for Hosting {
    fn drop(&mut self) {
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
    }
}

/// The host's identity for a course's workshop, made once and kept, so a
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
    std::fs::create_dir_all(dir)?;
    std::fs::write(&certificate, &identity.certificate)?;
    write_private(&key, &identity.key)?;
    write_private(&secret, identity.secret.to_string().as_bytes())?;
    Ok(identity)
}

fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write as _;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(path)?.write_all(bytes)
}

/// Starts serving `bundle` to the local network.
pub fn host(bundle: WorkshopBundleV1) -> std::io::Result<Hosting> {
    let dir = home().join(&bundle.course.course_id);
    let identity = identity(&dir)?;
    let code = identity.invite().code();
    let roster = dir.join("roster.json");
    // ponytail: a new key per hosting, so a restarted host cannot open a
    // shell in labs started before; keep it beside the identity if that hurts.
    let key = RunKey::generate().map_err(std::io::Error::other)?;
    let mut workshop = Workshop::new(bundle);
    workshop.host_key = Some(key.public_openssh.clone());
    if let Ok(saved) = std::fs::read(&roster) {
        // A roster that cannot be read starts the room empty.
        let _ = workshop.restore(&saved);
    }
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()?;
    let (listener, discovery) = runtime.block_on(async {
        let listener = tokio::net::TcpListener::bind(("0.0.0.0", 0)).await?;
        // Another host on this computer answers already; attendees can
        // still join with the address.
        let discovery = tokio::net::UdpSocket::bind(("0.0.0.0", abydos::discovery::PORT))
            .await
            .ok();
        std::io::Result::Ok((listener, discovery))
    })?;
    let port = listener.local_addr()?.port();
    let running = runtime.block_on(async {
        serve(
            listener,
            HostOptions {
                identity,
                workshop,
                blobs: cache().join("oci"),
                roster: Some(roster),
            },
        )
    })?;
    let address = SocketAddr::new(local_address().unwrap_or([127, 0, 0, 1].into()), port);
    let (workshop, relays) = (running.workshop.clone(), running.relays.clone());
    let (stop, stopped) = tokio::sync::oneshot::channel();
    std::thread::Builder::new()
        .name("jumper-workshop".into())
        .spawn(move || {
            runtime.block_on(async move {
                if let Some(discovery) = discovery {
                    tokio::spawn(abydos::discovery::answer(discovery, port));
                }
                let _ = stopped.await;
                running.task.abort();
            });
        })?;
    Ok(Hosting {
        code,
        address,
        workshop,
        relays,
        key,
        stop: Some(stop),
    })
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
    let mut refusal = None;
    for candidate in candidates {
        let Ok(base) = Url::parse(&format!("https://{candidate}")) else {
            continue;
        };
        let Ok(url) = base.join("/workshop/join") else {
            continue;
        };
        // A host whose certificate is not the pinned one fails here.
        let response = match http
            .post(url)
            .json(&serde_json::json!({ "secret": invite.secret, "name": name }))
            .send()
            .await
        {
            Ok(response) => response,
            Err(_) => continue,
        };
        let status = response.status();
        let answer: serde_json::Value = response.json().await.unwrap_or_default();
        if !status.is_success() {
            refusal = Some(match status.as_u16() {
                403 => "That code is not this workshop's. Check the six words.".to_owned(),
                429 => "Too many wrong codes were tried. Wait a minute and try again.".to_owned(),
                _ => answer["error"]
                    .as_str()
                    .unwrap_or("The host refused to let you join.")
                    .to_owned(),
            });
            continue;
        }
        let Some(access) = answer["access_token"].as_str() else {
            continue;
        };
        let tokens = Tokens {
            access_token: access.to_owned(),
            refresh_token: answer["refresh_token"].as_str().map(str::to_owned),
            expires_at: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|elapsed| elapsed.as_secs())
                .unwrap_or(0)
                + answer["expires_in"].as_u64().unwrap_or(0),
        };
        return Ok(Joined {
            channel: Subspace::new(http.clone(), base.clone(), tokens),
            host: candidate,
            http,
            base,
        });
    }
    Err(refusal.unwrap_or_else(|| {
        "No host on this network showed this workshop's certificate. Check the six words with the host.".to_owned()
    }))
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
    }
}
