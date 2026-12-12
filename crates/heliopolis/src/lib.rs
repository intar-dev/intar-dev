//! Heliopolis, Intar's OCI registry. The design and the token contract
//! are in the crate's README.

mod api;
mod gc;
pub mod store;
pub mod token;
mod uploads;

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use anyhow::{Context, Result};
use regex::Regex;
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::sync::{Mutex, RwLock};

pub use api::router;
pub use gc::{GcReport, collect};

pub struct Settings {
    pub issuer: String,
    pub audience: String,
    /// The token endpoint named in every challenge.
    pub realm: String,
    pub state_dir: PathBuf,
    pub max_blob_bytes: u64,
    pub max_spool_bytes: u64,
    pub gc_grace: Duration,
    pub roots_max_age: Duration,
    /// False is report mode: a pass only logs what it would delete.
    pub gc_delete: bool,
}

pub struct App {
    store: store::Store,
    verifier: token::Verifier,
    settings: Settings,
    /// Read by every step that checks a blob and writes a link; written by GC.
    gc_lock: RwLock<()>,
    /// Serializes root set writes.
    roots_lock: Mutex<()>,
    /// A plain mutex, so a dropped request can release its upload synchronously.
    uploads: std::sync::Mutex<uploads::Uploads>,
    /// What a manifest references; manifests never change, so neither does this.
    references: Mutex<HashMap<String, Arc<Vec<String>>>>,
}

impl App {
    pub fn new(
        store: store::Store,
        verifier: token::Verifier,
        settings: Settings,
    ) -> Result<Arc<Self>> {
        // An upload does not outlive the process: its budget charge is in memory.
        let spool = settings.state_dir.join("uploads");
        if spool.exists() {
            std::fs::remove_dir_all(&spool).context("clearing the upload spool")?;
        }
        std::fs::create_dir_all(&spool).context("creating the upload spool")?;
        std::fs::create_dir_all(settings.state_dir.join("budgets"))
            .context("creating the budget directory")?;
        Ok(Arc::new(Self {
            store,
            verifier,
            settings,
            gc_lock: RwLock::new(()),
            roots_lock: Mutex::new(()),
            uploads: std::sync::Mutex::new(uploads::Uploads::default()),
            references: Mutex::new(HashMap::new()),
        }))
    }

    /// Drops uploads idle for longer than `idle`; the server calls it every minute.
    pub async fn expire_uploads(&self, idle: Duration) {
        self.uploads().expire(idle);
    }

    fn uploads(&self) -> std::sync::MutexGuard<'_, uploads::Uploads> {
        self.uploads
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// The digests manifest `digest` references: its config and layers, and
    /// for an index its manifests and theirs, at any depth. Errors when the
    /// bytes are gone. Digests are content hashes, so the walk has no cycles.
    async fn references(&self, digest: &str) -> Result<Arc<Vec<String>>> {
        if let Some(found) = self.references.lock().await.get(digest) {
            return Ok(found.clone());
        }
        let mut all = Vec::new();
        let mut seen = HashSet::new();
        let mut pending = vec![digest.to_owned()];
        while let Some(current) = pending.pop() {
            let manifest = self.read_manifest(&current).await?;
            for (child, is_manifest) in descriptors(&manifest) {
                if is_manifest && seen.insert(child.digest.clone()) {
                    pending.push(child.digest.clone());
                }
                all.push(child.digest);
            }
        }
        let all = Arc::new(dedup(all));
        let mut cache = self.references.lock().await;
        // ponytail: drop-all eviction; an LRU if GC passes start missing it.
        if cache.len() > 4096 {
            cache.clear();
        }
        cache.insert(digest.to_owned(), all.clone());
        Ok(all)
    }

    async fn read_manifest(&self, digest: &str) -> Result<Value> {
        let hex = digest_hex(digest).context("a malformed manifest digest")?;
        let bytes = self
            .store
            .get_bytes(&blob_key(hex))
            .await?
            .with_context(|| format!("manifest {digest} is not stored"))?;
        serde_json::from_slice(&bytes).with_context(|| format!("manifest {digest} is not JSON"))
    }

    /// Whether `claims` let `action` reach `digest` (None: the repository as a whole) in `name`.
    async fn allows(
        &self,
        claims: &token::Claims,
        name: &str,
        action: &str,
        digest: Option<&str>,
    ) -> Result<bool> {
        for grant in claims.grants(name, action) {
            let roots = match grant {
                token::Grant::Repository => return Ok(true),
                token::Grant::Roots(roots) => roots,
            };
            let Some(digest) = digest else { continue };
            if roots.iter().any(|root| root == digest) {
                return Ok(true);
            }
            for root in roots {
                let Some(hex) = digest_hex(root) else {
                    continue;
                };
                if self.store.head(&manifest_link(name, hex)).await?.is_some()
                    && self
                        .references(root)
                        .await?
                        .iter()
                        .any(|child| child == digest)
                {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }
}

pub struct Descriptor {
    pub digest: String,
    pub size: u64,
}

/// The descriptors a manifest names, each flagged when it is a manifest itself.
/// A `subject` is not followed: the referrers API is not served.
fn descriptors(manifest: &Value) -> Vec<(Descriptor, bool)> {
    let read = |value: &Value| {
        Some(Descriptor {
            digest: value.get("digest")?.as_str()?.to_owned(),
            size: value.get("size")?.as_u64()?,
        })
    };
    let mut found = Vec::new();
    if let Some(config) = manifest.get("config").and_then(read) {
        found.push((config, false));
    }
    for (field, is_manifest) in [("layers", false), ("manifests", true)] {
        if let Some(list) = manifest.get(field).and_then(Value::as_array) {
            found.extend(
                list.iter()
                    .filter_map(read)
                    .map(|entry| (entry, is_manifest)),
            );
        }
    }
    found
}

static NAME_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^[a-z0-9]+((\.|_|__|-+)[a-z0-9]+)*(/[a-z0-9]+((\.|_|__|-+)[a-z0-9]+)*)*$")
        .unwrap_or_else(|_| unreachable!("the OCI name pattern compiles"))
});
static TAG_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,127}$")
        .unwrap_or_else(|_| unreachable!("the OCI tag pattern compiles"))
});

fn valid_name(name: &str) -> bool {
    name.len() <= 255 && NAME_RE.is_match(name)
}

fn valid_tag(tag: &str) -> bool {
    TAG_RE.is_match(tag)
}

/// The hex of a `sha256:` digest; this registry stores no other algorithm.
fn digest_hex(digest: &str) -> Option<&str> {
    let hex = digest.strip_prefix("sha256:")?;
    (hex.len() == 64
        && hex
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f')))
    .then_some(hex)
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex(&Sha256::digest(bytes))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn blob_key(hex: &str) -> String {
    format!("oci/sha256/{hex}")
}

fn layer_link(name: &str, hex: &str) -> String {
    format!("repositories/{name}/_layers/sha256/{hex}")
}

fn manifest_link(name: &str, hex: &str) -> String {
    format!("repositories/{name}/_manifests/sha256/{hex}")
}

fn tag_key(name: &str, tag: &str) -> String {
    let tag = data_encoding::BASE32_NOPAD
        .encode(tag.as_bytes())
        .to_ascii_lowercase();
    format!("repositories/{name}/_tags/{tag}")
}

fn roots_key(name: &str) -> String {
    format!("repositories/{name}/_roots")
}

/// The root set document (README "Garbage collection").
#[derive(serde::Serialize, serde::Deserialize, Default)]
struct Roots {
    digests: Vec<String>,
    /// Unix seconds of the last whole write; an addition keeps it.
    #[serde(default)]
    set_at: i64,
}

fn dedup(digests: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut seen: Vec<String> = digests
        .into_iter()
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    seen.sort();
    seen
}
