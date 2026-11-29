//! The bucket: presigned SigV4 requests (`rusty-s3`) sent with reqwest, so
//! any S3 provider that takes path-style requests works.

use std::time::Duration;

use anyhow::{Context, Result, bail};
use reqwest::{Body, Client, Response, StatusCode, header};
use rusty_s3::{Bucket, Credentials, S3Action, UrlStyle, actions::ListObjectsV2};
use time::OffsetDateTime;

/// A presigned URL is used at once; this only has to cover clock skew.
const SIGNED_FOR: Duration = Duration::from_secs(300);

#[derive(Clone)]
pub struct Store {
    bucket: Bucket,
    credentials: Credentials,
    client: Client,
}

pub struct Listed {
    pub key: String,
    pub last_modified: Option<OffsetDateTime>,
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
        })
    }

    /// A GET of `key`, or None when it does not exist. `range` is passed on as is.
    pub async fn get(&self, key: &str, range: Option<&str>) -> Result<Option<Response>> {
        let url = self
            .bucket
            .get_object(Some(&self.credentials), key)
            .sign(SIGNED_FOR);
        let mut request = self.client.get(url);
        if let Some(range) = range {
            request = request.header(header::RANGE, range);
        }
        let response = request.send().await.with_context(|| format!("GET {key}"))?;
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
        let url = self
            .bucket
            .head_object(Some(&self.credentials), key)
            .sign(SIGNED_FOR);
        let response = self
            .client
            .head(url)
            .send()
            .await
            .with_context(|| format!("HEAD {key}"))?;
        match response.status() {
            StatusCode::NOT_FOUND => Ok(None),
            // `content_length()` is the body's, which a HEAD does not have.
            status if status.is_success() => response
                .headers()
                .get(header::CONTENT_LENGTH)
                .and_then(|value| value.to_str().ok()?.parse().ok())
                .map(Some)
                .with_context(|| format!("HEAD {key}: no Content-Length")),
            status => bail!("HEAD {key}: S3 answered {status}"),
        }
    }

    pub async fn put(&self, key: &str, body: impl Into<Body>, length: u64) -> Result<()> {
        let url = self
            .bucket
            .put_object(Some(&self.credentials), key)
            .sign(SIGNED_FOR);
        let response = self
            .client
            .put(url)
            // S3 needs the length up front, even for an empty body.
            .header(header::CONTENT_LENGTH, length)
            .body(body)
            .send()
            .await
            .with_context(|| format!("PUT {key}"))?;
        if !response.status().is_success() {
            bail!("PUT {key}: S3 answered {}", response.status());
        }
        Ok(())
    }

    pub async fn put_bytes(&self, key: &str, bytes: Vec<u8>) -> Result<()> {
        let length = bytes.len() as u64;
        self.put(key, bytes, length).await
    }

    pub async fn delete(&self, key: &str) -> Result<()> {
        let url = self
            .bucket
            .delete_object(Some(&self.credentials), key)
            .sign(SIGNED_FOR);
        let response = self
            .client
            .delete(url)
            .send()
            .await
            .with_context(|| format!("DELETE {key}"))?;
        // S3 answers 204 whether or not the object existed.
        if !response.status().is_success() && response.status() != StatusCode::NOT_FOUND {
            bail!("DELETE {key}: S3 answered {}", response.status());
        }
        Ok(())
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
                .client
                .get(url)
                .send()
                .await
                .with_context(|| format!("LIST {prefix}"))?;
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
                key: object.key,
            }));
            match page.next_continuation_token {
                Some(next) => token = Some(next),
                None => return Ok(listed),
            }
        }
    }
}
