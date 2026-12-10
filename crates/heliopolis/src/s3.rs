//! The bucket: presigned SigV4 requests (`rusty-s3`) sent with reqwest, so
//! any S3 provider that takes path-style requests works.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use anyhow::{Context, Result, bail};
use reqwest::{Body, Client, RequestBuilder, Response, StatusCode, header};
use rusty_s3::{Bucket, Credentials, S3Action, UrlStyle, actions::ListObjectsV2};
use time::OffsetDateTime;

/// A presigned URL is used at once; this only has to cover clock skew.
const SIGNED_FOR: Duration = Duration::from_secs(300);

/// Tries of a request the bucket throttles (429) or cannot take now (503).
const THROTTLED_TRIES: u32 = 6;
/// The first wait after a throttled try, doubled for each further one.
const THROTTLED_WAIT: Duration = Duration::from_millis(200);

/// How long the store trusts an object it wrote or saw without asking the
/// bucket again. Only Heliopolis deletes objects, and its deletes forget them
/// at once; this bounds a delete made in the bucket behind its back.
const KNOWN_FOR: Duration = Duration::from_secs(60 * 60);
/// Objects remembered at most; the memory is cleared when it would hold more.
// ponytail: cleared whole when full, an LRU if a busy registry ever needs it.
const KNOWN_MAX: usize = 200_000;
/// How long after a delete nothing remembers its key: a cancelled or failed
/// DELETE may still be applied by the bucket after Heliopolis gave up on it.
const DELETED_FOR: Duration = Duration::from_secs(60);

#[derive(Clone)]
pub struct Store {
    bucket: Bucket,
    credentials: Credentials,
    client: Client,
    /// Objects known to exist; see [`Known`].
    known: Arc<Mutex<Known>>,
}

/// Objects known to exist, with their size and when that was learnt. A
/// manifest push checks every blob it names, two HEADs each; a pusher has just
/// written or asked about all of them, so they are answered from here.
/// Forgets its key when dropped.
struct Forget<'a>(&'a Store, &'a str);

impl Drop for Forget<'_> {
    fn drop(&mut self) {
        self.0.forget(self.1);
    }
}

#[derive(Default)]
struct Known {
    objects: HashMap<String, (u64, Instant)>,
    /// Bumped by every delete, before and after it reaches the bucket. A HEAD
    /// or PUT remembers what it learnt only when no delete ran meanwhile: its
    /// answer may predate a delete that has since landed.
    deletes: u64,
    /// Keys deleted lately, and when; see [`DELETED_FOR`].
    deleted: HashMap<String, Instant>,
}

pub struct Listed {
    pub key: String,
    pub last_modified: Option<OffsetDateTime>,
    pub size: u64,
}

impl Store {
    pub fn new(
        endpoint: url::Url,
        bucket: String,
        region: String,
        credentials: Credentials,
    ) -> Result<Self> {
        let bucket = Bucket::new(endpoint, UrlStyle::Path, bucket, region)
            .context("S3 endpoint and bucket")?;
        let client = Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .build()
            .context("S3 client")?;
        Ok(Self {
            bucket,
            credentials,
            client,
            known: Arc::default(),
        })
    }

    /// A GET of `key`, or None when it does not exist. `range` is passed on as is.
    pub async fn get(&self, key: &str, range: Option<&str>) -> Result<Option<Response>> {
        let response = self
            .send(&format!("GET {key}"), || {
                let url = self
                    .bucket
                    .get_object(Some(&self.credentials), key)
                    .sign(SIGNED_FOR);
                let request = self.client.get(url);
                match range {
                    Some(range) => request.header(header::RANGE, range),
                    None => request,
                }
            })
            .await?;
        match response.status() {
            StatusCode::NOT_FOUND => Ok(None),
            status if status.is_success() => Ok(Some(response)),
            // An unsatisfiable range is the caller's to answer.
            StatusCode::RANGE_NOT_SATISFIABLE => Ok(Some(response)),
            status => bail!("GET {key}: S3 answered {status}"),
        }
    }

    pub async fn get_bytes(&self, key: &str) -> Result<Option<Vec<u8>>> {
        match self.get(key, None).await? {
            Some(response) => Ok(Some(
                response
                    .bytes()
                    .await
                    .with_context(|| format!("GET {key}"))?
                    .to_vec(),
            )),
            None => Ok(None),
        }
    }

    /// The size of `key`, or None when it does not exist.
    pub async fn head(&self, key: &str) -> Result<Option<u64>> {
        if let Some(size) = self.recall(key) {
            return Ok(Some(size));
        }
        let deletes = self.deletes();
        let response = self
            .send(&format!("HEAD {key}"), || {
                self.client.head(
                    self.bucket
                        .head_object(Some(&self.credentials), key)
                        .sign(SIGNED_FOR),
                )
            })
            .await?;
        match response.status() {
            StatusCode::NOT_FOUND => Ok(None),
            // `content_length()` is the body's, which a HEAD does not have.
            status if status.is_success() => {
                let size = response
                    .headers()
                    .get(header::CONTENT_LENGTH)
                    .and_then(|value| value.to_str().ok()?.parse().ok())
                    .with_context(|| format!("HEAD {key}: no Content-Length"))?;
                self.remember(key, size, deletes);
                Ok(Some(size))
            }
            status => bail!("HEAD {key}: S3 answered {status}"),
        }
    }

    /// A body in memory is sent again when the bucket throttles it; a
    /// stream is sent once, and its caller's client tries again.
    pub async fn put(&self, key: &str, body: impl Into<Body>, length: u64) -> Result<()> {
        let deletes = self.deletes();
        let body: Body = body.into();
        let request = |body: Body| {
            self.client
                .put(
                    self.bucket
                        .put_object(Some(&self.credentials), key)
                        .sign(SIGNED_FOR),
                )
                // S3 needs the length up front, even for an empty body.
                .header(header::CONTENT_LENGTH, length)
                .body(body)
        };
        let response = match body.as_bytes().map(<[u8]>::to_vec) {
            Some(bytes) => {
                self.send(&format!("PUT {key}"), || request(bytes.clone().into()))
                    .await?
            }
            None => request(body)
                .send()
                .await
                .with_context(|| format!("PUT {key}"))?,
        };
        if !response.status().is_success() {
            bail!("PUT {key}: S3 answered {}", response.status());
        }
        self.remember(key, length, deletes);
        Ok(())
    }

    pub async fn put_bytes(&self, key: &str, bytes: Vec<u8>) -> Result<()> {
        let length = bytes.len() as u64;
        self.put(key, bytes, length).await
    }

    pub async fn delete(&self, key: &str) -> Result<()> {
        // Forgotten before, as a delete that fails may still have landed, and
        // after, so no HEAD or PUT that overlapped it remembers it again: the
        // guard forgets it however this ends, an error or a dropped request.
        self.forget(key);
        let _after = Forget(self, key);
        let response = self
            .send(&format!("DELETE {key}"), || {
                self.client.delete(
                    self.bucket
                        .delete_object(Some(&self.credentials), key)
                        .sign(SIGNED_FOR),
                )
            })
            .await?;
        // S3 answers 204 whether or not the object existed.
        if !response.status().is_success() && response.status() != StatusCode::NOT_FOUND {
            bail!("DELETE {key}: S3 answered {}", response.status());
        }
        Ok(())
    }

    /// [`Self::list`] for a prefix whose keys go on with a hex digest, its 16
    /// first digits listed at once: a LIST page holds 1000 keys, and walking
    /// tens of thousands of blobs page by page took minutes on a slow bucket.
    /// Keys in key order; a key under `prefix` that is not hex is not listed.
    pub async fn list_hex(&self, prefix: &str) -> Result<Vec<Listed>> {
        let shards = futures_util::future::try_join_all(
            "0123456789abcdef"
                .chars()
                .map(|digit| async move { self.list(&format!("{prefix}{digit}")).await }),
        )
        .await?;
        Ok(shards.into_iter().flatten().collect())
    }

    /// Every key under `prefix`, in key order.
    pub async fn list(&self, prefix: &str) -> Result<Vec<Listed>> {
        let mut listed = Vec::new();
        let mut token: Option<String> = None;
        loop {
            let mut action: ListObjectsV2<'_> =
                self.bucket.list_objects_v2(Some(&self.credentials));
            action.with_prefix(prefix);
            if let Some(token) = &token {
                action.with_continuation_token(token.clone());
            }
            let url = action.sign(SIGNED_FOR);
            let response = self
                .send(&format!("LIST {prefix}"), || self.client.get(url.clone()))
                .await?;
            if !response.status().is_success() {
                bail!("LIST {prefix}: S3 answered {}", response.status());
            }
            let text = response
                .text()
                .await
                .with_context(|| format!("LIST {prefix}"))?;
            let page = ListObjectsV2::parse_response(&text)
                .with_context(|| format!("LIST {prefix}: unreadable answer"))?;
            listed.extend(page.contents.into_iter().map(|object| Listed {
                last_modified: object.last_modified.as_deref().and_then(|value| {
                    OffsetDateTime::parse(value, &time::format_description::well_known::Rfc3339)
                        .ok()
                }),
                size: object.size.unwrap_or(0),
                key: object.key,
            }));
            match page.next_continuation_token {
                Some(next) => token = Some(next),
                None => return Ok(listed),
            }
        }
    }

    fn known(&self) -> std::sync::MutexGuard<'_, Known> {
        self.known
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn recall(&self, key: &str) -> Option<u64> {
        let &(size, at) = self.known().objects.get(key)?;
        (at.elapsed() < KNOWN_FOR).then_some(size)
    }

    fn deletes(&self) -> u64 {
        self.known().deletes
    }

    /// Remembers `key` unless a delete ran since `deletes` was read.
    fn remember(&self, key: &str, size: u64, deletes: u64) {
        let mut known = self.known();
        if known.deletes != deletes
            || known
                .deleted
                .get(key)
                .is_some_and(|at| at.elapsed() < DELETED_FOR)
        {
            return;
        }
        if known.objects.len() >= KNOWN_MAX && !known.objects.contains_key(key) {
            known.objects.clear();
        }
        known.objects.insert(key.to_owned(), (size, Instant::now()));
    }

    fn forget(&self, key: &str) {
        let mut known = self.known();
        known.deletes += 1;
        known.objects.remove(key);
        if known.deleted.len() >= KNOWN_MAX {
            known.deleted.retain(|_, at| at.elapsed() < DELETED_FOR);
        }
        known.deleted.insert(key.to_owned(), Instant::now());
    }

    /// Sends `request`, again while the bucket throttles it, waiting as its
    /// `Retry-After` says or longer each time. The last answer is the caller's.
    async fn send(&self, what: &str, request: impl Fn() -> RequestBuilder) -> Result<Response> {
        let mut wait = THROTTLED_WAIT;
        for attempt in 1..THROTTLED_TRIES {
            let response = request().send().await.with_context(|| what.to_owned())?;
            if !throttled(response.status()) {
                return Ok(response);
            }
            let pause = retry_after(&response).unwrap_or(wait);
            tracing::warn!(
                event = "s3.throttled",
                request = what,
                status = response.status().as_u16(),
                attempt,
                of = THROTTLED_TRIES,
                wait_ms = pause.as_millis(),
                "S3 throttled a request; sending it again"
            );
            tokio::time::sleep(pause).await;
            wait *= 2;
        }
        request().send().await.with_context(|| what.to_owned())
    }
}

fn throttled(status: StatusCode) -> bool {
    status == StatusCode::TOO_MANY_REQUESTS || status == StatusCode::SERVICE_UNAVAILABLE
}

/// A `Retry-After`, in seconds or as an HTTP date, at most 10 seconds.
fn retry_after(response: &Response) -> Option<Duration> {
    wait_for(response.headers().get(header::RETRY_AFTER)?.to_str().ok()?)
}

fn wait_for(value: &str) -> Option<Duration> {
    let value = value.trim();
    let wait = match value.parse::<u64>() {
        Ok(seconds) => Duration::from_secs(seconds),
        Err(_) => {
            let until =
                OffsetDateTime::parse(value, &time::format_description::well_known::Rfc2822)
                    .ok()?;
            (until - OffsetDateTime::now_utc())
                .try_into()
                .unwrap_or(Duration::ZERO)
        }
    };
    Some(wait.min(Duration::from_secs(10)))
}

#[cfg(test)]
mod tests {
    use std::sync::{
        Arc,
        atomic::{AtomicU32, Ordering},
    };

    use axum::http::StatusCode as Status;

    use super::*;

    /// A bucket that throttles the first `throttled` requests, then answers
    /// every HEAD with a 3-byte object.
    async fn bucket(throttled: u32) -> (Store, Arc<AtomicU32>) {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let seen = Arc::new(AtomicU32::new(0));
        let counted = Arc::clone(&seen);
        let router = axum::Router::new().fallback(move || {
            let counted = Arc::clone(&counted);
            async move {
                if counted.fetch_add(1, Ordering::SeqCst) < throttled {
                    (Status::TOO_MANY_REQUESTS, [(header::CONTENT_LENGTH, "0")])
                } else {
                    (Status::OK, [(header::CONTENT_LENGTH, "3")])
                }
            }
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("port");
        let endpoint = format!("http://{}", listener.local_addr().expect("address"));
        tokio::spawn(async move { axum::serve(listener, router).await });
        let store = Store::new(
            endpoint.parse().expect("endpoint"),
            "intar".into(),
            "us-east-1".into(),
            Credentials::new("access", "secret"),
        )
        .expect("store");
        (store, seen)
    }

    #[test]
    fn retry_after_is_seconds_or_an_http_date() {
        assert_eq!(wait_for("3"), Some(Duration::from_secs(3)));
        assert_eq!(wait_for("120"), Some(Duration::from_secs(10)));
        let soon = (OffsetDateTime::now_utc() + time::Duration::seconds(5))
            .format(&time::format_description::well_known::Rfc2822)
            .expect("date")
            .replace("+0000", "GMT");
        let wait = wait_for(&soon).expect("an HTTP date");
        assert!(wait > Duration::from_secs(3) && wait <= Duration::from_secs(5));
        assert_eq!(
            wait_for("Sun, 06 Nov 1994 08:49:37 GMT"),
            Some(Duration::ZERO)
        );
        assert_eq!(wait_for("soon"), None);
    }

    #[tokio::test]
    async fn a_throttled_request_is_sent_again() {
        let (store, seen) = bucket(2).await;
        assert_eq!(store.head("k").await.expect("head"), Some(3));
        assert_eq!(seen.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn a_known_object_is_not_asked_for_again_until_it_is_deleted() {
        let (store, seen) = bucket(0).await;
        assert_eq!(store.head("k").await.expect("head"), Some(3));
        assert_eq!(store.head("k").await.expect("head"), Some(3));
        assert_eq!(seen.load(Ordering::SeqCst), 1);
        store.put_bytes("w", vec![0; 5]).await.expect("put");
        assert_eq!(store.head("w").await.expect("head"), Some(5));
        assert_eq!(seen.load(Ordering::SeqCst), 2);
        store.delete("k").await.expect("delete");
        assert_eq!(store.head("k").await.expect("head"), Some(3));
        assert_eq!(seen.load(Ordering::SeqCst), 4);
    }

    #[tokio::test]
    async fn an_answer_that_overlapped_a_delete_is_not_remembered() {
        let (store, seen) = bucket(0).await;
        let before = store.deletes();
        store.forget("k"); // a delete runs while the HEAD is out
        store.remember("k", 3, before);
        assert_eq!(store.recall("k"), None);
        assert_eq!(store.head("k").await.expect("head"), Some(3));
        assert_eq!(seen.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn a_delete_that_fails_still_forgets_after_it() {
        let (store, _) = bucket(u32::MAX).await;
        let before = store.deletes();
        assert!(store.delete("k").await.is_err());
        assert_eq!(store.deletes(), before + 2);
        // the bucket may still apply it: nothing remembers the key for a while
        store.remember("k", 3, store.deletes());
        assert_eq!(store.recall("k"), None);
        store.remember("other", 3, store.deletes());
        assert_eq!(store.recall("other"), Some(3));
    }

    #[tokio::test]
    async fn a_bucket_that_stays_throttled_fails_in_the_end() {
        let (store, seen) = bucket(u32::MAX).await;
        assert!(store.head("k").await.is_err());
        assert_eq!(seen.load(Ordering::SeqCst), THROTTLED_TRIES);
    }
}
