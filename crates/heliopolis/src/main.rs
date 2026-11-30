use std::net::SocketAddr;
use std::path::PathBuf;
use std::time::Duration;

use anyhow::{Context, Result};
use clap::Parser;
use futures_util::StreamExt as _;
use heliopolis::{App, Settings, s3::Store, token::Verifier};

/// Intar's OCI registry on S3.
#[derive(Parser)]
#[command(version)]
struct Args {
    /// Where to serve: plain HTTP, or HTTPS with `--tls-domain`.
    #[arg(long, env = "HELIOPOLIS_LISTEN", default_value = "127.0.0.1:5000")]
    listen: String,
    #[arg(long, env = "HELIOPOLIS_S3_ENDPOINT")]
    s3_endpoint: url::Url,
    #[arg(long, env = "HELIOPOLIS_S3_BUCKET")]
    s3_bucket: String,
    #[arg(long, env = "HELIOPOLIS_S3_REGION", default_value = "us-east-1")]
    s3_region: String,
    #[arg(long, env = "HELIOPOLIS_S3_ACCESS_KEY_ID", hide_env_values = true)]
    s3_access_key_id: String,
    #[arg(long, env = "HELIOPOLIS_S3_SECRET_ACCESS_KEY", hide_env_values = true)]
    s3_secret_access_key: String,
    /// PEM files of the Ed25519 keys tokens may be signed with.
    #[arg(
        long = "token-public-key",
        env = "HELIOPOLIS_TOKEN_PUBLIC_KEYS",
        value_delimiter = ',',
        required = true
    )]
    token_public_keys: Vec<PathBuf>,
    #[arg(long, env = "HELIOPOLIS_TOKEN_ISSUER")]
    token_issuer: String,
    #[arg(long, env = "HELIOPOLIS_TOKEN_AUDIENCE", default_value = "heliopolis")]
    token_audience: String,
    /// The token endpoint challenges name.
    #[arg(long, env = "HELIOPOLIS_TOKEN_REALM")]
    token_realm: String,
    #[arg(
        long,
        env = "HELIOPOLIS_STATE_DIR",
        default_value = "/var/lib/heliopolis"
    )]
    state_dir: PathBuf,
    #[arg(long, env = "HELIOPOLIS_MAX_BLOB_BYTES", default_value_t = 4 << 30)]
    max_blob_bytes: u64,
    #[arg(long, env = "HELIOPOLIS_MAX_SPOOL_BYTES", default_value_t = 64 << 30)]
    max_spool_bytes: u64,
    #[arg(long, env = "HELIOPOLIS_GC_INTERVAL_SECS", default_value_t = 6 * 3600)]
    gc_interval_secs: u64,
    #[arg(long, env = "HELIOPOLIS_GC_GRACE_SECS", default_value_t = 24 * 3600)]
    gc_grace_secs: u64,
    #[arg(long, env = "HELIOPOLIS_ROOTS_MAX_AGE_SECS", default_value_t = 12 * 3600)]
    roots_max_age_secs: u64,
    /// Serve HTTPS for this domain with a Let's Encrypt certificate that
    /// Heliopolis gets and renews itself (TLS-ALPN-01, so `listen` is port
    /// 443 and reachable), kept in `<state_dir>/acme`. Without it, plain HTTP.
    #[arg(long, env = "HELIOPOLIS_TLS_DOMAIN")]
    tls_domain: Option<String>,
    /// The ACME account's contact, `mailto:…`.
    #[arg(long, env = "HELIOPOLIS_TLS_CONTACT")]
    tls_contact: Option<String>,
    /// Let's Encrypt's staging directory, for a trial run.
    #[arg(long, env = "HELIOPOLIS_TLS_STAGING")]
    tls_staging: bool,
    /// `report` logs what a pass would delete; `delete` deletes it.
    #[arg(long, env = "HELIOPOLIS_GC_MODE", default_value = "report", value_parser = ["report", "delete"])]
    gc_mode: String,
}

#[tokio::main]
async fn main() -> Result<()> {
    let _telemetry =
        intar_observability::init("heliopolis", env!("CARGO_PKG_VERSION"), "info", true)?;
    let _ = rustls::crypto::ring::default_provider().install_default();
    let args = Args::parse();
    let keys = args
        .token_public_keys
        .iter()
        .map(|path| {
            std::fs::read_to_string(path).with_context(|| format!("reading {}", path.display()))
        })
        .collect::<Result<Vec<_>>>()?;
    let store = Store::new(
        args.s3_endpoint,
        args.s3_bucket,
        args.s3_region,
        rusty_s3::Credentials::new(args.s3_access_key_id, args.s3_secret_access_key),
    )?;
    let app = App::new(
        store,
        Verifier::new(&keys, &args.token_issuer, &args.token_audience)?,
        Settings {
            issuer: args.token_issuer,
            audience: args.token_audience,
            realm: args.token_realm,
            state_dir: args.state_dir.clone(),
            max_blob_bytes: args.max_blob_bytes,
            max_spool_bytes: args.max_spool_bytes,
            gc_grace: Duration::from_secs(args.gc_grace_secs),
            roots_max_age: Duration::from_secs(args.roots_max_age_secs),
            gc_delete: args.gc_mode == "delete",
        },
    )?;

    let gc = app.clone();
    tokio::spawn(async move {
        let mut every = tokio::time::interval(Duration::from_secs(args.gc_interval_secs.max(60)));
        every.tick().await;
        loop {
            every.tick().await;
            match heliopolis::collect(&gc).await {
                Ok(report) => tracing::info!(event = "registry.gc", ?report),
                Err(error) => {
                    tracing::error!(event = "registry.gc", error = %format!("{error:#}"), "GC pass stopped before deleting")
                }
            }
        }
    });
    let uploads = app.clone();
    tokio::spawn(async move {
        let mut every = tokio::time::interval(Duration::from_secs(60));
        loop {
            every.tick().await;
            uploads.expire_uploads(Duration::from_secs(3600)).await;
        }
    });

    let router = heliopolis::router(app);
    let Some(domain) = args.tls_domain else {
        let listener = tokio::net::TcpListener::bind(&args.listen)
            .await
            .with_context(|| format!("binding {}", args.listen))?;
        tracing::info!(listen = %args.listen, "heliopolis is serving");
        return axum::serve(listener, router)
            .with_graceful_shutdown(terminated())
            .await
            .context("serving");
    };

    let address: SocketAddr = args
        .listen
        .parse()
        .with_context(|| format!("listen {} is no socket address", args.listen))?;
    let mut acme = rustls_acme::AcmeConfig::new([domain.clone()])
        .contact(args.tls_contact)
        .cache(rustls_acme::caches::DirCache::new(
            args.state_dir.join("acme"),
        ))
        .directory_lets_encrypt(!args.tls_staging)
        .state();
    let acceptor = acme.axum_acceptor(acme.default_rustls_config());
    // Orders and renews the certificate; each step is logged.
    tokio::spawn(async move {
        while let Some(step) = acme.next().await {
            match step {
                Ok(step) => tracing::info!(event = "tls.acme", ?step),
                Err(error) => tracing::error!(event = "tls.acme", error = %error),
            }
        }
    });
    let handle = axum_server::Handle::new();
    let stop = handle.clone();
    tokio::spawn(async move {
        terminated().await;
        stop.graceful_shutdown(Some(Duration::from_secs(30)));
    });
    tracing::info!(listen = %address, %domain, "heliopolis is serving HTTPS");
    axum_server::bind(address)
        .acceptor(acceptor)
        .handle(handle)
        .serve(router.into_make_service())
        .await
        .context("serving")
}

/// SIGTERM or Ctrl-C.
async fn terminated() {
    let Ok(mut term) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
    else {
        let _ = tokio::signal::ctrl_c().await;
        return;
    };
    tokio::select! {
        _ = term.recv() => {}
        _ = tokio::signal::ctrl_c() => {}
    }
}
