//! Workshop mode of the desktop app (#584): one host with an intar account
//! prepares a course, and attendees without one join it on the same local
//! network, pull its images from the host and run its labs on their own
//! computers.
//!
//! Abydos was the first world reached through the gate; here it is the room
//! everyone dials into. This crate holds the network-facing parts and no UI:
//! - [`invite`]: the six-word code, and the host's identity it pins;
//! - [`tls`]: the host's TLS config and the attendee's pinning verifier;
//! - [`discovery`]: finding hosts on the local network by broadcast.
//! - [`host`]: the host's server, intar's desktop channel over pinned TLS;
//! - [`workshop`]: what the host holds, answered in intar's own channel shapes.

pub mod discovery;
pub mod host;
pub mod invite;
pub mod relay;
pub mod tls;
pub mod workshop;
