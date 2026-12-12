//! The OCI Distribution routes and `/v2/<name>/roots`.

use std::sync::Arc;

use anyhow::{Context, Result};
use axum::{
    Router,
    body::{Body, to_bytes},
    extract::State,
    http::{HeaderMap, HeaderValue, Method, StatusCode, Uri, header},
    response::{IntoResponse, Response},
    routing::any,
};
use futures_util::{StreamExt, TryStreamExt, stream};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio_util::io::ReaderStream;

use crate::token::Claims;
use crate::uploads::{Refusal, Session};
use crate::{
    App, Roots, blob_key, dedup, descriptors, digest_hex, layer_link, manifest_link, roots_key,
    sha256_hex, tag_key, valid_name, valid_tag,
};

const MAX_MANIFEST_BYTES: usize = 4 * 1024 * 1024;
const MAX_ROOTS_BYTES: usize = 16 * 1024 * 1024;

pub fn router(app: Arc<App>) -> Router {
    Router::new()
        .route("/v2", any(serve))
        .route("/v2/", any(serve))
        .route("/v2/{*path}", any(serve))
        .with_state(app)
}

enum Route<'a> {
    Base,
    Tags(&'a str),
    Roots(&'a str),
    Usage(&'a str),
    Upload(&'a str, &'a str),
    Manifest(&'a str, &'a str),
    Blob(&'a str, &'a str),
}

fn parse(path: &str) -> Option<Route<'_>> {
    let path = path.strip_prefix("/v2")?.trim_start_matches('/');
    let route = if path.is_empty() {
        Route::Base
    } else if let Some(name) = path.strip_suffix("/tags/list") {
        Route::Tags(name)
    } else if let Some(name) = path.strip_suffix("/roots") {
        Route::Roots(name)
    } else if let Some(name) = path.strip_suffix("/usage") {
        Route::Usage(name)
    } else if let Some(name) = path
        .strip_suffix("/blobs/uploads")
        .or_else(|| path.strip_suffix("/blobs/uploads/"))
    {
        Route::Upload(name, "")
    } else if let Some((name, id)) = path.rsplit_once("/blobs/uploads/") {
        Route::Upload(name, id)
    } else if let Some((name, reference)) = path.rsplit_once("/manifests/") {
        Route::Manifest(name, reference)
    } else if let Some((name, digest)) = path.rsplit_once("/blobs/") {
        Route::Blob(name, digest)
    } else {
        return None;
    };
    match route {
        Route::Base => Some(route),
        Route::Tags(name)
        | Route::Roots(name)
        | Route::Usage(name)
        | Route::Upload(name, _)
        | Route::Manifest(name, _)
        | Route::Blob(name, _) => valid_name(name).then_some(route),
    }
}

struct Request {
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    claims: Claims,
}

/// A session taken out of the map. Whatever way the request ends, even a
/// client that hangs up, the session goes back or is closed.
struct Taken<'a> {
    app: &'a App,
    id: String,
    session: Option<Session>,
}

impl<'a> Taken<'a> {
    fn new(app: &'a App, id: &str, session: Session) -> Self {
        Self {
            app,
            id: id.to_owned(),
            session: Some(session),
        }
    }

    fn session(&mut self) -> &mut Session {
        self.session
            .as_mut()
            .expect("a taken session is held until it is settled")
    }

    fn give_back(mut self) {
        if let Some(session) = self.session.take() {
            self.app.uploads().give_back(self.id.clone(), session);
        }
    }

    fn close(mut self, stored: bool) -> Result<()> {
        match self.session.take() {
            Some(session) => {
                self.app
                    .uploads()
                    .close(&self.app.settings.state_dir, &session, stored)
            }
            None => Ok(()),
        }
    }
}

impl Drop for Taken<'_> {
    fn drop(&mut self) {
        if let Some(session) = self.session.take() {
            let _ = self
                .app
                .uploads()
                .close(&self.app.settings.state_dir, &session, false);
        }
    }
}

async fn serve(
    State(app): State<Arc<App>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let read = matches!(method, Method::GET | Method::HEAD);
    let work = handle(app, method, uri, headers, body);
    if read {
        return work.await;
    }
    // A disconnected client must not release a budget or lock while a
    // blocking write can still publish its file. Finish the request in its
    // own task. An incomplete request body still fails in the usual way.
    tokio::spawn(work).await.unwrap_or_else(|error| {
        tracing::error!(%error, "registry task failed");
        StatusCode::INTERNAL_SERVER_ERROR.into_response()
    })
}

async fn handle(
    app: Arc<App>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let path = uri.path().to_owned();
    let Some(route) = parse(&path) else {
        return oci_error(StatusCode::NOT_FOUND, "NAME_INVALID", "not a registry path");
    };
    let scope = match &route {
        Route::Base => None,
        Route::Tags(name)
        | Route::Roots(name)
        | Route::Usage(name)
        | Route::Upload(name, _)
        | Route::Manifest(name, _)
        | Route::Blob(name, _) => Some((*name).to_owned()),
    };
    // The challenge names what a token for this request needs.
    let action = match &route {
        Route::Roots(_) | Route::Usage(_) => "roots",
        _ => action_of(&method),
    };
    let presented = bearer(&headers);
    let Some(claims) = presented.and_then(|token| app.verifier.verify(token)) else {
        let error = presented.map(|_| "invalid_token");
        tracing::info!(
            event = "registry.request",
            sub = "",
            method = %method,
            path,
            status = StatusCode::UNAUTHORIZED.as_u16(),
            error = error.unwrap_or("no_token"),
        );
        return challenge(&app, scope.as_deref(), action, error);
    };
    let sub = claims.sub.clone();
    let request = Request {
        method,
        uri,
        headers,
        claims,
    };
    let method = request.method.clone();
    let response = match dispatch(&app, route, request, body).await {
        Ok(response) => response,
        Err(error) => {
            tracing::error!(error = %format!("{error:#}"), "request failed");
            oci_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "UNKNOWN",
                "the registry failed",
            )
        }
    };
    let response = match response.status() {
        StatusCode::UNAUTHORIZED => {
            challenge(&app, scope.as_deref(), action, Some("insufficient_scope"))
        }
        _ => response,
    };
    tracing::info!(
        event = "registry.request",
        sub,
        method = %method,
        path,
        digest = response.headers().get("docker-content-digest").and_then(|value| value.to_str().ok()),
        status = response.status().as_u16(),
        bytes = response.headers().get(header::CONTENT_LENGTH).and_then(|value| value.to_str().ok()),
    );
    response
}

fn action_of(method: &Method) -> &'static str {
    match *method {
        Method::GET | Method::HEAD => "pull",
        Method::DELETE => "delete",
        _ => "pull,push",
    }
}

/// A refused grant, turned into a challenge by `serve`.
fn denied() -> Response {
    StatusCode::UNAUTHORIZED.into_response()
}

async fn dispatch(app: &App, route: Route<'_>, request: Request, body: Body) -> Result<Response> {
    let method = request.method.clone();
    match (route, method) {
        (Route::Base, Method::GET | Method::HEAD) => Ok(json_response(StatusCode::OK, &json!({}))),
        (Route::Blob(name, digest), Method::GET | Method::HEAD) => {
            blob_get(app, name, digest, &request).await
        }
        (Route::Blob(name, digest), Method::DELETE) => {
            blob_delete(app, name, digest, &request).await
        }
        (Route::Upload(name, ""), Method::POST) => upload_start(app, name, request, body).await,
        (Route::Upload(name, id), Method::PATCH) if !id.is_empty() => {
            upload_patch(app, name, id, request, body).await
        }
        (Route::Upload(name, id), Method::PUT) if !id.is_empty() => {
            upload_put(app, name, id, request, body).await
        }
        (Route::Upload(name, id), Method::GET) if !id.is_empty() => {
            upload_status(app, name, id, &request).await
        }
        (Route::Upload(name, id), Method::DELETE) if !id.is_empty() => {
            upload_cancel(app, name, id, &request).await
        }
        (Route::Manifest(name, reference), Method::GET | Method::HEAD) => {
            manifest_get(app, name, reference, &request).await
        }
        (Route::Manifest(name, reference), Method::PUT) => {
            manifest_put(app, name, reference, request, body).await
        }
        (Route::Manifest(name, reference), Method::DELETE) => {
            manifest_delete(app, name, reference, &request).await
        }
        (Route::Tags(name), Method::GET) => tags_list(app, name, &request).await,
        (Route::Usage(name), Method::GET) => usage(app, name, &request).await,
        (Route::Roots(name), Method::GET | Method::PUT | Method::POST) => {
            roots(app, name, request, body).await
        }
        _ => Ok(oci_error(
            StatusCode::METHOD_NOT_ALLOWED,
            "UNSUPPORTED",
            "unsupported method",
        )),
    }
}

async fn blob_get(app: &App, name: &str, digest: &str, request: &Request) -> Result<Response> {
    let Some(hex) = digest_hex(digest) else {
        return Ok(oci_error(
            StatusCode::BAD_REQUEST,
            "DIGEST_INVALID",
            "invalid digest",
        ));
    };
    // A pusher may ask whether a blob is there, as it does before an upload.
    let head = request.method == Method::HEAD;
    let granted = app
        .allows(&request.claims, name, "pull", Some(digest))
        .await?
        || (head && app.allows(&request.claims, name, "push", None).await?);
    if !granted {
        return Ok(denied());
    }
    if app.store.head(&layer_link(name, hex)).await?.is_none() {
        return Ok(blob_unknown());
    }
    let mut headers = HeaderMap::new();
    headers.insert("docker-content-digest", header_value(digest));
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    if head {
        let Some(size) = app.store.head(&blob_key(hex)).await? else {
            return Ok(blob_unknown());
        };
        headers.insert(header::CONTENT_LENGTH, HeaderValue::from(size));
        return Ok((StatusCode::OK, headers).into_response());
    }
    let Some(mut file) = app.store.open(&blob_key(hex)).await? else {
        return Ok(blob_unknown());
    };
    let size = file.metadata().await?.len();
    let (status, length) = if let Some(range) = request.headers.get(header::RANGE) {
        let Some((start, end)) = range.to_str().ok().and_then(|s| byte_range(s, size)) else {
            return Ok((
                StatusCode::RANGE_NOT_SATISFIABLE,
                [(header::CONTENT_RANGE, format!("bytes */{size}"))],
                oci_body("RANGE_INVALID", "unsatisfiable range"),
            )
                .into_response());
        };
        file.seek(std::io::SeekFrom::Start(start)).await?;
        headers.insert(
            header::CONTENT_RANGE,
            header_value(&format!("bytes {start}-{end}/{size}")),
        );
        (StatusCode::PARTIAL_CONTENT, end - start + 1)
    } else {
        (StatusCode::OK, size)
    };
    headers.insert(header::CONTENT_LENGTH, HeaderValue::from(length));
    let stream = ReaderStream::with_capacity(file.take(length), 128 * 1024);
    Ok((status, headers, Body::from_stream(stream)).into_response())
}

fn byte_range(value: &str, size: u64) -> Option<(u64, u64)> {
    let last = size.checked_sub(1)?;
    let (start, end) = value.strip_prefix("bytes=")?.split_once('-')?;
    let number = |s: &str| {
        if s.starts_with('+') {
            None
        } else {
            s.parse::<u64>().ok()
        }
    };
    let (start, end) = if start.is_empty() {
        (size.saturating_sub(number(end)?), last)
    } else {
        (
            number(start)?,
            if end.is_empty() {
                last
            } else {
                number(end)?.min(last)
            },
        )
    };
    (start <= end).then_some((start, end))
}

async fn blob_delete(app: &App, name: &str, digest: &str, request: &Request) -> Result<Response> {
    let Some(hex) = digest_hex(digest) else {
        return Ok(oci_error(
            StatusCode::BAD_REQUEST,
            "DIGEST_INVALID",
            "invalid digest",
        ));
    };
    if !app.allows(&request.claims, name, "delete", None).await? {
        return Ok(denied());
    }
    let link = layer_link(name, hex);
    if app.store.head(&link).await?.is_none() {
        return Ok(blob_unknown());
    }
    app.store.delete(&link).await?;
    Ok(StatusCode::ACCEPTED.into_response())
}

fn query(uri: &Uri, key: &str) -> Option<String> {
    url::form_urlencoded::parse(uri.query().unwrap_or("").as_bytes())
        .find(|(found, _)| found == key)
        .map(|(_, value)| value.into_owned())
}

async fn upload_start(app: &App, name: &str, request: Request, body: Body) -> Result<Response> {
    if !app.allows(&request.claims, name, "push", None).await? {
        return Ok(denied());
    }
    // A mount needs the pull grant on its source, so no digest is claimed blind.
    if let (Some(digest), Some(from)) = (query(&request.uri, "mount"), query(&request.uri, "from"))
        && let Some(hex) = digest_hex(&digest)
        && valid_name(&from)
        && app
            .allows(&request.claims, &from, "pull", Some(&digest))
            .await?
    {
        let _gc = app.gc_lock.read().await;
        if app.store.head(&layer_link(&from, hex)).await?.is_some()
            && app.store.head(&blob_key(hex)).await?.is_some()
        {
            app.store
                .put_bytes(&layer_link(name, hex), Vec::new())
                .await?;
            return Ok(blob_created(name, &digest));
        }
    }
    // The subject is what ties an upload to its pusher.
    if request.claims.sub.is_empty() {
        return Ok(oci_error(
            StatusCode::FORBIDDEN,
            "DENIED",
            "a push token needs a subject",
        ));
    }
    let id = uuid::Uuid::new_v4().to_string();
    let path = app.settings.state_dir.join("uploads").join(&id);
    tokio::fs::write(&path, b"")
        .await
        .context("creating an upload")?;
    let budget = request
        .claims
        .budget
        .as_ref()
        .map(|budget| (budget.id.clone(), budget.bytes));
    let session = Session::new(
        name.to_owned(),
        request.claims.sub.clone(),
        budget,
        path.clone(),
    );
    let sub = request.claims.sub.clone();
    let opened = app.uploads().open(id.clone(), session);
    if let Err(refusal) = opened {
        let _ = tokio::fs::remove_file(&path).await;
        return Ok(refused(refusal));
    }
    let Some(digest) = query(&request.uri, "digest") else {
        return Ok(upload_accepted(name, &id, 0));
    };
    let taken = app.uploads().take(&id, name, &sub);
    let Some(session) = taken else {
        return Ok(upload_unknown());
    };
    upload_finish(app, name, &digest, Taken::new(app, &id, session), body).await
}

async fn upload_patch(
    app: &App,
    name: &str,
    id: &str,
    request: Request,
    body: Body,
) -> Result<Response> {
    if !app.allows(&request.claims, name, "push", None).await? {
        return Ok(denied());
    }
    let Some(session) = app.uploads().take(id, name, &request.claims.sub) else {
        return Ok(upload_unknown());
    };
    let mut taken = Taken::new(app, id, session);
    if let Some(range) = request
        .headers
        .get(header::CONTENT_RANGE)
        .and_then(|value| value.to_str().ok())
    {
        let start = range
            .trim_start_matches("bytes ")
            .split('-')
            .next()
            .and_then(|start| start.parse::<u64>().ok());
        if start != Some(taken.session().len) {
            let response = upload_range_invalid(name, id, taken.session().len);
            taken.give_back();
            return Ok(response);
        }
    }
    match append(app, taken.session(), body).await {
        Ok(()) => {
            let response = upload_accepted(name, id, taken.session().len);
            taken.give_back();
            Ok(response)
        }
        Err(response) => {
            taken.close(false)?;
            Ok(*response)
        }
    }
}

async fn upload_put(
    app: &App,
    name: &str,
    id: &str,
    request: Request,
    body: Body,
) -> Result<Response> {
    let Some(digest) = query(&request.uri, "digest") else {
        return Ok(oci_error(
            StatusCode::BAD_REQUEST,
            "DIGEST_INVALID",
            "the digest is missing",
        ));
    };
    if !app.allows(&request.claims, name, "push", None).await? {
        return Ok(denied());
    }
    let Some(session) = app.uploads().take(id, name, &request.claims.sub) else {
        return Ok(upload_unknown());
    };
    upload_finish(app, name, &digest, Taken::new(app, id, session), body).await
}

async fn upload_status(app: &App, name: &str, id: &str, request: &Request) -> Result<Response> {
    if !app.allows(&request.claims, name, "push", None).await? {
        return Ok(denied());
    }
    let mut uploads = app.uploads();
    let Some(session) = uploads.take(id, name, &request.claims.sub) else {
        return Ok(upload_unknown());
    };
    let len = session.len;
    uploads.give_back(id.to_owned(), session);
    let mut response = upload_accepted(name, id, len);
    *response.status_mut() = StatusCode::NO_CONTENT;
    Ok(response)
}

async fn upload_cancel(app: &App, name: &str, id: &str, request: &Request) -> Result<Response> {
    if !app.allows(&request.claims, name, "push", None).await? {
        return Ok(denied());
    }
    let mut uploads = app.uploads();
    let Some(session) = uploads.take(id, name, &request.claims.sub) else {
        return Ok(upload_unknown());
    };
    uploads.close(&app.settings.state_dir, &session, false)?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

/// Appends a body to the spool, charging every chunk before it is written.
async fn append(app: &App, session: &mut Session, body: Body) -> Result<(), Box<Response>> {
    let failed = |error: anyhow::Error| {
        tracing::error!(error = %format!("{error:#}"), "spooling an upload failed");
        Box::new(oci_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "UNKNOWN",
            "the upload failed",
        ))
    };
    let mut file = tokio::fs::OpenOptions::new()
        .append(true)
        .open(&session.path)
        .await
        .map_err(|error| failed(error.into()))?;
    let mut body = body.into_data_stream();
    while let Some(chunk) = body.next().await {
        let chunk = chunk.map_err(|_| {
            Box::new(oci_error(
                StatusCode::BAD_REQUEST,
                "BLOB_UPLOAD_INVALID",
                "the body ended early",
            ))
        })?;
        let bytes = chunk.len() as u64;
        app.uploads()
            .reserve(
                &app.settings.state_dir,
                session,
                bytes,
                app.settings.max_blob_bytes,
                app.settings.max_spool_bytes,
            )
            .map_err(|refusal| Box::new(refused(refusal)))?;
        // Counted as soon as it is reserved, so closing the session releases it.
        session.len += bytes;
        file.write_all(&chunk)
            .await
            .map_err(|error| failed(error.into()))?;
    }
    file.flush().await.map_err(|error| failed(error.into()))?;
    Ok(())
}

/// The last chunk, the digest check, and the blob and its link in the registry.
async fn upload_finish(
    app: &App,
    name: &str,
    digest: &str,
    mut taken: Taken<'_>,
    body: Body,
) -> Result<Response> {
    let result = finish(app, name, digest, taken.session(), body).await;
    let stored = matches!(result, Ok(Finished::Stored(true)));
    taken.close(stored)?;
    match result? {
        Finished::Refused(response) => Ok(response),
        Finished::Stored(_) => Ok(blob_created(name, digest)),
    }
}

enum Finished {
    Refused(Response),
    /// True when this upload wrote the bytes, so its budget pays for them.
    Stored(bool),
}

async fn finish(
    app: &App,
    name: &str,
    digest: &str,
    session: &mut Session,
    body: Body,
) -> Result<Finished> {
    let Some(hex) = digest_hex(digest) else {
        return Ok(Finished::Refused(oci_error(
            StatusCode::BAD_REQUEST,
            "DIGEST_INVALID",
            "invalid digest",
        )));
    };
    if let Err(response) = append(app, session, body).await {
        return Ok(Finished::Refused(*response));
    }
    if hash_file(&session.path).await? != hex {
        return Ok(Finished::Refused(oci_error(
            StatusCode::BAD_REQUEST,
            "DIGEST_INVALID",
            "the upload does not hash to its digest",
        )));
    }
    let key = blob_key(hex);
    let mut wrote = false;
    // A new blob is written outside the lock: it is young, so GC keeps it.
    if app.store.head(&key).await?.is_none() {
        put_file(app, &key, session).await?;
        session.written = true;
        wrote = true;
    }
    let _gc = app.gc_lock.read().await;
    if !wrote && app.store.head(&key).await?.is_none() {
        put_file(app, &key, session).await?;
        session.written = true;
        wrote = true;
    }
    app.store
        .put_bytes(&layer_link(name, hex), Vec::new())
        .await?;
    Ok(Finished::Stored(wrote))
}

async fn put_file(app: &App, key: &str, session: &Session) -> Result<()> {
    app.store
        .put_file(key, session.path.clone(), session.len)
        .await
}

async fn hash_file(path: &std::path::Path) -> Result<String> {
    let mut file = tokio::fs::File::open(path)
        .await
        .context("reading the spooled upload")?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0; 1 << 20];
    loop {
        let read = file
            .read(&mut buffer)
            .await
            .context("reading the spooled upload")?;
        if read == 0 {
            return Ok(crate::hex(&hasher.finalize()));
        }
        hasher.update(&buffer[..read]);
    }
}

async fn manifest_get(
    app: &App,
    name: &str,
    reference: &str,
    request: &Request,
) -> Result<Response> {
    let digest = if digest_hex(reference).is_some() {
        reference.to_owned()
    } else if valid_tag(reference) {
        let whole = app.allows(&request.claims, name, "pull", None).await?;
        match app.store.get_bytes(&tag_key(name, reference)).await? {
            Some(target) => String::from_utf8(target).context("a tag holds text")?,
            // Only a whole-repository grant learns that a tag is missing.
            None if whole => return Ok(manifest_unknown()),
            None => return Ok(denied()),
        }
    } else {
        return Ok(oci_error(
            StatusCode::BAD_REQUEST,
            "MANIFEST_INVALID",
            "invalid reference",
        ));
    };
    if !app
        .allows(&request.claims, name, "pull", Some(&digest))
        .await?
    {
        return Ok(denied());
    }
    let Some(hex) = digest_hex(&digest) else {
        return Ok(manifest_unknown());
    };
    let Some(media_type) = app.store.get_bytes(&manifest_link(name, hex)).await? else {
        return Ok(manifest_unknown());
    };
    let Some(bytes) = app.store.get_bytes(&blob_key(hex)).await? else {
        return Ok(manifest_unknown());
    };
    let mut headers = HeaderMap::new();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_bytes(&media_type).context("a stored media type")?,
    );
    headers.insert("docker-content-digest", header_value(&digest));
    headers.insert(header::CONTENT_LENGTH, HeaderValue::from(bytes.len()));
    if request.method == Method::HEAD {
        return Ok((StatusCode::OK, headers).into_response());
    }
    Ok((StatusCode::OK, headers, bytes).into_response())
}

async fn manifest_put(
    app: &App,
    name: &str,
    reference: &str,
    request: Request,
    body: Body,
) -> Result<Response> {
    if !app.allows(&request.claims, name, "push", None).await? {
        return Ok(denied());
    }
    let invalid = |message: &str| oci_error(StatusCode::BAD_REQUEST, "MANIFEST_INVALID", message);
    let tag = digest_hex(reference).is_none().then_some(reference);
    if tag.is_some_and(|tag| !valid_tag(tag)) {
        return Ok(oci_error(
            StatusCode::BAD_REQUEST,
            "TAG_INVALID",
            "invalid tag",
        ));
    }
    // A tag is a root GC never drops, so a budgeted pusher pushes by digest only.
    if tag.is_some() && request.claims.budget.is_some() {
        return Ok(oci_error(
            StatusCode::FORBIDDEN,
            "DENIED",
            "a budgeted token pushes manifests by digest",
        ));
    }
    let Some(media_type) = request
        .headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned)
    else {
        return Ok(invalid("the manifest needs a content type"));
    };
    let Ok(bytes) = to_bytes(body, MAX_MANIFEST_BYTES).await else {
        return Ok(oci_error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "SIZE_INVALID",
            "the manifest is too large",
        ));
    };
    let hex = sha256_hex(&bytes);
    let digest = format!("sha256:{hex}");
    if tag.is_none() && reference != digest {
        return Ok(oci_error(
            StatusCode::BAD_REQUEST,
            "DIGEST_INVALID",
            "the manifest does not hash to its digest",
        ));
    }
    let Ok(manifest) = serde_json::from_slice::<Value>(&bytes) else {
        return Ok(invalid("the manifest is not JSON"));
    };
    if manifest
        .get("mediaType")
        .and_then(Value::as_str)
        .is_some_and(|stated| stated != media_type)
    {
        return Ok(invalid("the content type is not the manifest's media type"));
    }
    let _gc = app.gc_lock.read().await;
    let checks = descriptors(&manifest)
        .into_iter()
        .map(|(descriptor, is_manifest)| async move {
            let Some(child) = digest_hex(&descriptor.digest) else {
                return Ok(false);
            };
            let link = if is_manifest {
                manifest_link(name, child)
            } else {
                layer_link(name, child)
            };
            Ok::<_, anyhow::Error>(
                app.store.head(&link).await?.is_some()
                    && app.store.head(&blob_key(child)).await? == Some(descriptor.size),
            )
        });
    let present: Vec<bool> = stream::iter(checks)
        .buffer_unordered(16)
        .try_collect()
        .await?;
    if present.iter().any(|present| !present) {
        return Ok(oci_error(
            StatusCode::BAD_REQUEST,
            "MANIFEST_BLOB_UNKNOWN",
            "a referenced blob is not in this repository",
        ));
    }
    if app.store.head(&blob_key(&hex)).await?.is_none() {
        // A manifest's bytes are a push like any other.
        if let Some(budget) = &request.claims.budget
            && let Err(refusal) = app.uploads().charge(
                &app.settings.state_dir,
                &budget.id,
                budget.bytes,
                bytes.len() as u64,
            )?
        {
            return Ok(refused(refusal));
        }
        app.store.put_bytes(&blob_key(&hex), bytes.to_vec()).await?;
    }
    // Rewritten on every push: its age is the time of the last push.
    app.store
        .put_bytes(&manifest_link(name, &hex), media_type.into_bytes())
        .await?;
    if let Some(tag) = tag {
        app.store
            .put_bytes(&tag_key(name, tag), digest.clone().into_bytes())
            .await?;
    }
    let mut headers = HeaderMap::new();
    headers.insert(
        header::LOCATION,
        header_value(&format!("/v2/{name}/manifests/{digest}")),
    );
    headers.insert("docker-content-digest", header_value(&digest));
    Ok((StatusCode::CREATED, headers).into_response())
}

async fn manifest_delete(
    app: &App,
    name: &str,
    reference: &str,
    request: &Request,
) -> Result<Response> {
    if !app.allows(&request.claims, name, "delete", None).await? {
        return Ok(denied());
    }
    let Some(hex) = digest_hex(reference) else {
        if !valid_tag(reference) || app.store.head(&tag_key(name, reference)).await?.is_none() {
            return Ok(manifest_unknown());
        }
        app.store.delete(&tag_key(name, reference)).await?;
        return Ok(StatusCode::ACCEPTED.into_response());
    };
    let link = manifest_link(name, hex);
    if app.store.head(&link).await?.is_none() {
        return Ok(manifest_unknown());
    }
    app.store.delete(&link).await?;
    for tag in app.store.list(&tag_key(name, "")).await? {
        if app
            .store
            .get_bytes(&tag.key)
            .await?
            .is_some_and(|target| target == reference.as_bytes())
        {
            app.store.delete(&tag.key).await?;
        }
    }
    Ok(StatusCode::ACCEPTED.into_response())
}

async fn tags_list(app: &App, name: &str, request: &Request) -> Result<Response> {
    if !app.allows(&request.claims, name, "pull", None).await? {
        return Ok(denied());
    }
    let prefix = tag_key(name, "");
    let mut tags: Vec<String> = app
        .store
        .list(&prefix)
        .await?
        .into_iter()
        .map(|object| {
            let encoded = object
                .key
                .strip_prefix(&prefix)
                .context("invalid tag key")?;
            let bytes =
                data_encoding::BASE32_NOPAD.decode(encoded.to_ascii_uppercase().as_bytes())?;
            let tag = String::from_utf8(bytes)?;
            anyhow::ensure!(valid_tag(&tag), "invalid stored tag");
            Ok(tag)
        })
        .collect::<Result<_>>()?;
    tags.sort();
    if let Some(last) = query(&request.uri, "last") {
        tags.retain(|tag| *tag > last);
    }
    let mut headers = HeaderMap::new();
    if let Some(n) = query(&request.uri, "n").and_then(|n| n.parse::<usize>().ok())
        && tags.len() > n
    {
        tags.truncate(n);
        if let Some(last) = tags.last() {
            headers.insert(
                header::LINK,
                header_value(&format!(
                    "</v2/{name}/tags/list?n={n}&last={last}>; rel=\"next\""
                )),
            );
        }
    }
    Ok((
        headers,
        json_response(StatusCode::OK, &json!({ "name": name, "tags": tags })),
    )
        .into_response())
}

async fn roots(app: &App, name: &str, request: Request, body: Body) -> Result<Response> {
    if !app.allows(&request.claims, name, "roots", None).await? {
        return Ok(denied());
    }
    let _roots = app.roots_lock.lock().await;
    // A root written while a GC pass deletes would not protect it: wait for
    // the pass, so the Worker's HEAD after an addition sees what is left.
    let _gc = app.gc_lock.read().await;
    let current: Option<Roots> = match app.store.get_bytes(&roots_key(name)).await? {
        Some(bytes) => Some(serde_json::from_slice(&bytes).context("a stored root set")?),
        None => None,
    };
    if request.method == Method::GET {
        return Ok(match current {
            Some(roots) => json_response(StatusCode::OK, &json!(roots)),
            None => oci_error(StatusCode::NOT_FOUND, "NAME_UNKNOWN", "no root set"),
        });
    }
    let Ok(bytes) = to_bytes(body, MAX_ROOTS_BYTES).await else {
        return Ok(oci_error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "SIZE_INVALID",
            "the root set is too large",
        ));
    };
    let Ok(posted) = serde_json::from_slice::<Roots>(&bytes) else {
        return Ok(oci_error(
            StatusCode::BAD_REQUEST,
            "UNSUPPORTED",
            "a root set is {\"digests\": [...]}",
        ));
    };
    if posted
        .digests
        .iter()
        .any(|digest| digest_hex(digest).is_none())
    {
        return Ok(oci_error(
            StatusCode::BAD_REQUEST,
            "DIGEST_INVALID",
            "a root is not a sha256 digest",
        ));
    }
    let roots = if request.method == Method::PUT {
        Roots {
            digests: dedup(posted.digests),
            set_at: time::OffsetDateTime::now_utc().unix_timestamp(),
        }
    } else {
        // An addition without a whole set leaves set_at at 0: never collected.
        let current = current.unwrap_or_default();
        Roots {
            digests: dedup(current.digests.into_iter().chain(posted.digests)),
            set_at: current.set_at,
        }
    };
    app.store
        .put_bytes(&roots_key(name), serde_json::to_vec(&roots)?)
        .await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

/// What the registry stores (`stored`, every blob and manifest, kept or not)
/// and each root of `name` with everything it references (`images`).
/// Shared blobs count in every image that holds them. Not OCI; it needs the
/// `roots` grant, and it reads without the GC lock, so it is a snapshot.
async fn usage(app: &App, name: &str, request: &Request) -> Result<Response> {
    if !app.allows(&request.claims, name, "roots", None).await? {
        return Ok(denied());
    }
    let manifests_prefix = format!("repositories/{name}/_manifests/sha256/");
    let roots_key = roots_key(name);
    let (blobs, manifests, roots) = tokio::try_join!(
        app.store.list("oci/sha256/"),
        app.store.list(&manifests_prefix),
        app.store.get_bytes(&roots_key),
    )?;
    let sizes: std::collections::HashMap<String, u64> = blobs
        .into_iter()
        .filter_map(|object| {
            let hex = object.key.strip_prefix("oci/sha256/")?;
            Some((format!("sha256:{hex}"), object.size))
        })
        .collect();
    let manifests: std::collections::HashSet<String> = manifests
        .into_iter()
        .filter_map(|object| Some(format!("sha256:{}", object.key.rsplit_once('/')?.1)))
        .collect();
    let roots: Roots = match roots {
        Some(bytes) => serde_json::from_slice(&bytes).context("a stored root set")?,
        None => Roots::default(),
    };
    // A root that is no stored manifest here has no image to size.
    let sized: Vec<(String, u64)> = stream::iter(
        roots
            .digests
            .into_iter()
            .filter(|root| manifests.contains(root) && sizes.contains_key(root)),
    )
    .map(|root| {
        let sizes = &sizes;
        async move {
            let bytes: u64 = std::iter::once(&root)
                .chain(app.references(&root).await?.iter())
                .filter_map(|digest| sizes.get(digest))
                .sum();
            anyhow::Ok((root, bytes))
        }
    })
    .buffer_unordered(16)
    .try_collect()
    .await?;
    let images: serde_json::Map<String, Value> = sized
        .into_iter()
        .map(|(root, bytes)| (root, json!(bytes)))
        .collect();
    Ok(json_response(
        StatusCode::OK,
        &json!({ "stored": sizes.values().sum::<u64>(), "images": images }),
    ))
}

fn bearer(headers: &HeaderMap) -> Option<&str> {
    let value = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    let token = value
        .strip_prefix("Bearer ")
        .or_else(|| value.strip_prefix("bearer "))?
        .trim();
    (!token.is_empty()).then_some(token)
}

fn challenge(app: &App, name: Option<&str>, action: &str, error: Option<&str>) -> Response {
    let mut value = format!(
        "Bearer realm=\"{}\",service=\"{}\"",
        app.settings.realm, app.settings.audience
    );
    if let Some(name) = name {
        value.push_str(&format!(",scope=\"repository:{name}:{action}\""));
    }
    if let Some(error) = error {
        value.push_str(&format!(",error=\"{error}\""));
    }
    let mut response = oci_error(
        StatusCode::UNAUTHORIZED,
        "UNAUTHORIZED",
        "authentication required",
    );
    response
        .headers_mut()
        .insert(header::WWW_AUTHENTICATE, header_value(&value));
    response
}

fn header_value(value: &str) -> HeaderValue {
    HeaderValue::from_str(value).unwrap_or_else(|_| HeaderValue::from_static(""))
}

fn json_response(status: StatusCode, value: &Value) -> Response {
    let mut response = (status, value.to_string()).into_response();
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    response
}

fn oci_body(code: &str, message: &str) -> String {
    json!({ "errors": [{ "code": code, "message": message }] }).to_string()
}

fn oci_error(status: StatusCode, code: &str, message: &str) -> Response {
    let mut response = (status, oci_body(code, message)).into_response();
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    response
}

fn blob_unknown() -> Response {
    oci_error(
        StatusCode::NOT_FOUND,
        "BLOB_UNKNOWN",
        "blob unknown to registry",
    )
}

fn manifest_unknown() -> Response {
    oci_error(
        StatusCode::NOT_FOUND,
        "MANIFEST_UNKNOWN",
        "manifest unknown to registry",
    )
}

fn upload_unknown() -> Response {
    oci_error(
        StatusCode::NOT_FOUND,
        "BLOB_UPLOAD_UNKNOWN",
        "upload unknown to registry",
    )
}

fn refused(refusal: Refusal) -> Response {
    match refusal {
        Refusal::Budget => oci_error(
            StatusCode::FORBIDDEN,
            "DENIED",
            "the session's byte budget is spent",
        ),
        Refusal::TooManyOpen => oci_error(
            StatusCode::TOO_MANY_REQUESTS,
            "TOOMANYREQUESTS",
            "too many open uploads",
        ),
        Refusal::SpoolFull => oci_error(
            StatusCode::TOO_MANY_REQUESTS,
            "TOOMANYREQUESTS",
            "the upload spool is full",
        ),
        Refusal::TooLarge => oci_error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "SIZE_INVALID",
            "the blob is too large",
        ),
    }
}

fn blob_created(name: &str, digest: &str) -> Response {
    let mut headers = HeaderMap::new();
    headers.insert(
        header::LOCATION,
        header_value(&format!("/v2/{name}/blobs/{digest}")),
    );
    headers.insert("docker-content-digest", header_value(digest));
    (StatusCode::CREATED, headers).into_response()
}

fn upload_headers(name: &str, id: &str, len: u64) -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(
        header::LOCATION,
        header_value(&format!("/v2/{name}/blobs/uploads/{id}")),
    );
    headers.insert(
        header::RANGE,
        header_value(&format!("0-{}", len.saturating_sub(1))),
    );
    headers.insert("docker-upload-uuid", header_value(id));
    headers
}

fn upload_accepted(name: &str, id: &str, len: u64) -> Response {
    (StatusCode::ACCEPTED, upload_headers(name, id, len)).into_response()
}

fn upload_range_invalid(name: &str, id: &str, len: u64) -> Response {
    let mut response = oci_error(
        StatusCode::RANGE_NOT_SATISFIABLE,
        "BLOB_UPLOAD_INVALID",
        "the chunk does not start at the upload's end",
    );
    response.headers_mut().extend(upload_headers(name, id, len));
    response
}
