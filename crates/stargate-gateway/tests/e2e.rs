#[path = "support/native_output.rs"]
mod native_output;
#[path = "support/relay_wss.rs"]
mod relay_wss;
use std::{
    borrow::Cow,
    collections::HashSet,
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use anyhow::{Context, Result};
use axum::{
    Router,
    extract::ws::WebSocketUpgrade,
    http::{HeaderMap, HeaderValue, header},
    response::{IntoResponse, Response},
    routing::get,
};
use futures_util::{SinkExt, StreamExt};
use jsonwebtoken::{Algorithm, EncodingKey, Header, encode};
use russh::{
    Channel, ChannelId, ChannelMsg, ChannelOpenFailure, Preferred, cipher, client, compression,
    kex,
    keys::{
        PrivateKeyWithHashAlg,
        ssh_key::{Algorithm as SshAlgorithm, EcdsaCurve},
    },
    mac,
    server::{self, Auth, Msg, Server as _, Session},
};
use serde::Serialize;
use stargate_core::{
    ActivateTerminalTargetRequest, AdminAuthSettings, IssueTerminalSessionRequest,
    IssueTerminalSessionResponse, IssueWorkspaceAppSessionRequest,
    IssueWorkspaceAppSessionResponse, NativeTerminalAuthMode, RouteMetadata, RunMirrorRequest,
    ShareEventCode, ShareIngestMessage, StageTerminalTargetRequest, StageTerminalTargetResponse,
    TerminalSessionMode, TerminalTarget, TerminalTargetState, TerminalTokenSettings, WebSettings,
    WorkspaceAppMetadata, WorkspaceAppProtocol,
};
use stargate_gateway::{
    GatewayState, SqliteRouteStore, build_admin_router, build_public_router, run_public_ssh_server,
};
use tempfile::TempDir;
use time::OffsetDateTime;
use tokio::net::TcpListener as TokioTcpListener;
use tokio::sync::Barrier;
use tokio_tungstenite::{
    WebSocketStream, connect_async,
    tungstenite::{Message, client::IntoClientRequest},
};

#[tokio::test]
async fn issue_native_terminal_session_happy_path() -> Result<()> {
    let harness = Harness::start().await?;
    let session = harness.issue_native_terminal_session(true).await?;
    let native = session.native.context("missing native session bundle")?;

    assert_eq!(native.username, harness.route_username);
    assert_eq!(native.auth_mode, NativeTerminalAuthMode::ProfileKeys);
    assert_eq!(native.authorized_key_count, 1);
    assert_eq!(native.ssh_host, "127.0.0.1");
    assert_eq!(native.ssh_port, harness.public_ssh_addr.port());
    assert_eq!(
        native.public_host_key_openssh,
        harness.public_host_public.to_openssh()?
    );

    harness.shutdown().await
}

#[tokio::test]
async fn issue_native_terminal_session_rejects_missing_profile_keys() -> Result<()> {
    let harness = Harness::start().await?;
    let response = harness
        .issue_terminal_session_raw(TerminalSessionMode::Native, Vec::new())
        .await?;

    assert_eq!(response.status(), reqwest::StatusCode::UNPROCESSABLE_ENTITY);

    Ok(())
}

#[tokio::test]
async fn public_ssh_happy_path() -> Result<()> {
    let harness = Harness::start().await?;
    let output = harness.public_exec("hostname").await?;
    assert!(output.contains("exec:hostname"), "{output}");
    Ok(())
}

#[tokio::test]
async fn public_ssh_profile_key_route_happy_path() -> Result<()> {
    let harness = Harness::start().await?;
    let output = harness.public_exec_with_profile_key("hostname").await?;
    assert!(output.contains("exec:hostname"), "{output}");
    Ok(())
}

/// Stargate offers only the post-quantum hybrid key exchange; a client that
/// knows nothing newer than curve25519 never reaches authentication.
#[tokio::test]
async fn public_ssh_refuses_classic_key_exchange() -> Result<()> {
    let harness = Harness::start().await?;
    let config = client::Config {
        preferred: Preferred {
            kex: Cow::Borrowed(&[kex::CURVE25519, kex::CURVE25519_PRE_RFC_8731]),
            ..Preferred::DEFAULT
        },
        ..Default::default()
    };
    let refused = match russh::client::connect(
        Arc::new(config),
        harness.public_ssh_addr,
        TestClient {
            expected_server_key: harness.public_host_public.clone(),
        },
    )
    .await
    {
        Err(_) => true,
        Ok(mut session) => session.authenticate_none("probe").await.is_err(),
    };
    assert!(refused, "a curve25519-only client got past key exchange");
    Ok(())
}

/// OpenSSH probes `none`, then offers each agent key in turn. Keys the route
/// does not know must not lock out the one it does.
#[tokio::test]
async fn public_ssh_accepts_the_route_key_after_other_keys() -> Result<()> {
    let harness = Harness::start().await?;
    harness.assert_route_key_accepted_after_other_keys().await
}

#[tokio::test]
async fn native_session_reissue_with_same_key_keeps_existing_ssh_connection() -> Result<()> {
    let harness = Harness::start().await?;
    harness
        .assert_native_reissue_with_same_key_keeps_existing_ssh_connection()
        .await?;
    Ok(())
}

#[tokio::test]
async fn native_session_reissue_with_new_key_revokes_old_ssh_connection() -> Result<()> {
    let harness = Harness::start().await?;
    harness
        .assert_native_reissue_with_new_key_revokes_old_ssh_connection()
        .await?;
    Ok(())
}

#[tokio::test]
async fn expired_native_route_reissue_with_new_key_revokes_old_ssh_connection() -> Result<()> {
    let harness = Harness::start().await?;
    harness
        .assert_expired_native_reissue_with_new_key_revokes_old_ssh_connection()
        .await?;
    Ok(())
}

#[tokio::test]
async fn malformed_prior_native_key_is_replaced_and_revoked() -> Result<()> {
    let harness = Harness::start().await?;
    harness
        .assert_malformed_prior_native_key_is_replaced_and_revoked()
        .await?;
    Ok(())
}

#[tokio::test]
async fn native_target_or_metadata_change_revokes_existing_ssh_connection() -> Result<()> {
    let harness = Harness::start().await?;
    harness
        .assert_native_target_or_metadata_change_revokes_existing_ssh_connection()
        .await?;
    Ok(())
}

#[tokio::test]
async fn native_and_browser_route_overwrites_revoke_existing_sessions() -> Result<()> {
    let harness = Harness::start().await?;
    harness
        .assert_native_and_browser_route_overwrites_revoke_existing_sessions()
        .await?;
    Ok(())
}

#[tokio::test]
async fn browser_terminal_happy_path() -> Result<()> {
    let harness = Harness::start().await?;
    let mut websocket = harness.open_browser_terminal().await?;

    browser_open_terminal(&mut websocket).await?;
    websocket
        .send(Message::Binary(b"hostname\n".to_vec().into()))
        .await?;

    let output = read_browser_output(&mut websocket, "hostname").await?;
    assert!(output.contains("hostname"), "{output}");

    websocket.close(None).await?;
    Ok(())
}

#[tokio::test]
async fn delete_route_terminates_public_ssh_session() -> Result<()> {
    let harness = Harness::start().await?;
    harness.assert_delete_terminates_public_session().await?;
    Ok(())
}

#[tokio::test]
async fn delete_route_between_native_auth_and_channel_revokes_session() -> Result<()> {
    let harness = Harness::start().await?;
    harness
        .assert_delete_between_native_auth_and_channel_revokes_session()
        .await?;
    Ok(())
}

#[tokio::test]
async fn delete_route_terminates_browser_terminal_session() -> Result<()> {
    let harness = Harness::start().await?;
    let mut websocket = harness.open_browser_terminal().await?;
    browser_open_terminal(&mut websocket).await?;

    harness.delete_route().await?;

    let closed = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            match websocket.next().await {
                Some(Ok(Message::Close(_))) | None => return Ok::<(), anyhow::Error>(()),
                Some(Ok(_)) => continue,
                Some(Err(error)) => return Err(error.into()),
            }
        }
    })
    .await;
    assert!(
        closed.is_ok(),
        "browser terminal did not close after route deletion"
    );

    Ok(())
}

#[tokio::test]
async fn browser_terminal_closes_at_route_expiry() -> Result<()> {
    let harness = Harness::start().await?;
    let mut websocket = harness
        .open_browser_terminal_with_route_lifetime(Duration::from_secs(3))
        .await?;
    browser_open_terminal(&mut websocket).await?;

    assert_websocket_closes(&mut websocket, Duration::from_secs(5)).await?;
    Ok(())
}

/// The route name alone is not authorization. The control plane can replace a
/// route with the same name under a new generation, and a token that was
/// minted for the old generation must not open the replacement.
#[tokio::test]
async fn a_terminal_token_for_a_replaced_generation_is_refused() -> Result<()> {
    let harness = Harness::start().await?;
    let first_url = harness
        .issue_browser_terminal_url("exec-01:7", Duration::from_secs(60 * 60))
        .await?;
    // The control plane replaces the route for the same run and VM.
    let second_url = harness
        .issue_browser_terminal_url("exec-02:1", Duration::from_secs(60 * 60))
        .await?;

    assert_eq!(
        harness.browser_terminal_connect_status(&first_url).await?,
        401,
        "a token for the replaced generation opened the replacement route"
    );
    // The refused attempt must not hold the socket slot or a live lease for
    // the generation it was refused for, so the current token still connects.
    assert_eq!(
        harness.browser_terminal_connect_status(&second_url).await?,
        101,
        "the refused attempt kept the current generation from opening"
    );

    harness.shutdown().await
}

#[tokio::test]
async fn a_terminal_token_for_an_expired_route_is_refused() -> Result<()> {
    let harness = Harness::start().await?;
    let url = harness
        .issue_browser_terminal_url("exec-03:1", Duration::from_secs(2))
        .await?;

    tokio::time::sleep(Duration::from_secs(3)).await;

    assert_eq!(
        harness.browser_terminal_connect_status(&url).await?,
        401,
        "a token for an expired route opened a socket"
    );

    harness.shutdown().await
}

/// The whole point of the two phases. The target is staged FIRST and then a
/// browser socket asks for its terminal, which is the case that a single-phase
/// attach would dial on: the socket reads a route that already holds a target.
/// The gateway still does not touch the guest. Only the activation dials.
#[tokio::test]
async fn a_staged_target_does_not_dial_the_guest_until_activation() -> Result<()> {
    let harness = Harness::start().await?;
    let url = harness
        .issue_browser_terminal_url("exec-10:1", Duration::from_secs(60 * 60))
        .await?;

    // The control plane stages the target and has not activated it yet.
    let target = harness.terminal_target(Vec::new())?;
    let staged = harness
        .stage_terminal_target_for_generation(target.clone(), "exec-10:1")
        .await?;
    assert_eq!(staged.status(), reqwest::StatusCode::OK);
    let staged = staged.json::<StageTerminalTargetResponse>().await?;
    assert!(!staged.attachment_id.is_empty());

    // Now the browser connects and asks for its terminal. The route already
    // holds a target, so a staged target that were served as ready would dial
    // here, before the control plane activated anything.
    let mut websocket = harness.connect_browser_terminal(&url).await?;
    browser_request_terminal(&mut websocket).await?;

    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(
        harness.target_connections.load(Ordering::SeqCst),
        0,
        "the gateway dialled the guest from a staged target"
    );
    assert!(
        !websocket_has_ready(&mut websocket).await?,
        "the gateway reported ready before the activation"
    );

    // Activation is what opens the terminal.
    let activate = harness
        .activate_terminal_target_for_generation(&staged.attachment_id, "exec-10:1")
        .await?;
    assert_eq!(activate.status(), reqwest::StatusCode::NO_CONTENT);
    browser_wait_for_ready(&mut websocket).await?;

    // Positive control for the counter above: after activation the gateway
    // really does reach the guest, so the zero above was a real zero.
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(
        harness.target_connections.load(Ordering::SeqCst) >= 1,
        "the gateway never reached the guest after the activation"
    );

    websocket.close(None).await?;
    harness.shutdown().await
}

/// A stage that the control plane never activates can not be activated from a
/// stale identifier, and a revoked route can not be activated at all.
#[tokio::test]
async fn a_stale_attachment_id_can_not_activate_another_target() -> Result<()> {
    let harness = Harness::start().await?;
    harness
        .issue_browser_terminal_url("exec-11:1", Duration::from_secs(60 * 60))
        .await?;
    let first = harness
        .stage_terminal_target_for_generation(harness.terminal_target(Vec::new())?, "exec-11:1")
        .await?
        .json::<StageTerminalTargetResponse>()
        .await?;

    // A different target on the same route is a conflict: the staged target is
    // immutable, so a second stage can not swap it under the control plane.
    let target = harness.terminal_target(Vec::new())?;
    let mut other = target.clone();
    other.transport = stargate_core::SshTargetTransport::Direct {
        host: "127.0.0.2".into(),
        port: 22,
    };
    let conflict = harness.stage_terminal_target(other).await?;
    assert_eq!(conflict.status(), reqwest::StatusCode::CONFLICT);

    // The same target returns the same attachment, so a retry is safe.
    let repeat = harness
        .stage_terminal_target_for_generation(target, "exec-11:1")
        .await?
        .json::<StageTerminalTargetResponse>()
        .await?;
    assert_eq!(repeat.attachment_id, first.attachment_id);

    // Another identifier can not activate this route.
    let stale = harness
        .activate_terminal_target_for_generation(
            "00000000-0000-4000-8000-000000000000",
            "exec-11:1",
        )
        .await?;
    assert_eq!(stale.status(), reqwest::StatusCode::CONFLICT);

    assert_eq!(
        harness
            .activate_terminal_target_for_generation(&first.attachment_id, "exec-11:1")
            .await?
            .status(),
        reqwest::StatusCode::NO_CONTENT
    );
    // An exact repeat of the activation is idempotent.
    assert_eq!(
        harness
            .activate_terminal_target_for_generation(&first.attachment_id, "exec-11:1")
            .await?
            .status(),
        reqwest::StatusCode::NO_CONTENT
    );

    harness.shutdown().await
}

#[tokio::test]
async fn a_revoked_route_can_not_be_activated() -> Result<()> {
    let harness = Harness::start().await?;
    harness
        .issue_browser_terminal_url("exec-12:1", Duration::from_secs(60 * 60))
        .await?;
    let staged = harness
        .stage_terminal_target_for_generation(harness.terminal_target(Vec::new())?, "exec-12:1")
        .await?
        .json::<StageTerminalTargetResponse>()
        .await?;

    harness.delete_route().await?;
    let activate = harness
        .activate_terminal_target_for_generation(&staged.attachment_id, "exec-12:1")
        .await?;
    assert_eq!(activate.status(), reqwest::StatusCode::NOT_FOUND);

    harness.shutdown().await
}

#[tokio::test]
async fn workspace_app_http_and_websocket_are_forwarded_inside_ssh() -> Result<()> {
    let harness = Harness::start().await?;
    let session = harness.issue_workspace_app_session().await?;
    assert!(session.bootstrap_expires_at < session.expires_at);

    let mut bare_url = url::Url::parse(&session.url)?;
    bare_url.set_query(None);
    let response = reqwest::get(bare_url.join("hello")?).await?;
    assert_eq!(response.status(), reqwest::StatusCode::UNAUTHORIZED);

    let browser = harness.bootstrap_workspace_app(&session).await?;

    let response = reqwest::Client::new()
        .get(browser.base_url.join("hello?from=browser")?)
        .header(
            reqwest::header::COOKIE,
            format!("{}; app_session=kept", browser.cookie),
        )
        .header("forwarded", "host=attacker.test")
        .header("x-forwarded-host", "attacker.test")
        .header("x-forwarded-proto", "https")
        .header("x-forwarded-port", "443")
        .send()
        .await?;
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    assert_eq!(
        response
            .headers()
            .get(reqwest::header::CACHE_CONTROL)
            .and_then(|value| value.to_str().ok()),
        Some("private, no-store")
    );
    assert_eq!(
        response
            .headers()
            .get("cloudflare-cdn-cache-control")
            .and_then(|value| value.to_str().ok()),
        Some("no-store")
    );
    let application_cookie = response
        .headers()
        .get_all(reqwest::header::SET_COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .collect::<Vec<_>>();
    assert_eq!(
        application_cookie,
        vec!["application_session=kept; Path=/; HttpOnly; Secure"]
    );
    assert_eq!(
        response.text().await?,
        format!(
            "/hello?from=browser|{}|app_session=kept|{}|http|{}|",
            harness.public_addr,
            harness.public_addr,
            harness.public_addr.port()
        )
    );

    let websocket_url = browser
        .base_url
        .join("echo")?
        .to_string()
        .replacen("http://", "ws://", 1);
    let mut websocket_request = websocket_url.into_client_request()?;
    websocket_request
        .headers_mut()
        .insert("cookie", browser.cookie.parse()?);
    let (mut websocket, _) = connect_async(websocket_request).await?;
    websocket
        .send(Message::Text("through-stargate".into()))
        .await?;
    assert_eq!(
        websocket.next().await.transpose()?,
        Some(Message::Text("through-stargate".into()))
    );

    harness
        .delete_workspace_app_route(&session.route_id)
        .await?;
    let closed = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            match websocket.next().await {
                Some(Ok(Message::Close(_))) | None => return Ok::<(), anyhow::Error>(()),
                Some(Ok(_)) => continue,
                Some(Err(error)) => return Err(error.into()),
            }
        }
    })
    .await;
    assert!(
        closed.is_ok(),
        "workspace application websocket did not close after route deletion"
    );
    let response = reqwest::Client::new()
        .get(browser.base_url.join("hello")?)
        .header(reqwest::header::COOKIE, &browser.cookie)
        .send()
        .await?;
    assert_eq!(response.status(), reqwest::StatusCode::UNAUTHORIZED);
    Ok(())
}

#[tokio::test]
async fn workspace_app_asset_burst_reuses_one_authenticated_ssh_connection() -> Result<()> {
    const REQUESTS: usize = 32;

    let harness = Harness::start().await?;
    let session = harness.issue_workspace_app_session().await?;
    let browser = harness.bootstrap_workspace_app(&session).await?;
    let client = reqwest::Client::new();
    let start = Arc::new(Barrier::new(REQUESTS + 1));
    let mut tasks = tokio::task::JoinSet::new();

    for request_id in 0..REQUESTS {
        let client = client.clone();
        let start = start.clone();
        let url = browser
            .base_url
            .join(&format!("hello?asset={request_id}"))?;
        let cookie = browser.cookie.clone();
        tasks.spawn(async move {
            start.wait().await;
            client
                .get(url)
                .header(reqwest::header::COOKIE, cookie)
                .send()
                .await
        });
    }

    start.wait().await;
    while let Some(result) = tasks.join_next().await {
        let response = result??;
        assert_eq!(response.status(), reqwest::StatusCode::OK);
    }
    assert_eq!(
        harness.target_connections.load(Ordering::SeqCst),
        1,
        "the asset burst should multiplex channels over one authenticated SSH transport"
    );
    Ok(())
}

#[tokio::test]
async fn workspace_app_can_override_only_the_guest_virtual_host() -> Result<()> {
    let harness = Harness::start().await?;
    let session = harness
        .issue_workspace_app_session_with_options(
            "wa-virtual-host",
            Some("hello.demo.127.0.0.1.sslip.io"),
        )
        .await?;
    let browser = harness.bootstrap_workspace_app(&session).await?;

    let response = reqwest::Client::new()
        .get(browser.base_url.join("hello")?)
        .header(reqwest::header::COOKIE, &browser.cookie)
        .send()
        .await?;
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    assert_eq!(
        response.text().await?,
        format!(
            "/hello|hello.demo.127.0.0.1.sslip.io||{}|http|{}|",
            harness.public_addr,
            harness.public_addr.port()
        )
    );

    let rotated = harness
        .issue_workspace_app_session_with_options("wa-virtual-host", None)
        .await?;
    let rotated_browser = harness.bootstrap_workspace_app(&rotated).await?;
    let response = reqwest::Client::new()
        .get(rotated_browser.base_url.join("hello")?)
        .header(reqwest::header::COOKIE, &rotated_browser.cookie)
        .send()
        .await?;
    assert_eq!(
        response.text().await?,
        format!(
            "/hello|{}||{}|http|{}|",
            harness.public_addr,
            harness.public_addr,
            harness.public_addr.port()
        )
    );
    Ok(())
}

#[tokio::test]
async fn workspace_app_route_reissue_rotates_browser_authorization() -> Result<()> {
    let harness = Harness::start().await?;
    let first = harness.issue_workspace_app_session().await?;
    let first_browser = harness.bootstrap_workspace_app(&first).await?;

    let second = harness.issue_workspace_app_session().await?;
    let stale = reqwest::Client::new()
        .get(first_browser.base_url.join("hello")?)
        .header(reqwest::header::COOKIE, &first_browser.cookie)
        .send()
        .await?;
    assert_eq!(stale.status(), reqwest::StatusCode::UNAUTHORIZED);

    let second_browser = harness.bootstrap_workspace_app(&second).await?;
    let current = reqwest::Client::new()
        .get(second_browser.base_url.join("hello")?)
        .header(reqwest::header::COOKIE, &second_browser.cookie)
        .send()
        .await?;
    assert_eq!(current.status(), reqwest::StatusCode::OK);
    Ok(())
}

#[tokio::test]
async fn workspace_app_create_only_conflict_preserves_existing_authorization() -> Result<()> {
    let harness = Harness::start().await?;
    let first = harness.issue_workspace_app_session().await?;
    let first_browser = harness.bootstrap_workspace_app(&first).await?;

    let conflict = harness
        .send_workspace_app_session_request(
            "wa-01-unguessable",
            None,
            Duration::from_secs(60 * 60),
            true,
        )
        .await?;
    assert_eq!(conflict.status(), reqwest::StatusCode::CONFLICT);
    assert_eq!(
        conflict.json::<serde_json::Value>().await?,
        serde_json::json!({
            "error": "workspace application route already exists"
        })
    );

    let current = reqwest::Client::new()
        .get(first_browser.base_url.join("hello")?)
        .header(reqwest::header::COOKIE, &first_browser.cookie)
        .send()
        .await?;
    assert_eq!(current.status(), reqwest::StatusCode::OK);
    Ok(())
}

#[tokio::test]
async fn workspace_app_browser_cookie_is_bound_to_one_route() -> Result<()> {
    let harness = Harness::start().await?;
    let first = harness
        .issue_workspace_app_session_with_route_id("wa-first-unguessable")
        .await?;
    let first_browser = harness.bootstrap_workspace_app(&first).await?;
    let second = harness
        .issue_workspace_app_session_with_route_id("wa-second-unguessable")
        .await?;
    let mut second_url = url::Url::parse(&second.url)?;
    second_url.set_query(None);
    let (_, first_token) = first_browser
        .cookie
        .split_once('=')
        .context("workspace app cookie missing value")?;
    let forged_cookie = format!("intar-wapp-{}={first_token}", second.route_id);

    let response = reqwest::Client::new()
        .get(second_url)
        .header(reqwest::header::COOKIE, forged_cookie)
        .send()
        .await?;
    assert_eq!(response.status(), reqwest::StatusCode::UNAUTHORIZED);
    Ok(())
}

#[tokio::test]
async fn expired_workspace_app_bootstrap_cannot_mint_a_browser_cookie() -> Result<()> {
    let harness = Harness::start_with_workspace_app_bootstrap_ttl(1).await?;
    let session = harness.issue_workspace_app_session().await?;
    tokio::time::sleep(Duration::from_secs(2)).await;

    let response = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()?
        .get(&session.url)
        .send()
        .await?;
    assert_eq!(response.status(), reqwest::StatusCode::SEE_OTHER);
    assert!(!response.headers().contains_key(reqwest::header::SET_COOKIE));
    assert!(
        !response
            .headers()
            .get(reqwest::header::LOCATION)
            .context("missing sanitized location")?
            .to_str()?
            .contains("__intar_bootstrap")
    );
    Ok(())
}

#[tokio::test]
async fn workspace_app_websocket_closes_at_browser_session_expiry() -> Result<()> {
    let harness = Harness::start_with_workspace_app_session_ttl(3).await?;
    let session = harness.issue_workspace_app_session().await?;
    let browser = harness.bootstrap_workspace_app(&session).await?;
    let websocket_url = browser
        .base_url
        .join("echo")?
        .to_string()
        .replacen("http://", "ws://", 1);
    let mut websocket_request = websocket_url.into_client_request()?;
    websocket_request
        .headers_mut()
        .insert("cookie", browser.cookie.parse()?);
    let (mut websocket, _) = connect_async(websocket_request).await?;
    websocket
        .send(Message::Text("before-expiry".into()))
        .await?;
    assert_eq!(
        websocket.next().await.transpose()?,
        Some(Message::Text("before-expiry".into()))
    );

    assert_websocket_closes(&mut websocket, Duration::from_secs(5)).await?;
    Ok(())
}

#[tokio::test]
async fn workspace_app_websocket_closes_at_route_expiry() -> Result<()> {
    let harness = Harness::start().await?;
    let session = harness
        .issue_workspace_app_session_with_lifetime(Duration::from_secs(3))
        .await?;
    let browser = harness.bootstrap_workspace_app(&session).await?;

    let websocket_url = browser
        .base_url
        .join("echo")?
        .to_string()
        .replacen("http://", "ws://", 1);
    let mut websocket_request = websocket_url.into_client_request()?;
    websocket_request
        .headers_mut()
        .insert("cookie", browser.cookie.parse()?);
    let (mut websocket, _) = connect_async(websocket_request).await?;

    assert_websocket_closes(&mut websocket, Duration::from_secs(5)).await?;
    let response = reqwest::Client::new()
        .get(browser.base_url.join("hello")?)
        .header(reqwest::header::COOKIE, &browser.cookie)
        .send()
        .await?;
    assert_eq!(response.status(), reqwest::StatusCode::UNAUTHORIZED);
    Ok(())
}

#[tokio::test]
async fn wildcard_workspace_app_origin_bootstraps_http_and_websocket() -> Result<()> {
    let domain = "example.test";
    let harness = Harness::start_with_workspace_app_domain(Some(domain)).await?;
    let session = harness.issue_workspace_app_session().await?;
    let issued_url = url::Url::parse(&session.url)?;
    let public_host = format!("{}.{}", session.route_id, domain);
    assert_eq!(issued_url.host_str(), Some(public_host.as_str()));
    assert_eq!(issued_url.scheme(), "https");

    let app_reserved_health = reqwest::Client::new()
        .get(format!("http://{}/healthz", harness.public_addr))
        .header(reqwest::header::HOST, &public_host)
        .send()
        .await?;
    assert_eq!(
        app_reserved_health.status(),
        reqwest::StatusCode::UNAUTHORIZED
    );
    let gateway_health = reqwest::Client::new()
        .get(format!("http://{}/healthz", harness.public_addr))
        .header(reqwest::header::HOST, "ws.example.test")
        .send()
        .await?;
    assert_eq!(gateway_health.status(), reqwest::StatusCode::OK);
    let unknown_host = reqwest::Client::new()
        .get(format!("http://{}/healthz", harness.public_addr))
        .header(reqwest::header::HOST, "garbage.example.test")
        .send()
        .await?;
    assert_eq!(unknown_host.status(), reqwest::StatusCode::NOT_FOUND);
    let uppercase_host = reqwest::Client::new()
        .get(format!("http://{}/healthz", harness.public_addr))
        .header(reqwest::header::HOST, "WA-bad.example.test")
        .send()
        .await?;
    assert_eq!(uppercase_host.status(), reqwest::StatusCode::BAD_REQUEST);
    let non_default_port = reqwest::Client::new()
        .get(format!("http://{}/healthz", harness.public_addr))
        .header(reqwest::header::HOST, format!("{public_host}:8443"))
        .send()
        .await?;
    assert_eq!(non_default_port.status(), reqwest::StatusCode::BAD_REQUEST);

    let bootstrap_url = format!(
        "http://{}/?{}",
        harness.public_addr,
        issued_url.query().context("missing bootstrap query")?
    );
    let bootstrap = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()?
        .get(bootstrap_url)
        .header(reqwest::header::HOST, &public_host)
        .send()
        .await?;
    assert_eq!(bootstrap.status(), reqwest::StatusCode::SEE_OTHER);
    assert_eq!(
        bootstrap
            .headers()
            .get("cloudflare-cdn-cache-control")
            .and_then(|value| value.to_str().ok()),
        Some("no-store")
    );
    assert_eq!(
        bootstrap
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|value| value.to_str().ok()),
        Some("/")
    );
    let set_cookie = bootstrap
        .headers()
        .get(reqwest::header::SET_COOKIE)
        .context("missing wildcard session cookie")?
        .to_str()?;
    assert!(set_cookie.starts_with("__Host-intar-wapp-"));
    assert!(set_cookie.contains("; Secure"));
    assert!(set_cookie.contains("; Path=/"));
    assert!(!set_cookie.to_ascii_lowercase().contains("; domain="));
    let cookie = set_cookie
        .split(';')
        .next()
        .context("empty wildcard session cookie")?;

    let http = reqwest::Client::new()
        .get(format!("http://{}/hello", harness.public_addr))
        .header(reqwest::header::HOST, &public_host)
        .header(reqwest::header::COOKIE, cookie)
        .send()
        .await?;
    assert_eq!(http.status(), reqwest::StatusCode::OK);
    assert_eq!(
        http.text().await?,
        format!("/hello|{public_host}||{public_host}|https|443|")
    );
    let explicit_default_port = reqwest::Client::new()
        .get(format!("http://{}/hello", harness.public_addr))
        .header(reqwest::header::HOST, format!("{public_host}:443"))
        .header(reqwest::header::COOKIE, cookie)
        .send()
        .await?;
    assert_eq!(explicit_default_port.status(), reqwest::StatusCode::OK);
    assert_eq!(
        explicit_default_port.text().await?,
        format!("/hello|{public_host}||{public_host}|https|443|")
    );

    for reserved_path in [
        "/healthz".to_owned(),
        "/v1/terminal/ws".to_owned(),
        format!("/v1/workspace-apps/{}/hello", session.route_id),
    ] {
        let response = reqwest::Client::new()
            .get(format!("http://{}{reserved_path}", harness.public_addr))
            .header(reqwest::header::HOST, &public_host)
            .header(reqwest::header::COOKIE, cookie)
            .send()
            .await?;
        assert_eq!(
            response.status(),
            reqwest::StatusCode::NOT_FOUND,
            "{reserved_path} must be handled by the guest application"
        );
    }
    let disabled_path_proxy = reqwest::Client::new()
        .get(format!(
            "http://{}/v1/workspace-apps/{}/hello",
            harness.public_addr, session.route_id
        ))
        .header(reqwest::header::HOST, "ws.example.test")
        .header(reqwest::header::COOKIE, cookie)
        .send()
        .await?;
    assert_eq!(disabled_path_proxy.status(), reqwest::StatusCode::NOT_FOUND);

    let mut websocket_request =
        format!("ws://{}/echo", harness.public_addr).into_client_request()?;
    websocket_request
        .headers_mut()
        .insert("host", public_host.parse()?);
    websocket_request
        .headers_mut()
        .insert("cookie", cookie.parse()?);
    let (mut websocket, _) = connect_async(websocket_request).await?;
    websocket
        .send(Message::Text("wildcard-origin".into()))
        .await?;
    assert_eq!(
        websocket.next().await.transpose()?,
        Some(Message::Text("wildcard-origin".into()))
    );
    websocket.close(None).await?;
    Ok(())
}

const SHARE_ID: &str = "share-id-0123456789abc";
const OTHER_SHARE_ID: &str = "other-id-0123456789abc";
const SHARE_WRITE_TOKEN: &str = "write-token-0123456789abcdefghijklmnopqrstu";

#[tokio::test]
async fn run_mirrors_answer_503_without_share_ingest() -> Result<()> {
    let harness = Harness::start().await?;
    assert_eq!(
        harness.put_run_mirror(SHARE_ID, 1, true).await?.status(),
        reqwest::StatusCode::SERVICE_UNAVAILABLE
    );
    harness.shutdown().await
}

#[tokio::test]
async fn run_mirrors_require_the_admin_assertion_and_fence_by_share() -> Result<()> {
    let ingest = TokioTcpListener::bind(("127.0.0.1", 0)).await?;
    let harness =
        Harness::start_with_share_ingest(format!("http://{}", ingest.local_addr()?).parse()?)
            .await?;
    assert_eq!(
        harness.put_run_mirror(SHARE_ID, 200, false).await?.status(),
        reqwest::StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        harness.put_run_mirror("short", 200, true).await?.status(),
        reqwest::StatusCode::UNPROCESSABLE_ENTITY
    );
    assert_eq!(
        harness
            .put_run_mirror(SHARE_ID, u64::MAX, true)
            .await?
            .status(),
        reqwest::StatusCode::UNPROCESSABLE_ENTITY
    );
    assert_eq!(
        harness.put_run_mirror(SHARE_ID, 200, true).await?.status(),
        reqwest::StatusCode::NO_CONTENT
    );
    // A late call for an older claim must not replace the newer share.
    let stale = harness.put_run_mirror(OTHER_SHARE_ID, 100, true).await?;
    assert_eq!(stale.status(), reqwest::StatusCode::CONFLICT);
    assert_eq!(
        stale.json::<serde_json::Value>().await?,
        serde_json::json!({ "error": "run streams to a newer share" })
    );
    // A repeat of the current share stays idempotent, and an older repeat
    // does not lower the stored claim.
    assert_eq!(
        harness.put_run_mirror(SHARE_ID, 100, true).await?.status(),
        reqwest::StatusCode::NO_CONTENT
    );
    assert_eq!(
        harness
            .put_run_mirror(OTHER_SHARE_ID, 150, true)
            .await?
            .status(),
        reqwest::StatusCode::CONFLICT
    );
    assert_eq!(
        harness.delete_run_mirror(SHARE_ID, false).await?,
        reqwest::StatusCode::UNAUTHORIZED
    );
    // Stopping an older share must not stop the share the run streams to.
    assert_eq!(
        harness.delete_run_mirror(OTHER_SHARE_ID, true).await?,
        reqwest::StatusCode::CONFLICT
    );
    // An equal or newer claim replaces the share.
    assert_eq!(
        harness
            .put_run_mirror(OTHER_SHARE_ID, 200, true)
            .await?
            .status(),
        reqwest::StatusCode::NO_CONTENT
    );
    assert_eq!(
        harness.delete_run_mirror(SHARE_ID, true).await?,
        reqwest::StatusCode::CONFLICT
    );
    assert_eq!(
        harness.delete_run_mirror(OTHER_SHARE_ID, true).await?,
        reqwest::StatusCode::NO_CONTENT
    );
    // A repeat finds the run stopped already.
    assert_eq!(
        harness.delete_run_mirror(OTHER_SHARE_ID, true).await?,
        reqwest::StatusCode::NO_CONTENT
    );
    harness.shutdown().await
}

/// A native PTY session of a shared run streams its output to the ingest
/// socket, and closes it as ended when the session exits.
#[tokio::test]
async fn a_shared_pty_session_streams_its_output_until_it_exits() -> Result<()> {
    let ingest = TokioTcpListener::bind(("127.0.0.1", 0)).await?;
    let harness =
        Harness::start_with_share_ingest(format!("http://{}", ingest.local_addr()?).parse()?)
            .await?;
    let writer = tokio::spawn(accept_share_writer(ingest));
    harness.issue_native_terminal_session(true).await?;
    assert_eq!(
        harness.put_run_mirror(SHARE_ID, 1, true).await?.status(),
        reqwest::StatusCode::NO_CONTENT
    );

    let mut session = harness.open_public_ssh_session().await?;
    assert!(
        harness
            .authenticate_public_key(&mut session, &harness.profile_client_private_key_openssh)
            .await?
    );
    let mut channel = session.channel_open_session().await?;
    channel
        .request_pty(true, "xterm-256color", 80, 24, 0, 0, &[])
        .await?;
    channel.exec(true, "hostname").await?;
    wait_for_native_channel_data(&mut channel, "exec:hostname").await?;
    wait_for_native_channel_close(&mut channel).await?;

    // The bearer header and the request target are checked in `mirror.rs`.
    let (frames, close_code) = tokio::time::timeout(Duration::from_secs(10), writer).await???;
    let Some(ShareIngestMessage::Start {
        vm_id,
        mode,
        cols,
        rows,
        mid_session,
        ..
    }) = frames.first()
    else {
        anyhow::bail!("the first frame is not a start: {frames:?}");
    };
    assert_eq!(
        (vm_id.as_str(), *mode, *cols, *rows, *mid_session),
        ("vm-01", TerminalSessionMode::Native, 80, 24, false)
    );
    let shown = frames[1..]
        .iter()
        .flat_map(|frame| match frame {
            ShareIngestMessage::Events { events } => events.as_slice(),
            _ => &[],
        })
        .filter(|event| event.1 == ShareEventCode::Output)
        .map(|event| event.2.as_str())
        .collect::<String>();
    assert!(shown.contains("exec:hostname"), "{shown:?}");
    assert_eq!(close_code, Some(1000));
    harness.shutdown().await
}

/// A stand-in for the control plane's ingest socket. It accepts one writer
/// and returns every frame it sent, and its close code.
async fn accept_share_writer(
    listener: TokioTcpListener,
) -> Result<(Vec<ShareIngestMessage>, Option<u16>)> {
    let (stream, _) = listener.accept().await?;
    let mut socket = tokio_tungstenite::accept_async(stream).await?;
    let mut frames = Vec::new();
    loop {
        match socket.next().await {
            Some(Ok(Message::Text(text))) => frames.push(serde_json::from_str(&text)?),
            Some(Ok(Message::Close(frame))) => {
                return Ok((frames, frame.map(|frame| u16::from(frame.code))));
            }
            Some(Ok(_)) => {}
            other => anyhow::bail!("the writer left without a close frame: {other:?}"),
        }
    }
}

struct WorkspaceAppBrowserSession {
    base_url: url::Url,
    cookie: String,
}

struct Harness {
    relay_transport: Option<stargate_core::SshTargetTransport>,
    host_relays: stargate_gateway::HostRelayRegistry,
    _temp_dir: TempDir,
    database_path: PathBuf,
    // Every spawned server task, held so a test can cancel and join it. A test
    // that returns without joining leaves the task running in the shared test
    // runtime, where it can outlive the test that owns its files.
    tasks: Vec<(&'static str, tokio::task::JoinHandle<()>)>,
    admin_addr: std::net::SocketAddr,
    public_addr: std::net::SocketAddr,
    public_ssh_addr: std::net::SocketAddr,
    target_addr: std::net::SocketAddr,
    app_addr: std::net::SocketAddr,
    route_username: String,
    /// The route generation both the create call and the attach call repeat.
    /// The control plane derives it from the current runtime execution.
    generation: String,
    target_username: String,
    target_host_key: String,
    target_private_key_openssh: String,
    profile_client_private_key_openssh: String,
    profile_client_public_key_openssh: String,
    admin_secret: String,
    allowed_origin: String,
    public_host_public: russh::keys::ssh_key::PublicKey,
    target_connections: Arc<AtomicUsize>,
    output_probe: Arc<native_output::OutputProbe>,
}

impl Harness {
    async fn start() -> Result<Self> {
        Self::start_with_workspace_app_domain(None).await
    }

    /// Stop every server task and join it. The tasks are cancelled newest
    /// first, so a server stops before the servers it depends on, and each
    /// join proves the task really ended. Call this before a test returns.
    async fn shutdown(mut self) -> Result<()> {
        for (_, task) in &self.tasks {
            task.abort();
        }
        while let Some((name, task)) = self.tasks.pop() {
            if let Err(error) = task.await
                && !error.is_cancelled()
            {
                anyhow::bail!("the {name} task did not shut down cleanly: {error}");
            }
        }
        Ok(())
    }

    async fn start_with_workspace_app_domain(
        workspace_app_base_domain: Option<&str>,
    ) -> Result<Self> {
        Self::start_with_workspace_app_settings(workspace_app_base_domain, 60, 15 * 60, None).await
    }

    async fn start_with_workspace_app_session_ttl(ttl_seconds: u64) -> Result<Self> {
        Self::start_with_workspace_app_settings(None, 60, ttl_seconds, None).await
    }

    async fn start_with_workspace_app_bootstrap_ttl(ttl_seconds: u64) -> Result<Self> {
        Self::start_with_workspace_app_settings(None, ttl_seconds, 15 * 60, None).await
    }

    /// A gateway that streams shared runs to the ingest socket at `base_url`.
    async fn start_with_share_ingest(base_url: url::Url) -> Result<Self> {
        Self::start_with_workspace_app_settings(None, 60, 15 * 60, Some(base_url)).await
    }

    async fn start_with_workspace_app_settings(
        workspace_app_base_domain: Option<&str>,
        workspace_app_bootstrap_ttl_seconds: u64,
        workspace_app_session_ttl_seconds: u64,
        share_ingest_base_url: Option<url::Url>,
    ) -> Result<Self> {
        let _ = tracing_subscriber::fmt()
            .with_env_filter("stargate_gateway=debug,russh=debug")
            .with_test_writer()
            .try_init();
        let temp_dir = tempfile::tempdir()?;
        let database_path = temp_dir.path().join("stargate.db");
        let store = SqliteRouteStore::connect(&database_path).await?;
        let admin_auth = AdminAuthSettings {
            assertion_header: "x-stargate-admin-assertion".to_owned(),
            audience: "stargate-admin".to_owned(),
            issuer: "https://issuer.test".to_owned(),
            jwks_url: None,
            hs256_secret: Some("admin-secret".to_owned()),
        };

        let admin_listener = TokioTcpListener::bind(("127.0.0.1", 0)).await?;
        let admin_addr = admin_listener.local_addr()?;
        let public_listener = TokioTcpListener::bind(("127.0.0.1", 0)).await?;
        let public_addr = public_listener.local_addr()?;
        let public_ssh_listener = TokioTcpListener::bind(("127.0.0.1", 0)).await?;
        let public_ssh_addr = public_ssh_listener.local_addr()?;
        let target_listener = TokioTcpListener::bind(("127.0.0.1", 0)).await?;
        let target_addr = target_listener.local_addr()?;
        let app_listener = TokioTcpListener::bind(("127.0.0.1", 0)).await?;
        let app_addr = app_listener.local_addr()?;
        let allowed_origin = "https://stargate.example.test".to_owned();

        let mut rng = russh::keys::key::safe_rng();
        let public_host_key =
            russh::keys::PrivateKey::random(&mut rng, russh::keys::ssh_key::Algorithm::Ed25519)?;
        let public_host_public = public_host_key.public_key().clone();
        let profile_client_key =
            russh::keys::PrivateKey::random(&mut rng, russh::keys::ssh_key::Algorithm::Ed25519)?;
        let target_key =
            russh::keys::PrivateKey::random(&mut rng, russh::keys::ssh_key::Algorithm::Ed25519)?;
        let target_private_key_openssh = target_key
            .to_openssh(russh::keys::ssh_key::LineEnding::LF)?
            .to_string();

        let public_base_url = if workspace_app_base_domain.is_some() {
            "https://ws.example.test".parse()?
        } else {
            format!("http://{public_addr}").parse()?
        };
        let web = WebSettings {
            bind: public_addr,
            public_base_url,
            public_ssh_host: "127.0.0.1".to_owned(),
            public_ssh_port: public_ssh_addr.port(),
            allowed_origins: vec![allowed_origin.clone()],
            workspace_app_base_domain: workspace_app_base_domain.map(ToOwned::to_owned),
            workspace_app_bootstrap_ttl_seconds,
            workspace_app_session_ttl_seconds,
        };
        let mut gateway = GatewayState::new(
            store,
            admin_auth.clone(),
            &web,
            public_host_public.clone(),
            TerminalTokenSettings {
                issuer: "stargate".to_owned(),
                audience: "stargate-terminal".to_owned(),
                hs256_secret: "terminal-secret".to_owned(),
            },
        )?;
        if let Some(base_url) = share_ingest_base_url {
            gateway = gateway.with_share_ingest(&base_url).await?;
        }

        let admin_router = build_admin_router(gateway.clone());
        let public_router = build_public_router(gateway.clone());

        let admin_task = tokio::spawn(serve_router(admin_listener, admin_router));
        let public_task = tokio::spawn(serve_router(public_listener, public_router));
        let public_gateway = gateway.clone();
        let public_ssh_task = tokio::spawn(async move {
            run_public_ssh_server(public_gateway, public_ssh_listener, public_host_key)
                .await
                .expect("public ssh server");
        });

        let target_host_key =
            russh::keys::PrivateKey::random(&mut rng, russh::keys::ssh_key::Algorithm::Ed25519)?;
        let target_host_public = target_host_key.public_key().to_openssh()?;
        let target_connections = Arc::new(AtomicUsize::new(0));
        let output_probe = Arc::new(native_output::OutputProbe::default());
        let target_server = TestTargetServer {
            allowed_username: "ubuntu".to_owned(),
            allowed_public_key: target_key.public_key().clone(),
            host_key: target_host_key,
            direct_channels: Arc::new(Mutex::new(HashSet::new())),
            connections: target_connections.clone(),
            output_probe: output_probe.clone(),
        };
        let target_task = tokio::spawn(async move {
            target_server
                .run(target_listener)
                .await
                .expect("target server")
        });
        let app_task = tokio::spawn(serve_router(
            app_listener,
            Router::new()
                .route("/hello", get(workspace_app_http))
                .route("/echo", get(workspace_app_websocket)),
        ));

        let harness = Self {
            relay_transport: None,
            host_relays: gateway.host_relays.clone(),
            _temp_dir: temp_dir,
            database_path,
            tasks: vec![
                ("app", app_task),
                ("target", target_task),
                ("public_ssh", public_ssh_task),
                ("public", public_task),
                ("admin", admin_task),
            ],
            admin_addr,
            public_addr,
            public_ssh_addr,
            target_addr,
            app_addr,
            route_username: "run-01-web".to_owned(),
            generation: "exec-01:7".to_owned(),
            target_username: "ubuntu".to_owned(),
            target_host_key: target_host_public,
            target_private_key_openssh,
            profile_client_private_key_openssh: profile_client_key
                .to_openssh(russh::keys::ssh_key::LineEnding::LF)?
                .to_string(),
            profile_client_public_key_openssh: profile_client_key.public_key().to_openssh()?,
            admin_secret: "admin-secret".to_owned(),
            allowed_origin,
            public_host_public,
            target_connections,
            output_probe,
        };

        harness.wait_ready().await?;
        Ok(harness)
    }

    async fn wait_ready(&self) -> Result<()> {
        let client = reqwest::Client::new();
        for _ in 0..100 {
            let admin = client
                .get(format!("http://{}/healthz", self.admin_addr))
                .send()
                .await;
            let public = client
                .get(format!("http://{}/healthz", self.public_addr))
                .send()
                .await;
            let public_ssh = tokio::net::TcpStream::connect(self.public_ssh_addr).await;
            if admin.is_ok() && public.is_ok() && public_ssh.is_ok() {
                return Ok(());
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        anyhow::bail!("services did not become ready")
    }

    async fn issue_native_terminal_session(
        &self,
        use_profile_keys: bool,
    ) -> Result<IssueTerminalSessionResponse> {
        let authorized_client_public_keys_openssh = if use_profile_keys {
            vec![self.profile_client_public_key_openssh.clone()]
        } else {
            Vec::new()
        };
        self.issue_terminal_session_with_keys(
            TerminalSessionMode::Native,
            authorized_client_public_keys_openssh,
        )
        .await
    }

    async fn issue_terminal_session_with_keys(
        &self,
        mode: TerminalSessionMode,
        authorized_client_public_keys_openssh: Vec<String>,
    ) -> Result<IssueTerminalSessionResponse> {
        let response = self
            .issue_terminal_session_raw(mode, authorized_client_public_keys_openssh)
            .await?;
        assert!(response.status().is_success(), "{}", response.text().await?);
        Ok(response.json().await?)
    }

    async fn issue_terminal_session_raw(
        &self,
        mode: TerminalSessionMode,
        authorized_client_public_keys_openssh: Vec<String>,
    ) -> Result<reqwest::Response> {
        self.issue_terminal_session_raw_with_lifetime(
            mode,
            authorized_client_public_keys_openssh,
            Duration::from_secs(60 * 60),
        )
        .await
    }

    async fn issue_terminal_session_raw_with_lifetime(
        &self,
        mode: TerminalSessionMode,
        authorized_client_public_keys_openssh: Vec<String>,
        route_lifetime: Duration,
    ) -> Result<reqwest::Response> {
        let request = self.terminal_session_request(
            mode,
            authorized_client_public_keys_openssh,
            route_lifetime,
        )?;
        self.send_terminal_session_request(&request).await
    }

    fn terminal_session_request(
        &self,
        mode: TerminalSessionMode,
        authorized_client_public_keys_openssh: Vec<String>,
        route_lifetime: Duration,
    ) -> Result<IssueTerminalSessionRequest> {
        self.terminal_session_request_with_generation(
            mode,
            authorized_client_public_keys_openssh,
            route_lifetime,
            &self.generation,
        )
    }

    fn terminal_session_request_with_generation(
        &self,
        mode: TerminalSessionMode,
        authorized_client_public_keys_openssh: Vec<String>,
        route_lifetime: Duration,
        generation: &str,
    ) -> Result<IssueTerminalSessionRequest> {
        let target = match mode {
            // A browser route starts pending: it carries the run identity and
            // no guest endpoint at all. The admin attach supplies the target.
            TerminalSessionMode::Browser => TerminalTargetState::Pending,
            TerminalSessionMode::Native => TerminalTargetState::Ready(Box::new(
                self.terminal_target(authorized_client_public_keys_openssh)?,
            )),
        };
        Ok(IssueTerminalSessionRequest {
            route_username: self.route_username.clone(),
            generation: generation.to_owned(),
            target,
            route_expires_at: (OffsetDateTime::now_utc()
                + time::Duration::seconds(i64::try_from(route_lifetime.as_secs())?))
            .unix_timestamp(),
            mode,
            metadata: self.route_metadata(),
        })
    }

    fn terminal_target(
        &self,
        authorized_client_public_keys_openssh: Vec<String>,
    ) -> Result<TerminalTarget> {
        Ok(TerminalTarget {
            username: self.target_username.clone(),
            transport: self.relay_transport.clone().unwrap_or_else(|| {
                stargate_core::SshTargetTransport::Direct {
                    host: "127.0.0.1".to_owned(),
                    port: self.target_addr.port(),
                }
            }),
            host_key_openssh: self.target_host_key.clone(),
            private_key_openssh: self.target_private_key_openssh.clone(),
            authorized_client_public_keys_openssh,
        })
    }

    fn route_metadata(&self) -> RouteMetadata {
        RouteMetadata {
            host_id: "host-01".to_owned(),
            run_id: "run-01".to_owned(),
            vm_id: "vm-01".to_owned(),
            user_id: "user-01".to_owned(),
        }
    }

    /// Attach the ready target to the pending browser route. The control plane
    /// repeats the run identity and the generation it sent in the create call.
    /// Stage the ready target, then activate it. This is the control plane
    /// sequence: the stage stores the target, and the activation after the
    /// control plane fence is what lets the gateway dial.
    async fn stage_and_activate_terminal_target(&self) -> Result<reqwest::Response> {
        let stage = self
            .stage_terminal_target(self.terminal_target(Vec::new())?)
            .await?;
        let status = stage.status();
        if !status.is_success() {
            return Ok(stage);
        }
        let staged = stage.json::<StageTerminalTargetResponse>().await?;
        self.activate_terminal_target(&staged.attachment_id).await
    }

    /// Stage one target. The route is still not ready after this call, so a
    /// test can assert that nothing dialled the guest yet.
    async fn stage_terminal_target(&self, target: TerminalTarget) -> Result<reqwest::Response> {
        self.stage_terminal_target_for_generation(target, &self.generation)
            .await
    }

    async fn stage_terminal_target_for_generation(
        &self,
        target: TerminalTarget,
        generation: &str,
    ) -> Result<reqwest::Response> {
        self.stage_terminal_target_with(target, "run-01", "vm-01", "user-01", generation.to_owned())
            .await
    }

    async fn stage_terminal_target_with(
        &self,
        target: TerminalTarget,
        run_id: &str,
        vm_id: &str,
        user_id: &str,
        generation: String,
    ) -> Result<reqwest::Response> {
        let request = StageTerminalTargetRequest {
            run_id: run_id.to_owned(),
            vm_id: vm_id.to_owned(),
            user_id: user_id.to_owned(),
            generation,
            target,
        };
        Ok(reqwest::Client::new()
            .post(format!(
                "http://{}/v1/terminal-sessions/{}/target",
                self.admin_addr, self.route_username
            ))
            .header("x-stargate-admin-assertion", self.admin_token()?)
            .json(&request)
            .send()
            .await?)
    }

    async fn activate_terminal_target(&self, attachment_id: &str) -> Result<reqwest::Response> {
        self.activate_terminal_target_for_generation(attachment_id, &self.generation)
            .await
    }

    async fn activate_terminal_target_for_generation(
        &self,
        attachment_id: &str,
        generation: &str,
    ) -> Result<reqwest::Response> {
        let request = ActivateTerminalTargetRequest {
            run_id: "run-01".to_owned(),
            vm_id: "vm-01".to_owned(),
            user_id: "user-01".to_owned(),
            generation: generation.to_owned(),
            attachment_id: attachment_id.to_owned(),
        };
        Ok(reqwest::Client::new()
            .post(format!(
                "http://{}/v1/terminal-sessions/{}/activate",
                self.admin_addr, self.route_username
            ))
            .header("x-stargate-admin-assertion", self.admin_token()?)
            .json(&request)
            .send()
            .await?)
    }

    async fn send_terminal_session_request(
        &self,
        request: &IssueTerminalSessionRequest,
    ) -> Result<reqwest::Response> {
        Ok(reqwest::Client::new()
            .post(format!("http://{}/v1/terminal-sessions", self.admin_addr))
            .header("x-stargate-admin-assertion", self.admin_token()?)
            .json(request)
            .send()
            .await?)
    }

    async fn delete_route(&self) -> Result<()> {
        let response = reqwest::Client::new()
            .delete(format!(
                "http://{}/v1/routes/{}",
                self.admin_addr, self.route_username
            ))
            .header("x-stargate-admin-assertion", self.admin_token()?)
            .send()
            .await?;
        assert_eq!(response.status(), reqwest::StatusCode::NO_CONTENT);
        Ok(())
    }

    async fn issue_workspace_app_session(&self) -> Result<IssueWorkspaceAppSessionResponse> {
        self.issue_workspace_app_session_with_route_id("wa-01-unguessable")
            .await
    }

    async fn issue_workspace_app_session_with_route_id(
        &self,
        route_id: &str,
    ) -> Result<IssueWorkspaceAppSessionResponse> {
        self.issue_workspace_app_session_with_options(route_id, None)
            .await
    }

    async fn issue_workspace_app_session_with_options(
        &self,
        route_id: &str,
        upstream_host: Option<&str>,
    ) -> Result<IssueWorkspaceAppSessionResponse> {
        self.issue_workspace_app_session_with_options_and_lifetime(
            route_id,
            upstream_host,
            Duration::from_secs(60 * 60),
        )
        .await
    }

    async fn issue_workspace_app_session_with_lifetime(
        &self,
        route_lifetime: Duration,
    ) -> Result<IssueWorkspaceAppSessionResponse> {
        self.issue_workspace_app_session_with_options_and_lifetime(
            "wa-01-unguessable",
            None,
            route_lifetime,
        )
        .await
    }

    async fn issue_workspace_app_session_with_options_and_lifetime(
        &self,
        route_id: &str,
        upstream_host: Option<&str>,
        route_lifetime: Duration,
    ) -> Result<IssueWorkspaceAppSessionResponse> {
        let response = self
            .send_workspace_app_session_request(route_id, upstream_host, route_lifetime, false)
            .await?;
        assert!(response.status().is_success(), "{}", response.text().await?);
        Ok(response.json().await?)
    }

    async fn send_workspace_app_session_request(
        &self,
        route_id: &str,
        upstream_host: Option<&str>,
        route_lifetime: Duration,
        create_only: bool,
    ) -> Result<reqwest::Response> {
        let request = IssueWorkspaceAppSessionRequest {
            route_id: route_id.to_owned(),
            create_only,
            target_username: self.target_username.clone(),
            transport: self.relay_transport.clone().unwrap_or_else(|| {
                stargate_core::SshTargetTransport::Direct {
                    host: "127.0.0.1".to_owned(),
                    port: self.target_addr.port(),
                }
            }),
            target_host_key_openssh: self.target_host_key.clone(),
            target_private_key_openssh: self.target_private_key_openssh.clone(),
            target_app_port: self.app_addr.port(),
            protocol: WorkspaceAppProtocol::Http,
            upstream_host: upstream_host.map(ToOwned::to_owned),
            route_expires_at: (OffsetDateTime::now_utc()
                + time::Duration::seconds(i64::try_from(route_lifetime.as_secs())?))
            .unix_timestamp(),
            metadata: WorkspaceAppMetadata {
                host_id: Some("host-01".to_owned()),
                run_id: Some("runtime-01".to_owned()),
                vm_id: Some("vm-01".to_owned()),
                user_id: Some("user-01".to_owned()),
            },
        };
        let response = reqwest::Client::new()
            .post(format!(
                "http://{}/v1/workspace-app-sessions",
                self.admin_addr
            ))
            .header("x-stargate-admin-assertion", self.admin_token()?)
            .json(&request)
            .send()
            .await?;
        Ok(response)
    }

    async fn bootstrap_workspace_app(
        &self,
        session: &IssueWorkspaceAppSessionResponse,
    ) -> Result<WorkspaceAppBrowserSession> {
        let response = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()?
            .get(&session.url)
            .send()
            .await?;
        assert_eq!(response.status(), reqwest::StatusCode::SEE_OTHER);
        assert_eq!(
            response
                .headers()
                .get("cache-control")
                .and_then(|v| v.to_str().ok()),
            Some("no-store")
        );
        assert_eq!(
            response
                .headers()
                .get("referrer-policy")
                .and_then(|v| v.to_str().ok()),
            Some("no-referrer")
        );
        let location = response
            .headers()
            .get(reqwest::header::LOCATION)
            .context("missing sanitized redirect location")?
            .to_str()?;
        assert!(!location.contains("__intar_bootstrap"));
        let set_cookie = response
            .headers()
            .get(reqwest::header::SET_COOKIE)
            .context("missing workspace app browser cookie")?
            .to_str()?;
        assert!(set_cookie.contains("HttpOnly"));
        assert!(set_cookie.contains("SameSite=Lax"));
        assert!(set_cookie.contains("Path=/"));
        assert!(!set_cookie.to_ascii_lowercase().contains("; domain="));
        let cookie = set_cookie
            .split(';')
            .next()
            .context("empty workspace app browser cookie")?
            .to_owned();
        assert!(!cookie.contains("__intar_bootstrap"));

        // Bootstrap capabilities are one-time. Replaying the URL is scrubbed
        // again, but must not mint another browser session.
        let replay = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()?
            .get(&session.url)
            .send()
            .await?;
        assert_eq!(replay.status(), reqwest::StatusCode::SEE_OTHER);
        assert!(!replay.headers().contains_key(reqwest::header::SET_COOKIE));

        let mut base_url = url::Url::parse(&session.url)?;
        base_url.set_query(None);
        Ok(WorkspaceAppBrowserSession { base_url, cookie })
    }

    async fn delete_workspace_app_route(&self, route_id: &str) -> Result<()> {
        let response = reqwest::Client::new()
            .delete(format!(
                "http://{}/v1/workspace-app-routes/{route_id}",
                self.admin_addr
            ))
            .header("x-stargate-admin-assertion", self.admin_token()?)
            .send()
            .await?;
        assert_eq!(response.status(), reqwest::StatusCode::NO_CONTENT);
        Ok(())
    }

    async fn public_exec(&self, command: &str) -> Result<String> {
        self.public_exec_with_profile_key(command).await
    }

    async fn public_exec_with_profile_key(&self, command: &str) -> Result<String> {
        let session = self.issue_native_terminal_session(true).await?;
        session.native.context("missing native bundle")?;
        self.ssh_exec(command).await
    }

    async fn assert_route_key_accepted_after_other_keys(&self) -> Result<()> {
        let session = self.issue_native_terminal_session(true).await?;
        session.native.context("missing native bundle")?;

        let mut ssh_session = russh::client::connect(
            client_config(&self.public_host_public),
            self.public_ssh_addr,
            TestClient {
                expected_server_key: self.public_host_public.clone(),
            },
        )
        .await?;
        assert!(
            !ssh_session
                .authenticate_none(&self.route_username)
                .await?
                .success()
        );
        let mut rng = russh::keys::key::safe_rng();
        for _ in 0..2 {
            let other_key = russh::keys::PrivateKey::random(
                &mut rng,
                russh::keys::ssh_key::Algorithm::Ed25519,
            )?;
            let other = ssh_session
                .authenticate_publickey(
                    &self.route_username,
                    PrivateKeyWithHashAlg::new(Arc::new(other_key), None),
                )
                .await?;
            assert!(!other.success());
        }
        let route_key = Arc::new(russh::keys::decode_secret_key(
            &self.profile_client_private_key_openssh,
            None,
        )?);
        let accepted = ssh_session
            .authenticate_publickey(
                &self.route_username,
                PrivateKeyWithHashAlg::new(route_key, None),
            )
            .await?;
        assert!(
            accepted.success(),
            "the route key was refused after two other keys"
        );
        Ok(())
    }

    async fn assert_delete_terminates_public_session(&self) -> Result<()> {
        let session = self.issue_native_terminal_session(true).await?;
        session.native.context("missing native bundle")?;

        let config = client_config(&self.public_host_public);
        let route_key = Arc::new(russh::keys::decode_secret_key(
            &self.profile_client_private_key_openssh,
            None,
        )?);
        let mut ssh_session = russh::client::connect(
            config,
            self.public_ssh_addr,
            TestClient {
                expected_server_key: self.public_host_public.clone(),
            },
        )
        .await?;
        let auth_result = ssh_session
            .authenticate_publickey(
                &self.route_username,
                PrivateKeyWithHashAlg::new(route_key, None),
            )
            .await?;
        assert!(auth_result.success());

        let mut channel = ssh_session.channel_open_session().await?;
        channel
            .request_pty(true, "xterm-256color", 80, 24, 0, 0, &[])
            .await?;
        channel.request_shell(true).await?;

        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                match channel.wait().await {
                    Some(ChannelMsg::Success) | Some(ChannelMsg::Data { .. }) => return Ok(()),
                    Some(ChannelMsg::Failure) => anyhow::bail!("shell request failed"),
                    Some(_) => continue,
                    None => anyhow::bail!("channel closed before shell started"),
                }
            }
        })
        .await
        .context("timed out waiting for shell start")??;

        self.delete_route().await?;

        let closed = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                match channel.wait().await {
                    Some(ChannelMsg::Close) | Some(ChannelMsg::Eof) | None => return,
                    Some(_) => continue,
                }
            }
        })
        .await;
        assert!(closed.is_ok(), "session did not close after route deletion");

        Ok(())
    }

    async fn assert_delete_between_native_auth_and_channel_revokes_session(&self) -> Result<()> {
        let session = self.issue_native_terminal_session(true).await?;
        session.native.context("missing native bundle")?;

        let config = client_config(&self.public_host_public);
        let route_key = Arc::new(russh::keys::decode_secret_key(
            &self.profile_client_private_key_openssh,
            None,
        )?);
        let mut ssh_session = russh::client::connect(
            config,
            self.public_ssh_addr,
            TestClient {
                expected_server_key: self.public_host_public.clone(),
            },
        )
        .await?;
        let auth_result = ssh_session
            .authenticate_publickey(
                &self.route_username,
                PrivateKeyWithHashAlg::new(route_key, None),
            )
            .await?;
        assert!(auth_result.success());

        self.delete_route().await?;

        let channel =
            tokio::time::timeout(Duration::from_secs(2), ssh_session.channel_open_session())
                .await
                .context("native SSH channel open hung after route deletion")?;
        assert!(
            channel.is_err(),
            "native SSH opened a target channel after its route was deleted"
        );
        Ok(())
    }

    async fn assert_native_reissue_with_same_key_keeps_existing_ssh_connection(
        &self,
    ) -> Result<()> {
        let session = self.issue_native_terminal_session(true).await?;
        session.native.context("missing native bundle")?;
        let (_connection, mut channel) = self
            .open_public_shell_with_private_key(&self.profile_client_private_key_openssh)
            .await?;
        wait_for_native_channel_data(&mut channel, "shell ready").await?;

        // A comment may change across browser refreshes without changing the key.
        let reissued = self
            .issue_terminal_session_with_keys(
                TerminalSessionMode::Native,
                vec![format!(
                    "{} browser-refresh",
                    self.profile_client_public_key_openssh
                )],
            )
            .await?;
        assert_eq!(
            reissued
                .native
                .context("missing native bundle after same-key reissue")?
                .authorized_key_count,
            1
        );

        channel
            .data_bytes(b"same-key-reissue-still-connected\n".to_vec())
            .await?;
        wait_for_native_channel_data(&mut channel, "same-key-reissue-still-connected").await?;
        Ok(())
    }

    async fn assert_native_reissue_with_new_key_revokes_old_ssh_connection(&self) -> Result<()> {
        let session = self.issue_native_terminal_session(true).await?;
        session.native.context("missing native bundle")?;
        let (_old_connection, mut old_channel) = self
            .open_public_shell_with_private_key(&self.profile_client_private_key_openssh)
            .await?;
        wait_for_native_channel_data(&mut old_channel, "shell ready").await?;

        let mut rng = russh::keys::key::safe_rng();
        let replacement_key =
            russh::keys::PrivateKey::random(&mut rng, russh::keys::ssh_key::Algorithm::Ed25519)?;
        let replacement_private_key_openssh = replacement_key
            .to_openssh(russh::keys::ssh_key::LineEnding::LF)?
            .to_string();
        let replacement_public_key_openssh = replacement_key.public_key().to_openssh()?;

        let reissued = self
            .issue_terminal_session_with_keys(
                TerminalSessionMode::Native,
                vec![replacement_public_key_openssh],
            )
            .await?;
        assert_eq!(
            reissued
                .native
                .context("missing native bundle after key rotation")?
                .authorized_key_count,
            1
        );
        wait_for_native_channel_close(&mut old_channel).await?;

        let mut old_key_session = self.open_public_ssh_session().await?;
        assert!(
            !self
                .authenticate_public_key(
                    &mut old_key_session,
                    &self.profile_client_private_key_openssh,
                )
                .await?,
            "the replaced native public key remained authorized after reissue"
        );

        let output = self
            .ssh_exec_with_private_key(&replacement_private_key_openssh, "hostname")
            .await?;
        assert!(
            output.contains("exec:hostname"),
            "replacement native public key could not reach the target: {output}"
        );
        Ok(())
    }

    async fn assert_expired_native_reissue_with_new_key_revokes_old_ssh_connection(
        &self,
    ) -> Result<()> {
        let initial = self
            .issue_terminal_session_raw_with_lifetime(
                TerminalSessionMode::Native,
                vec![self.profile_client_public_key_openssh.clone()],
                Duration::from_secs(2),
            )
            .await?;
        assert!(initial.status().is_success(), "{}", initial.text().await?);

        let (_old_connection, mut old_channel) = self
            .open_public_shell_with_private_key(&self.profile_client_private_key_openssh)
            .await?;
        wait_for_native_channel_data(&mut old_channel, "shell ready").await?;

        // The e2e harness does not run the periodic expiry worker. This keeps
        // the expired record in SQLite while its old SSH connection is still
        // live, which is the reissue edge the rotation lookup must cover.
        tokio::time::sleep(Duration::from_secs(3)).await;
        let (_, replacement_public_key_openssh) = new_client_keypair()?;
        let reissued = self
            .issue_terminal_session_with_keys(
                TerminalSessionMode::Native,
                vec![replacement_public_key_openssh],
            )
            .await?;
        reissued
            .native
            .context("missing native bundle after expired route reissue")?;
        wait_for_native_channel_close(&mut old_channel).await?;
        Ok(())
    }

    async fn assert_malformed_prior_native_key_is_replaced_and_revoked(&self) -> Result<()> {
        let session = self.issue_native_terminal_session(true).await?;
        session.native.context("missing native bundle")?;
        let (_old_connection, mut old_channel) = self
            .open_public_shell_with_private_key(&self.profile_client_private_key_openssh)
            .await?;
        wait_for_native_channel_data(&mut old_channel, "shell ready").await?;

        // Valid JSON with an invalid OpenSSH key models an old or corrupted
        // persisted route without preventing the replacement from being read.
        self.replace_authorized_client_keys_json(r#"["ssh-ed25519 not-a-key"]"#)
            .await?;
        let (_, replacement_public_key_openssh) = new_client_keypair()?;
        let reissued = self
            .issue_terminal_session_with_keys(
                TerminalSessionMode::Native,
                vec![replacement_public_key_openssh],
            )
            .await?;
        reissued
            .native
            .context("missing native bundle after malformed route replacement")?;
        wait_for_native_channel_close(&mut old_channel).await?;
        Ok(())
    }

    async fn assert_native_target_or_metadata_change_revokes_existing_ssh_connection(
        &self,
    ) -> Result<()> {
        let session = self.issue_native_terminal_session(true).await?;
        session.native.context("missing native bundle")?;
        let (_old_connection, mut old_channel) = self
            .open_public_shell_with_private_key(&self.profile_client_private_key_openssh)
            .await?;
        wait_for_native_channel_data(&mut old_channel, "shell ready").await?;

        let mut replacement = self.terminal_session_request(
            TerminalSessionMode::Native,
            vec![self.profile_client_public_key_openssh.clone()],
            Duration::from_secs(60 * 60),
        )?;
        if let TerminalTargetState::Ready(target) = &mut replacement.target {
            target.username = "replacement-target-user".to_owned();
        }
        replacement.metadata.run_id = "run-02".to_owned();
        let response = self.send_terminal_session_request(&replacement).await?;
        assert!(response.status().is_success(), "{}", response.text().await?);
        wait_for_native_channel_close(&mut old_channel).await?;
        Ok(())
    }

    async fn assert_native_and_browser_route_overwrites_revoke_existing_sessions(
        &self,
    ) -> Result<()> {
        let session = self.issue_native_terminal_session(true).await?;
        session.native.context("missing native bundle")?;
        let (_native_connection, mut native_channel) = self
            .open_public_shell_with_private_key(&self.profile_client_private_key_openssh)
            .await?;
        wait_for_native_channel_data(&mut native_channel, "shell ready").await?;

        let browser = self
            .issue_terminal_session_with_keys(TerminalSessionMode::Browser, Vec::new())
            .await?;
        browser
            .browser
            .context("missing browser bundle after native overwrite")?;
        wait_for_native_channel_close(&mut native_channel).await?;

        let mut websocket = self.open_browser_terminal().await?;
        browser_open_terminal(&mut websocket).await?;
        let native = self.issue_native_terminal_session(true).await?;
        native
            .native
            .context("missing native bundle after browser overwrite")?;
        assert_websocket_closes(&mut websocket, Duration::from_secs(2)).await?;
        Ok(())
    }

    async fn replace_authorized_client_keys_json(&self, value: &str) -> Result<()> {
        let connection = rusqlite::Connection::open(&self.database_path)?;
        connection.busy_timeout(Duration::from_secs(5))?;
        let updated = connection.execute(
            "UPDATE terminal_route_targets SET authorized_client_public_keys_json = ? \
             WHERE route_username = ?",
            rusqlite::params![value, self.route_username],
        )?;
        anyhow::ensure!(
            updated == 1,
            "failed to corrupt the native route for this test"
        );
        Ok(())
    }

    async fn open_browser_terminal(
        &self,
    ) -> Result<WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>> {
        self.open_browser_terminal_with_route_lifetime(Duration::from_secs(60 * 60))
            .await
    }

    async fn open_browser_terminal_with_route_lifetime(
        &self,
        route_lifetime: Duration,
    ) -> Result<WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>> {
        let response = self
            .issue_terminal_session_raw_with_lifetime(
                TerminalSessionMode::Browser,
                Vec::new(),
                route_lifetime,
            )
            .await?;
        assert!(response.status().is_success(), "{}", response.text().await?);
        let session = response.json::<IssueTerminalSessionResponse>().await?;
        let browser = session.browser.context("missing browser bundle")?;
        let mut request = browser.websocket_url.into_client_request()?;
        request.headers_mut().insert(
            "origin",
            self.allowed_origin
                .parse()
                .context("invalid origin header")?,
        );
        let (websocket, _) = connect_async(request).await?;
        // The control plane stages the target and then activates it after its
        // own fence. The browser waits through both steps.
        let activate = self.stage_and_activate_terminal_target().await?;
        assert_eq!(activate.status(), reqwest::StatusCode::NO_CONTENT);
        Ok(websocket)
    }

    /// Create one browser route with a named generation and return its
    /// capability URL. The URL carries the terminal token for that generation.
    async fn issue_browser_terminal_url(
        &self,
        generation: &str,
        route_lifetime: Duration,
    ) -> Result<String> {
        let request = self.terminal_session_request_with_generation(
            TerminalSessionMode::Browser,
            Vec::new(),
            route_lifetime,
            generation,
        )?;
        let response = self.send_terminal_session_request(&request).await?;
        assert!(response.status().is_success(), "{}", response.text().await?);
        let session = response.json::<IssueTerminalSessionResponse>().await?;
        Ok(session
            .browser
            .context("missing browser bundle")?
            .websocket_url)
    }

    /// Ask the gateway to open a browser terminal socket for one URL, and
    /// return the HTTP status it answered. 101 means the socket opened; 401
    /// means the gateway refused the terminal token.
    async fn browser_terminal_connect_status(&self, websocket_url: &str) -> Result<u16> {
        let mut request = websocket_url.into_client_request()?;
        request.headers_mut().insert(
            "origin",
            self.allowed_origin
                .parse()
                .context("invalid origin header")?,
        );
        match connect_async(request).await {
            Ok((websocket, response)) => {
                drop(websocket);
                Ok(response.status().as_u16())
            }
            Err(tokio_tungstenite::tungstenite::Error::Http(response)) => {
                Ok(response.status().as_u16())
            }
            Err(error) => Err(error.into()),
        }
    }

    /// Open a browser terminal socket for a URL that was already issued.
    async fn connect_browser_terminal(
        &self,
        websocket_url: &str,
    ) -> Result<WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>> {
        let mut request = websocket_url.into_client_request()?;
        request.headers_mut().insert(
            "origin",
            self.allowed_origin
                .parse()
                .context("invalid origin header")?,
        );
        let (websocket, _) = connect_async(request).await?;
        Ok(websocket)
    }

    async fn open_public_ssh_session(&self) -> Result<client::Handle<TestClient>> {
        let config = client_config(&self.public_host_public);
        russh::client::connect(
            config,
            self.public_ssh_addr,
            TestClient {
                expected_server_key: self.public_host_public.clone(),
            },
        )
        .await
    }

    async fn authenticate_public_key(
        &self,
        session: &mut client::Handle<TestClient>,
        private_key_openssh: &str,
    ) -> Result<bool> {
        let route_key = Arc::new(russh::keys::decode_secret_key(private_key_openssh, None)?);
        let auth_result = session
            .authenticate_publickey(
                &self.route_username,
                PrivateKeyWithHashAlg::new(route_key, None),
            )
            .await?;
        Ok(auth_result.success())
    }

    async fn open_public_shell_with_private_key(
        &self,
        private_key_openssh: &str,
    ) -> Result<(client::Handle<TestClient>, Channel<client::Msg>)> {
        let mut session = self.open_public_ssh_session().await?;
        assert!(
            self.authenticate_public_key(&mut session, private_key_openssh)
                .await?,
            "native SSH authentication failed"
        );

        let channel = session.channel_open_session().await?;
        channel
            .request_pty(true, "xterm-256color", 80, 24, 0, 0, &[])
            .await?;
        channel.request_shell(true).await?;
        Ok((session, channel))
    }

    async fn ssh_exec(&self, command: &str) -> Result<String> {
        self.ssh_exec_with_private_key(&self.profile_client_private_key_openssh, command)
            .await
    }

    async fn ssh_exec_with_private_key(
        &self,
        private_key_openssh: &str,
        command: &str,
    ) -> Result<String> {
        let mut session = self.open_public_ssh_session().await?;
        assert!(
            self.authenticate_public_key(&mut session, private_key_openssh)
                .await?,
            "native SSH authentication failed"
        );

        let mut channel = session.channel_open_session().await?;
        channel.exec(true, command).await?;
        let mut output = String::new();
        while let Some(message) = channel.wait().await {
            match message {
                ChannelMsg::Data { data } => output.push_str(std::str::from_utf8(&data)?),
                ChannelMsg::ExtendedData { data, .. } => {
                    output.push_str(std::str::from_utf8(&data)?)
                }
                ChannelMsg::ExitStatus { exit_status } => {
                    assert_eq!(exit_status, 0);
                    break;
                }
                _ => {}
            }
        }
        Ok(output)
    }

    async fn put_run_mirror(
        &self,
        share_id: &str,
        claimed_at_ms: u64,
        authorized: bool,
    ) -> Result<reqwest::Response> {
        let mut request = reqwest::Client::new()
            .put(format!("http://{}/v1/run-mirrors/run-01", self.admin_addr))
            .json(&RunMirrorRequest {
                share_id: share_id.to_owned(),
                write_token: SHARE_WRITE_TOKEN.to_owned(),
                claimed_at_ms,
            });
        if authorized {
            request = request.header("x-stargate-admin-assertion", self.admin_token()?);
        }
        Ok(request.send().await?)
    }

    async fn delete_run_mirror(
        &self,
        share_id: &str,
        authorized: bool,
    ) -> Result<reqwest::StatusCode> {
        let mut request = reqwest::Client::new().delete(format!(
            "http://{}/v1/run-mirrors/run-01?share_id={share_id}",
            self.admin_addr
        ));
        if authorized {
            request = request.header("x-stargate-admin-assertion", self.admin_token()?);
        }
        Ok(request.send().await?.status())
    }

    fn admin_token(&self) -> Result<String> {
        #[derive(Serialize)]
        struct Claims<'a> {
            iss: &'a str,
            aud: &'a str,
            exp: u64,
            sub: &'a str,
        }

        Ok(encode(
            &Header::new(Algorithm::HS256),
            &Claims {
                iss: "https://issuer.test",
                aud: "stargate-admin",
                exp: u64::MAX / 2,
                sub: "worker",
            },
            &EncodingKey::from_secret(self.admin_secret.as_bytes())?,
        )?)
    }
}

impl Drop for Harness {
    fn drop(&mut self) {
        // Fallback for a test that returns through `?` before it reaches
        // `shutdown`. Cancelling alone still lets the task run to its next
        // await point; `shutdown` is what joins it.
        for (_, task) in &self.tasks {
            task.abort();
        }
    }
}

fn new_client_keypair() -> Result<(String, String)> {
    let mut rng = russh::keys::key::safe_rng();
    let key = russh::keys::PrivateKey::random(&mut rng, russh::keys::ssh_key::Algorithm::Ed25519)?;
    Ok((
        key.to_openssh(russh::keys::ssh_key::LineEnding::LF)?
            .to_string(),
        key.public_key().to_openssh()?,
    ))
}

async fn assert_websocket_closes(
    websocket: &mut WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
    within: Duration,
) -> Result<()> {
    tokio::time::timeout(within, async {
        loop {
            match websocket.next().await {
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => return,
                Some(Ok(_)) => continue,
            }
        }
    })
    .await
    .context("websocket remained open past its authorization expiry")?;
    Ok(())
}

async fn wait_for_native_channel_data(
    channel: &mut Channel<client::Msg>,
    expected: &str,
) -> Result<()> {
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            match channel.wait().await {
                Some(ChannelMsg::Data { data }) | Some(ChannelMsg::ExtendedData { data, .. }) => {
                    if std::str::from_utf8(&data)?.contains(expected) {
                        return Ok(());
                    }
                }
                Some(ChannelMsg::Close) | Some(ChannelMsg::Eof) | None => {
                    anyhow::bail!("native SSH channel closed before receiving {expected:?}")
                }
                Some(_) => continue,
            }
        }
    })
    .await
    .context("timed out waiting for native SSH channel data")?
}

async fn wait_for_native_channel_close(channel: &mut Channel<client::Msg>) -> Result<()> {
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            match channel.wait().await {
                Some(ChannelMsg::Close) | Some(ChannelMsg::Eof) | None => return Ok(()),
                Some(_) => continue,
            }
        }
    })
    .await
    .context("native SSH session did not close after key rotation")?
}

async fn browser_open_terminal(
    websocket: &mut WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
) -> Result<()> {
    browser_request_terminal(websocket).await?;
    browser_wait_for_ready(websocket).await
}

/// Ask for the terminal without waiting for it to become usable. A pending
/// route accepts this request and waits, which is the normal browser start.
async fn browser_request_terminal(
    websocket: &mut WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
) -> Result<()> {
    websocket
        .send(Message::Text(
            serde_json::json!({
                "type": "open",
                "cols": 80,
                "rows": 24,
            })
            .to_string()
            .into(),
        ))
        .await?;
    Ok(())
}

/// Wait for the gateway's `ready` frame on an already opened terminal.
async fn browser_wait_for_ready(
    websocket: &mut WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
) -> Result<()> {
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            match websocket.next().await {
                Some(Ok(Message::Text(text))) if text.contains("\"ready\"") => return Ok(()),
                Some(Ok(_)) => continue,
                Some(Err(error)) => return Err(error.into()),
                None => anyhow::bail!("websocket closed before ready"),
            }
        }
    })
    .await
    .context("timed out waiting for browser terminal readiness")?
}

/// Whether a `ready` frame arrived within a short window. `false` means the
/// gateway has not reported the terminal as usable yet.
async fn websocket_has_ready(
    websocket: &mut WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
) -> Result<bool> {
    Ok(tokio::time::timeout(Duration::from_millis(150), async {
        loop {
            match websocket.next().await {
                Some(Ok(Message::Text(text))) if text.contains("\"ready\"") => return true,
                Some(Ok(_)) => continue,
                Some(Err(_)) | None => return false,
            }
        }
    })
    .await
    .unwrap_or(false))
}

async fn read_browser_output(
    websocket: &mut WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
    expected: &str,
) -> Result<String> {
    tokio::time::timeout(Duration::from_secs(2), async {
        let mut output = String::new();
        loop {
            match websocket.next().await {
                Some(Ok(Message::Binary(data))) => {
                    output.push_str(std::str::from_utf8(data.as_ref())?);
                    if output.contains(expected) {
                        return Ok(output);
                    }
                }
                Some(Ok(Message::Text(text))) => {
                    if text.contains("\"error\"") {
                        anyhow::bail!("browser terminal error: {text}");
                    }
                }
                Some(Ok(_)) => {}
                Some(Err(error)) => return Err(error.into()),
                None => anyhow::bail!("browser terminal closed unexpectedly"),
            }
        }
    })
    .await
    .context("timed out waiting for browser terminal output")?
}

async fn serve_router(listener: TokioTcpListener, router: Router) {
    axum::serve(listener, router).await.expect("router serve");
}

fn client_config(expected_server_key: &russh::keys::ssh_key::PublicKey) -> Arc<client::Config> {
    let mut config = client::Config::default();
    if matches!(
        expected_server_key.algorithm(),
        SshAlgorithm::Ecdsa {
            curve: EcdsaCurve::NistP384
        }
    ) {
        config.preferred = Preferred {
            kex: Cow::Borrowed(&[kex::ECDH_SHA2_NISTP384]),
            key: Cow::Borrowed(&[SshAlgorithm::Ecdsa {
                curve: EcdsaCurve::NistP384,
            }]),
            host_key_certificates: Cow::Borrowed(&[]),
            cipher: Cow::Borrowed(&[cipher::AES_256_GCM]),
            mac: Cow::Borrowed(&[mac::HMAC_SHA512_ETM]),
            compression: Cow::Borrowed(&[compression::NONE]),
        };
    }
    Arc::new(config)
}

#[derive(Clone)]
struct TestTargetServer {
    allowed_username: String,
    allowed_public_key: russh::keys::ssh_key::PublicKey,
    host_key: russh::keys::PrivateKey,
    direct_channels: Arc<Mutex<HashSet<u32>>>,
    connections: Arc<AtomicUsize>,
    output_probe: Arc<native_output::OutputProbe>,
}

impl TestTargetServer {
    async fn run(self, listener: TokioTcpListener) -> Result<()> {
        let mut config = russh::server::Config::default();
        config.keys.push(self.host_key.clone());
        let config = Arc::new(config);
        let mut server = self;
        server.run_on_socket(config, &listener).await?;
        Ok(())
    }
}

impl server::Server for TestTargetServer {
    type Handler = Self;

    fn new_client(&mut self, _peer_addr: Option<std::net::SocketAddr>) -> Self::Handler {
        self.connections.fetch_add(1, Ordering::SeqCst);
        self.clone()
    }
}

impl server::Handler for TestTargetServer {
    type Error = anyhow::Error;

    async fn auth_publickey(
        &mut self,
        user: &str,
        key: server::VerifiedPublicKey<'_>,
    ) -> Result<Auth, Self::Error> {
        if user == self.allowed_username && key.public_key == &self.allowed_public_key {
            Ok(Auth::Accept)
        } else {
            Ok(Auth::reject())
        }
    }

    async fn channel_open_session(
        &mut self,
        _channel: russh::Channel<Msg>,
        reply: server::ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        reply.accept().await;
        Ok(())
    }

    async fn channel_open_direct_tcpip(
        &mut self,
        channel: Channel<Msg>,
        host_to_connect: &str,
        port_to_connect: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: server::ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        if host_to_connect != "127.0.0.1" {
            reply
                .reject(ChannelOpenFailure::AdministrativelyProhibited)
                .await;
            return Ok(());
        }
        let Ok(port) = u16::try_from(port_to_connect) else {
            reply.reject(ChannelOpenFailure::ConnectFailed).await;
            return Ok(());
        };
        let Ok(mut target) = tokio::net::TcpStream::connect((host_to_connect, port)).await else {
            reply.reject(ChannelOpenFailure::ConnectFailed).await;
            return Ok(());
        };
        self.direct_channels
            .lock()
            .expect("direct channel mutex")
            .insert(channel.id().number());
        reply.accept().await;
        let direct_channels = self.direct_channels.clone();
        let channel_id = channel.id().number();
        tokio::spawn(async move {
            let mut channel = channel.into_stream();
            let _ = tokio::io::copy_bidirectional(&mut channel, &mut target).await;
            direct_channels
                .lock()
                .expect("direct channel mutex")
                .remove(&channel_id);
        });
        Ok(())
    }

    async fn pty_request(
        &mut self,
        channel: ChannelId,
        _term: &str,
        _col_width: u32,
        _row_height: u32,
        _pix_width: u32,
        _pix_height: u32,
        _modes: &[(russh::Pty, u32)],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        session.channel_success(channel)?;
        Ok(())
    }

    async fn shell_request(
        &mut self,
        channel: ChannelId,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        session.channel_success(channel)?;
        session.data(channel, "shell ready\n")?;
        Ok(())
    }

    async fn exec_request(
        &mut self,
        channel: ChannelId,
        data: &[u8],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        session.channel_success(channel)?;
        if native_output::start_output(data, channel, session, self.output_probe.clone())? {
            return Ok(());
        }
        let response = format!("exec:{}\n", std::str::from_utf8(data)?);
        session.data(channel, response.into_bytes())?;
        session.exit_status_request(channel, 0)?;
        session.close(channel)?;
        Ok(())
    }

    async fn data(
        &mut self,
        channel: ChannelId,
        data: &[u8],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        if !self
            .direct_channels
            .lock()
            .expect("direct channel mutex")
            .contains(&channel.number())
        {
            session.data(channel, data.to_vec())?;
        }
        Ok(())
    }
}

async fn workspace_app_http(uri: axum::http::Uri, headers: HeaderMap) -> Response {
    let host = headers
        .get(axum::http::header::HOST)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    let cookie = headers
        .get(axum::http::header::COOKIE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    let forwarded_host = headers
        .get("x-forwarded-host")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    let forwarded_proto = headers
        .get("x-forwarded-proto")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    let forwarded_port = headers
        .get("x-forwarded-port")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    let forwarded = headers
        .get("forwarded")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    let mut response = format!(
        "{uri}|{host}|{cookie}|{forwarded_host}|{forwarded_proto}|{forwarded_port}|{forwarded}"
    )
    .into_response();
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=86400"),
    );
    response.headers_mut().append(
        header::SET_COOKIE,
        HeaderValue::from_static(
            "application_session=kept; Domain=attacker.test; Path=/; HttpOnly",
        ),
    );
    response.headers_mut().append(
        header::SET_COOKIE,
        HeaderValue::from_static("__Host-intar-wapp-clobber=bad; Path=/; Secure"),
    );
    response.headers_mut().append(
        header::SET_COOKIE,
        HeaderValue::from_static("malformed-cookie"),
    );
    response
}

async fn workspace_app_websocket(ws: WebSocketUpgrade) -> Response {
    ws.on_upgrade(|mut socket| async move {
        while let Some(Ok(message)) = socket.recv().await {
            if matches!(message, axum::extract::ws::Message::Close(_)) {
                break;
            }
            if socket.send(message).await.is_err() {
                break;
            }
        }
    })
}

struct TestClient {
    expected_server_key: russh::keys::ssh_key::PublicKey,
}

impl client::Handler for TestClient {
    type Error = anyhow::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &russh::keys::PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        Ok(matches!(
            server_public_key,
            russh::keys::PublicKeyOrCertificate::PublicKey { key, .. }
                if key == &self.expected_server_key
        ))
    }
}
