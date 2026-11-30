//! A token realm for local testing only: it grants every scope it is asked
//! for. `cargo run -p heliopolis --example dev_token_server -- <ed25519 key.pem> 127.0.0.1:5001`

use anyhow::{Context, Result};
use axum::{Router, extract::RawQuery, http::header, routing::get};
use jsonwebtoken::{Algorithm, EncodingKey, Header};
use serde_json::{Value, json};

#[tokio::main]
async fn main() -> Result<()> {
    let mut args = std::env::args().skip(1);
    let key_path = args
        .next()
        .context("usage: dev_token_server <key.pem> <listen>")?;
    let listen = args.next().unwrap_or_else(|| "127.0.0.1:5001".into());
    let key = EncodingKey::from_ed_pem(&std::fs::read(&key_path)?)?;
    let app = Router::new().route(
        "/token",
        get(move |RawQuery(query): RawQuery| {
            let key = key.clone();
            async move {
                (
                    [(header::CONTENT_TYPE, "application/json")],
                    issue(&key, query.as_deref().unwrap_or("")).to_string(),
                )
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind(&listen).await?;
    axum::serve(listener, app).await?;
    Ok(())
}

fn issue(key: &EncodingKey, query: &str) -> Value {
    let access: Vec<Value> = url::form_urlencoded::parse(query.as_bytes())
        .filter(|(name, _)| name == "scope")
        .flat_map(|(_, scope)| scope.split(' ').map(str::to_owned).collect::<Vec<_>>())
        .filter_map(|scope| {
            let (kind, rest) = scope.split_once(':')?;
            let (name, actions) = rest.rsplit_once(':')?;
            Some(json!({ "type": kind, "name": name, "actions": actions.split(',').collect::<Vec<_>>() }))
        })
        .collect();
    let exp = time::OffsetDateTime::now_utc().unix_timestamp() + 300;
    let claims =
        json!({ "iss": "dev", "aud": "heliopolis", "sub": "dev", "exp": exp, "access": access });
    let token =
        jsonwebtoken::encode(&Header::new(Algorithm::EdDSA), &claims, key).unwrap_or_default();
    json!({ "token": token, "access_token": token, "expires_in": 300 })
}
