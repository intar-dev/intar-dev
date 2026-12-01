//! Heliopolis against an in-process S3 (`s3s-fs`), end to end over HTTP.

use std::sync::Arc;
use std::time::Duration;

use heliopolis::{App, Settings, s3::Store, token::Verifier};
use jsonwebtoken::{Algorithm, EncodingKey, Header};
use reqwest::{Client, StatusCode, header};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

// Test-only keys, generated for this file.
const KEY: &str = "-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIN2Vvsw4gDRp05xJfQAVqmsoz1Mz9gwOwTKIcCrKIPFB\n-----END PRIVATE KEY-----\n";
const PUBLIC: &str = "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAYDtDykDxWkd88ayVdg1/kKLvUyR+hWNumL1vQ5kve1g=\n-----END PUBLIC KEY-----\n";
const OTHER_KEY: &str = "-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIHCeNetPi/xswLWfg1OnFW6qIPRPenFVQOpACP1d9iZn\n-----END PRIVATE KEY-----\n";
const MANIFEST: &str = "application/vnd.oci.image.manifest.v1+json";

struct Registry {
    url: String,
    app: Arc<App>,
    client: Client,
    _dirs: (tempfile::TempDir, tempfile::TempDir),
}

/// Heliopolis in front of an S3: an in-process `s3s-fs` on a temporary
/// directory, or, when `HELIOPOLIS_TEST_S3` is
/// `<endpoint>,<region>,<access key>,<secret key>`, a new bucket there.
async fn start(gc_grace: Duration, roots_max_age: Duration, gc_delete: bool) -> Registry {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let s3_root = tempfile::tempdir().expect("S3 directory");
    let (endpoint, region, access, secret, bucket) = match std::env::var("HELIOPOLIS_TEST_S3") {
        Ok(external) => {
            let parts: Vec<&str> = external.split(',').collect();
            let [endpoint, region, access, secret] = parts[..] else {
                panic!("HELIOPOLIS_TEST_S3 is <endpoint>,<region>,<access key>,<secret key>");
            };
            let bucket = format!("heliopolis-test-{}", uuid::Uuid::new_v4());
            create_bucket(endpoint, region, access, secret, &bucket).await;
            (
                endpoint.to_owned(),
                region.to_owned(),
                access.to_owned(),
                secret.to_owned(),
                bucket,
            )
        }
        Err(_) => (
            format!("http://{}", serve_s3fs(s3_root.path()).await),
            "us-east-1".to_owned(),
            "access".to_owned(),
            "secret-key".to_owned(),
            "intar".to_owned(),
        ),
    };
    let state = tempfile::tempdir().expect("state directory");
    let store = Store::new(
        endpoint.parse().expect("endpoint"),
        bucket,
        region,
        rusty_s3::Credentials::new(access, secret),
    )
    .expect("store");
    let app = App::new(
        store,
        Verifier::new(&[PUBLIC.to_owned()], "https://intar.dev", "heliopolis").expect("verifier"),
        Settings {
            issuer: "https://intar.dev".into(),
            audience: "heliopolis".into(),
            realm: "https://intar.dev/v2/token".into(),
            state_dir: state.path().to_owned(),
            max_blob_bytes: 1 << 20,
            max_spool_bytes: 1 << 24,
            gc_grace,
            roots_max_age,
            gc_delete,
        },
    )
    .expect("app");
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("port");
    let url = format!("http://{}", listener.local_addr().expect("address"));
    let router = heliopolis::router(app.clone());
    tokio::spawn(async move { axum::serve(listener, router).await });
    Registry {
        url,
        app,
        client: Client::new(),
        _dirs: (s3_root, state),
    }
}

async fn serve_s3fs(root: &std::path::Path) -> std::net::SocketAddr {
    std::fs::create_dir(root.join("intar")).expect("bucket");
    let mut builder =
        s3s::service::S3ServiceBuilder::new(s3s_fs::FileSystem::new(root).expect("s3s-fs"));
    builder.set_auth(s3s::auth::SimpleAuth::from_single("access", "secret-key"));
    let service = builder.build();
    let s3 = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("S3 port");
    let address = s3.local_addr().expect("S3 address");
    tokio::spawn(async move {
        loop {
            let Ok((socket, _)) = s3.accept().await else {
                return;
            };
            let service = service.clone();
            tokio::spawn(async move {
                let _ = hyper::server::conn::http1::Builder::new()
                    .serve_connection(hyper_util::rt::TokioIo::new(socket), service)
                    .await;
            });
        }
    });
    address
}

async fn create_bucket(endpoint: &str, region: &str, access: &str, secret: &str, name: &str) {
    use rusty_s3::S3Action;
    let bucket = rusty_s3::Bucket::new(
        endpoint.parse().expect("endpoint"),
        rusty_s3::UrlStyle::Path,
        name.to_owned(),
        region.to_owned(),
    )
    .expect("bucket");
    let credentials = rusty_s3::Credentials::new(access, secret);
    let url = bucket
        .create_bucket(&credentials)
        .sign(Duration::from_secs(60));
    let response = Client::new()
        .put(url)
        .header(header::CONTENT_LENGTH, 0)
        .send()
        .await
        .expect("create bucket");
    assert!(
        response.status().is_success(),
        "create bucket: {}",
        response.status()
    );
}

fn sign(key: &str, claims: Value) -> String {
    let key = EncodingKey::from_ed_pem(key.as_bytes()).expect("test key");
    jsonwebtoken::encode(&Header::new(Algorithm::EdDSA), &claims, &key).expect("token")
}

fn token(access: Value) -> String {
    token_with(access, json!(null))
}

fn token_with(access: Value, budget: Value) -> String {
    let exp = time::OffsetDateTime::now_utc().unix_timestamp() + 300;
    sign(
        KEY,
        json!({ "iss": "https://intar.dev", "aud": "heliopolis", "sub": "test", "exp": exp, "access": access, "budget": budget }),
    )
}

fn pusher(name: &str) -> String {
    token(
        json!([{ "type": "repository", "name": name, "actions": ["pull", "push", "delete", "roots"] }]),
    )
}

fn digest(bytes: &[u8]) -> String {
    let hash = Sha256::digest(bytes);
    format!(
        "sha256:{}",
        hash.iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>()
    )
}

impl Registry {
    async fn push_blob(&self, token: &str, name: &str, bytes: &[u8]) -> reqwest::Response {
        self.client
            .post(format!(
                "{}/v2/{name}/blobs/uploads/?digest={}",
                self.url,
                digest(bytes)
            ))
            .bearer_auth(token)
            .header(header::CONTENT_LENGTH, bytes.len())
            .body(bytes.to_vec())
            .send()
            .await
            .expect("blob push")
    }

    /// A manifest of `layers` (config `{}`), pushed under `reference` or its digest.
    async fn push_image(
        &self,
        token: &str,
        name: &str,
        layers: &[&[u8]],
        reference: Option<&str>,
    ) -> (String, reqwest::Response) {
        let config = b"{}";
        assert_eq!(
            self.push_blob(token, name, config).await.status(),
            StatusCode::CREATED
        );
        for layer in layers {
            assert_eq!(
                self.push_blob(token, name, layer).await.status(),
                StatusCode::CREATED
            );
        }
        let manifest = manifest_of(layers);
        let manifest_digest = digest(&manifest);
        let response = self
            .client
            .put(format!(
                "{}/v2/{name}/manifests/{}",
                self.url,
                reference.unwrap_or(&manifest_digest)
            ))
            .bearer_auth(token)
            .header(header::CONTENT_TYPE, MANIFEST)
            .body(manifest)
            .send()
            .await
            .expect("manifest push");
        (manifest_digest, response)
    }

    async fn get(&self, token: Option<&str>, path: &str) -> reqwest::Response {
        let mut request = self.client.get(format!("{}{path}", self.url));
        if let Some(token) = token {
            request = request.bearer_auth(token);
        }
        request.send().await.expect("GET")
    }
}

fn manifest_of(layers: &[&[u8]]) -> Vec<u8> {
    let descriptor = |bytes: &[u8], media: &str| json!({ "mediaType": media, "digest": digest(bytes), "size": bytes.len() });
    serde_json::to_vec(&json!({
        "schemaVersion": 2,
        "mediaType": MANIFEST,
        "config": descriptor(b"{}", "application/vnd.oci.empty.v1+json"),
        "layers": layers.iter().map(|layer| descriptor(layer, "application/octet-stream")).collect::<Vec<_>>(),
    }))
    .expect("manifest JSON")
}

fn challenge(response: &reqwest::Response) -> String {
    response
        .headers()
        .get(header::WWW_AUTHENTICATE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_owned()
}

const DAY: Duration = Duration::from_secs(86_400);

#[tokio::test]
async fn pulls_only_what_the_token_roots() {
    let registry = start(DAY, DAY, false).await;
    let push = pusher("machines");
    let (image, response) = registry
        .push_image(&push, "machines", &[b"layer one", b"layer two"], None)
        .await;
    assert_eq!(response.status(), StatusCode::CREATED);
    assert_eq!(
        registry
            .push_blob(&push, "machines", b"someone else's layer")
            .await
            .status(),
        StatusCode::CREATED
    );

    let host = token(
        json!([{ "type": "repository", "name": "machines", "actions": ["pull"], "digests": [image] }]),
    );
    let manifest = registry
        .get(Some(&host), &format!("/v2/machines/manifests/{image}"))
        .await;
    assert_eq!(manifest.status(), StatusCode::OK);
    assert_eq!(manifest.headers()[header::CONTENT_TYPE], MANIFEST);
    assert_eq!(
        digest(&manifest.bytes().await.expect("manifest body")),
        image
    );

    let layer = registry
        .get(
            Some(&host),
            &format!("/v2/machines/blobs/{}", digest(b"layer two")),
        )
        .await;
    assert_eq!(layer.status(), StatusCode::OK);
    assert_eq!(layer.bytes().await.expect("layer").as_ref(), b"layer two");

    let ranged = registry
        .client
        .get(format!(
            "{}/v2/machines/blobs/{}",
            registry.url,
            digest(b"layer two")
        ))
        .bearer_auth(&host)
        .header(header::RANGE, "bytes=6-")
        .send()
        .await
        .expect("range");
    assert_eq!(ranged.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(ranged.bytes().await.expect("range body").as_ref(), b"two");

    // A blob outside the root, and a root the token does not name, look the
    // same as a digest that does not exist at all: ask for a new token.
    for path in [
        format!("/v2/machines/blobs/{}", digest(b"someone else's layer")),
        format!("/v2/machines/blobs/{}", digest(b"never stored")),
        format!("/v2/machines/manifests/{}", digest(b"not this image")),
        "/v2/machines/tags/list".to_owned(),
    ] {
        let refused = registry.get(Some(&host), &path).await;
        assert_eq!(refused.status(), StatusCode::UNAUTHORIZED, "{path}");
        assert!(
            challenge(&refused).contains("error=\"insufficient_scope\""),
            "{path}"
        );
    }

    let anonymous = registry
        .get(None, &format!("/v2/machines/manifests/{image}"))
        .await;
    assert_eq!(anonymous.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(
        challenge(&anonymous),
        "Bearer realm=\"https://intar.dev/v2/token\",service=\"heliopolis\",scope=\"repository:machines:pull\""
    );
    let exp = time::OffsetDateTime::now_utc().unix_timestamp() + 300;
    let access = json!([{ "type": "repository", "name": "machines", "actions": ["pull"] }]);
    for forged in [
        sign(
            OTHER_KEY,
            json!({ "iss": "https://intar.dev", "aud": "heliopolis", "exp": exp, "access": access }),
        ),
        sign(
            KEY,
            json!({ "iss": "https://intar.dev", "aud": "heliopolis", "exp": exp - 3600, "access": access }),
        ),
        sign(
            KEY,
            json!({ "iss": "https://intar.dev", "aud": "elsewhere", "exp": exp, "access": access }),
        ),
        sign(
            KEY,
            json!({ "iss": "https://evil.example", "aud": "heliopolis", "exp": exp, "access": access }),
        ),
    ] {
        let refused = registry
            .get(Some(&forged), &format!("/v2/machines/manifests/{image}"))
            .await;
        assert_eq!(refused.status(), StatusCode::UNAUTHORIZED);
        assert!(challenge(&refused).contains("error=\"invalid_token\""));
    }

    // A pusher may ask whether a blob is there, but not read it.
    let push_only =
        token(json!([{ "type": "repository", "name": "machines", "actions": ["push"] }]));
    let head = registry
        .client
        .head(format!(
            "{}/v2/machines/blobs/{}",
            registry.url,
            digest(b"layer one")
        ))
        .bearer_auth(&push_only)
        .send()
        .await
        .expect("HEAD");
    assert_eq!(head.status(), StatusCode::OK);
    assert_eq!(head.headers()[header::CONTENT_LENGTH], "9");
    let read = registry
        .get(
            Some(&push_only),
            &format!("/v2/machines/blobs/{}", digest(b"layer one")),
        )
        .await;
    assert_eq!(read.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn chunked_uploads_check_order_and_digest() {
    let registry = start(DAY, DAY, false).await;
    let push = pusher("kino");
    let start = registry
        .client
        .post(format!("{}/v2/kino/blobs/uploads/", registry.url))
        .bearer_auth(&push)
        .send()
        .await
        .expect("open");
    assert_eq!(start.status(), StatusCode::ACCEPTED);
    let location = start.headers()[header::LOCATION]
        .to_str()
        .expect("location")
        .to_owned();

    let patch = |range: &str, body: &'static [u8]| {
        registry
            .client
            .patch(format!("{}{location}", registry.url))
            .bearer_auth(&push)
            .header(header::CONTENT_RANGE, range)
            .header(header::CONTENT_TYPE, "application/octet-stream")
            .body(body)
            .send()
    };
    assert_eq!(
        patch("0-4", b"hello").await.expect("chunk").headers()[header::RANGE],
        "0-4"
    );
    let out_of_order = patch("0-4", b"again").await.expect("chunk");
    assert_eq!(out_of_order.status(), StatusCode::RANGE_NOT_SATISFIABLE);
    assert_eq!(
        patch("5-10", b" world").await.expect("chunk").status(),
        StatusCode::ACCEPTED
    );

    // Someone else's token cannot finish or see this upload.
    let stranger = sign(
        KEY,
        json!({
            "iss": "https://intar.dev", "aud": "heliopolis", "sub": "stranger",
            "exp": time::OffsetDateTime::now_utc().unix_timestamp() + 300,
            "access": [{ "type": "repository", "name": "kino", "actions": ["push"] }],
        }),
    );
    let hijack = registry
        .client
        .put(format!(
            "{}{location}?digest={}",
            registry.url,
            digest(b"hello world")
        ))
        .bearer_auth(&stranger)
        .send()
        .await
        .expect("PUT");
    assert_eq!(hijack.status(), StatusCode::NOT_FOUND);

    let done = registry
        .client
        .put(format!(
            "{}{location}?digest={}",
            registry.url,
            digest(b"hello world")
        ))
        .bearer_auth(&push)
        .send()
        .await
        .expect("PUT");
    assert_eq!(done.status(), StatusCode::CREATED);
    let blob = registry
        .get(
            Some(&push),
            &format!("/v2/kino/blobs/{}", digest(b"hello world")),
        )
        .await;
    assert_eq!(blob.bytes().await.expect("blob").as_ref(), b"hello world");

    let wrong = registry
        .client
        .post(format!(
            "{}/v2/kino/blobs/uploads/?digest={}",
            registry.url,
            digest(b"something else")
        ))
        .bearer_auth(&push)
        .body("not that")
        .send()
        .await
        .expect("POST");
    assert_eq!(wrong.status(), StatusCode::BAD_REQUEST);
    let missing = registry
        .get(
            Some(&push),
            &format!("/v2/kino/blobs/{}", digest(b"something else")),
        )
        .await;
    assert_eq!(missing.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn manifests_take_only_blobs_of_their_repository() {
    let registry = start(DAY, DAY, false).await;
    let push = token(json!([
        { "type": "repository", "name": "machines", "actions": ["pull", "push"] },
        { "type": "repository", "name": "specs", "actions": ["pull", "push"] },
    ]));
    assert_eq!(
        registry.push_blob(&push, "specs", b"{}").await.status(),
        StatusCode::CREATED
    );
    assert_eq!(
        registry
            .push_blob(&push, "specs", b"elsewhere")
            .await
            .status(),
        StatusCode::CREATED
    );
    let manifest = manifest_of(&[b"elsewhere"]);
    let refused = registry
        .client
        .put(format!(
            "{}/v2/machines/manifests/{}",
            registry.url,
            digest(&manifest)
        ))
        .bearer_auth(&push)
        .header(header::CONTENT_TYPE, MANIFEST)
        .body(manifest.clone())
        .send()
        .await
        .expect("PUT");
    assert_eq!(refused.status(), StatusCode::BAD_REQUEST);
    assert!(
        refused
            .text()
            .await
            .expect("body")
            .contains("MANIFEST_BLOB_UNKNOWN")
    );

    // A mount needs the pull grant on its source.
    let push_machines =
        token(json!([{ "type": "repository", "name": "machines", "actions": ["push"] }]));
    let mount = |token: String| {
        registry
            .client
            .post(format!(
                "{}/v2/machines/blobs/uploads/?mount={}&from=specs",
                registry.url,
                digest(b"elsewhere")
            ))
            .bearer_auth(token)
            .send()
    };
    assert_eq!(
        mount(push_machines).await.expect("mount").status(),
        StatusCode::ACCEPTED
    );
    assert_eq!(
        mount(push.clone()).await.expect("mount").status(),
        StatusCode::CREATED
    );

    let wrong_type = registry
        .client
        .put(format!("{}/v2/machines/manifests/latest", registry.url))
        .bearer_auth(&push)
        .header(
            header::CONTENT_TYPE,
            "application/vnd.oci.image.index.v1+json",
        )
        .body(manifest)
        .send()
        .await
        .expect("PUT");
    assert_eq!(wrong_type.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn tags_list_pages_and_resolve() {
    let registry = start(DAY, DAY, false).await;
    let push = pusher("library/app");
    for tag in ["c", "a", "b"] {
        let (_, response) = registry
            .push_image(&push, "library/app", &[tag.as_bytes()], Some(tag))
            .await;
        assert_eq!(response.status(), StatusCode::CREATED);
    }
    let page: Value = registry
        .get(Some(&push), "/v2/library/app/tags/list?n=2")
        .await
        .json()
        .await
        .expect("tags");
    assert_eq!(page["tags"], json!(["a", "b"]));
    let rest: Value = registry
        .get(Some(&push), "/v2/library/app/tags/list?n=2&last=b")
        .await
        .json()
        .await
        .expect("tags");
    assert_eq!(rest["tags"], json!(["c"]));

    let by_tag = registry
        .get(Some(&push), "/v2/library/app/manifests/b")
        .await;
    assert_eq!(
        by_tag.headers()["docker-content-digest"],
        digest(&manifest_of(&[b"b"])).as_str()
    );

    let deleted = registry
        .client
        .delete(format!(
            "{}/v2/library/app/manifests/{}",
            registry.url,
            digest(&manifest_of(&[b"b"]))
        ))
        .bearer_auth(&push)
        .send()
        .await
        .expect("DELETE");
    assert_eq!(deleted.status(), StatusCode::ACCEPTED);
    assert_eq!(
        registry
            .get(Some(&push), "/v2/library/app/manifests/b")
            .await
            .status(),
        StatusCode::NOT_FOUND
    );
}

#[tokio::test]
async fn budgets_count_new_bytes_once() {
    let registry = start(DAY, DAY, false).await;
    let size = 100;
    let budget = json!({ "id": "pipeline-1", "bytes": 2 * size + 1 });
    let pipeline = token_with(
        json!([{ "type": "repository", "name": "machines", "actions": ["push"] }]),
        budget,
    );
    let a = vec![b'a'; size];
    let b = vec![b'b'; size];
    assert_eq!(
        registry.push_blob(&pipeline, "machines", &a).await.status(),
        StatusCode::CREATED
    );
    // Already stored: refunded, so it does not count twice.
    assert_eq!(
        registry.push_blob(&pipeline, "machines", &a).await.status(),
        StatusCode::CREATED
    );
    assert_eq!(
        registry.push_blob(&pipeline, "machines", &b).await.status(),
        StatusCode::CREATED
    );
    let over = registry
        .push_blob(&pipeline, "machines", &vec![b'c'; size])
        .await;
    assert_eq!(over.status(), StatusCode::FORBIDDEN);

    // A tag would be a root GC never drops: a budgeted token pushes by digest.
    let fresh = token_with(
        json!([{ "type": "repository", "name": "machines", "actions": ["push"] }]),
        json!({ "id": "pipeline-2", "bytes": 1 << 20 }),
    );
    let (_, tagged) = registry
        .push_image(&fresh, "machines", &[], Some("latest"))
        .await;
    assert_eq!(tagged.status(), StatusCode::FORBIDDEN);

    let too_large = registry
        .push_blob(&pusher("machines"), "machines", &vec![b'd'; (1 << 20) + 1])
        .await;
    assert_eq!(too_large.status(), StatusCode::PAYLOAD_TOO_LARGE);
}

#[tokio::test]
async fn gc_keeps_roots_and_deletes_the_rest() {
    // No grace: everything counts as old, so only roots and their closure stay.
    let registry = start(Duration::ZERO, DAY, true).await;
    let push = pusher("machines");
    let (kept, _) = registry
        .push_image(&push, "machines", &[b"shared", b"kept only"], None)
        .await;
    let (dropped, _) = registry
        .push_image(&push, "machines", &[b"shared", b"dropped only"], None)
        .await;
    assert_eq!(
        registry
            .push_blob(&push, "machines", b"loose")
            .await
            .status(),
        StatusCode::CREATED
    );
    let specs = pusher("specs");
    assert_eq!(
        registry
            .push_blob(&specs, "specs", b"a spec")
            .await
            .status(),
        StatusCode::CREATED
    );
    assert_eq!(
        registry
            .push_blob(&specs, "specs", b"an old spec")
            .await
            .status(),
        StatusCode::CREATED
    );
    // A repository without a root set is never collected.
    let other = pusher("unmanaged");
    assert_eq!(
        registry
            .push_blob(&other, "unmanaged", b"left alone")
            .await
            .status(),
        StatusCode::CREATED
    );

    let put_roots = |name: &'static str, token: String, roots: Vec<String>| {
        registry
            .client
            .put(format!("{}/v2/{name}/roots", registry.url))
            .bearer_auth(token)
            .json(&json!({ "digests": roots }))
            .send()
    };
    assert_eq!(
        put_roots("machines", push.clone(), vec![kept.clone()])
            .await
            .expect("roots")
            .status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        put_roots("specs", specs.clone(), vec![digest(b"a spec")])
            .await
            .expect("roots")
            .status(),
        StatusCode::NO_CONTENT
    );
    // Roots need their own action.
    let reader =
        token(json!([{ "type": "repository", "name": "machines", "actions": ["pull", "push"] }]));
    let refused = put_roots("machines", reader, vec![]).await.expect("roots");
    assert_eq!(refused.status(), StatusCode::UNAUTHORIZED);
    assert!(
        challenge(&refused).contains("scope=\"repository:machines:roots\""),
        "{}",
        challenge(&refused)
    );

    // Usage sizes each root with its config and layers; it needs the roots grant too.
    let usage: Value = registry
        .get(Some(&push), "/v2/machines/usage")
        .await
        .json()
        .await
        .expect("usage");
    let kept_bytes = manifest_of(&[b"shared", b"kept only"]).len()
        + b"{}".len()
        + b"shared".len()
        + b"kept only".len();
    assert_eq!(usage["images"], json!({ kept.clone(): kept_bytes }));
    let stored_before = usage["stored"].as_u64().expect("stored");
    assert!(stored_before > kept_bytes as u64, "{usage}");
    let reader =
        token(json!([{ "type": "repository", "name": "machines", "actions": ["pull", "push"] }]));
    assert_eq!(
        registry
            .get(Some(&reader), "/v2/machines/usage")
            .await
            .status(),
        StatusCode::UNAUTHORIZED
    );

    let report = heliopolis::collect(&registry.app).await.expect("GC");
    assert!(report.deleted);
    assert_eq!(report.skipped, vec!["unmanaged".to_owned()]);
    let mut blobs = report.blobs.clone();
    blobs.sort();
    let mut expected: Vec<String> = [
        dropped.clone(),
        digest(b"dropped only"),
        digest(b"loose"),
        digest(b"an old spec"),
    ]
    .iter()
    .map(|digest| format!("oci/sha256/{}", &digest[7..]))
    .collect();
    expected.sort();
    assert_eq!(blobs, expected);

    for (name, token, path, status) in [
        (
            "kept manifest",
            &push,
            format!("/v2/machines/manifests/{kept}"),
            StatusCode::OK,
        ),
        (
            "shared layer",
            &push,
            format!("/v2/machines/blobs/{}", digest(b"shared")),
            StatusCode::OK,
        ),
        (
            "kept layer",
            &push,
            format!("/v2/machines/blobs/{}", digest(b"kept only")),
            StatusCode::OK,
        ),
        (
            "dropped manifest",
            &push,
            format!("/v2/machines/manifests/{dropped}"),
            StatusCode::NOT_FOUND,
        ),
        (
            "dropped layer",
            &push,
            format!("/v2/machines/blobs/{}", digest(b"dropped only")),
            StatusCode::NOT_FOUND,
        ),
        (
            "loose blob",
            &push,
            format!("/v2/machines/blobs/{}", digest(b"loose")),
            StatusCode::NOT_FOUND,
        ),
        (
            "rooted spec",
            &specs,
            format!("/v2/specs/blobs/{}", digest(b"a spec")),
            StatusCode::OK,
        ),
        (
            "old spec",
            &specs,
            format!("/v2/specs/blobs/{}", digest(b"an old spec")),
            StatusCode::NOT_FOUND,
        ),
        (
            "unmanaged",
            &other,
            format!("/v2/unmanaged/blobs/{}", digest(b"left alone")),
            StatusCode::OK,
        ),
    ] {
        assert_eq!(
            registry.get(Some(token), &path).await.status(),
            status,
            "{name}"
        );
    }

    // An addition keeps a digest without a whole set; a second pass deletes nothing more.
    let added = registry
        .client
        .post(format!("{}/v2/machines/roots", registry.url))
        .bearer_auth(&push)
        .json(&json!({ "digests": [digest(b"shared")] }))
        .send()
        .await
        .expect("roots");
    assert_eq!(added.status(), StatusCode::NO_CONTENT);
    let roots: Value = registry
        .get(Some(&push), "/v2/machines/roots")
        .await
        .json()
        .await
        .expect("roots");
    assert_eq!(roots["digests"].as_array().map(Vec::len), Some(2));
    let again = heliopolis::collect(&registry.app).await.expect("GC");
    assert!(
        again.links.is_empty() && again.blobs.is_empty(),
        "{again:?}"
    );
}

#[tokio::test]
async fn gc_fails_closed() {
    // Report mode deletes nothing.
    let registry = start(Duration::ZERO, DAY, false).await;
    let push = pusher("machines");
    assert_eq!(
        registry
            .push_blob(&push, "machines", b"loose")
            .await
            .status(),
        StatusCode::CREATED
    );
    let roots = registry
        .client
        .put(format!("{}/v2/machines/roots", registry.url))
        .bearer_auth(&push)
        .json(&json!({ "digests": [] }))
        .send()
        .await
        .expect("roots");
    assert_eq!(roots.status(), StatusCode::NO_CONTENT);
    let report = heliopolis::collect(&registry.app).await.expect("GC");
    assert!(!report.deleted);
    assert_eq!(report.blobs.len(), 1);
    assert_eq!(
        registry
            .get(
                Some(&push),
                &format!("/v2/machines/blobs/{}", digest(b"loose"))
            )
            .await
            .status(),
        StatusCode::OK
    );

    // A stale root set: the repository is skipped.
    let stale = start(Duration::ZERO, Duration::ZERO, true).await;
    assert_eq!(
        stale.push_blob(&push, "machines", b"loose").await.status(),
        StatusCode::CREATED
    );
    let roots = stale
        .client
        .put(format!("{}/v2/machines/roots", stale.url))
        .bearer_auth(&push)
        .json(&json!({ "digests": [] }))
        .send()
        .await
        .expect("roots");
    assert_eq!(roots.status(), StatusCode::NO_CONTENT);
    let report = heliopolis::collect(&stale.app).await.expect("GC");
    assert_eq!(report.skipped, vec!["machines".to_owned()]);
    assert!(report.blobs.is_empty());

    // Young objects stay whatever the roots say.
    let young = start(DAY, DAY, true).await;
    assert_eq!(
        young.push_blob(&push, "machines", b"fresh").await.status(),
        StatusCode::CREATED
    );
    let roots = young
        .client
        .put(format!("{}/v2/machines/roots", young.url))
        .bearer_auth(&push)
        .json(&json!({ "digests": [] }))
        .send()
        .await
        .expect("roots");
    assert_eq!(roots.status(), StatusCode::NO_CONTENT);
    let report = heliopolis::collect(&young.app).await.expect("GC");
    assert!(
        report.links.is_empty() && report.blobs.is_empty(),
        "{report:?}"
    );
}

#[tokio::test]
async fn a_push_makes_an_old_blob_young_again() {
    // A layer that aged out of its grace, pushed again for a new image, must
    // survive a pass that runs before the image's root set is written.
    let registry = start(Duration::from_secs(2), DAY, true).await;
    let push = pusher("machines");
    assert_eq!(
        registry
            .push_blob(&push, "machines", b"reused")
            .await
            .status(),
        StatusCode::CREATED
    );
    assert_eq!(
        registry
            .push_blob(&push, "machines", b"abandoned")
            .await
            .status(),
        StatusCode::CREATED
    );
    let roots = registry
        .client
        .put(format!("{}/v2/machines/roots", registry.url))
        .bearer_auth(&push)
        .json(&json!({ "digests": [] }))
        .send()
        .await
        .expect("roots");
    assert_eq!(roots.status(), StatusCode::NO_CONTENT);
    tokio::time::sleep(Duration::from_millis(2500)).await;
    assert_eq!(
        registry
            .push_blob(&push, "machines", b"reused")
            .await
            .status(),
        StatusCode::CREATED
    );

    let report = heliopolis::collect(&registry.app).await.expect("GC");
    assert_eq!(
        report.links,
        vec![format!(
            "repositories/machines/_layers/sha256/{}",
            &digest(b"abandoned")[7..]
        )]
    );
    assert_eq!(
        registry
            .get(
                Some(&push),
                &format!("/v2/machines/blobs/{}", digest(b"reused"))
            )
            .await
            .status(),
        StatusCode::OK
    );
}

#[tokio::test]
async fn uploads_keep_checking_the_grant_and_the_budget() {
    let registry = start(DAY, DAY, false).await;
    let push = pusher("machines");
    let open = registry
        .client
        .post(format!("{}/v2/machines/blobs/uploads/", registry.url))
        .bearer_auth(&push)
        .send()
        .await
        .expect("open");
    let location = open.headers()[header::LOCATION]
        .to_str()
        .expect("location")
        .to_owned();

    // The same subject, no longer granted push: the upload cannot go on.
    let pull_only =
        token(json!([{ "type": "repository", "name": "machines", "actions": ["pull"] }]));
    for request in [
        registry
            .client
            .patch(format!("{}{location}", registry.url))
            .body("more"),
        registry.client.put(format!(
            "{}{location}?digest={}",
            registry.url,
            digest(b"more")
        )),
        registry.client.get(format!("{}{location}", registry.url)),
        registry
            .client
            .delete(format!("{}{location}", registry.url)),
    ] {
        let refused = request
            .bearer_auth(&pull_only)
            .send()
            .await
            .expect("upload request");
        assert_eq!(refused.status(), StatusCode::UNAUTHORIZED);
    }

    // A push token without a subject could drive anyone's uploads.
    let exp = time::OffsetDateTime::now_utc().unix_timestamp() + 300;
    let nameless = sign(
        KEY,
        json!({
            "iss": "https://intar.dev", "aud": "heliopolis", "exp": exp,
            "access": [{ "type": "repository", "name": "machines", "actions": ["push"] }],
        }),
    );
    assert_eq!(
        registry
            .push_blob(&nameless, "machines", b"x")
            .await
            .status(),
        StatusCode::FORBIDDEN
    );

    // A manifest's bytes count against the budget like a blob's.
    let budget = json!({ "id": "pipeline-2", "bytes": 10 });
    let pipeline = token_with(
        json!([{ "type": "repository", "name": "machines", "actions": ["push"] }]),
        budget,
    );
    let manifest = serde_json::to_vec(
        &json!({ "schemaVersion": 2, "mediaType": MANIFEST, "padding": "x".repeat(64) }),
    )
    .expect("manifest");
    let refused = registry
        .client
        .put(format!(
            "{}/v2/machines/manifests/{}",
            registry.url,
            digest(&manifest)
        ))
        .bearer_auth(&pipeline)
        .header(header::CONTENT_TYPE, MANIFEST)
        .body(manifest)
        .send()
        .await
        .expect("PUT");
    assert_eq!(refused.status(), StatusCode::FORBIDDEN);

    // A budget holds at most 8 open uploads; a refused open leaves no file.
    let budget = json!({ "id": "pipeline-3", "bytes": 1000 });
    let pipeline = token_with(
        json!([{ "type": "repository", "name": "machines", "actions": ["push"] }]),
        budget,
    );
    let mut statuses = Vec::new();
    for _ in 0..9 {
        let response = registry
            .client
            .post(format!("{}/v2/machines/blobs/uploads/", registry.url))
            .bearer_auth(&pipeline)
            .send()
            .await
            .expect("open");
        statuses.push(response.status());
    }
    assert_eq!(
        statuses
            .iter()
            .filter(|status| **status == StatusCode::ACCEPTED)
            .count(),
        8
    );
    assert_eq!(statuses.last(), Some(&StatusCode::TOO_MANY_REQUESTS));
    let spooled = std::fs::read_dir(registry._dirs.1.path().join("uploads"))
        .expect("spool")
        .count();
    assert_eq!(spooled, 9, "the first upload and the budget's eight");
}

#[tokio::test]
async fn gc_follows_nested_indexes() {
    let registry = start(Duration::ZERO, DAY, true).await;
    let push = pusher("machines");
    let (image, response) = registry
        .push_image(&push, "machines", &[b"deep layer"], None)
        .await;
    assert_eq!(response.status(), StatusCode::CREATED);
    const INDEX: &str = "application/vnd.oci.image.index.v1+json";
    let index_of = |child: &str, media: &str, size: usize| {
        serde_json::to_vec(&json!({
            "schemaVersion": 2,
            "mediaType": INDEX,
            "manifests": [{ "mediaType": media, "digest": child, "size": size }],
        }))
        .expect("index JSON")
    };
    let mut child = (image.clone(), MANIFEST, manifest_of(&[b"deep layer"]).len());
    for _ in 0..2 {
        let index = index_of(&child.0, child.1, child.2);
        let index_digest = digest(&index);
        let response = registry
            .client
            .put(format!(
                "{}/v2/machines/manifests/{index_digest}",
                registry.url
            ))
            .bearer_auth(&push)
            .header(header::CONTENT_TYPE, INDEX)
            .body(index.clone())
            .send()
            .await
            .expect("index push");
        assert_eq!(response.status(), StatusCode::CREATED);
        child = (index_digest, INDEX, index.len());
    }
    let roots = registry
        .client
        .put(format!("{}/v2/machines/roots", registry.url))
        .bearer_auth(&push)
        .json(&json!({ "digests": [child.0] }))
        .send()
        .await
        .expect("roots");
    assert_eq!(roots.status(), StatusCode::NO_CONTENT);

    let report = heliopolis::collect(&registry.app).await.expect("GC");
    assert!(report.blobs.is_empty(), "{report:?}");
    for path in [
        format!("/v2/machines/manifests/{image}"),
        format!("/v2/machines/blobs/{}", digest(b"deep layer")),
    ] {
        assert_eq!(
            registry.get(Some(&push), &path).await.status(),
            StatusCode::OK,
            "{path}"
        );
    }
}

/// A token the Worker signs (`apps/web/.../heliopolis-token.workers.test.ts`
/// signs the same claims with the same key and expects this exact string).
const WORKER_TOKEN: &str = "eyJhbGciOiJFZERTQSIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJodHRwczovL2ludGFyLmRldiIsImF1ZCI6ImhlbGlvcG9saXMiLCJzdWIiOiJwaXBlbGluZTpzZXNzaW9uLTEiLCJpYXQiOjE3NjQwMDAwMDAsIm5iZiI6MTc2NDAwMDAwMCwiZXhwIjo0MTAyNDQ0ODAwLCJhY2Nlc3MiOlt7InR5cGUiOiJyZXBvc2l0b3J5IiwibmFtZSI6Im1hY2hpbmVzIiwiYWN0aW9ucyI6WyJwdXNoIl19XSwiYnVkZ2V0Ijp7ImlkIjoicGlwZWxpbmU6c2Vzc2lvbi0xIiwiYnl0ZXMiOjE3MTc5ODY5MTg0fX0.hSZ3xP5Wnp4_JfICQowM9D4yv3nxX98Mf1fNLyt7XgNNph3NirROrVlusS1YvdbDDr7Ji2pEuSuH1CpokwiODA";

#[test]
fn verifies_a_token_the_worker_signs() {
    let verifier =
        heliopolis::token::Verifier::new(&[PUBLIC.to_owned()], "https://intar.dev", "heliopolis")
            .expect("verifier");
    let claims = verifier
        .verify(WORKER_TOKEN)
        .expect("the Worker's token verifies");
    assert_eq!(claims.sub, "pipeline:session-1");
    let budget = claims.budget.as_ref().expect("budget");
    assert_eq!(
        (budget.id.as_str(), budget.bytes),
        ("pipeline:session-1", 17_179_869_184)
    );
    assert!(matches!(
        claims.grants("machines", "push").as_slice(),
        [heliopolis::token::Grant::Repository]
    ));
    assert!(claims.grants("machines", "pull").is_empty());
}
