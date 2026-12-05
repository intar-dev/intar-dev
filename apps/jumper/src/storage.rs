//! What the app keeps on disk, as Settings shows it, and deleting it.
//!
//! Two parts that are deleted apart:
//! - **labs**: the images labs boot from, unpacked (`cache/` without `oci`).
//!   A run's machine boots from them in place, so they go only while no
//!   machine runs; the next start downloads them again.
//! - **workshops**: the prepared workshops (`workshop/`) and the images their
//!   host serves attendees, as they came (`cache/oci`). They go only while
//!   nothing is hosted; preparing again takes internet.

use std::path::{Path, PathBuf};

/// Bytes on disk of each part.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Usage {
    pub labs: u64,
    pub workshops: u64,
}

/// The app's files: `<data>/intar/jumper`.
pub fn data() -> PathBuf {
    dirs::data_local_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join("intar")
        .join("jumper")
}

/// Bytes of the files under `path`; links are not followed.
fn size(path: &Path) -> u64 {
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return 0;
    };
    if !meta.is_dir() {
        return meta.len();
    }
    std::fs::read_dir(path)
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| size(&entry.path()))
        .sum()
}

pub fn measure(data: &Path) -> Usage {
    let (cache, oci) = (data.join("cache"), data.join("cache").join("oci"));
    let served = size(&oci);
    Usage {
        labs: size(&cache).saturating_sub(served),
        workshops: served + size(&data.join("workshop")),
    }
}

fn remove(path: &Path) -> std::io::Result<()> {
    match std::fs::remove_dir_all(path) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

/// Deletes the unpacked lab images; the served ones stay.
pub fn delete_labs(data: &Path) -> std::io::Result<()> {
    let Ok(entries) = std::fs::read_dir(data.join("cache")) else {
        return Ok(());
    };
    for entry in entries.flatten() {
        if entry.file_name() != "oci" {
            let path = entry.path();
            if path.is_dir() {
                remove(&path)?;
            } else {
                std::fs::remove_file(&path)?;
            }
        }
    }
    Ok(())
}

/// Deletes every prepared workshop and the images it serves.
pub fn delete_workshops(data: &Path) -> std::io::Result<()> {
    remove(&data.join("workshop"))?;
    remove(&data.join("cache").join("oci"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labs_and_workshops_are_measured_and_deleted_apart() -> std::io::Result<()> {
        let dir = tempfile::tempdir()?;
        let data = dir.path();
        let put = |path: &str, bytes: usize| -> std::io::Result<()> {
            let path = data.join(path);
            std::fs::create_dir_all(path.parent().unwrap_or(data))?;
            std::fs::write(path, vec![0; bytes])
        };
        assert_eq!(measure(data), Usage::default());
        put("cache/machines/abc/root.raw", 100)?;
        put("cache/specs/def", 10)?;
        put("cache/oci/abc", 40)?;
        put("workshop/w1/bundle.json", 5)?;
        put("runs/r1/overlay", 1000)?;
        assert_eq!(
            measure(data),
            Usage {
                labs: 110,
                workshops: 45
            }
        );

        delete_labs(data)?;
        assert_eq!(
            measure(data),
            Usage {
                labs: 0,
                workshops: 45
            }
        );
        // A host still serves what it prepared.
        assert!(data.join("cache/oci/abc").is_file());

        delete_workshops(data)?;
        assert_eq!(measure(data), Usage::default());
        // Runs are not storage Settings deletes.
        assert!(data.join("runs/r1/overlay").is_file());
        // Deleting what is gone already is fine.
        delete_labs(data)?;
        delete_workshops(data)
    }
}
