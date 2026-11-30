//! The client against a stand-in for intar's provider and channel routes.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::{Value, json};
use sha2::{Digest as _, Sha256};
use subspace::{Error, SignIn, Subspace, Tokens};
use url::Url;

#[derive(Default)]
struct Server {
    /// code → (challenge, redirect_uri)
    codes: HashMap<String, (String, String)>,
    access: u32,
    refreshes: u32,
    closed: bool,
    idempotency_keys: Vec<String>,
}
type Shared = Arc<Mutex<Server>>;

fn run(active: bool) -> Value {
    json!({ "runId": "run-1", "scenarioId": "intar/web", "state": if active { "provisioning" } else { "completed" },
        "active": active, "executionId": "run-1", "generation": 1,
        "machines": [{ "name": "web", "image": "sha256:a", "spec": "sha256:b", "kino": "sha256:c", "mode": "learn",
            "cpuMillis": 1000, "memoryMib": 512, "diskMib": 4096, "egress": false, "terminal": true, "peers": [] }] })
}

fn bearer_ok(server: &Server, headers: &HeaderMap) -> bool {
    headers
        .get("authorization")
        .and_then(|value| value.to_str().ok())
        == Some(&format!("Bearer access-{}", server.access))
}

async fn token(State(shared): State<Shared>, body: String) -> (StatusCode, Json<Value>) {
    let fields: HashMap<String, String> = url::form_urlencoded::parse(body.as_bytes())
        .into_owned()
        .collect();
    let mut server = shared.lock().expect("lock");
    let field = |name: &str| fields.get(name).cloned().unwrap_or_default();
    let granted = match field("grant_type").as_str() {
        "authorization_code" => {
            server
                .codes
                .remove(&field("code"))
                .is_some_and(|(challenge, redirect_uri)| {
                    URL_SAFE_NO_PAD.encode(Sha256::digest(field("code_verifier").as_bytes()))
                        == challenge
                        && redirect_uri == field("redirect_uri")
                })
        }
        "refresh_token" => {
            let current = format!("refresh-{}", server.access);
            server.refreshes += 1;
            field("refresh_token") == current
        }
        _ => false,
    };
    if !granted || field("client_id") != "intar-jumper" {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid_grant" })),
        );
    }
    server.access += 1;
    (
        StatusCode::OK,
        Json(json!({ "access_token": format!("access-{}", server.access),
        "refresh_token": format!("refresh-{}", server.access), "expires_in": 3600 })),
    )
}

async fn start(
    State(shared): State<Shared>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> (StatusCode, Json<Value>) {
    let mut server = shared.lock().expect("lock");
    if !bearer_ok(&server, &headers) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "unauthorized", "code": "signed_out" })),
        );
    }
    assert_eq!(body["protocol"], 1);
    assert_eq!(body["scenarioId"], "intar/web");
    assert_eq!(body["guestContracts"], json!([3]));
    assert_eq!(body["arch"], std::env::consts::ARCH);
    assert_eq!(body["clusters"], true);
    let key = headers["idempotency-key"].to_str().expect("key").to_owned();
    let reused = server.idempotency_keys.contains(&key);
    server.idempotency_keys.push(key);
    (
        if reused {
            StatusCode::OK
        } else {
            StatusCode::CREATED
        },
        Json(json!({ "protocol": 1, "run": run(true), "reused": reused })),
    )
}

async fn act(
    State(shared): State<Shared>,
    headers: HeaderMap,
    Path((_, action)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> (StatusCode, Json<Value>) {
    let mut server = shared.lock().expect("lock");
    if !bearer_ok(&server, &headers) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "unauthorized", "code": "signed_out" })),
        );
    }
    if action == "end" {
        assert_eq!(body, json!({}));
        server.closed = true;
        return (
            StatusCode::OK,
            Json(json!({ "protocol": 1, "run": run(false) })),
        );
    }
    if server.closed {
        return (
            StatusCode::CONFLICT,
            Json(
                json!({ "error": "the run has ended", "code": "run_closed", "protocol": 1, "run": run(false) }),
            ),
        );
    }
    assert_eq!(body["vms"], json!([]));
    (
        StatusCode::OK,
        Json(json!({ "protocol": 1, "run": run(true) })),
    )
}

/// intar's run CLI route: a view for `web`, a renderable error behind a 400
/// for a bad command, and something that is no answer for `broken`.
async fn cli(
    State(shared): State<Shared>,
    headers: HeaderMap,
    Path((_, machine)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> (StatusCode, Json<Value>) {
    if !bearer_ok(&shared.lock().expect("lock"), &headers) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "unauthorized", "code": "signed_out" })),
        );
    }
    let id = body["request_id"].clone();
    match machine.as_str() {
        "web" if body["action"]["kind"] == "status" => {
            let mut answer: Value = serde_json::from_str(include_str!(
                "../../intar-contracts/fixtures/run-cli/response-v1.json"
            ))
            .expect("fixture");
            answer["request_id"] = id;
            (StatusCode::OK, Json(answer))
        }
        "web" => (
            StatusCode::BAD_REQUEST,
            Json(
                json!({ "protocol_version": 1, "request_id": id, "result": { "kind": "error",
                "error": { "code": "locked", "message": "No hint is ready for that check.", "retryable": false } } }),
            ),
        ),
        "liar" => {
            let mut answer: Value = serde_json::from_str(include_str!(
                "../../intar-contracts/fixtures/run-cli/response-v1.json"
            ))
            .expect("fixture");
            answer["request_id"] = id;
            (StatusCode::BAD_GATEWAY, Json(answer))
        }
        _ => (
            StatusCode::BAD_GATEWAY,
            Json(json!({ "error": "upstream" })),
        ),
    }
}

async fn serve() -> (Url, Shared) {
    // reqwest has no crypto provider of its own; every test serves first.
    let _ = rustls::crypto::ring::default_provider().install_default();
    let shared = Shared::default();
    let app = Router::new()
        .route("/api/auth/oauth2/token", post(token))
        .route(
            "/api/local/catalog",
            // The website's answer, with fields this client does not read.
            get(|| async {
                Json(json!({ "protocol": 1, "courses": [{ "courseId": "c1", "organizationId": null,
                    "organizationName": null, "title": "Web", "summary": "s", "bodyMarkdown": "b", "sequential": true,
                    "lectures": [{ "lectureId": "l1", "title": "Serve", "summary": "s", "category": "web", "tags": ["nginx"],
                        "difficulty": "easy", "estimatedMinutes": 10, "scenarioId": "intar/web", "state": "available",
                        "blockedBy": null, "activeRunId": null, "scenarioReady": true }] }] }))
            }),
        )
        .route(
            "/api/local/app-release",
            // Offers a release to an Apple-silicon Mac and none to anything else.
            get(|axum::extract::RawQuery(query): axum::extract::RawQuery| async move {
                let release = (query.as_deref() == Some("os=macos&arch=aarch64")).then(|| {
                    json!({ "version": "0.2.0", "sha256": "ab".repeat(32), "url": "https://example.test/app.zip" })
                });
                Json(json!({ "protocol": 1, "release": release }))
            }),
        )
        .route("/api/local/runs/{id}/machines/{machine}/cli", post(cli))
        .route("/api/local/runs", post(start))
        .route("/api/local/runs/{id}/{action}", post(act))
        .route(
            "/api/local/runs/{id}",
            get(|| async { Json(json!({ "protocol": 1, "run": run(true) })) }),
        )
        .with_state(shared.clone());
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .expect("bind");
    let base =
        Url::parse(&format!("http://{}", listener.local_addr().expect("addr"))).expect("url");
    tokio::spawn(async move { axum::serve(listener, app).await.expect("serve") });
    (base, shared)
}

/// What the browser does: consent, then back to the app's loopback port.
async fn browser(shared: &Shared, authorize: &Url, state_override: Option<&str>) {
    let query: HashMap<String, String> = authorize.query_pairs().into_owned().collect();
    assert_eq!(query["client_id"], "intar-jumper");
    assert_eq!(query["scope"], "offline_access local-runs");
    assert_eq!(query["code_challenge_method"], "S256");
    shared.lock().expect("lock").codes.insert(
        "code-1".into(),
        (
            query["code_challenge"].clone(),
            query["redirect_uri"].clone(),
        ),
    );
    let http = reqwest::Client::new();
    // A stray request first: the listener must keep waiting.
    let stray = query["redirect_uri"].replace("/callback", "/favicon.ico");
    assert_eq!(http.get(stray).send().await.expect("stray").status(), 404);
    let mut back = Url::parse(&query["redirect_uri"]).expect("redirect");
    back.query_pairs_mut()
        .append_pair("code", "code-1")
        .append_pair("state", state_override.unwrap_or(&query["state"]));
    http.get(back).send().await.expect("callback");
}

#[tokio::test]
async fn signs_in_and_drives_a_run() {
    let (base, shared) = serve().await;
    let http = reqwest::Client::new();

    let sign_in = SignIn::begin(&base).await.expect("begin");
    let authorize = sign_in.authorize_url().clone();
    let (tokens, ()) = tokio::join!(sign_in.finish(&http), browser(&shared, &authorize, None));
    let tokens = tokens.expect("tokens");
    assert_eq!(tokens.access_token, "access-1");

    let channel = Subspace::new(http.clone(), base.clone(), tokens);
    let catalog = channel.catalog().await.expect("catalog");
    let lecture = &catalog.courses[0].lectures[0];
    assert_eq!(
        (lecture.scenario_id.as_deref(), lecture.state.as_str()),
        (Some("intar/web"), "available")
    );

    let started = channel
        .start_run("intar/web", None, &[3], "key-1")
        .await
        .expect("start");
    assert_eq!(
        (started.run.run_id.as_str(), started.reused),
        ("run-1", Some(false))
    );
    assert_eq!(started.run.machines[0].cpu_millis, 1000);
    assert_eq!(
        channel
            .start_run("intar/web", None, &[3], "key-1")
            .await
            .expect("replay")
            .reused,
        Some(true)
    );
    assert!(channel.run("run-1").await.expect("read").run.active);

    // The server stops honouring the access token: one refresh, then the call goes through.
    shared.lock().expect("lock").access = 7;
    let stale = Subspace::new(
        http.clone(),
        base.clone(),
        Tokens {
            access_token: "access-1".into(),
            refresh_token: Some("refresh-7".into()),
            expires_at: 0,
        },
    );
    assert!(
        stale
            .report("run-1", vec![])
            .await
            .expect("report")
            .run
            .active
    );
    assert_eq!(stale.tokens().await.access_token, "access-8");
    assert_eq!(shared.lock().expect("lock").refreshes, 1);

    // The guest's `intar` command, passed on: a view, a renderable refusal
    // behind an error status, and answers that are not to be trusted.
    let command = |kind: &str| -> intar_contracts::run_cli::RunCliRequestV1 {
        serde_json::from_value(
            json!({ "protocol_version": 1, "request_id": "r1", "action": { "kind": kind } }),
        )
        .expect("request")
    };
    let view = stale
        .run_cli("run-1", "web", &command("status"))
        .await
        .expect("status");
    assert!(matches!(
        view.result,
        intar_contracts::run_cli::RunCliResultV1::Ok { .. }
    ));
    assert_eq!(view.request_id, "r1");
    let locked = stale
        .run_cli("run-1", "web", &command("hints"))
        .await
        .expect("a renderable refusal");
    assert!(matches!(
        locked.result,
        intar_contracts::run_cli::RunCliResultV1::Error { .. }
    ));
    for machine in ["liar", "broken"] {
        assert!(
            matches!(
                stale.run_cli("run-1", machine, &command("status")).await,
                Err(Error::Refused { .. })
            ),
            "{machine}"
        );
    }

    // A closed run comes back with the refusal, so the caller can stop its VMs.
    assert!(!stale.end_run("run-1").await.expect("end").run.active);
    match stale.report("run-1", vec![]).await {
        Err(Error::Refused {
            status: 409,
            code,
            run: Some(run),
            ..
        }) => {
            assert_eq!(code, "run_closed");
            assert!(!run.active);
        }
        other => panic!("expected run_closed, got {other:?}"),
    }

    // No refresh token, or one the provider refuses: signed out, with no retry loop.
    let gone = Subspace::new(
        http.clone(),
        base.clone(),
        Tokens {
            access_token: "old".into(),
            refresh_token: Some("spent".into()),
            expires_at: 0,
        },
    );
    assert!(matches!(gone.end_run("run-1").await, Err(Error::SignedOut)));
    let none = Subspace::new(
        http,
        base,
        Tokens {
            access_token: "old".into(),
            refresh_token: None,
            expires_at: 0,
        },
    );
    assert!(matches!(none.end_run("run-1").await, Err(Error::SignedOut)));
}

#[tokio::test]
async fn refuses_a_callback_from_another_sign_in() {
    let (base, shared) = serve().await;
    let http = reqwest::Client::new();
    let sign_in = SignIn::begin(&base).await.expect("begin");
    let authorize = sign_in.authorize_url().clone();
    let (tokens, ()) = tokio::join!(
        sign_in.finish(&http),
        browser(&shared, &authorize, Some("someone-elses-state"))
    );
    assert!(matches!(tokens, Err(Error::SignIn(_))));
    // The code was never exchanged.
    assert_eq!(shared.lock().expect("lock").access, 0);
}

#[tokio::test]
async fn asks_for_the_app_release_of_this_computer_without_a_sign_in() {
    let (base, _) = serve().await;
    let release = subspace::app_release(&reqwest::Client::new(), &base)
        .await
        .expect("answer");
    // The stand-in offers one to an Apple-silicon Mac only.
    if (std::env::consts::OS, std::env::consts::ARCH) == ("macos", "aarch64") {
        let release = release.expect("release");
        assert_eq!(release.version, "0.2.0");
        assert_eq!(release.url, "https://example.test/app.zip");
    } else {
        assert_eq!(release, None);
    }
}

/// A stand-in for intar's `/heliopolis/token` and `/v2`, and for Heliopolis.
#[derive(Default)]
struct Registries {
    /// What the token route answers: 200 issues a token.
    token_status: u16,
    issued: u32,
    /// Heliopolis takes this token only.
    current: String,
    heliopolis: HashMap<String, Vec<u8>>,
    worker: HashMap<String, Vec<u8>>,
    /// Paths intar's `/v2` was asked for.
    worker_paths: Vec<String>,
    /// Authorization headers Heliopolis saw.
    heliopolis_auth: Vec<String>,
    heliopolis_origin: String,
    /// Issue tokens Heliopolis does not take.
    stale: bool,
}
type SharedRegistries = Arc<Mutex<Registries>>;

fn last_segment(path: &str) -> String {
    path.rsplit('/').next().unwrap_or_default().to_owned()
}

async fn serve_registries() -> (Subspace, SharedRegistries) {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let shared = SharedRegistries::default();
    shared.lock().expect("lock").token_status = 200;

    async fn heliopolis(
        State(shared): State<SharedRegistries>,
        Path(path): Path<String>,
        headers: HeaderMap,
    ) -> Result<Vec<u8>, StatusCode> {
        let mut registries = shared.lock().expect("lock");
        let auth = headers
            .get("authorization")
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default()
            .to_owned();
        registries.heliopolis_auth.push(auth.clone());
        if auth != format!("Bearer {}", registries.current) {
            return Err(StatusCode::UNAUTHORIZED);
        }
        assert!(
            path.starts_with("machines/manifests/") || path.starts_with("machines/blobs/"),
            "{path}"
        );
        registries
            .heliopolis
            .get(&last_segment(&path))
            .cloned()
            .ok_or(StatusCode::NOT_FOUND)
    }
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .expect("listen");
    let origin = format!("http://{}", listener.local_addr().expect("address"));
    shared.lock().expect("lock").heliopolis_origin = origin;
    let app = Router::new()
        .route("/v2/{*path}", get(heliopolis))
        .with_state(Arc::clone(&shared));
    tokio::spawn(async move { axum::serve(listener, app).await });

    async fn token(
        State(shared): State<SharedRegistries>,
        headers: HeaderMap,
    ) -> (StatusCode, Json<Value>) {
        assert_eq!(
            headers
                .get("authorization")
                .and_then(|value| value.to_str().ok()),
            Some("Bearer access-1")
        );
        let mut registries = shared.lock().expect("lock");
        if registries.token_status != 200 {
            return (
                StatusCode::from_u16(registries.token_status).expect("status"),
                Json(json!({})),
            );
        }
        registries.issued += 1;
        let token = format!("heliopolis-{}", registries.issued);
        if !registries.stale {
            registries.current.clone_from(&token);
        }
        (
            StatusCode::OK,
            Json(json!({ "token": token, "expires_in": 300,
            "registry": registries.heliopolis_origin })),
        )
    }
    async fn worker(
        State(shared): State<SharedRegistries>,
        Path(path): Path<String>,
    ) -> Result<Vec<u8>, StatusCode> {
        let mut registries = shared.lock().expect("lock");
        registries.worker_paths.push(path.clone());
        registries
            .worker
            .get(&last_segment(&path))
            .cloned()
            .ok_or(StatusCode::NOT_FOUND)
    }
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .expect("listen");
    let base: Url = format!("http://{}", listener.local_addr().expect("address"))
        .parse()
        .expect("url");
    let app = Router::new()
        .route("/heliopolis/token", get(token))
        .route("/v2/{*path}", get(worker))
        .with_state(Arc::clone(&shared));
    tokio::spawn(async move { axum::serve(listener, app).await });
    let channel = Subspace::new(
        reqwest::Client::new(),
        base,
        Tokens {
            access_token: "access-1".into(),
            refresh_token: None,
            expires_at: u64::MAX,
        },
    );
    (channel, shared)
}

const IMAGE: &str = "sha256:1111111111111111111111111111111111111111111111111111111111111111";
const OLD_IMAGE: &str = "sha256:2222222222222222222222222222222222222222222222222222222222222222";
const BLOB: &str = "sha256:3333333333333333333333333333333333333333333333333333333333333333";

async fn body(channel: &Subspace, image: &str, kind: &str, digest: &str) -> Result<Vec<u8>, Error> {
    Ok(channel
        .machine(image, kind, digest)
        .await?
        .bytes()
        .await?
        .to_vec())
}

#[tokio::test]
async fn reads_a_machine_image_from_heliopolis_or_whole_from_intar() {
    let (channel, shared) = serve_registries().await;
    {
        let mut registries = shared.lock().expect("lock");
        registries
            .heliopolis
            .insert(IMAGE.into(), b"manifest".to_vec());
        registries.heliopolis.insert(BLOB.into(), b"blob".to_vec());
        registries
            .worker
            .insert(OLD_IMAGE.into(), b"old manifest".to_vec());
        registries.worker.insert(BLOB.into(), b"old blob".to_vec());
    }

    // Heliopolis holds IMAGE: all of it comes from there.
    assert_eq!(
        body(&channel, IMAGE, "manifests", IMAGE)
            .await
            .expect("manifest"),
        b"manifest"
    );
    assert_eq!(
        body(&channel, IMAGE, "blobs", BLOB).await.expect("blob"),
        b"blob"
    );
    // It lacks OLD_IMAGE, pushed before the copy: all of it comes from intar.
    assert_eq!(
        body(&channel, OLD_IMAGE, "manifests", OLD_IMAGE)
            .await
            .expect("old"),
        b"old manifest"
    );
    assert_eq!(
        body(&channel, OLD_IMAGE, "blobs", BLOB)
            .await
            .expect("old blob"),
        b"old blob"
    );

    {
        let registries = shared.lock().expect("lock");
        let old_hex = &OLD_IMAGE["sha256:".len()..];
        assert_eq!(
            registries.worker_paths,
            vec![
                format!("machines/{old_hex}/manifests/{OLD_IMAGE}"),
                format!("machines/{old_hex}/blobs/{BLOB}"),
            ]
        );
        assert_eq!(registries.issued, 2, "one token per image");
        assert!(
            registries
                .heliopolis_auth
                .iter()
                .all(|auth| auth.starts_with("Bearer heliopolis-")),
            "the sign-in never goes to the registry: {:?}",
            registries.heliopolis_auth
        );
    }

    // An ended token is renewed once.
    shared.lock().expect("lock").current = "gone".into();
    assert_eq!(
        body(&channel, IMAGE, "blobs", BLOB).await.expect("renewed"),
        b"blob"
    );
    assert_eq!(shared.lock().expect("lock").issued, 3);

    // A fresh token refused too fails the fetch, after one renewal.
    {
        let mut registries = shared.lock().expect("lock");
        registries.stale = true;
        registries.current = "gone".into();
    }
    let error = body(&channel, IMAGE, "blobs", BLOB)
        .await
        .expect_err("refused");
    assert!(
        matches!(error, Error::Refused { status: 401, .. }),
        "{error}"
    );
    assert_eq!(shared.lock().expect("lock").issued, 4);
}

#[tokio::test]
async fn only_a_missing_token_route_sends_a_machine_image_to_intar() {
    let (channel, shared) = serve_registries().await;
    shared
        .lock()
        .expect("lock")
        .worker
        .insert(IMAGE.into(), b"manifest".to_vec());

    shared.lock().expect("lock").token_status = 503;
    let error = body(&channel, IMAGE, "manifests", IMAGE)
        .await
        .expect_err("token route fails");
    assert!(
        matches!(error, Error::Refused { status: 503, .. }),
        "{error}"
    );
    assert!(shared.lock().expect("lock").worker_paths.is_empty());

    shared.lock().expect("lock").token_status = 404;
    assert_eq!(
        body(&channel, IMAGE, "manifests", IMAGE)
            .await
            .expect("off"),
        b"manifest"
    );
}
