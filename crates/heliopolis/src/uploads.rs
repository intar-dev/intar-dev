//! Upload sessions spooled on local disk, and the byte budgets they charge.
//!
//! A budget's stored bytes are kept in `<state>/budgets/<sha256 of its id>`.
//! Bytes still spooled are charged in memory only, because the spool is
//! cleared on start.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use anyhow::{Context, Result};

/// The most open uploads one budget may hold.
pub const MAX_OPEN_PER_BUDGET: usize = 8;
/// The most open uploads in all, so tokens without a budget are bounded too.
pub const MAX_OPEN: usize = 1024;

pub struct Session {
    pub name: String,
    pub sub: String,
    pub budget: Option<(String, u64)>,
    pub path: PathBuf,
    pub len: u64,
    /// Set once the bytes reached storage, so even a dropped request pays for them.
    pub written: bool,
    touched: Instant,
}

#[derive(Default)]
pub struct Uploads {
    /// Sessions at rest; a session being written is taken out of the map.
    sessions: HashMap<String, Session>,
    /// Every session's spooled bytes, at rest or in use.
    spooled: u64,
    budgeted_spooled: u64,
    /// Open sessions, at rest or in use.
    open_total: usize,
    open: HashMap<String, usize>,
    inflight: HashMap<String, u64>,
    stored: HashMap<String, u64>,
}

pub enum Refusal {
    Budget,
    TooManyOpen,
    SpoolFull,
    TooLarge,
}

impl Uploads {
    pub fn open(&mut self, id: String, mut session: Session) -> Result<(), Refusal> {
        if self.open_total >= MAX_OPEN {
            return Err(Refusal::TooManyOpen);
        }
        if let Some((budget, _)) = &session.budget {
            let open = self.open.entry(budget.clone()).or_default();
            if *open >= MAX_OPEN_PER_BUDGET {
                return Err(Refusal::TooManyOpen);
            }
            *open += 1;
        }
        self.open_total += 1;
        session.touched = Instant::now();
        self.sessions.insert(id, session);
        Ok(())
    }

    /// Takes a session out for writing, if `sub` opened it for `name`.
    pub fn take(&mut self, id: &str, name: &str, sub: &str) -> Option<Session> {
        let session = self.sessions.get(id)?;
        if session.name != name || session.sub != sub {
            return None;
        }
        self.sessions.remove(id)
    }

    pub fn give_back(&mut self, id: String, mut session: Session) {
        session.touched = Instant::now();
        self.sessions.insert(id, session);
    }

    /// Charges `bytes` more for `session` before they are written.
    pub fn reserve(
        &mut self,
        state: &Path,
        session: &Session,
        bytes: u64,
        max_blob: u64,
        max_spool: u64,
    ) -> Result<(), Refusal> {
        if session.len + bytes > max_blob {
            return Err(Refusal::TooLarge);
        }
        if self.spooled + bytes > max_spool {
            return Err(Refusal::SpoolFull);
        }
        if let Some((budget, limit)) = &session.budget {
            // Pipelines may fill half of the spool, so builders always have room.
            if self.budgeted_spooled + bytes > max_spool / 2 {
                return Err(Refusal::SpoolFull);
            }
            let stored = self.stored(state, budget);
            let inflight = self.inflight.get(budget).copied().unwrap_or(0);
            if stored + inflight + bytes > *limit {
                return Err(Refusal::Budget);
            }
            *self.inflight.entry(budget.clone()).or_default() += bytes;
            self.budgeted_spooled += bytes;
        }
        self.spooled += bytes;
        Ok(())
    }

    /// Charges bytes stored outside an upload (a manifest) against `budget`.
    pub fn charge(
        &mut self,
        state: &Path,
        budget: &str,
        limit: u64,
        bytes: u64,
    ) -> Result<Result<(), Refusal>> {
        let stored = self.stored(state, budget);
        let inflight = self.inflight.get(budget).copied().unwrap_or(0);
        if stored + inflight + bytes > limit {
            return Ok(Err(Refusal::Budget));
        }
        self.stored.insert(budget.to_owned(), stored + bytes);
        write_atomic(
            &budget_path(state, budget),
            (stored + bytes).to_string().as_bytes(),
        )?;
        Ok(Ok(()))
    }

    /// Ends a session: its spool file goes, and `stored` of its bytes now count as stored.
    pub fn close(&mut self, state: &Path, session: &Session, stored: bool) -> Result<()> {
        let stored = stored || session.written;
        let _ = std::fs::remove_file(&session.path);
        self.open_total = self.open_total.saturating_sub(1);
        self.spooled = self.spooled.saturating_sub(session.len);
        if let Some((budget, _)) = &session.budget {
            self.budgeted_spooled = self.budgeted_spooled.saturating_sub(session.len);
            if let Some(inflight) = self.inflight.get_mut(budget) {
                *inflight = inflight.saturating_sub(session.len);
            }
            if let Some(open) = self.open.get_mut(budget) {
                *open = open.saturating_sub(1);
            }
            if stored {
                let total = self.stored(state, budget) + session.len;
                self.stored.insert(budget.clone(), total);
                write_atomic(&budget_path(state, budget), total.to_string().as_bytes())?;
            }
        }
        Ok(())
    }

    pub fn expire(&mut self, idle: Duration) {
        let stale: Vec<String> = self
            .sessions
            .iter()
            .filter(|(_, session)| session.touched.elapsed() > idle)
            .map(|(id, _)| id.clone())
            .collect();
        for id in stale {
            if let Some(session) = self.sessions.remove(&id) {
                // Expiry never stores anything, so the state path is not read.
                let _ = self.close(Path::new(""), &session, false);
            }
        }
    }

    fn stored(&mut self, state: &Path, budget: &str) -> u64 {
        *self.stored.entry(budget.to_owned()).or_insert_with(|| {
            std::fs::read_to_string(budget_path(state, budget))
                .ok()
                .and_then(|text| text.trim().parse().ok())
                .unwrap_or(0)
        })
    }
}

impl Session {
    pub fn new(name: String, sub: String, budget: Option<(String, u64)>, path: PathBuf) -> Self {
        Self {
            name,
            sub,
            budget,
            path,
            len: 0,
            written: false,
            touched: Instant::now(),
        }
    }
}

fn budget_path(state: &Path, budget: &str) -> PathBuf {
    state
        .join("budgets")
        .join(crate::sha256_hex(budget.as_bytes()))
}

fn write_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    let partial = path.with_extension("partial");
    std::fs::write(&partial, bytes).with_context(|| format!("writing {}", partial.display()))?;
    std::fs::rename(&partial, path).with_context(|| format!("renaming to {}", path.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokens_without_a_budget_are_capped_too() {
        let mut uploads = Uploads::default();
        let session = || Session::new("n".into(), "s".into(), None, PathBuf::from("/nonexistent"));
        for id in 0..MAX_OPEN {
            assert!(uploads.open(id.to_string(), session()).is_ok());
        }
        assert!(matches!(
            uploads.open("over".into(), session()),
            Err(Refusal::TooManyOpen)
        ));
        let taken = uploads.take("0", "n", "s").expect("session 0");
        uploads.close(Path::new(""), &taken, false).expect("close");
        assert!(uploads.open("again".into(), session()).is_ok());
    }
}
