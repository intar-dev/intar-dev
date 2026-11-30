use super::*;

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::Mutex as StdMutex;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use axum::extract::{Path as UrlPath, State};
use axum::http::{HeaderMap, StatusCode as Status, header};
use axum::response::{IntoResponse, Response};
use intar_contracts::oci::{IMAGE_FORMAT, OCI_MANIFEST_MEDIA_TYPE};

/// A registry that serves what it holds by digest, to the token it last
/// handed out.
#[derive(Default)]
struct Registry {
    objects: StdMutex<HashMap<String, Vec<u8>>>,
    token: StdMutex<String>,
    exchanges: AtomicUsize,
    requests: StdMutex<Vec<(String, Option<String>)>>,
    /// Answer a range request with the whole object as a range from byte 0.
    wrong_range: AtomicBool,
}

impl Registry {
    fn put(&self, bytes: &[u8]) -> OciDigest {
        let hex = sha256_hex(bytes);
        self.objects
            .lock()
            .expect("objects")
            .insert(hex.clone(), bytes.to_vec());
        OciDigest::try_from(format!("sha256:{hex}")).expect("a digest")
    }

    fn descriptor(&self, media_type: &str, bytes: &[u8]) -> OciDescriptorV1 {
        OciDescriptorV1 {
            media_type: media_type.to_owned(),
            digest: self.put(bytes),
            size: bytes.len() as u64,
        }
    }

    fn requests_for(&self, digest: &OciDigest) -> Vec<Option<String>> {
        let requests = self.requests.lock().expect("requests");
        requests
            .iter()
            .filter(|(path, _)| path.ends_with(digest.as_str()))
            .map(|(_, range)| range.clone())
            .collect()
    }
}

async fn token(State(registry): State<Arc<Registry>>, headers: HeaderMap) -> Response {
    if headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        != Some("Bearer agent-jwt")
    {
        return Status::UNAUTHORIZED.into_response();
    }
    let number = registry.exchanges.fetch_add(1, Ordering::SeqCst) + 1;
    let token = format!("registry-token-{number}");
    registry.token.lock().expect("token").clone_from(&token);
    axum::Json(serde_json::json!({"token": token, "access_token": token, "expires_in": 900}))
        .into_response()
}

async fn object(
    State(registry): State<Arc<Registry>>,
    UrlPath(rest): UrlPath<String>,
    headers: HeaderMap,
) -> Response {
    let header_text = |name| {
        headers
            .get(name)
            .and_then(|value: &axum::http::HeaderValue| value.to_str().ok())
    };
    let expected = format!("Bearer {}", registry.token.lock().expect("token"));
    if header_text(header::AUTHORIZATION) != Some(expected.as_str()) {
        return Status::UNAUTHORIZED.into_response();
    }
    let range = header_text(header::RANGE).map(str::to_owned);
    registry
        .requests
        .lock()
        .expect("requests")
        .push((rest.clone(), range.clone()));
    let hex = rest.rsplit("sha256:").next().unwrap_or_default();
    let Some(bytes) = registry.objects.lock().expect("objects").get(hex).cloned() else {
        return Status::NOT_FOUND.into_response();
    };
    match range.and_then(|range| {
        range
            .strip_prefix("bytes=")?
            .strip_suffix('-')?
            .parse::<usize>()
            .ok()
    }) {
        Some(from) if from < bytes.len() => {
            let from = if registry.wrong_range.load(Ordering::SeqCst) {
                0
            } else {
                from
            };
            let range = format!("bytes {from}-{}/{}", bytes.len() - 1, bytes.len());
            (
                Status::PARTIAL_CONTENT,
                [(header::CONTENT_RANGE, range)],
                bytes[from..].to_vec(),
            )
                .into_response()
        }
        _ => bytes.into_response(),
    }
}

async fn serve() -> (Arc<Registry>, OciRegistry, tempfile::TempDir, BlobStore) {
    serve_with(axum::Router::new()).await
}

/// An HTTP server of `app` on loopback; its origin.
async fn listen(app: axum::Router) -> reqwest::Url {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let origin = reqwest::Url::parse(&format!(
        "http://{}",
        listener.local_addr().expect("address")
    ))
    .expect("url");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    origin
}

/// The Worker's registry, with `extra` routes beside it.
async fn serve_with(
    extra: axum::Router,
) -> (Arc<Registry>, OciRegistry, tempfile::TempDir, BlobStore) {
    crate::tls_provider::ensure_ring_provider().expect("TLS provider");
    let registry = Arc::new(Registry::default());
    let app = axum::Router::new()
        .route("/v2/token", axum::routing::get(token))
        .route("/v2/{*rest}", axum::routing::get(object))
        .with_state(Arc::clone(&registry))
        .merge(extra);
    let origin = listen(app).await;
    let client = crate::image_cache::registry_http_client().expect("client");
    let jwt: AgentJwt = Box::new(|| Box::pin(async { Ok("agent-jwt".to_owned()) }));
    let temp = tempfile::tempdir().expect("tempdir");
    let store = BlobStore::new(temp.path());
    (registry, OciRegistry::new(origin, client, jwt), temp, store)
}

/// A machine image of three disk chunks, two of them identical.
fn machine(registry: &Registry) -> (OciDigest, Vec<OciDescriptorV1>) {
    let kernel = registry.descriptor(KERNEL_MEDIA_TYPE, b"kernel bytes");
    let initrd = registry.descriptor(INITRD_MEDIA_TYPE, b"initrd bytes");
    let chunk_a = registry.descriptor(DISK_CHUNK_MEDIA_TYPE, &vec![7; 300_000]);
    let chunk_b = registry.descriptor(DISK_CHUNK_MEDIA_TYPE, b"another chunk");
    let hex = "a".repeat(64);
    let config = serde_json::to_vec(&serde_json::json!({
        "guest_contract": 3, "image_format": IMAGE_FORMAT, "build_key": format!("sha256:{hex}"),
        "boot": {"cmdline": "root=LABEL=INTARROOT"},
        "disk": {"size_bytes": 12 << 20, "chunk_size": 4 << 20,
                 "chunks": [[0, 2, hex], [1, 3, hex], [2, 2, hex]]},
    }))
    .expect("config");
    let layers = vec![kernel, initrd, chunk_a, chunk_b];
    let manifest = OciManifestV1 {
        schema_version: 2,
        media_type: OCI_MANIFEST_MEDIA_TYPE.to_owned(),
        artifact_type: MACHINE_ARTIFACT_TYPE.to_owned(),
        config: registry.descriptor(MACHINE_CONFIG_MEDIA_TYPE, &config),
        layers: layers.clone(),
    };
    (
        registry.put(&serde_json::to_vec(&manifest).expect("manifest")),
        layers,
    )
}

#[tokio::test]
async fn a_machine_image_is_pulled_once_into_the_store() -> Result<()> {
    let (registry, client, _temp, store) = serve().await;
    let (image, layers) = machine(&registry);

    let pulled = client.pull_machine(&image, &store).await?;

    assert_eq!(pulled.kernel, layers[0].digest);
    assert_eq!(pulled.initrd.as_ref(), Some(&layers[1].digest));
    assert_eq!(pulled.config.disk.chunks.len(), 3);
    for digest in layers
        .iter()
        .map(|layer| &layer.digest)
        .chain([&image, &pulled.manifest.config.digest])
    {
        let stored = tokio::fs::read(store.path(digest)).await?;
        assert_eq!(
            sha256_hex(&stored),
            digest.hex(),
            "a stored file is what its name says"
        );
        assert_eq!(
            registry.requests_for(digest).len(),
            1,
            "each digest is fetched once"
        );
    }
    assert_eq!(
        registry.exchanges.load(Ordering::SeqCst),
        1,
        "one token for the whole pull"
    );

    // A second pull reads the stored manifest and asks the registry nothing.
    let before = registry.requests.lock().expect("requests").len();
    client.pull_machine(&image, &store).await?;
    assert_eq!(registry.requests.lock().expect("requests").len(), before);
    // A stored manifest that is not its digest is fetched again.
    tokio::fs::write(store.path(&image), b"{}").await?;
    client.pull_machine(&image, &store).await?;
    assert_eq!(
        registry.requests.lock().expect("requests").len(),
        before + 1
    );
    Ok(())
}

#[tokio::test]
async fn a_partial_blob_is_continued_and_a_wrong_one_is_dropped() -> Result<()> {
    let (registry, client, _temp, store) = serve().await;
    let content: Vec<u8> = (0..200_000_u32).flat_map(u32::to_le_bytes).collect();
    let blob = registry.descriptor(DISK_CHUNK_MEDIA_TYPE, &content);
    tokio::fs::create_dir_all(store.directory()).await?;
    let part = store
        .directory()
        .join(format!(".{}.part", blob.digest.hex()));
    tokio::fs::write(&part, &content[..300_000]).await?;

    let path = client
        .blob(&Repository::Worker("machines/x"), &blob, &store)
        .await?;

    assert_eq!(tokio::fs::read(&path).await?, content);
    assert_eq!(
        registry.requests_for(&blob.digest),
        [Some("bytes=300000-".to_owned())]
    );
    assert!(!part.exists());

    // A partial file whose bytes are not the blob's: the whole fails its hash
    // and nothing is kept, so the next attempt starts clean.
    let other = registry.descriptor(DISK_CHUNK_MEDIA_TYPE, &vec![1; 1000]);
    let part = store
        .directory()
        .join(format!(".{}.part", other.digest.hex()));
    tokio::fs::write(&part, vec![2; 400]).await?;
    let error = client
        .blob(&Repository::Worker("machines/x"), &other, &store)
        .await
        .expect_err("a wrong blob");
    assert!(
        error.to_string().contains("does not hash to its digest"),
        "{error}"
    );
    assert!(
        !super::super::ready::is_definitive_failure(&error),
        "{error}"
    );
    assert!(!part.exists() && !store.path(&other.digest).exists());
    assert_eq!(
        tokio::fs::read(
            client
                .blob(&Repository::Worker("machines/x"), &other, &store)
                .await?
        )
        .await?,
        vec![1; 1000]
    );

    // A descriptor that understates the size never publishes the blob.
    let mut short = other.clone();
    short.size = 10;
    tokio::fs::remove_file(store.path(&other.digest)).await?;
    let error = client
        .blob(&Repository::Worker("machines/x"), &short, &store)
        .await
        .expect_err("too long");
    assert!(
        error.to_string().contains("longer than its descriptor"),
        "{error}"
    );
    assert!(!store.path(&other.digest).exists());
    Ok(())
}

#[tokio::test]
async fn a_range_answer_from_another_byte_drops_the_partial_blob() -> Result<()> {
    let (registry, client, _temp, store) = serve().await;
    let content: Vec<u8> = (0..5_000_u32).flat_map(u32::to_le_bytes).collect();
    let blob = registry.descriptor(DISK_CHUNK_MEDIA_TYPE, &content);
    tokio::fs::create_dir_all(store.directory()).await?;
    let part = store
        .directory()
        .join(format!(".{}.part", blob.digest.hex()));
    tokio::fs::write(&part, &content[..1_000]).await?;
    registry.wrong_range.store(true, Ordering::SeqCst);

    let error = client
        .blob(&Repository::Worker("machines/x"), &blob, &store)
        .await
        .expect_err("a range from another byte");
    assert!(error.to_string().contains("with another range"), "{error}");
    assert!(
        !super::super::ready::is_definitive_failure(&error),
        "{error}"
    );
    assert!(!part.exists() && !store.path(&blob.digest).exists());

    registry.wrong_range.store(false, Ordering::SeqCst);
    let path = client
        .blob(&Repository::Worker("machines/x"), &blob, &store)
        .await?;
    assert_eq!(tokio::fs::read(&path).await?, content);
    Ok(())
}

#[test]
fn content_range_names_its_first_byte() {
    assert_eq!(content_range_start("bytes 300-999/1000"), Some(300));
    assert_eq!(content_range_start("bytes 0-9/*"), Some(0));
    assert_eq!(content_range_start("bytes */1000"), None);
    assert_eq!(content_range_start("items 3-4/5"), None);
}

#[test]
fn only_a_fresh_transfer_that_misses_its_digest_is_definitive() {
    let fresh = anyhow::anyhow!(digest_mismatch_message("/v2/x", false));
    let resumed = anyhow::anyhow!(digest_mismatch_message("/v2/x", true));
    assert!(super::super::ready::is_definitive_failure(&fresh));
    assert!(!super::super::ready::is_definitive_failure(&resumed));
}

#[tokio::test]
async fn an_ended_token_is_exchanged_once_and_unknown_objects_fail() -> Result<()> {
    let (registry, client, _temp, store) = serve().await;
    let blob = registry.descriptor(DISK_CHUNK_MEDIA_TYPE, b"content");
    client
        .blob(&Repository::Worker("machines/x"), &blob, &store)
        .await?;
    // The registry forgets the token, as after a host generation bump.
    registry.token.lock().expect("token").clear();
    let second = registry.descriptor(DISK_CHUNK_MEDIA_TYPE, b"more content");
    client
        .blob(&Repository::Worker("machines/x"), &second, &store)
        .await?;
    assert_eq!(registry.exchanges.load(Ordering::SeqCst), 2);

    let missing = OciDescriptorV1 {
        media_type: DISK_CHUNK_MEDIA_TYPE.to_owned(),
        digest: OciDigest::try_from(format!("sha256:{}", "0".repeat(64))).expect("digest"),
        size: 1,
    };
    let error = client
        .blob(&Repository::Worker("machines/x"), &missing, &store)
        .await
        .expect_err("unknown");
    assert!(
        error.to_string().contains("unknown or not granted"),
        "{error}"
    );
    Ok(())
}

#[tokio::test]
async fn other_artifacts_are_named_not_dropped() -> Result<()> {
    let (registry, client, _temp, store) = serve().await;
    let binary = registry.descriptor("application/octet-stream", b"kino binary");
    let kino = OciManifestV1 {
        schema_version: 2,
        media_type: OCI_MANIFEST_MEDIA_TYPE.to_owned(),
        artifact_type: KINO_ARTIFACT_TYPE.to_owned(),
        config: registry.descriptor("application/vnd.intar.kino.config.v1+json", b"{}"),
        layers: vec![binary.clone()],
    };
    let kino = registry.put(&serde_json::to_vec(&kino).expect("manifest"));

    let error = client
        .pull_machine(&kino, &store)
        .await
        .expect_err("not a machine");
    assert!(
        error.to_string().contains("unsupported_artifact"),
        "{error}"
    );
    assert!(
        !store.path(&kino).exists(),
        "a refused manifest is not stored"
    );

    let path = client.pull_kino(&kino, &store).await?;
    assert_eq!(tokio::fs::read(path).await?, b"kino binary");
    let (machine, _) = machine(&registry);
    assert!(client.pull_kino(&machine, &store).await.is_err());

    let spec = registry.put(b"{\"spec\":true}");
    assert_eq!(client.spec(&spec, &store).await?, b"{\"spec\":true}");
    Ok(())
}

fn kino_manifest(registry: &Registry, binary: OciDescriptorV1) -> OciDigest {
    let kino = OciManifestV1 {
        schema_version: 2,
        media_type: OCI_MANIFEST_MEDIA_TYPE.to_owned(),
        artifact_type: KINO_ARTIFACT_TYPE.to_owned(),
        config: registry.descriptor("application/vnd.intar.kino.config.v1+json", b"{}"),
        layers: vec![binary],
    };
    registry.put(&serde_json::to_vec(&kino).expect("manifest"))
}

#[tokio::test]
async fn concurrent_kino_pulls_of_one_digest_all_succeed() -> Result<()> {
    let (registry, client, _temp, store) = serve().await;
    let binary = registry.descriptor("application/octet-stream", &vec![9; 200_000]);
    let kino = kino_manifest(&registry, binary.clone());

    let paths =
        futures_util::future::try_join_all((0..8).map(|_| client.pull_kino(&kino, &store))).await?;

    for path in paths {
        assert_eq!(
            sha256_hex(&tokio::fs::read(path).await?),
            binary.digest.hex()
        );
    }
    assert_eq!(
        sha256_hex(&tokio::fs::read(store.path(&kino)).await?),
        kino.hex()
    );
    assert_eq!(
        registry.requests_for(&binary.digest).len(),
        1,
        "fetched once"
    );
    Ok(())
}

#[tokio::test]
async fn an_oversized_kino_is_refused_before_its_download() -> Result<()> {
    let (registry, client, _temp, store) = serve().await;
    let mut binary = registry.descriptor("application/octet-stream", b"small");
    binary.size = MAX_KINO_BYTES + 1;
    let kino = kino_manifest(&registry, binary.clone());

    let error = client
        .pull_kino(&kino, &store)
        .await
        .expect_err("over the cap");
    assert!(
        error.to_string().contains("over the run disk's limit"),
        "{error}"
    );
    assert!(
        registry.requests_for(&binary.digest).is_empty(),
        "never fetched"
    );
    Ok(())
}

/// A client of a registry that refuses every connection.
fn unreachable() -> Result<OciRegistry> {
    let client = crate::image_cache::registry_http_client()?;
    let jwt: AgentJwt = Box::new(|| Box::pin(async { Ok("agent-jwt".to_owned()) }));
    let origin = reqwest::Url::parse("http://127.0.0.1:9")?;
    Ok(OciRegistry::new(origin, client, jwt))
}

#[tokio::test]
async fn a_create_reads_a_stored_kino_and_spec_without_the_registry() -> Result<()> {
    let (registry, client, _temp, store) = serve().await;
    let binary = registry.descriptor("application/octet-stream", b"kino binary");
    let kino = kino_manifest(&registry, binary.clone());
    let spec = registry.put(b"{\"spec\":true}");
    client.kino_binary(&kino, &store).await?;
    client.spec(&spec, &store).await?;

    let offline = unreachable()?;
    assert_eq!(offline.kino_binary(&kino, &store).await?, b"kino binary");
    assert_eq!(offline.spec(&spec, &store).await?, b"{\"spec\":true}");
    Ok(())
}

#[tokio::test]
async fn a_stored_kino_or_spec_that_is_not_its_digest_is_fetched_again() -> Result<()> {
    let (registry, client, _temp, store) = serve().await;
    let binary = registry.descriptor("application/octet-stream", b"kino binary");
    let kino = kino_manifest(&registry, binary.clone());
    let spec = registry.put(b"{\"spec\":true}");
    client.kino_binary(&kino, &store).await?;
    client.spec(&spec, &store).await?;
    let before = registry.requests.lock().expect("requests").len();

    // Same sizes, other bytes: only the digest tells them apart.
    tokio::fs::write(store.path(&binary.digest), b"kino BINARY").await?;
    tokio::fs::write(store.path(&spec), b"{\"spec\":TRUE}").await?;
    assert_eq!(client.kino_binary(&kino, &store).await?, b"kino binary");
    assert_eq!(client.spec(&spec, &store).await?, b"{\"spec\":true}");
    assert_eq!(registry.requests_for(&binary.digest).len(), 2);
    assert_eq!(registry.requests_for(&spec).len(), 2);
    assert_eq!(
        registry.requests.lock().expect("requests").len(),
        before + 2
    );

    // And from then on the store answers.
    let offline = unreachable()?;
    assert_eq!(offline.kino_binary(&kino, &store).await?, b"kino binary");
    assert_eq!(offline.spec(&spec, &store).await?, b"{\"spec\":true}");
    Ok(())
}

/// A stand-in Heliopolis (a [`Registry`] serving `/v2/machines/<kind>/<digest>`)
/// and the Worker's `/heliopolis/token` that names it.
struct Heliopolis {
    registry: Arc<Registry>,
    origin: String,
    /// What the token route answers: 200 issues a token.
    status: std::sync::atomic::AtomicU16,
    issued: AtomicUsize,
}

async fn heliopolis_token(
    State(heliopolis): State<Arc<Heliopolis>>,
    headers: HeaderMap,
) -> Response {
    if headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        != Some("Bearer agent-jwt")
    {
        return Status::UNAUTHORIZED.into_response();
    }
    let status = heliopolis.status.load(Ordering::SeqCst);
    if status != 200 {
        return Status::from_u16(status).expect("status").into_response();
    }
    let number = heliopolis.issued.fetch_add(1, Ordering::SeqCst) + 1;
    let token = format!("heliopolis-token-{number}");
    heliopolis
        .registry
        .token
        .lock()
        .expect("token")
        .clone_from(&token);
    axum::Json(
        serde_json::json!({"token": token, "expires_in": 300, "registry": heliopolis.origin}),
    )
    .into_response()
}

async fn serve_heliopolis() -> (
    Arc<Heliopolis>,
    Arc<Registry>,
    OciRegistry,
    tempfile::TempDir,
    BlobStore,
) {
    let registry = Arc::new(Registry::default());
    let origin = listen(
        axum::Router::new()
            .route("/v2/{*rest}", axum::routing::get(object))
            .with_state(Arc::clone(&registry)),
    )
    .await;
    let heliopolis = Arc::new(Heliopolis {
        registry,
        origin: origin.to_string(),
        status: std::sync::atomic::AtomicU16::new(200),
        issued: AtomicUsize::new(0),
    });
    let (worker, client, temp, store) = serve_with(
        axum::Router::new()
            .route("/heliopolis/token", axum::routing::get(heliopolis_token))
            .with_state(Arc::clone(&heliopolis)),
    )
    .await;
    (heliopolis, worker, client, temp, store)
}

#[tokio::test]
async fn an_image_heliopolis_holds_comes_from_heliopolis() -> Result<()> {
    let (heliopolis, worker, client, _temp, store) = serve_heliopolis().await;
    let (image, layers) = machine(&heliopolis.registry);

    let pulled = client.pull_machine(&image, &store).await?;

    assert_eq!(pulled.kernel, layers[0].digest);
    assert!(worker.requests.lock().expect("requests").is_empty());
    assert_eq!(
        worker.exchanges.load(Ordering::SeqCst),
        0,
        "no Worker token"
    );
    assert_eq!(
        heliopolis.issued.load(Ordering::SeqCst),
        1,
        "one token for the image"
    );
    let paths = heliopolis
        .registry
        .requests
        .lock()
        .expect("requests")
        .clone();
    assert!(
        paths
            .iter()
            .all(|(path, _)| path.starts_with("machines/manifests/")
                || path.starts_with("machines/blobs/")),
        "{paths:?}"
    );
    for layer in &layers {
        assert!(tokio::fs::try_exists(store.path(&layer.digest)).await?);
    }
    Ok(())
}

#[tokio::test]
async fn an_image_heliopolis_lacks_comes_from_the_worker_whole() -> Result<()> {
    let (heliopolis, worker, client, _temp, store) = serve_heliopolis().await;
    let (image, layers) = machine(&worker);

    client.pull_machine(&image, &store).await?;

    // Heliopolis is asked for the manifest only; every byte is the Worker's.
    let asked = heliopolis
        .registry
        .requests
        .lock()
        .expect("requests")
        .clone();
    assert_eq!(
        asked,
        vec![(format!("machines/manifests/{}", image.as_str()), None)]
    );
    for digest in layers.iter().map(|layer| &layer.digest).chain([&image]) {
        assert_eq!(worker.requests_for(digest).len(), 1);
    }
    Ok(())
}

#[tokio::test]
async fn a_failing_token_route_does_not_fall_back_to_the_worker() -> Result<()> {
    let (heliopolis, worker, client, _temp, store) = serve_heliopolis().await;
    heliopolis.status.store(503, Ordering::SeqCst);
    let (image, _) = machine(&worker);

    let error = client
        .pull_machine(&image, &store)
        .await
        .expect_err("no token");

    assert!(
        error
            .to_string()
            .contains("Heliopolis token request failed"),
        "{error}"
    );
    assert!(worker.requests.lock().expect("requests").is_empty());
    // A 404 is Heliopolis off: the Worker serves the image.
    heliopolis.status.store(404, Ordering::SeqCst);
    client.pull_machine(&image, &store).await?;
    Ok(())
}

#[tokio::test]
async fn an_ended_heliopolis_token_is_renewed_once_for_concurrent_blobs() -> Result<()> {
    let (heliopolis, _worker, client, _temp, store) = serve_heliopolis().await;
    let (image, layers) = machine(&heliopolis.registry);
    client.pull_machine(&image, &store).await?;
    for layer in &layers {
        tokio::fs::remove_file(store.path(&layer.digest)).await?;
    }
    // Heliopolis no longer takes the kept token; four blobs ask at once.
    heliopolis.registry.token.lock().expect("token").clear();

    client.pull_machine(&image, &store).await?;

    assert_eq!(heliopolis.issued.load(Ordering::SeqCst), 2, "one renewal");
    Ok(())
}

#[test]
fn the_heliopolis_registry_is_https_or_loopback() {
    assert!(heliopolis_registry("https://heliopolis.intar.dev").is_ok());
    assert!(heliopolis_registry("http://127.0.0.1:5000").is_ok());
    assert!(heliopolis_registry("http://[::1]:5000").is_ok());
    assert!(heliopolis_registry("http://localhost:5000").is_ok());
    assert!(heliopolis_registry("http://heliopolis.intar.dev").is_err());
    assert!(heliopolis_registry("ftp://heliopolis.intar.dev").is_err());
}
