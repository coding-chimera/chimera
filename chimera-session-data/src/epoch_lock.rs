use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use crate::pool::is_memory_path;

static HELD_EPOCH_LOCKS: OnceLock<Mutex<HashMap<PathBuf, std::fs::File>>> = OnceLock::new();

fn held_locks() -> &'static Mutex<HashMap<PathBuf, std::fs::File>> {
    HELD_EPOCH_LOCKS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) fn parse_proc_stat_state(raw: &str) -> Option<char> {
    let close_paren = raw.rfind(')')?;
    raw[close_paren + 1..].trim_start().chars().next()
}

pub(crate) fn is_incompatible_sqlite_holder(comm_or_exe: &str) -> bool {
    let trimmed = comm_or_exe.trim();
    if trimmed.is_empty() {
        return false;
    }
    let cleaned = trimmed.strip_suffix(" (deleted)").unwrap_or(trimmed);
    let base = Path::new(cleaned)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(cleaned);
    let lower = base.to_ascii_lowercase();
    if lower == "sqlite3" || lower == "chimera-host" {
        return false;
    }
    lower.contains("chimera") || lower.contains("opencode") || lower == "bun" || lower == "node"
}

#[cfg(target_os = "linux")]
fn proc_holds_inode(pid: u32, target_dev: u64, target_ino: u64) -> (bool, bool) {
    use std::os::unix::fs::MetadataExt;
    let fd_dir = format!("/proc/{pid}/fd");
    let Ok(entries) = std::fs::read_dir(&fd_dir) else {
        return (false, false);
    };
    let mut matched = false;
    for entry in entries.flatten() {
        if let Ok(meta) = std::fs::metadata(entry.path()) {
            if meta.dev() == target_dev && meta.ino() == target_ino {
                matched = true;
                break;
            }
        }
    }
    (matched, true)
}

#[cfg(target_os = "linux")]
fn check_linux_unlocked_epoch_holders(db_path: &str, lock_file: &std::fs::File) -> Result<(), String> {
    use std::os::unix::fs::MetadataExt;

    if !Path::new(db_path).exists() {
        return Ok(());
    }
    let Ok(db_meta) = std::fs::metadata(db_path) else {
        return Ok(());
    };
    let Ok(lock_meta) = lock_file.metadata() else {
        return Ok(());
    };
    let (db_dev, db_ino) = (db_meta.dev(), db_meta.ino());
    let (lock_dev, lock_ino) = (lock_meta.dev(), lock_meta.ino());
    let self_pid = std::process::id();

    let Ok(procs) = std::fs::read_dir("/proc") else {
        return Ok(());
    };
    for entry in procs.flatten() {
        let Some(name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        let Ok(pid) = name.parse::<u32>() else {
            continue;
        };
        if pid == self_pid || pid == 0 {
            continue;
        }
        let Ok(stat_raw) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else {
            continue;
        };
        if matches!(parse_proc_stat_state(&stat_raw), Some('Z' | 'X' | 'x')) {
            continue;
        }
        let (has_db, readable) = proc_holds_inode(pid, db_dev, db_ino);
        if !readable || !has_db {
            continue;
        }
        let (has_lock, _) = proc_holds_inode(pid, lock_dev, lock_ino);
        if has_lock {
            continue;
        }
        let exe = std::fs::read_link(format!("/proc/{pid}/exe"))
            .ok()
            .map(|p| p.to_string_lossy().to_string())
            .or_else(|| std::fs::read_to_string(format!("/proc/{pid}/comm")).ok())
            .unwrap_or_default();
        if !is_incompatible_sqlite_holder(&exe) {
            continue;
        }
        // Grace retry against startup ordering between opening db and locking.
        std::thread::sleep(std::time::Duration::from_millis(15));
        let (still_has_db, _) = proc_holds_inode(pid, db_dev, db_ino);
        let (now_has_lock, _) = proc_holds_inode(pid, lock_dev, lock_ino);
        if still_has_db && !now_has_lock {
            return Err(format!(
                "refusing to open {db_path}: stale pre-epoch chimera/opencode process (PID {pid}, exe '{exe}') still holds the database without {db_path}.engine-v2.lock — stop the stale daemon before upgrading/restarting",
            ));
        }
    }
    Ok(())
}

pub(crate) fn acquire_epoch_lock(db_path: &str) -> Result<(), String> {
    if is_memory_path(db_path) {
        return Ok(());
    }
    if std::env::var("CHIMERA_SKIP_EPOCH_LOCK").as_deref() == Ok("1") {
        return Ok(());
    }

    #[cfg(not(unix))]
    {
        return Ok(());
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        use std::os::unix::io::AsRawFd;

        let lock_path = PathBuf::from(format!("{db_path}.engine-v2.lock"));
        if let Some(parent) = lock_path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| format!("failed to prepare epoch lock dir for {db_path}: {e}"))?;
            }
        }

        let canonical_key = std::fs::canonicalize(&lock_path).unwrap_or_else(|_| lock_path.clone());
        {
            let guard = held_locks().lock().unwrap_or_else(|p| p.into_inner());
            if guard.contains_key(&canonical_key) {
                return Ok(());
            }
        }

        let file = std::fs::OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .mode(0o600)
            .open(&lock_path)
            .map_err(|e| format!("failed to open epoch lock {}: {e}", lock_path.display()))?;

        let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_SH | libc::LOCK_NB) };
        if rc != 0 {
            let err = std::io::Error::last_os_error();
            return Err(format!(
                "failed to acquire shared epoch lock {}: {err} — an exclusive maintenance or legacy lock is active",
                lock_path.display()
            ));
        }

        #[cfg(target_os = "linux")]
        check_linux_unlocked_epoch_holders(db_path, &file)?;

        let canonical_key = std::fs::canonicalize(&lock_path).unwrap_or(lock_path);
        let mut guard = held_locks().lock().unwrap_or_else(|p| p.into_inner());
        guard.entry(canonical_key).or_insert(file);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_proc_stat_state_with_spaces_and_parens_in_comm() {
        assert_eq!(parse_proc_stat_state("4219 (chimera (worker 1)) Z 1 4219"), Some('Z'));
        assert_eq!(parse_proc_stat_state("4220 (bun test runner) S 1 4220"), Some('S'));
        assert_eq!(parse_proc_stat_state("4221 (dead) X 1"), Some('X'));
        assert_eq!(parse_proc_stat_state("malformed"), None);
    }

    #[test]
    fn identifies_incompatible_sqlite_holders() {
        assert!(is_incompatible_sqlite_holder("/usr/local/bin/chimera (deleted)"));
        assert!(is_incompatible_sqlite_holder("/opt/bun/bin/bun"));
        assert!(is_incompatible_sqlite_holder("node"));
        assert!(!is_incompatible_sqlite_holder("/usr/bin/sqlite3"));
        assert!(!is_incompatible_sqlite_holder("/opt/chimera/bin/host/chimera-host"));
    }

    #[test]
    fn acquire_epoch_lock_creates_lock_and_allows_shared_reentry() {
        let dir = std::env::temp_dir().join(format!("cg-epoch-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("chimera.db");
        std::fs::write(&db_path, b"").unwrap();
        let db_str = db_path.to_string_lossy().to_string();

        acquire_epoch_lock(&db_str).unwrap();
        acquire_epoch_lock(&db_str).unwrap();
        assert!(dir.join("chimera.db.engine-v2.lock").exists());

        // Memory paths are a no-op.
        acquire_epoch_lock(":memory:").unwrap();

        let _ = std::fs::remove_dir_all(&dir);
    }
}
