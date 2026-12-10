//! Garbage collection (README "Garbage collection").

use std::collections::{BTreeMap, HashSet};

use anyhow::{Context, Result};
use futures_util::{StreamExt, TryStreamExt, stream};
use time::OffsetDateTime;

use crate::{App, Roots, blob_key, digest_hex, roots_key};

#[derive(Debug, Default, PartialEq, Eq)]
pub struct GcReport {
    /// Repositories whose root set is missing or stale; nothing in them was collected.
    pub skipped: Vec<String>,
    pub links: Vec<String>,
    pub blobs: Vec<String>,
    /// False in report mode: nothing above was deleted.
    pub deleted: bool,
}

#[derive(Default)]
struct Repository {
    links: Vec<(String, String, bool, bool)>, // key, digest, is manifest, young
    tags: Vec<String>,
    roots: bool,
}

/// One pass: planned without the lock to warm the manifest cache, then
/// planned again and carried out under the write lock.
pub async fn collect(app: &App) -> Result<GcReport> {
    plan(app).await?;
    let _gc = app.gc_lock.write().await;
    let mut report = plan(app).await?;
    if app.settings.gc_delete {
        delete_all(app, &report.links).await?;
        delete_all(app, &report.blobs).await?;
        report.deleted = true;
    }
    tracing::info!(
        event = "registry.gc.plan",
        links = report.links.len(),
        blobs = report.blobs.len(),
        skipped = ?report.skipped,
        deleted = report.deleted,
    );
    Ok(report)
}

async fn delete_all(app: &App, keys: &[String]) -> Result<()> {
    stream::iter(keys.to_vec())
        .map(|key| async move { app.store.delete(&key).await })
        .buffer_unordered(32)
        .try_collect::<Vec<()>>()
        .await?;
    Ok(())
}

/// What a pass would delete. Any error stops it before a delete.
async fn plan(app: &App) -> Result<GcReport> {
    let now = OffsetDateTime::now_utc();
    let young = |modified: Option<OffsetDateTime>| {
        // Without a modification time an object counts as young.
        modified.is_none_or(|modified| now - modified < app.settings.gc_grace)
    };
    let mut repositories: BTreeMap<String, Repository> = BTreeMap::new();
    for object in app.store.list("repositories/").await? {
        let Some((name, tail)) = object
            .key
            .strip_prefix("repositories/")
            .and_then(|rest| rest.split_once("/_"))
        else {
            continue;
        };
        let repository = repositories.entry(name.to_owned()).or_default();
        let link = |prefix: &str| tail.strip_prefix(prefix).map(|hex| format!("sha256:{hex}"));
        if tail == "roots" {
            repository.roots = true;
        } else if tail.starts_with("tags/") {
            repository.tags.push(object.key.clone());
        } else if let Some(digest) = link("manifests/sha256/") {
            repository.links.push((
                object.key.clone(),
                digest,
                true,
                young(object.last_modified),
            ));
        } else if let Some(digest) = link("layers/sha256/") {
            repository.links.push((
                object.key.clone(),
                digest,
                false,
                young(object.last_modified),
            ));
        }
    }

    let mut report = GcReport::default();
    let mut kept_everywhere: HashSet<String> = HashSet::new();
    for (name, repository) in &repositories {
        let roots = if repository.roots {
            let bytes = app
                .store
                .get_bytes(&roots_key(name))
                .await?
                .context("the root set vanished during the pass")?;
            Some(
                serde_json::from_slice::<Roots>(&bytes)
                    .with_context(|| format!("the root set of {name}"))?,
            )
        } else {
            None
        };
        let fresh = roots.as_ref().is_some_and(|roots| {
            now.unix_timestamp() - roots.set_at
                < i64::try_from(app.settings.roots_max_age.as_secs()).unwrap_or(i64::MAX)
        });
        let Some(roots) = roots.filter(|_| fresh) else {
            report.skipped.push(name.clone());
            kept_everywhere.extend(
                repository
                    .links
                    .iter()
                    .map(|(_, digest, ..)| digest.clone()),
            );
            continue;
        };

        let manifests: HashSet<&str> = repository
            .links
            .iter()
            .filter(|link| link.2)
            .map(|link| link.1.as_str())
            .collect();
        let mut seeds = roots.digests;
        for tag in &repository.tags {
            let target = app
                .store
                .get_bytes(tag)
                .await?
                .with_context(|| format!("tag {tag} vanished during the pass"))?;
            seeds.push(String::from_utf8(target).with_context(|| format!("tag {tag}"))?);
        }
        seeds.extend(
            repository
                .links
                .iter()
                .filter(|link| link.3)
                .map(|link| link.1.clone()),
        );
        let mut kept: HashSet<String> = HashSet::new();
        for seed in seeds {
            if digest_hex(&seed).is_none() {
                anyhow::bail!("{name} keeps a malformed digest {seed}");
            }
            if manifests.contains(seed.as_str()) {
                kept.extend(app.references(&seed).await?.iter().cloned());
            }
            kept.insert(seed);
        }
        report.links.extend(
            repository
                .links
                .iter()
                .filter(|link| !kept.contains(&link.1))
                .map(|link| link.0.clone()),
        );
        kept_everywhere.extend(kept);
    }

    for object in app.store.list_hex("oci/sha256/").await? {
        let Some(hex) = object.key.strip_prefix("oci/sha256/") else {
            continue;
        };
        if !kept_everywhere.contains(&format!("sha256:{hex}")) && !young(object.last_modified) {
            report.blobs.push(blob_key(hex));
        }
    }
    Ok(report)
}
