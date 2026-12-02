//! The host's shell into an attendee's lab. Attendees never listen on the
//! network: each keeps one idle connection to the host, upgraded from
//! `GET /workshop/relay` over the pinned TLS, and the host takes it when it
//! opens a shell.
//!
//! On a taken connection the host writes the machine's name and a newline.
//! The attendee answers with the machine's SSH host keys, tab-separated, and
//! a newline (an empty line refuses), then carries bytes to that machine's
//! SSH. The attendee looks the machine up among its own: the host names a
//! machine, never a port or an address. The attendee then dials the next
//! idle connection.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use hyper::upgrade::Upgraded;
use hyper_util::rt::TokioIo;
use tokio::io::{
    AsyncBufReadExt as _, AsyncRead, AsyncReadExt as _, AsyncWrite, AsyncWriteExt as _, BufReader,
};

/// The `Upgrade` header's protocol.
pub const PROTOCOL: &str = "intar-relay";
/// The route the attendee dials.
pub const PATH: &str = "/workshop/relay";
/// How long the attendee gets to answer with the host keys.
const ANSWER: Duration = Duration::from_secs(10);
/// The longest host-keys line.
const MAX_LINE: u64 = 16 * 1024;

pub type Stream = BufReader<TokioIo<Upgraded>>;

/// Each attendee's idle connection, by attendee id.
#[derive(Default)]
pub struct Relays(Mutex<HashMap<String, TokioIo<Upgraded>>>);

impl Relays {
    /// Keeps `io` as `attendee`'s idle connection; an older one is dropped.
    pub fn park(&self, attendee: String, io: TokioIo<Upgraded>) {
        self.0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(attendee, io);
    }

    /// Drops `attendee`'s idle connection, as when they are sent away.
    pub fn forget(&self, attendee: &str) {
        self.0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(attendee);
    }

    /// Opens a stream to `machine`'s SSH in `attendee`'s lab: the stream,
    /// and the machine's host keys as the attendee reported them.
    pub async fn open(
        &self,
        attendee: &str,
        machine: &str,
    ) -> Result<(Stream, Vec<String>), String> {
        let io = self
            .0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(attendee)
            .ok_or("This attendee's app is not reachable. It reconnects within a few seconds.")?;
        let mut stream = BufReader::new(io);
        stream
            .get_mut()
            .write_all(format!("{machine}\n").as_bytes())
            .await
            .map_err(|_| "This attendee's app went away.".to_owned())?;
        let line = tokio::time::timeout(ANSWER, read_line(&mut stream))
            .await
            .map_err(|_| "This attendee's app did not answer.".to_owned())?
            .map_err(|_| "This attendee's app went away.".to_owned())?;
        let keys: Vec<String> = line
            .split('\t')
            .filter(|key| !key.is_empty())
            .map(str::to_owned)
            .collect();
        if keys.is_empty() {
            return Err("This attendee's lab is not running yet.".to_owned());
        }
        Ok((stream, keys))
    }
}

async fn read_line<R: AsyncRead + Unpin>(stream: &mut BufReader<R>) -> std::io::Result<String> {
    let mut line = String::new();
    (&mut *stream).take(MAX_LINE).read_line(&mut line).await?;
    if !line.ends_with('\n') {
        return Err(std::io::ErrorKind::UnexpectedEof.into());
    }
    Ok(line.trim_end().to_owned())
}

/// The attendee's idle connection: an upgrade of [`PATH`] at `base` over
/// `http`, the client that pins the host's certificate. It waits until the
/// host takes it; then [`serve`] carries it.
pub async fn dial(
    http: &reqwest::Client,
    base: &url::Url,
    access_token: &str,
) -> Result<reqwest::Upgraded, String> {
    let url = base.join(PATH).map_err(|error| error.to_string())?;
    let response = http
        .get(url)
        .bearer_auth(access_token)
        .header(reqwest::header::CONNECTION, "upgrade")
        .header(reqwest::header::UPGRADE, PROTOCOL)
        .send()
        .await
        .map_err(|error| error.to_string())?;
    if response.status() != reqwest::StatusCode::SWITCHING_PROTOCOLS {
        return Err(format!("the host answered {}", response.status()));
    }
    response.upgrade().await.map_err(|error| error.to_string())
}

/// Waits until the host takes the attendee's idle connection `io`: the
/// connection, and the machine the host asked for.
pub async fn taken<S: AsyncRead + AsyncWrite + Unpin>(
    io: S,
) -> std::io::Result<(BufReader<S>, String)> {
    let mut io = BufReader::new(io);
    let machine = read_line(&mut io).await?;
    Ok((io, machine))
}

/// Carries a taken connection to the SSH port of the machine it asked for,
/// with that machine's host keys, until either side closes. `None` is a
/// machine the attendee does not run, and is refused.
pub async fn carry<S: AsyncRead + AsyncWrite + Unpin>(
    mut io: BufReader<S>,
    machine: Option<(u16, Vec<String>)>,
) -> std::io::Result<()> {
    let Some((port, keys)) = machine else {
        io.get_mut().write_all(b"\n").await?;
        return Ok(());
    };
    let mut ssh = tokio::net::TcpStream::connect(("127.0.0.1", port)).await?;
    io.get_mut()
        .write_all(format!("{}\n", keys.join("\t")).as_bytes())
        .await?;
    tokio::io::copy_bidirectional(&mut io, &mut ssh).await?;
    Ok(())
}

/// [`taken`], then [`carry`] to what `find` says the machine is.
pub async fn serve<S: AsyncRead + AsyncWrite + Unpin>(
    io: S,
    find: impl FnOnce(&str) -> Option<(u16, Vec<String>)>,
) -> std::io::Result<()> {
    let (io, machine) = taken(io).await?;
    carry(io, find(&machine)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn the_attendee_carries_bytes_to_the_machine_it_names() {
        let ssh = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let port = ssh.local_addr().expect("address").port();
        tokio::spawn(async move {
            let (mut guest, _) = ssh.accept().await.expect("accept");
            guest.write_all(b"SSH-2.0-guest\r\n").await.expect("write");
        });
        let (host, attendee) = tokio::io::duplex(1024);
        tokio::spawn(serve(attendee, move |machine| {
            (machine == "web").then(|| {
                (
                    port,
                    vec!["ssh-ed25519 AAAA one".into(), "ssh-rsa BBBB two".into()],
                )
            })
        }));
        let mut host = BufReader::new(host);
        host.get_mut().write_all(b"web\n").await.expect("ask");
        assert_eq!(
            read_line(&mut host).await.expect("keys"),
            "ssh-ed25519 AAAA one\tssh-rsa BBBB two"
        );
        let mut banner = [0u8; 15];
        host.read_exact(&mut banner).await.expect("banner");
        assert_eq!(&banner, b"SSH-2.0-guest\r\n");

        // A machine the attendee does not run is refused, whatever the host asks.
        let (host, attendee) = tokio::io::duplex(1024);
        tokio::spawn(serve(attendee, |_| None));
        let mut host = BufReader::new(host);
        host.get_mut()
            .write_all(b"127.0.0.1:22\n")
            .await
            .expect("ask");
        assert_eq!(read_line(&mut host).await.expect("refusal"), "");
    }
}
