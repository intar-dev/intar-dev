//! The token contract (README "Token contract"): an Ed25519 JWT from the
//! Worker whose `access` entries are the only grants Heliopolis knows.

use anyhow::{Context, Result};
use jsonwebtoken::{Algorithm, DecodingKey, Validation, decode};
use serde::Deserialize;

pub struct Verifier {
    keys: Vec<DecodingKey>,
    validation: Validation,
}

#[derive(Debug, Deserialize)]
pub struct Claims {
    #[serde(default)]
    pub sub: String,
    #[serde(default)]
    pub access: Vec<Access>,
    pub budget: Option<Budget>,
}

#[derive(Debug, Deserialize)]
pub struct Access {
    #[serde(rename = "type")]
    pub kind: String,
    pub name: String,
    #[serde(default)]
    pub actions: Vec<String>,
    /// The roots this entry is limited to; None is the whole repository.
    pub digests: Option<Vec<String>>,
}

#[derive(Debug, Deserialize)]
pub struct Budget {
    pub id: String,
    pub bytes: u64,
}

/// What one entry allows for one repository and action.
pub enum Grant<'a> {
    Repository,
    Roots(&'a [String]),
}

impl Verifier {
    pub fn new(public_keys_pem: &[String], issuer: &str, audience: &str) -> Result<Self> {
        let keys = public_keys_pem
            .iter()
            .map(|pem| DecodingKey::from_ed_pem(pem.as_bytes()).context("an Ed25519 public key"))
            .collect::<Result<Vec<_>>>()?;
        anyhow::ensure!(!keys.is_empty(), "at least one token public key is needed");
        let mut validation = Validation::new(Algorithm::EdDSA);
        validation.set_issuer(&[issuer]);
        validation.set_audience(&[audience]);
        validation.set_required_spec_claims(&["exp", "iss", "aud"]);
        validation.validate_nbf = true;
        validation.leeway = 30;
        Ok(Self { keys, validation })
    }

    /// The claims of a token any configured key verifies.
    pub fn verify(&self, token: &str) -> Option<Claims> {
        self.keys
            .iter()
            .find_map(|key| decode::<Claims>(token, key, &self.validation).ok())
            .map(|data| data.claims)
    }
}

impl Claims {
    /// Every grant of `action` on `repository`, widest first.
    pub fn grants(&self, repository: &str, action: &str) -> Vec<Grant<'_>> {
        let mut grants: Vec<Grant<'_>> = self
            .access
            .iter()
            .filter(|entry| {
                entry.kind == "repository"
                    && entry.name == repository
                    && entry
                        .actions
                        .iter()
                        .any(|granted| granted == action || granted == "*")
            })
            .map(|entry| match &entry.digests {
                Some(digests) => Grant::Roots(digests),
                None => Grant::Repository,
            })
            .collect();
        grants.sort_by_key(|grant| matches!(grant, Grant::Roots(_)));
        grants
    }
}
