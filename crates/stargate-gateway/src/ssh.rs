use std::{borrow::Cow, collections::HashMap, net::SocketAddr, sync::Arc, time::Duration};

use anyhow::Context;
use russh::{
    ChannelId, Disconnect, MethodKind, MethodSet, Preferred, cipher, compression, kex,
    keys::ssh_key::Algorithm,
    mac,
    server::{self, Auth, Msg, Server as _, Session},
};
use stargate_core::{SessionKind, StoredTerminalRoute};

use crate::{
    GatewayState, SessionLease,
    outbound::{
        BridgeEvent, ExecBridgeControl, PtyBridgeControl, PtyBridgeOptions, spawn_exec_bridge,
        spawn_pty_bridge,
    },
};

const OUTPUT_WRITE_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Clone)]
pub struct SshProxyServer {
    state: GatewayState,
}

pub struct SshConnection {
    state: GatewayState,
    peer_addr: Option<SocketAddr>,
    route: Option<StoredTerminalRoute>,
    route_admission: Option<SessionLease>,
    connection_lease: Option<SessionLease>,
    channels: HashMap<ChannelId, ChannelState>,
}

enum ChannelState {
    Pending {
        pty: Option<PtySpec>,
        output: Arc<russh::ChannelWriteHalf<Msg>>,
    },
    Active(ActiveBridge),
}

#[derive(Clone)]
struct PtySpec {
    term: String,
    cols: u16,
    rows: u16,
}

enum BridgeController {
    Exec(ExecBridgeControl),
    Pty(PtyBridgeControl),
}

struct ActiveBridge {
    controller: BridgeController,
    _lease: SessionLease,
}

pub async fn run_public_ssh_server(
    state: GatewayState,
    listener: tokio::net::TcpListener,
    host_key: russh::keys::PrivateKey,
) -> anyhow::Result<()> {
    let bind = listener
        .local_addr()
        .context("failed to read public ssh listener address")?;
    let mut config = server_config();
    config.keys.push(host_key);
    let config = Arc::new(config);
    let mut server = SshProxyServer { state };
    server
        .run_on_socket(config, &listener)
        .await
        .with_context(|| format!("public ssh server failed on {bind}"))?;
    Ok(())
}

impl server::Server for SshProxyServer {
    type Handler = SshConnection;

    fn new_client(&mut self, peer_addr: Option<SocketAddr>) -> Self::Handler {
        tracing::info!(event = "security.ssh_connection", client_address = ?peer_addr, "SSH connection opened");
        SshConnection {
            state: self.state.clone(),
            peer_addr,
            route: None,
            route_admission: None,
            connection_lease: None,
            channels: HashMap::new(),
        }
    }

    fn handle_session_error(&mut self, error: <Self::Handler as server::Handler>::Error) {
        tracing::warn!(error = %error, "ssh session error");
    }
}

impl server::Handler for SshConnection {
    type Error = anyhow::Error;

    async fn auth_publickey_offered(
        &mut self,
        user: &str,
        offer: server::PublicKeyOffer<'_>,
    ) -> Result<Auth, Self::Error> {
        let public_key = offer.public_key;
        self.clear_route_authorization();
        let Some((route, admission)) = self.load_route_with_admission(user).await? else {
            return Ok(self.reject_key(user, public_key, "route_unavailable"));
        };
        let Some(target) = route.ready_target() else {
            return Ok(self.reject_key(user, public_key, "route_unavailable"));
        };
        if !stargate_core::allows_client_public_key(target, public_key)? {
            return Ok(self.reject_key(user, public_key, "key_not_allowed"));
        }
        if admission.token().is_cancelled() {
            return Ok(self.reject_key(user, public_key, "route_revoked"));
        }
        self.route = Some(route);
        self.route_admission = Some(admission);
        Ok(Auth::Accept)
    }

    #[tracing::instrument(name = "ssh.authenticate", skip_all)]
    async fn auth_publickey(
        &mut self,
        user: &str,
        key: server::VerifiedPublicKey<'_>,
    ) -> Result<Auth, Self::Error> {
        let public_key = key.public_key;
        let (route, admission) = match (self.route.clone(), self.route_admission.as_ref()) {
            (Some(route), Some(admission))
                if route.route_username == user && !admission.token().is_cancelled() =>
            {
                (route, None)
            }
            _ => {
                self.clear_route_authorization();
                let Some((route, admission)) = self.load_route_with_admission(user).await? else {
                    return Ok(self.reject_key(user, public_key, "route_unavailable"));
                };
                (route, Some(admission))
            }
        };
        let Some(target) = route.ready_target() else {
            return Ok(self.reject_key(user, public_key, "route_unavailable"));
        };
        if !stargate_core::allows_client_public_key(target, public_key)? {
            return Ok(self.reject_key(user, public_key, "key_not_allowed"));
        }
        if let Some(admission) = admission {
            if admission.token().is_cancelled() {
                return Ok(self.reject_key(user, public_key, "route_revoked"));
            }
            self.route_admission = Some(admission);
        }
        if self
            .route_admission
            .as_ref()
            .is_none_or(|lease| lease.token().is_cancelled())
        {
            return Ok(self.reject_key(user, public_key, "route_revoked"));
        }
        self.route = Some(route);
        Ok(Auth::Accept)
    }

    async fn auth_succeeded(&mut self, session: &mut Session) -> Result<(), Self::Error> {
        let Some(route) = self.route.as_ref() else {
            session.disconnect(Disconnect::ByApplication, "route unavailable", "en-US")?;
            return Ok(());
        };
        let Some(admission) = self.route_admission.as_ref() else {
            session.disconnect(Disconnect::ByApplication, "route unavailable", "en-US")?;
            return Ok(());
        };
        if admission.token().is_cancelled() || route.is_expired_at(time::OffsetDateTime::now_utc())
        {
            session.disconnect(Disconnect::ByApplication, "route revoked", "en-US")?;
            return Ok(());
        }

        // Keep the pre-lookup admission registered until the connection lease
        // (which owns a disconnect handle) is visible in the same registry.
        // Route deletion therefore catches one of the two entries throughout
        // the auth-to-channel transition.
        let Some(connection_lease) =
            admission.register_child(SessionKind::NativeSsh, Some(session.handle()))
        else {
            session.disconnect(Disconnect::ByApplication, "route revoked", "en-US")?;
            return Ok(());
        };
        if admission.token().is_cancelled() || connection_lease.token().is_cancelled() {
            connection_lease.terminate();
            session.disconnect(Disconnect::ByApplication, "route revoked", "en-US")?;
            return Ok(());
        }
        self.connection_lease = Some(connection_lease);
        self.route_admission = None;
        tracing::info!(
            event = "security.ssh_authenticated", outcome = "accepted",
            client_address = ?self.peer_addr, route_username = %route.route_username,
            "SSH authentication accepted"
        );
        Ok(())
    }

    #[tracing::instrument(name = "ssh.open_channel", skip_all)]
    async fn channel_open_session(
        &mut self,
        channel: russh::Channel<Msg>,
        reply: server::ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        if !self.connection_route_is_active() {
            reply
                .reject(russh::ChannelOpenFailure::AdministrativelyProhibited)
                .await;
            return Ok(());
        }
        if !self.channels.is_empty() {
            reply
                .reject(russh::ChannelOpenFailure::ResourceShortage)
                .await;
            return Ok(());
        }
        let id = channel.id();
        let (_, output) = channel.split();
        self.channels.insert(
            id,
            ChannelState::Pending {
                pty: None,
                output: Arc::new(output),
            },
        );
        reply.accept().await;
        Ok(())
    }

    async fn pty_request(
        &mut self,
        channel: ChannelId,
        term: &str,
        col_width: u32,
        row_height: u32,
        _pix_width: u32,
        _pix_height: u32,
        _modes: &[(russh::Pty, u32)],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        let state = self
            .channels
            .get_mut(&channel)
            .ok_or_else(|| anyhow::anyhow!("channel {channel:?} not found"))?;
        match state {
            ChannelState::Pending { pty, .. } => {
                *pty = Some(PtySpec {
                    term: term.to_owned(),
                    cols: col_width as u16,
                    rows: row_height as u16,
                });
                session.channel_success(channel)?;
            }
            ChannelState::Active(active) => {
                if let BridgeController::Pty(controller) = &active.controller {
                    controller.resize(col_width as u16, row_height as u16).await;
                    session.channel_success(channel)?;
                } else {
                    session.channel_failure(channel)?;
                }
            }
        }
        Ok(())
    }

    #[tracing::instrument(name = "ssh.open_shell", skip_all)]
    async fn shell_request(
        &mut self,
        channel: ChannelId,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        if !self.connection_route_is_active() {
            session.channel_failure(channel)?;
            session.close(channel)?;
            return Ok(());
        }
        let route = self
            .route
            .clone()
            .ok_or_else(|| anyhow::anyhow!("route missing for shell request"))?;
        let pty = self.pty_for(channel);
        let Some(output) = self.pending_output(channel) else {
            session.channel_failure(channel)?;
            return Ok(());
        };
        let handle = session.handle();
        let Some(connection) = self.connection_lease.as_ref() else {
            session.channel_failure(channel)?;
            session.close(channel)?;
            return Ok(());
        };
        let Some(lease) = connection.register_child(SessionKind::NativeSsh, Some(handle.clone()))
        else {
            session.channel_failure(channel)?;
            session.close(channel)?;
            return Ok(());
        };
        if lease.token().is_cancelled() {
            session.channel_failure(channel)?;
            session.close(channel)?;
            return Ok(());
        }
        let (controller, events) = spawn_pty_bridge(
            self.state.host_relays.clone(),
            &self.state.run_mirrors,
            route,
            PtyBridgeOptions {
                term: pty.term,
                cols: pty.cols,
                rows: pty.rows,
                command: None,
            },
            lease.token(),
        )?;
        tokio::spawn(forward_bridge_events(output, events, lease.token()));
        self.channels.insert(
            channel,
            ChannelState::Active(ActiveBridge {
                controller: BridgeController::Pty(controller),
                _lease: lease,
            }),
        );
        session.channel_success(channel)?;
        Ok(())
    }

    #[tracing::instrument(name = "ssh.exec", skip_all)]
    async fn exec_request(
        &mut self,
        channel: ChannelId,
        data: &[u8],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        if !self.connection_route_is_active() {
            session.channel_failure(channel)?;
            session.close(channel)?;
            return Ok(());
        }
        let route = self
            .route
            .clone()
            .ok_or_else(|| anyhow::anyhow!("route missing for exec request"))?;
        let command = std::str::from_utf8(data)?.to_owned();
        let Some(output) = self.pending_output(channel) else {
            session.channel_failure(channel)?;
            return Ok(());
        };
        let handle = session.handle();
        let Some(connection) = self.connection_lease.as_ref() else {
            session.channel_failure(channel)?;
            session.close(channel)?;
            return Ok(());
        };
        let Some(lease) = connection.register_child(SessionKind::NativeSsh, Some(handle.clone()))
        else {
            session.channel_failure(channel)?;
            session.close(channel)?;
            return Ok(());
        };
        if lease.token().is_cancelled() {
            session.channel_failure(channel)?;
            session.close(channel)?;
            return Ok(());
        }

        let active = if let Some(pty) = self.channels.get(&channel).and_then(|state| match state {
            ChannelState::Pending { pty, .. } => pty.clone(),
            ChannelState::Active(_) => None,
        }) {
            let (controller, events) = spawn_pty_bridge(
                self.state.host_relays.clone(),
                &self.state.run_mirrors,
                route,
                PtyBridgeOptions {
                    term: pty.term,
                    cols: pty.cols,
                    rows: pty.rows,
                    command: Some(command),
                },
                lease.token(),
            )?;
            tokio::spawn(forward_bridge_events(output, events, lease.token()));
            ActiveBridge {
                controller: BridgeController::Pty(controller),
                _lease: lease,
            }
        } else {
            let (controller, events) = spawn_exec_bridge(
                self.state.host_relays.clone(),
                route,
                command,
                lease.token(),
            )?;
            tokio::spawn(forward_bridge_events(output, events, lease.token()));
            ActiveBridge {
                controller: BridgeController::Exec(controller),
                _lease: lease,
            }
        };

        self.channels.insert(channel, ChannelState::Active(active));
        session.channel_success(channel)?;
        Ok(())
    }

    async fn data(
        &mut self,
        channel: ChannelId,
        data: &[u8],
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        if let Some(ChannelState::Active(active)) = self.channels.get(&channel) {
            match &active.controller {
                BridgeController::Exec(controller) => controller.send_input(data.to_vec()).await,
                BridgeController::Pty(controller) => controller.send_input(data.to_vec()).await,
            }
        }
        Ok(())
    }

    async fn channel_eof(
        &mut self,
        channel: ChannelId,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        if let Some(ChannelState::Active(active)) = self.channels.get(&channel) {
            match &active.controller {
                BridgeController::Exec(controller) => controller.send_eof().await,
                BridgeController::Pty(controller) => controller.send_eof().await,
            }
        }
        Ok(())
    }

    async fn channel_close(
        &mut self,
        channel: ChannelId,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        if let Some(ChannelState::Active(active)) = self.channels.remove(&channel) {
            match active.controller {
                BridgeController::Exec(controller) => controller.terminate(),
                BridgeController::Pty(controller) => controller.terminate(),
            }
        }
        Ok(())
    }

    async fn window_change_request(
        &mut self,
        channel: ChannelId,
        col_width: u32,
        row_height: u32,
        _pix_width: u32,
        _pix_height: u32,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        if let Some(ChannelState::Active(active)) = self.channels.get(&channel)
            && let BridgeController::Pty(controller) = &active.controller
        {
            controller.resize(col_width as u16, row_height as u16).await;
        }
        Ok(())
    }

    async fn env_request(
        &mut self,
        _channel: ChannelId,
        _variable_name: &str,
        _variable_value: &str,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        Ok(())
    }
}

impl SshConnection {
    fn reject_key(
        &self,
        username: &str,
        key: &russh::keys::ssh_key::PublicKey,
        reason: &'static str,
    ) -> Auth {
        // Record only a bounded route name and public-key fingerprint. Never
        // record key material, commands, environment values, or terminal data.
        let route_username = if username.len() <= 128
            && username
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
        {
            username
        } else {
            "[invalid]"
        };
        tracing::warn!(
            event = "security.ssh_auth_rejected", outcome = "rejected", reason,
            client_address = ?self.peer_addr, route_username,
            key_fingerprint = %key.fingerprint(russh::keys::ssh_key::HashAlg::Sha256),
            "SSH authentication rejected"
        );
        Auth::reject()
    }

    async fn load_route_with_admission(
        &self,
        username: &str,
    ) -> anyhow::Result<Option<(StoredTerminalRoute, SessionLease)>> {
        // Coordinate the admission with terminal-route replacement. Without
        // this, a new-key client can register under the old session generation
        // after the route upsert but before replacement revokes that generation.
        // Key verification happens after this scope, so the mutation lock is
        // held only for the registry admission and SQLite lookup.
        let (route, admission) = {
            let _terminal_route_mutation = self.state.terminal_route_mutation.lock().await;
            let admission =
                self.state
                    .sessions
                    .register(username.to_owned(), SessionKind::NativeSsh, None);
            let cancel = admission.token();
            let route = tokio::select! {
                _ = cancel.cancelled() => None,
                route = self.state.store.get_route(username) => route?,
            };
            (route, admission)
        };
        let cancel = admission.token();
        let Some(route) = route else {
            return Ok(None);
        };
        if cancel.is_cancelled() || route.is_expired_at(time::OffsetDateTime::now_utc()) {
            return Ok(None);
        }
        Ok(Some((route, admission)))
    }

    fn clear_route_authorization(&mut self) {
        self.route = None;
        self.route_admission = None;
        self.connection_lease = None;
    }

    fn connection_route_is_active(&self) -> bool {
        self.route.as_ref().is_some_and(|route| {
            !route.is_expired_at(time::OffsetDateTime::now_utc())
                && self
                    .connection_lease
                    .as_ref()
                    .is_some_and(|lease| !lease.token().is_cancelled())
        })
    }

    fn pending_output(&self, channel: ChannelId) -> Option<Arc<russh::ChannelWriteHalf<Msg>>> {
        match self.channels.get(&channel) {
            Some(ChannelState::Pending { output, .. }) => Some(output.clone()),
            _ => None,
        }
    }

    fn pty_for(&self, channel: ChannelId) -> PtySpec {
        match self.channels.get(&channel) {
            Some(ChannelState::Pending { pty: Some(pty), .. }) => pty.clone(),
            _ => PtySpec {
                term: "xterm-256color".to_owned(),
                cols: 80,
                rows: 24,
            },
        }
    }
}

fn server_config() -> russh::server::Config {
    let mut config = russh::server::Config {
        server_id: russh::SshId::Standard("SSH-2.0-Stargate".into()),
        methods: MethodSet::from(&[MethodKind::PublicKey][..]),
        auth_rejection_time: Duration::from_millis(500),
        auth_rejection_time_initial: Some(Duration::from_millis(500)),
        // russh enforces this since 0.64 and counts the client's initial
        // `none` probe and every key it offers, so a profile-key user whose
        // agent holds other keys needs OpenSSH's own MaxAuthTries default.
        max_auth_attempts: 6,
        inactivity_timeout: Some(Duration::from_secs(300)),
        keepalive_interval: Some(Duration::from_secs(30)),
        keepalive_max: 2,
        nodelay: true,
        ..Default::default()
    };
    config.preferred = Preferred {
        // Post-quantum hybrid only: clients need OpenSSH 9.9 or newer.
        kex: Cow::Borrowed(&[kex::MLKEM768X25519_SHA256]),
        key: Cow::Borrowed(&[Algorithm::Ed25519]),
        // Host certificates stay off: clients pin the plain host key.
        host_key_certificates: Cow::Borrowed(&[]),
        cipher: Cow::Borrowed(&[cipher::CHACHA20_POLY1305, cipher::AES_256_GCM]),
        mac: Cow::Borrowed(&[mac::HMAC_SHA512_ETM, mac::HMAC_SHA256_ETM]),
        compression: Cow::Borrowed(&[compression::NONE]),
    };
    config
}

async fn forward_bridge_events(
    output: Arc<russh::ChannelWriteHalf<Msg>>,
    mut events: tokio::sync::mpsc::Receiver<BridgeEvent>,
    cancel: tokio_util::sync::CancellationToken,
) {
    loop {
        let event = tokio::select! {
            biased;
            _ = cancel.cancelled() => break,
            event = events.recv() => match event {
                Some(event) => event,
                None => break,
            },
        };
        let exiting = matches!(event, BridgeEvent::Exit(_));
        // Handle::data bypasses the peer's window and grows russh's pending
        // queue. The channel writer reserves window space before each send.
        let send = async {
            match event {
                BridgeEvent::Stdout(data) => output.data_bytes(data).await,
                BridgeEvent::Stderr(data) => output.extended_data_bytes(1, data).await,
                BridgeEvent::Exit(status) => output.exit_status(status).await,
            }
        };
        let sent = tokio::select! {
            biased;
            _ = cancel.cancelled() => break,
            result = tokio::time::timeout(OUTPUT_WRITE_TIMEOUT, send) => matches!(result, Ok(Ok(()))),
        };
        if !sent || exiting {
            break;
        }
    }
    cancel.cancel();
    let _ = tokio::time::timeout(OUTPUT_WRITE_TIMEOUT, output.close()).await;
}

#[cfg(test)]
mod tests {
    use std::{collections::HashMap, net::SocketAddr, task::Poll};

    use futures_util::poll;
    use stargate_core::{
        AdminAuthSettings, RouteMetadata, SessionKind, StoredTarget, StoredTerminalRoute,
        TerminalSessionMode, TerminalTarget, TerminalTokenSettings, WebSettings,
    };
    use time::OffsetDateTime;

    use super::SshConnection;
    use crate::{GatewayState, SqliteRouteStore};

    const FIRST_KEY: &str =
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBklzf1Qy77LwsjmDlGvCAhBpCkhpti25927fAnOMEIR";
    const SECOND_KEY: &str =
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA8ax6Yk1ZMSRpAkk8cIriNXtVufy6mxst2stQk66n+d";

    #[tokio::test]
    async fn native_admission_waits_for_route_rotation_before_registering() -> anyhow::Result<()> {
        let (_temp_dir, state) = test_gateway_state().await?;
        state.store.upsert_route(test_route(FIRST_KEY)).await?;
        let connection = SshConnection {
            state: state.clone(),
            peer_addr: None,
            route: None,
            route_admission: None,
            connection_lease: None,
            channels: HashMap::new(),
        };

        // Hold the exact lock used by replacement. A pre-fix admission would
        // already register in generation zero while this future is polled.
        // Rotate before releasing it, then require the admission to observe
        // the new route and its new, live session generation.
        let held = state.terminal_route_mutation.lock().await;
        let mut admission = Box::pin(connection.load_route_with_admission("run-01-web"));
        assert!(matches!(poll!(admission.as_mut()), Poll::Pending));
        state.store.upsert_route(test_route(SECOND_KEY)).await?;
        state.sessions.terminate_username("run-01-web").await;
        drop(held);

        let Some((route, lease)) = admission.await? else {
            anyhow::bail!("admission was cancelled by the rotation it waited for");
        };
        assert_eq!(
            route
                .ready_target()
                .expect("native route carries a target")
                .authorized_client_public_keys_openssh,
            vec![SECOND_KEY.to_owned()]
        );
        assert!(
            !lease.token().is_cancelled(),
            "new-key admission was registered in the old cancelled generation"
        );
        assert!(
            lease.register_child(SessionKind::NativeSsh, None).is_some(),
            "new-key admission could not create a bridge in the current generation"
        );
        Ok(())
    }

    fn test_route(key: &str) -> StoredTerminalRoute {
        let now = OffsetDateTime::now_utc();
        StoredTerminalRoute {
            route_username: "run-01-web".to_owned(),
            generation: "exec-01:7".to_owned(),
            expires_at: now + time::Duration::hours(1),
            mode: TerminalSessionMode::Native,
            metadata: RouteMetadata {
                host_id: "host-01".to_owned(),
                run_id: "run-01".to_owned(),
                vm_id: "vm-01".to_owned(),
                user_id: "user-01".to_owned(),
            },
            target: StoredTarget::Active {
                attachment_id: "attachment-01".to_owned(),
                target: TerminalTarget {
                    username: "ubuntu".to_owned(),
                    transport: stargate_core::SshTargetTransport::Direct {
                        host: "127.0.0.1".to_owned(),
                        port: 22,
                    },
                    host_key_openssh: "target-host-key".to_owned(),
                    private_key_openssh: "target-private-key".to_owned(),
                    authorized_client_public_keys_openssh: vec![key.to_owned()],
                },
            },
            created_at: now,
            updated_at: now,
        }
    }

    async fn test_gateway_state() -> anyhow::Result<(tempfile::TempDir, GatewayState)> {
        let temp_dir = tempfile::tempdir()?;
        let store = SqliteRouteStore::connect(temp_dir.path().join("stargate.db")).await?;
        let mut rng = russh::keys::key::safe_rng();
        let public_host_key =
            russh::keys::PrivateKey::random(&mut rng, russh::keys::ssh_key::Algorithm::Ed25519)?;
        let web = WebSettings {
            bind: "127.0.0.1:0".parse::<SocketAddr>()?,
            public_base_url: "https://stargate.example.test".parse()?,
            public_ssh_host: "stargate.example.test".to_owned(),
            public_ssh_port: 22,
            allowed_origins: vec!["https://intar.example.test".to_owned()],
            workspace_app_base_domain: None,
            workspace_app_bootstrap_ttl_seconds: 60,
            workspace_app_session_ttl_seconds: 60,
        };
        let state = GatewayState::new(
            store,
            AdminAuthSettings {
                assertion_header: "x-stargate-admin-assertion".to_owned(),
                audience: "stargate-admin".to_owned(),
                issuer: "https://issuer.example.test".to_owned(),
                jwks_url: None,
                hs256_secret: Some("test-secret".to_owned()),
            },
            &web,
            public_host_key.public_key().clone(),
            TerminalTokenSettings {
                issuer: "stargate".to_owned(),
                audience: "stargate-terminal".to_owned(),
                hs256_secret: "terminal-secret".to_owned(),
            },
        )?;
        Ok((temp_dir, state))
    }
}
