//! The six-word invite code a workshop host shows, and the identity it pins.
//!
//! Six words of the BIP39 English list carry 66 bits:
//! - a 40-bit pin of the host's certificate, which every attendee checks
//!   before it sends anything, so neither a stranger nor another attendee
//!   can pose as the host;
//! - a 26-bit join secret, sent over that pinned connection, which keeps
//!   strangers on the same network out (the host limits failed joins).
//!
//! The pin is PBKDF2 over the certificate, so making another certificate with
//! the same pin takes about 2^40 tries of [`PIN_ROUNDS`] rounds each, against
//! a certificate made fresh for each workshop. The host grinds nothing: the
//! code is derived from its certificate.

use std::num::NonZeroU32;

use rcgen::{CertifiedKey, generate_simple_self_signed};
use ring::rand::{SecureRandom as _, SystemRandom};

/// Words in a code.
pub const WORDS: usize = 6;
const WORD_BITS: u32 = 11;
const PIN_BITS: u32 = 40;
const SECRET_BITS: u32 = 26;
/// PBKDF2 rounds of the pin; about a third of a second on a laptop.
pub const PIN_ROUNDS: u32 = 600_000;
const PIN_SALT: &[u8] = b"intar-workshop-pin-v1";
/// The name in the host's certificate. Nothing checks it: the pin does.
const CERT_NAME: &str = "intar-workshop";

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum InviteError {
    #[error("An invite code is {WORDS} words.")]
    WordCount,
    #[error("\u{201c}{0}\u{201d} is not a word of an invite code.")]
    UnknownWord(String),
    #[error("The workshop's certificate could not be made: {0}")]
    Certificate(String),
}

/// What an invite code says: whose certificate to trust, and the secret.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Invite {
    /// The certificate's pin, 40 bits.
    pub pin: u64,
    /// The join secret, 26 bits.
    pub secret: u32,
}

impl Invite {
    /// The six words, lowercase, separated by single spaces.
    pub fn code(&self) -> String {
        let bits = (u128::from(self.pin) << SECRET_BITS) | u128::from(self.secret);
        let list = bip39::Language::English.word_list();
        (0..WORDS as u32)
            .rev()
            .map(|word| list[((bits >> (word * WORD_BITS)) & 0x7ff) as usize])
            .collect::<Vec<_>>()
            .join(" ")
    }

    /// Reads a code as people type it: any case, spaces or dashes between
    /// words, and each word whole or by its first four letters, which are
    /// unique in the list.
    pub fn parse(code: &str) -> Result<Invite, InviteError> {
        let words: Vec<&str> = code
            .split(|c: char| c.is_whitespace() || c == '-' || c == ',')
            .filter(|word| !word.is_empty())
            .collect();
        if words.len() != WORDS {
            return Err(InviteError::WordCount);
        }
        let list = bip39::Language::English.word_list();
        let mut bits: u128 = 0;
        for word in words {
            let word = word.to_lowercase();
            let index = list
                .iter()
                .position(|known| *known == word)
                .or_else(|| {
                    let prefix = word.get(..4).filter(|_| word.len() >= 4)?;
                    list.iter().position(|known| known.starts_with(prefix))
                })
                .ok_or_else(|| InviteError::UnknownWord(word.clone()))?;
            bits = (bits << WORD_BITS) | index as u128;
        }
        Ok(Invite {
            pin: (bits >> SECRET_BITS) as u64 & ((1 << PIN_BITS) - 1),
            secret: bits as u32 & ((1 << SECRET_BITS) - 1),
        })
    }
}

/// The 40-bit pin of a certificate (its DER bytes).
pub fn pin_of(certificate: &[u8]) -> u64 {
    let mut out = [0u8; 8];
    // ponytail: PIN_ROUNDS is a const above zero; the fallback never runs.
    let rounds = NonZeroU32::new(PIN_ROUNDS).unwrap_or(NonZeroU32::MIN);
    ring::pbkdf2::derive(
        ring::pbkdf2::PBKDF2_HMAC_SHA256,
        rounds,
        PIN_SALT,
        certificate,
        &mut out,
    );
    u64::from_be_bytes(out) >> (64 - PIN_BITS)
}

/// What a host is for one workshop: its certificate and key, and the join
/// secret. Kept on disk so a restarted host keeps the same code.
#[derive(Clone)]
pub struct HostIdentity {
    /// The certificate, DER.
    pub certificate: Vec<u8>,
    /// Its key, PKCS#8 DER.
    pub key: Vec<u8>,
    pub secret: u32,
}

impl HostIdentity {
    /// A new certificate, key and secret.
    pub fn generate() -> Result<HostIdentity, InviteError> {
        let CertifiedKey { cert, signing_key } =
            generate_simple_self_signed(vec![CERT_NAME.into()])
                .map_err(|error| InviteError::Certificate(error.to_string()))?;
        let mut secret = [0u8; 4];
        SystemRandom::new()
            .fill(&mut secret)
            .map_err(|_| InviteError::Certificate("no randomness".into()))?;
        Ok(HostIdentity {
            certificate: cert.der().to_vec(),
            key: signing_key.serialize_der(),
            secret: u32::from_be_bytes(secret) & ((1 << SECRET_BITS) - 1),
        })
    }

    /// The code attendees join with.
    pub fn invite(&self) -> Invite {
        Invite {
            pin: pin_of(&self.certificate),
            secret: self.secret,
        }
    }
}

/// Compares two secrets in time independent of where they differ: one
/// word, compared whole.
pub fn same_secret(a: u32, b: u32) -> bool {
    a ^ b == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_code_reads_back_as_typed() {
        let invite = Invite {
            pin: 0xab_cdef_0123,
            secret: 0x2ab_cdef,
        };
        let code = invite.code();
        assert_eq!(code.split(' ').count(), WORDS);
        assert_eq!(Invite::parse(&code), Ok(invite));
        // Upper case, dashes, and four-letter prefixes all read the same.
        let typed: Vec<String> = code
            .split(' ')
            .map(|word| word.get(..4).unwrap_or(word).to_uppercase())
            .collect();
        assert_eq!(Invite::parse(&typed.join("-")), Ok(invite));
        // The extremes fit in six words.
        for invite in [
            Invite { pin: 0, secret: 0 },
            Invite {
                pin: (1 << PIN_BITS) - 1,
                secret: (1 << SECRET_BITS) - 1,
            },
        ] {
            assert_eq!(Invite::parse(&invite.code()), Ok(invite));
        }
    }

    #[test]
    fn a_wrong_code_is_refused() {
        assert_eq!(
            Invite::parse("abandon ability"),
            Err(InviteError::WordCount)
        );
        assert_eq!(
            Invite::parse("abandon ability able about above zzzz"),
            Err(InviteError::UnknownWord("zzzz".into()))
        );
    }

    #[test]
    fn the_code_pins_the_hosts_certificate() {
        let host = HostIdentity::generate().expect("identity");
        let other = HostIdentity::generate().expect("identity");
        let invite = Invite::parse(&host.invite().code()).expect("code");
        assert_eq!(invite.pin, pin_of(&host.certificate));
        assert_ne!(invite.pin, pin_of(&other.certificate));
        assert_eq!(invite.secret, host.secret);
        assert!(same_secret(invite.secret, host.secret));
        assert!(!same_secret(invite.secret, host.secret ^ 1));
    }
}
