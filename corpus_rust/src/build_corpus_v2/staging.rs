use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

static STAGING_DIR_SEQ: AtomicU64 = AtomicU64::new(0);

/// RAII guard for a staging directory under `output_dir`. Automatically deletes the staging
/// directory (and any partially-written files inside it) on drop unless disarmed (e.g. when a
/// rollback fails and `.prev/` must be preserved).
pub(super) struct StagingDirGuard {
    path: PathBuf,
    disarmed: bool,
}

impl StagingDirGuard {
    pub(super) fn create(output_dir: &Path) -> std::io::Result<Self> {
        let seq = STAGING_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
        let path = output_dir.join(format!(".tmp-corpus-{}-{seq}", std::process::id()));
        match fs::symlink_metadata(&path) {
            Ok(_) => fs::remove_dir_all(&path)?,
            Err(err) if err.kind() == ErrorKind::NotFound => {}
            Err(err) => return Err(err),
        }
        fs::create_dir_all(&path)?;
        Ok(Self {
            path,
            disarmed: false,
        })
    }

    pub(super) fn path(&self) -> &Path {
        &self.path
    }

    /// Disarms automatic cleanup so `.prev/` backups are preserved on disk.
    pub(super) fn disarm(&mut self) {
        self.disarmed = true;
    }
}

impl Drop for StagingDirGuard {
    fn drop(&mut self) {
        if !self.disarmed {
            let _ = fs::remove_dir_all(&self.path);
        }
    }
}

/// Publishes all staged corpus files from `staging` into `output_dir` with best-effort
/// rollback if any rename fails.
///
/// Each individual `fs::rename` is atomic on POSIX (so existing mmap inodes are never truncated
/// in place, and existing targets remain live in `output_dir` throughout Step 1 because backups
/// use `hard_link` rather than moving originals out). Across concurrent readers, the 7-file set
/// is not globally atomic; `latin_corpus.json` is renamed last so readers observe the new
/// manifest only after all binary files are in place.
///
/// If a rollback itself fails, `staging` is disarmed so `staging/.prev/` is preserved on disk
/// and the returned error reports both the publish failure and the rollback failure details.
pub(super) fn publish_staged_files(
    staging: &mut StagingDirGuard,
    output_dir: &Path,
    files: &[&str],
    link_fn: impl FnMut(&Path, &Path) -> std::io::Result<()>,
    rename_fn: impl FnMut(&Path, &Path) -> std::io::Result<()>,
) -> std::io::Result<()> {
    publish_staged_files_with_rollback(staging, output_dir, files, link_fn, rename_fn, |a, b| {
        fs::rename(a, b)
    })
}

pub(super) fn publish_staged_files_with_rollback(
    staging: &mut StagingDirGuard,
    output_dir: &Path,
    files: &[&str],
    mut link_fn: impl FnMut(&Path, &Path) -> std::io::Result<()>,
    mut rename_fn: impl FnMut(&Path, &Path) -> std::io::Result<()>,
    mut rollback_rename_fn: impl FnMut(&Path, &Path) -> std::io::Result<()>,
) -> std::io::Result<()> {
    let staging_dir = staging.path().to_path_buf();
    let prev_dir = staging_dir.join(".prev");
    fs::create_dir_all(&prev_dir)?;

    let mut backed_up: Vec<&str> = Vec::with_capacity(files.len());
    let mut published: Vec<&str> = Vec::with_capacity(files.len());

    // Step 1: Hard-link any existing targets into `staging_dir/.prev/` so originals remain live
    // in `output_dir` until each atomic rename in Step 2 replaces them.
    for &file in files {
        let dest = output_dir.join(file);
        match fs::symlink_metadata(&dest) {
            Ok(_) => {
                link_fn(&dest, &prev_dir.join(file))?;
                backed_up.push(file);
            }
            Err(err) if err.kind() == ErrorKind::NotFound => {}
            Err(err) => return Err(err),
        }
    }

    // Step 2: Atomically replace each target file in `output_dir` (`latin_corpus.json` last).
    for &file in files {
        let src = staging_dir.join(file);
        let dest = output_dir.join(file);
        if let Err(publish_err) = rename_fn(&src, &dest) {
            let mut rollback_errors: Vec<String> = Vec::new();
            for &done in published.iter().rev() {
                if backed_up.contains(&done) {
                    if let Err(rb_err) =
                        rollback_rename_fn(&prev_dir.join(done), &output_dir.join(done))
                    {
                        rollback_errors.push(format!("restore '{done}': {rb_err}"));
                    }
                } else if let Err(rb_err) =
                    rollback_rename_fn(&output_dir.join(done), &staging_dir.join(done))
                {
                    rollback_errors.push(format!("remove newly published '{done}': {rb_err}"));
                }
            }
            if !rollback_errors.is_empty() {
                staging.disarm();
                return Err(std::io::Error::other(format!(
                    "publish failed ({publish_err}); rollback failed ({}); backups preserved at {}",
                    rollback_errors.join("; "),
                    prev_dir.display()
                )));
            }
            return Err(publish_err);
        }
        published.push(file);
    }

    Ok(())
}
