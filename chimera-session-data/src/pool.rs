use rusqlite::{Connection, OpenFlags};
use std::collections::HashMap;
use std::ops::Deref;
use std::sync::{Arc, Condvar, Mutex, OnceLock, Weak};

const DEFAULT_RO_POOL_MAX: usize = 4;
const MAX_RO_POOL_MAX: usize = 16;
const DEFAULT_RO_MMAP_BYTES: i64 = 64 * 1024 * 1024;
const PRUNE_THRESHOLD: usize = 64;

pub(crate) fn is_memory_path(path: &str) -> bool {
    path.is_empty() || path == ":memory:" || path.starts_with("file::memory:")
}

fn resolve_ro_pool_max() -> usize {
    std::env::var("CHIMERA_SESSION_RO_POOL_MAX")
        .ok()
        .and_then(|raw| raw.trim().parse::<usize>().ok())
        .map(|val| val.clamp(1, MAX_RO_POOL_MAX))
        .unwrap_or(DEFAULT_RO_POOL_MAX)
}

fn resolve_ro_mmap_bytes() -> i64 {
    std::env::var("CHIMERA_SQLITE_MMAP_MB")
        .ok()
        .and_then(|raw| raw.trim().parse::<i64>().ok())
        .map(|mb| if mb <= 0 { 0 } else { mb.saturating_mul(1024 * 1024) })
        .unwrap_or(DEFAULT_RO_MMAP_BYTES)
}

static WRITE_CONNS: OnceLock<Mutex<HashMap<String, Weak<Mutex<Connection>>>>> = OnceLock::new();
static READ_POOLS: OnceLock<Mutex<HashMap<String, Weak<ReadPool>>>> = OnceLock::new();

fn write_conns() -> &'static Mutex<HashMap<String, Weak<Mutex<Connection>>>> {
    WRITE_CONNS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn read_pools() -> &'static Mutex<HashMap<String, Weak<ReadPool>>> {
    READ_POOLS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) fn acquire_write_connection(db_path: &str) -> Result<Arc<Mutex<Connection>>, String> {
    if is_memory_path(db_path) {
        let connection = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_WRITE)
            .map_err(|error| format!("failed to open writer database: {error}"))?;
        connection
            .execute_batch(
                "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;",
            )
            .map_err(|error| format!("failed to configure writer database: {error}"))?;
        return Ok(Arc::new(Mutex::new(connection)));
    }

    let policy = crate::fs_policy::classify_db_filesystem(db_path);
    let mut map = write_conns()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if map.len() > PRUNE_THRESHOLD {
        map.retain(|_, weak| weak.strong_count() > 0);
    }
    if let Some(existing) = map.get(db_path).and_then(Weak::upgrade) {
        return Ok(existing);
    }

    let connection = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_WRITE)
        .map_err(|error| format!("failed to open writer database: {error}"))?;
    connection
        .execute_batch(&format!(
            "PRAGMA journal_mode={}; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA cache_size=-8000;",
            policy.journal_mode
        ))
        .map_err(|error| format!("failed to configure writer database: {error}"))?;
    let shared = Arc::new(Mutex::new(connection));
    map.insert(db_path.to_string(), Arc::downgrade(&shared));
    Ok(shared)
}

#[derive(Debug)]
struct ReadPoolState {
    idle: Vec<Connection>,
    opened: usize,
}

#[derive(Debug)]
pub(crate) struct ReadPool {
    db_path: String,
    max_conns: usize,
    state: Mutex<ReadPoolState>,
    available: Condvar,
}

pub(crate) struct ReadConnGuard {
    pool: Arc<ReadPool>,
    conn: Option<Connection>,
}

impl Deref for ReadConnGuard {
    type Target = Connection;

    fn deref(&self) -> &Self::Target {
        self.conn.as_ref().expect("ReadConnGuard holds connection until drop")
    }
}

impl Drop for ReadConnGuard {
    fn drop(&mut self) {
        if let Some(conn) = self.conn.take() {
            let mut state = self
                .pool
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state.idle.push(conn);
            self.pool.available.notify_one();
        }
    }
}

impl ReadPool {
    fn new(db_path: String, max_conns: usize) -> Self {
        Self {
            db_path,
            max_conns: max_conns.max(1),
            state: Mutex::new(ReadPoolState {
                idle: Vec::new(),
                opened: 0,
            }),
            available: Condvar::new(),
        }
    }

    pub(crate) fn checkout(self: &Arc<Self>) -> Result<ReadConnGuard, String> {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        loop {
            if let Some(conn) = state.idle.pop() {
                return Ok(ReadConnGuard {
                    pool: Arc::clone(self),
                    conn: Some(conn),
                });
            }
            if state.opened < self.max_conns {
                let slot_index = state.opened;
                state.opened += 1;
                drop(state);

                match Connection::open_with_flags(&self.db_path, OpenFlags::SQLITE_OPEN_READ_ONLY) {
                    Ok(conn) => {
                        let _ = conn.pragma_update(None, "busy_timeout", 5000);
                        let _ = conn.pragma_update(None, "cache_size", -4000);
                        // Keep controlled mmap only on the first pooled reader slot and on coherent filesystems.
                        let policy = crate::fs_policy::classify_db_filesystem(&self.db_path);
                        let mmap_bytes = if slot_index == 0 && policy.allow_mmap {
                            resolve_ro_mmap_bytes()
                        } else {
                            0
                        };
                        let _ = conn.pragma_update(None, "mmap_size", mmap_bytes);
                        return Ok(ReadConnGuard {
                            pool: Arc::clone(self),
                            conn: Some(conn),
                        });
                    }
                    Err(error) => {
                        let mut state = self
                            .state
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        state.opened = state.opened.saturating_sub(1);
                        self.available.notify_one();
                        return Err(format!("failed to open history database: {error}"));
                    }
                }
            }
            state = self
                .available
                .wait(state)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        }
    }

    pub(crate) fn shrink_idle(&self) {
        if let Ok(mut state) = self.state.try_lock() {
            for conn in &mut state.idle {
                let _ = conn.execute_batch("PRAGMA shrink_memory;");
            }
        }
    }

    #[cfg(test)]
    pub(crate) fn opened_count(&self) -> usize {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .opened
    }
}

pub(crate) fn acquire_read_pool(db_path: &str) -> Arc<ReadPool> {
    let max_conns = resolve_ro_pool_max();
    if is_memory_path(db_path) {
        return Arc::new(ReadPool::new(db_path.to_string(), max_conns));
    }
    let mut map = read_pools()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if map.len() > PRUNE_THRESHOLD {
        map.retain(|_, weak| weak.strong_count() > 0);
    }
    if let Some(existing) = map.get(db_path).and_then(Weak::upgrade) {
        return existing;
    }
    let pool = Arc::new(ReadPool::new(db_path.to_string(), max_conns));
    map.insert(db_path.to_string(), Arc::downgrade(&pool));
    pool
}

pub(crate) fn shrink_all() {
    let writers = {
        let mut map = write_conns()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        map.retain(|_, weak| weak.strong_count() > 0);
        map.values().filter_map(Weak::upgrade).collect::<Vec<_>>()
    };
    for writer in writers {
        if let Ok(conn) = writer.try_lock() {
            let _ = conn.execute_batch("PRAGMA shrink_memory;");
        }
    }

    let pools = {
        let mut map = read_pools()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        map.retain(|_, weak| weak.strong_count() > 0);
        map.values().filter_map(Weak::upgrade).collect::<Vec<_>>()
    };
    for pool in pools {
        pool.shrink_idle();
    }
}

#[cfg(test)]
pub(crate) fn active_write_connection_count(db_path: &str) -> usize {
    let map = write_conns()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    usize::from(map.get(db_path).and_then(Weak::upgrade).is_some())
}

#[cfg(test)]
pub(crate) fn active_read_pool_count(db_path: &str) -> usize {
    let map = read_pools()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    usize::from(map.get(db_path).and_then(Weak::upgrade).is_some())
}
