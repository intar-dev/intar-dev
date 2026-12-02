//! An attendee's app, as `subspace` is in it, against a workshop host.

use abydos::host::{HostOptions, serve};
use abydos::invite::{HostIdentity, Invite};
use abydos::workshop::Workshop;
use sha2::{Digest as _, Sha256};
use subspace::{Subspace, Tokens};
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::TcpListener;

/// The one attendee of a running host.
fn attendee_id(running: &abydos::host::Running) -> String {
    let workshop = running.workshop.lock().expect("workshop");
    workshop.attendees().next().expect("attendee").id.clone()
}

fn bundle() -> subspace::contract::WorkshopBundleV1 {
    serde_json::from_value(serde_json::json!({
        "protocol": 1, "organizationId": "org", "expiresAtUnixMs": 1,
        "course": { "courseId": "course", "title": "Course", "bodyMarkdown": "", "lectures": [{
            "lectureId": "web", "title": "Web", "bodyMarkdown": "Theory.",
            "lab": {
                "scenarioId": "acme/web", "rev": "r1", "guestContract": 3, "title": "Web",
                "briefing": "Fix it.", "solution": "SOLUTION", "hints": [],
                "tasks": [{ "id": "serve", "title": "Serve", "machine": "web", "needs": [],
                  "optional": false, "ordinal": 0, "hints": [] }],
                "machines": [{ "name": "web", "image": "sha256:aa", "spec": "sha256:bb", "kino": "sha256:cc",
                  "cpuMillis": 1000, "memoryMib": 512, "diskMib": 4096, "egress": false, "terminal": true,
                  "cluster": false, "peers": [] }]
            }
        }]}
    }))
    .expect("bundle")
}

/// An HTTP client that trusts only the certificate `invite` pins.
fn client(invite: &Invite) -> reqwest::Client {
    let _ = rustls::crypto::ring::default_provider().install_default();
    reqwest::Client::builder()
        .tls_backend_preconfigured(abydos::tls::client_config(invite.pin).expect("tls"))
        .build()
        .expect("client")
}

#[tokio::test]
async fn an_attendee_joins_pulls_and_reports_through_its_own_channel() {
    let identity = HostIdentity::generate().expect("identity");
    let invite = Invite::parse(&identity.invite().code()).expect("code");
    let blobs = tempfile::tempdir().expect("blobs");
    let spec = b"{\"spec\":\"web\"}";
    let hex: String = Sha256::digest(spec)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    std::fs::write(blobs.path().join(&hex), spec).expect("blob");
    let roster = blobs.path().join("roster.json");

    let listener = TcpListener::bind(("127.0.0.1", 0)).await.expect("listen");
    let running = serve(
        listener,
        HostOptions {
            identity: identity.clone(),
            workshop: Workshop::new(bundle()),
            blobs: blobs.path().to_owned(),
            roster: Some(roster.clone()),
        },
    )
    .expect("serve");
    let base: url::Url = format!("https://{}", running.address).parse().expect("url");
    let http = client(&invite);

    // A wrong code is refused; the right one joins.
    let join = |secret: u32| {
        http.post(base.join("/workshop/join").expect("url"))
            .json(&serde_json::json!({ "secret": secret, "name": "Ada" }))
            .send()
    };
    assert_eq!(join(invite.secret ^ 1).await.expect("join").status(), 403);
    let joined: serde_json::Value = join(invite.secret)
        .await
        .expect("join")
        .json()
        .await
        .expect("body");
    let tokens = Tokens {
        access_token: joined["access_token"].as_str().expect("access").into(),
        refresh_token: joined["refresh_token"].as_str().map(str::to_owned),
        expires_at: u64::MAX,
    };
    let channel = Subspace::new(http.clone(), base.clone(), tokens);

    // The app's own calls: catalog, start, registry, report, learning.
    let catalog = channel.catalog().await.expect("catalog");
    assert_eq!(
        catalog.courses[0].lectures[0].scenario_id.as_deref(),
        Some("acme/web")
    );
    let run = channel
        .start_run("acme/web", None, &[3], "key")
        .await
        .expect("start")
        .run;
    assert_eq!(run.machines[0].spec, "sha256:bb");
    let got = channel
        .registry(&format!("/v2/specs/blobs/sha256:{hex}"))
        .await
        .expect("blob");
    assert_eq!(got.bytes().await.expect("bytes").as_ref(), spec);
    // A digest the host lacks, and a path that is no digest, are not found.
    for path in [
        format!("/v2/specs/blobs/sha256:{}", "0".repeat(64)),
        "/v2/specs/blobs/..%2Froster.json".into(),
    ] {
        assert!(channel.registry(&path).await.is_err(), "{path}");
    }
    let learning = channel
        .learning(&run.run_id)
        .await
        .expect("learning")
        .learning;
    assert_eq!(learning.checks[0].status, "checking");
    assert!(channel.history().await.expect("history").runs.is_empty());

    // The host's shell: the attendee parks a connection, the host takes it
    // and reaches the machine the attendee runs under that name.
    let ssh = TcpListener::bind(("127.0.0.1", 0)).await.expect("bind");
    let port = ssh.local_addr().expect("address").port();
    tokio::spawn(async move {
        let (mut guest, _) = ssh.accept().await.expect("accept");
        guest.write_all(b"SSH-2.0-guest\r\n").await.expect("banner");
    });
    let token = channel.tokens().await.access_token;
    let parked = abydos::relay::dial(&http, &base, &token)
        .await
        .expect("dial");
    tokio::spawn(abydos::relay::serve(parked, move |machine| {
        (machine == "web").then(|| (port, vec!["ssh-ed25519 AAAA guest".to_owned()]))
    }));
    let id = attendee_id(&running);
    let machine = running
        .workshop
        .lock()
        .expect("workshop")
        .shell_machine(&id)
        .expect("machine");
    let opened = loop {
        // The upgrade is parked a moment after its answer.
        match running.relays.open(&id, &machine).await {
            Ok(opened) => break opened,
            Err(_) => tokio::time::sleep(std::time::Duration::from_millis(20)).await,
        }
    };
    let (mut stream, keys) = opened;
    assert_eq!(keys, ["ssh-ed25519 AAAA guest"]);
    let mut banner = [0u8; 15];
    stream.read_exact(&mut banner).await.expect("banner");
    assert_eq!(&banner, b"SSH-2.0-guest\r\n");
    // Without its token, nobody parks a connection.
    assert!(abydos::relay::dial(&http, &base, "nobody").await.is_err());

    // A restarted host takes the attendee back through the refresh token,
    // once the roster has been written: within a few seconds of a change.
    for _ in 0..100 {
        if roster.exists() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    running.task.abort();
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.expect("listen");
    let mut workshop = Workshop::new(bundle());
    workshop
        .restore(&std::fs::read(&roster).expect("roster"))
        .expect("restore");
    let running = serve(
        listener,
        HostOptions {
            identity: identity.clone(),
            workshop,
            blobs: blobs.path().to_owned(),
            roster: None,
        },
    )
    .expect("serve");
    let moved: url::Url = format!("https://{}", running.address).parse().expect("url");
    let channel = Subspace::new(http.clone(), moved, channel.tokens().await);
    assert_eq!(
        channel.run(&run.run_id).await.expect("run").run.run_id,
        run.run_id
    );

    // Another host with the same code but its own certificate is not trusted.
    let impostor = HostIdentity {
        secret: identity.secret,
        ..HostIdentity::generate().expect("impostor")
    };
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.expect("listen");
    let fake = serve(
        listener,
        HostOptions {
            identity: impostor,
            workshop: Workshop::new(bundle()),
            blobs: blobs.path().to_owned(),
            roster: None,
        },
    )
    .expect("serve");
    let fake_base: url::Url = format!("https://{}", fake.address).parse().expect("url");
    assert!(
        http.post(fake_base.join("/workshop/join").expect("url"))
            .json(&serde_json::json!({ "secret": invite.secret, "name": "Ada" }))
            .send()
            .await
            .is_err()
    );
}
