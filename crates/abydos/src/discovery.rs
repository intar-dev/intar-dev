//! Finding workshop hosts on the local network. The invite code carries no
//! address: an attendee broadcasts a question on [`PORT`], every host in the
//! room answers with its server's port, and the attendee tries each answer
//! until one shows the pinned certificate. A guest network that keeps
//! devices apart drops the broadcast, and the host's server with it.

use std::net::{Ipv4Addr, SocketAddr};
use std::time::Duration;

use tokio::net::UdpSocket;

/// The UDP port hosts listen on for questions.
pub const PORT: u16 = 47_652;
const QUESTION: &[u8] = b"intar-workshop?1";
const ANSWER: &str = "intar-workshop!1 ";
/// The most servers one question collects, and from one address. Each is
/// tried at once, so a forged answer costs a try, not the real host's
/// place; past the caps answers are noise, or someone answering to crowd
/// the real host out, and the host's address can still be typed.
const MAX_FOUND: usize = 64;
const MAX_PER_ADDRESS: usize = 4;

/// Answers every question on `socket` with `server_port` until the socket
/// fails. The host binds `socket` to `0.0.0.0:PORT`.
pub async fn answer(socket: UdpSocket, server_port: u16) -> std::io::Result<()> {
    let reply = format!("{ANSWER}{server_port}");
    let mut buffer = [0u8; 64];
    loop {
        let (length, from) = socket.recv_from(&mut buffer).await?;
        if buffer.get(..length) == Some(QUESTION) {
            // An answer that does not arrive is asked again.
            let _ = socket.send_to(reply.as_bytes(), from).await;
        }
    }
}

/// Asks the network for hosts and collects the servers that answer within
/// `wait`: at most [`MAX_PER_ADDRESS`] per address and [`MAX_FOUND`] in all. `to` is where the question goes: the broadcast address
/// and [`PORT`] in the app, a loopback port in tests.
pub async fn ask(to: SocketAddr, wait: Duration) -> std::io::Result<Vec<SocketAddr>> {
    let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).await?;
    socket.set_broadcast(true)?;
    let mut found = Vec::new();
    let deadline = tokio::time::Instant::now() + wait;
    // Asked three times across the wait: a broadcast is easily dropped.
    let mut next_ask = tokio::time::Instant::now();
    let mut buffer = [0u8; 64];
    loop {
        if tokio::time::Instant::now() >= next_ask {
            socket.send_to(QUESTION, to).await?;
            next_ask += wait / 3;
        }
        let until = deadline.min(next_ask);
        match tokio::time::timeout_at(until, socket.recv_from(&mut buffer)).await {
            Ok(Ok((length, from))) => {
                let port = std::str::from_utf8(buffer.get(..length).unwrap_or_default())
                    .ok()
                    .and_then(|text| text.strip_prefix(ANSWER))
                    .and_then(|port| port.parse::<u16>().ok());
                let server = port.map(|port| SocketAddr::new(from.ip(), port));
                let from_there = |found: &[SocketAddr]| {
                    found.iter().filter(|known| known.ip() == from.ip()).count()
                };
                if let Some(server) = server
                    && !found.contains(&server)
                    && found.len() < MAX_FOUND
                    && from_there(&found) < MAX_PER_ADDRESS
                {
                    found.push(server);
                }
            }
            Ok(Err(error)) => return Err(error),
            Err(_) if tokio::time::Instant::now() >= deadline => return Ok(found),
            Err(_) => {}
        }
    }
}

/// Where the app asks: every device on the local network.
pub fn broadcast() -> SocketAddr {
    SocketAddr::new(Ipv4Addr::BROADCAST.into(), PORT)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn an_attendee_finds_the_hosts_server() {
        let host = UdpSocket::bind(("127.0.0.1", 0)).await.expect("bind");
        let at = host.local_addr().expect("address");
        tokio::spawn(answer(host, 8443));
        let found = ask(at, Duration::from_millis(300)).await.expect("ask");
        assert_eq!(found, vec![SocketAddr::new(at.ip(), 8443)]);
        // A forged answer from the host's address does not hide the real
        // one; one address cannot crowd out the rest.
        let host = UdpSocket::bind(("127.0.0.1", 0)).await.expect("bind");
        let at = host.local_addr().expect("address");
        tokio::spawn(async move {
            let mut buffer = [0u8; 64];
            while let Ok((_, from)) = host.recv_from(&mut buffer).await {
                for port in [1, 2, 3, 4, 5, 6] {
                    let _ = host
                        .send_to(format!("{ANSWER}{port}").as_bytes(), from)
                        .await;
                }
            }
        });
        let found = ask(at, Duration::from_millis(300)).await.expect("ask");
        assert_eq!(
            found,
            [1, 2, 3, 4].map(|port| SocketAddr::new(at.ip(), port))
        );
        // Nobody answering is an empty room, not an error.
        let silent = UdpSocket::bind(("127.0.0.1", 0)).await.expect("bind");
        let quiet = ask(
            silent.local_addr().expect("address"),
            Duration::from_millis(150),
        )
        .await
        .expect("ask");
        assert!(quiet.is_empty());
    }
}
