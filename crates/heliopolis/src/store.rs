//! Single-writer registry on a mounted filesystem. Keys come from the
//! registry's validated repository names, encoded tags and SHA-256 digests.
use std::io::{self, ErrorKind, Write};
use std::path::PathBuf;

use anyhow::{Context, Result, ensure};
use time::OffsetDateTime;
use tokio::{fs, task::spawn_blocking};

const STAGING_PREFIX: &str = ".heliopolis-stage-";

pub struct Store {
    root: PathBuf,
}

pub(crate) struct Listed {
    pub key: String,
    pub last_modified: OffsetDateTime,
    pub size: u64,
}

fn optional<T>(result: io::Result<T>) -> Result<Option<T>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

impl Store {
    pub async fn new(root: PathBuf) -> Result<Self> {
        let store = Self { root };
        store.check().await?;
        // Only one registry process owns this directory. A forced stop
        // can leave incomplete files outside the trees that GC scans.
        let mut entries = fs::read_dir(&store.root).await?;
        while let Some(entry) = entries.next_entry().await? {
            if entry
                .file_name()
                .to_string_lossy()
                .starts_with(STAGING_PREFIX)
                && entry.file_type().await?.is_file()
            {
                fs::remove_file(entry.path()).await?;
            }
        }
        Ok(store)
    }

    pub(crate) async fn check(&self) -> Result<()> {
        ensure!(
            fs::read(self.root.join(".heliopolis"))
                .await
                .context("reading registry marker")?
                == b"v1\n",
            "invalid registry marker"
        );
        for dir in ["oci/sha256", "repositories"] {
            ensure!(
                fs::symlink_metadata(self.root.join(dir)).await?.is_dir(),
                "invalid registry directory {dir}"
            );
        }
        Ok(())
    }

    pub(crate) async fn open(&self, key: &str) -> Result<Option<fs::File>> {
        optional(fs::File::open(self.root.join(key)).await)
    }

    pub(crate) async fn get_bytes(&self, key: &str) -> Result<Option<Vec<u8>>> {
        optional(fs::read(self.root.join(key)).await)
    }

    pub(crate) async fn head(&self, key: &str) -> Result<Option<u64>> {
        Ok(optional(fs::metadata(self.root.join(key)).await)?.map(|m| m.len()))
    }

    pub(crate) async fn put_file(&self, key: &str, path: PathBuf, length: u64) -> Result<()> {
        self.write(key, move |out| {
            let mut input = std::fs::File::open(path)?;
            ensure!(io::copy(&mut input, out)? == length, "incomplete upload");
            Ok(())
        })
        .await
    }

    pub(crate) async fn put_bytes(&self, key: &str, bytes: Vec<u8>) -> Result<()> {
        self.write(key, move |out| Ok(out.write_all(&bytes)?)).await
    }

    // Stage outside both trees so even a concurrent GC never sees partial files.
    async fn write(
        &self,
        key: &str,
        fill: impl FnOnce(&mut std::fs::File) -> Result<()> + Send + 'static,
    ) -> Result<()> {
        let root = self.root.clone();
        let target = root.join(key);
        spawn_blocking(move || {
            let mut tmp = tempfile::Builder::new()
                .prefix(STAGING_PREFIX)
                .tempfile_in(&root)?;
            fill(tmp.as_file_mut())?;
            tmp.as_file().sync_all()?;
            let path = tmp.into_temp_path();
            std::fs::create_dir_all(target.parent().context("missing parent")?)?;
            path.persist(target)?;
            Ok(())
        })
        .await?
    }

    pub(crate) async fn delete(&self, key: &str) -> Result<()> {
        optional(fs::remove_file(self.root.join(key)).await)?;
        Ok(())
    }

    pub(crate) async fn list(&self, prefix: &str) -> Result<Vec<Listed>> {
        let root = self.root.clone();
        let start = root.join(prefix);
        let required = matches!(prefix, "repositories/" | "oci/sha256/");
        spawn_blocking(move || {
            let mut listed = Vec::new();
            let Some(first) = optional(std::fs::read_dir(start))? else {
                ensure!(!required, "missing registry directory");
                return Ok(listed);
            };
            let mut pending = vec![first];
            while let Some(dir) = pending.pop() {
                for entry in dir {
                    let entry = entry?;
                    let path = entry.path();
                    let metadata = entry.metadata()?;
                    if metadata.is_dir() {
                        pending.push(std::fs::read_dir(path)?);
                        continue;
                    }
                    ensure!(metadata.is_file(), "unexpected registry entry");
                    let key = path
                        .strip_prefix(&root)?
                        .to_str()
                        .context("invalid registry path")?
                        .to_owned();
                    listed.push(Listed {
                        key,
                        last_modified: metadata.modified()?.into(),
                        size: metadata.len(),
                    });
                }
            }
            Ok(listed)
        })
        .await?
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn only_complete_writes_replace_a_file() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store {
            root: dir.path().to_owned(),
        };
        let key = "repositories/app/_roots";
        store.put_bytes(key, b"old".to_vec()).await?;
        let spool = dir.path().join("short");
        fs::write(&spool, b"short").await?;
        assert!(store.put_file(key, spool, 10).await.is_err());
        assert_eq!(store.list("repositories/").await?.len(), 1);
        let mut reader = store.open(key).await?.context("old roots")?;
        let (one, two) = tokio::join!(
            store.put_bytes(key, vec![1; 8192]),
            store.put_bytes(key, vec![2; 8192])
        );
        one?;
        two?;
        let mut previous = Vec::new();
        tokio::io::AsyncReadExt::read_to_end(&mut reader, &mut previous).await?;
        assert_eq!(previous, b"old");
        let current = store.get_bytes(key).await?.context("new roots")?;
        assert!(current == vec![1; 8192] || current == vec![2; 8192]);
        Ok(())
    }
}
