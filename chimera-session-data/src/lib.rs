pub mod history;
mod epoch_lock;
mod fs_policy;
mod graph_kinds;
mod pool;
#[allow(dead_code)]
mod resolver;
mod resolver_ctx;
mod spool;
mod store;
mod writer;
mod sqlite_bridge;

use writer::{
    RemoveMessageInput, RemovePartInput, SessionMetadataInput, SessionWriter, ToolResultInput,
    WriterOptions, WriterResult,
};

use history::{
    CompactionView, HistoryCounts, HistoryMessageInput, HistoryPartInput, HistoryReplica,
    HistoryView, MediaBlob, ReaderPage, ReaderPageJson, ReaderPageOptions, ReaderParts,
};

use napi::bindgen_prelude::*;
use napi_derive::napi;
use spool::{Direction, OutputSpool, SpoolFinish};
use std::collections::{HashMap, HashSet};

#[napi(catch_unwind)]
pub fn history_new(session_id: String) -> Result<u32> {
    let id = NEXT_HISTORY_ID.fetch_add(1, Ordering::Relaxed);
    histories()
        .lock()
        .map_err(|_| Error::new(Status::GenericFailure, "history registry poisoned"))?
        .insert(id, Arc::new(Mutex::new(HistoryReplica::new(session_id))));
    Ok(id)
}

fn history(id: u32) -> Result<Arc<Mutex<HistoryReplica>>> {
    histories()
        .lock()
        .map_err(|_| Error::new(Status::GenericFailure, "history registry poisoned"))?
        .get(&id)
        .cloned()
        .ok_or_else(|| {
            Error::new(
                Status::InvalidArg,
                format!("unknown or closed history: {id}"),
            )
        })
}

#[napi]
pub async fn history_rebuild(session_id: String, db_path: String) -> Result<u32> {
    let replica =
        tokio::task::spawn_blocking(move || HistoryReplica::rebuild_shared(session_id, db_path))
            .await
            .map_err(|error| {
                Error::new(
                    Status::GenericFailure,
                    format!("history rebuild join failed: {error}"),
                )
            })?
            .map_err(|error| Error::new(Status::GenericFailure, error))?;
    let id = NEXT_HISTORY_ID.fetch_add(1, Ordering::Relaxed);
    histories()
        .lock()
        .map_err(|_| Error::new(Status::GenericFailure, "history registry poisoned"))?
        .insert(id, replica);
    Ok(id)
}

#[napi(catch_unwind)]
pub fn history_upsert_message(id: u32, input: HistoryMessageInput) -> Result<bool> {
    history(id)?
        .lock()
        .map_err(|_| Error::new(Status::GenericFailure, "history handle poisoned"))?
        .upsert_message(input)
        .map_err(|error| Error::new(Status::GenericFailure, error))
}

#[napi(catch_unwind)]
pub fn history_upsert_part(id: u32, input: HistoryPartInput) -> Result<bool> {
    history(id)?
        .lock()
        .map_err(|_| Error::new(Status::GenericFailure, "history handle poisoned"))?
        .upsert_part(input)
        .map_err(|error| Error::new(Status::GenericFailure, error))
}

#[napi(catch_unwind)]
pub fn history_remove_message(id: u32, message_id: String) -> Result<bool> {
    Ok(history(id)?
        .lock()
        .map_err(|_| Error::new(Status::GenericFailure, "history handle poisoned"))?
        .remove_message(&message_id))
}

#[napi(catch_unwind)]
pub fn history_remove_part(id: u32, part_id: String) -> Result<bool> {
    Ok(history(id)?
        .lock()
        .map_err(|_| Error::new(Status::GenericFailure, "history handle poisoned"))?
        .remove_part(&part_id))
}

#[napi(catch_unwind)]
pub fn history_hash(id: u32) -> Result<String> {
    Ok(history(id)?
        .lock()
        .map_err(|_| Error::new(Status::GenericFailure, "history handle poisoned"))?
        .history_hash())
}

#[napi(catch_unwind)]
pub fn history_counts(id: u32) -> Result<HistoryCounts> {
    Ok(history(id)?
        .lock()
        .map_err(|_| Error::new(Status::GenericFailure, "history handle poisoned"))?
        .counts())
}
#[napi(catch_unwind)]
pub fn history_view(id: u32, expected_history_hash: Option<String>) -> Result<HistoryView> {
    history(id)?
        .lock()
        .map_err(|_| Error::new(Status::GenericFailure, "history handle poisoned"))?
        .view(expected_history_hash.as_deref())
        .map_err(|error| Error::new(Status::GenericFailure, error))
}
#[napi(catch_unwind)]
pub fn history_compaction_view(
    id: u32,
    mode: String,
    expected_history_hash: Option<String>,
) -> Result<CompactionView> {
    history(id)?
        .lock()
        .map_err(|_| Error::new(Status::GenericFailure, "history handle poisoned"))?
        .compaction_view(&mode, expected_history_hash.as_deref())
        .map_err(|error| Error::new(Status::GenericFailure, error))
}

#[napi(catch_unwind)]
pub fn reader_page(id: u32, options: ReaderPageOptions) -> Result<ReaderPage> {
history(id)?
.lock()
.map_err(|_| Error::new(Status::GenericFailure, "history handle poisoned"))?
.read_page(&options)
.map_err(|error| Error::new(Status::GenericFailure, error))
}

#[napi(catch_unwind)]
pub fn reader_page_json(id: u32, options: ReaderPageOptions) -> Result<ReaderPageJson> {
    history(id)?
        .lock()
        .map_err(|_| Error::new(Status::GenericFailure, "history handle poisoned"))?
        .read_page_json(&options)
        .map_err(|error| Error::new(Status::GenericFailure, error))
}

#[napi(catch_unwind)]
pub fn reader_parts(id: u32, message_id: String, media: Option<String>) -> Result<ReaderParts> {
    history(id)?
        .lock()
        .map_err(|_| Error::new(Status::GenericFailure, "history handle poisoned"))?
        .read_parts(&message_id, media.as_deref())
        .map_err(|error| Error::new(Status::GenericFailure, error))
}

#[napi(catch_unwind)]
pub fn reader_parts_tail(
    id: u32,
    message_id: String,
    limit: u32,
    media: Option<String>,
) -> Result<ReaderParts> {
    history(id)?
        .lock()
        .map_err(|_| Error::new(Status::GenericFailure, "history handle poisoned"))?
        .read_parts_tail(&message_id, limit, media.as_deref())
        .map_err(|error| Error::new(Status::GenericFailure, error))
}

#[napi(catch_unwind)]
pub fn reader_media_blob(
    id: u32,
    part_id: String,
    attachment_index: Option<u32>,
) -> Result<MediaBlob> {
    history(id)?
        .lock()
        .map_err(|_| Error::new(Status::GenericFailure, "history handle poisoned"))?
        .read_media_blob(&part_id, attachment_index)
        .map_err(|error| Error::new(Status::GenericFailure, error))
}
#[napi(catch_unwind)]
pub fn history_drop(id: u32) -> Result<bool> {
    let removed = histories()
        .lock()
        .map_err(|_| Error::new(Status::GenericFailure, "history registry poisoned"))?
        .remove(&id)
        .is_some();
    if removed {
        pool::shrink_all();
        release_unused_memory();
    }
    Ok(removed)
}

use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

static NEXT_SPOOL_ID: AtomicU32 = AtomicU32::new(1);
static SPOOLS: OnceLock<Mutex<HashMap<u32, Arc<Mutex<OutputSpool>>>>> = OnceLock::new();
static NEXT_HISTORY_ID: AtomicU32 = AtomicU32::new(1);
static HISTORIES: OnceLock<Mutex<HashMap<u32, Arc<Mutex<HistoryReplica>>>>> = OnceLock::new();
static NEXT_WRITER_ID: AtomicU32 = AtomicU32::new(1);
static WRITERS: OnceLock<Mutex<HashMap<u32, Arc<Mutex<SessionWriter>>>>> = OnceLock::new();
static ACTIVE_WRITERS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();

fn active_writers() -> &'static Mutex<HashSet<String>> {
    ACTIVE_WRITERS.get_or_init(|| Mutex::new(HashSet::new()))
}

fn writers() -> &'static Mutex<HashMap<u32, Arc<Mutex<SessionWriter>>>> {
    WRITERS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn histories() -> &'static Mutex<HashMap<u32, Arc<Mutex<HistoryReplica>>>> {
    HISTORIES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn spools() -> &'static Mutex<HashMap<u32, Arc<Mutex<OutputSpool>>>> {
    SPOOLS.get_or_init(|| Mutex::new(HashMap::new()))
}

#[napi(object)]
pub struct ContractInfo {
    pub abi_major: u32,
    pub abi_minor: u32,
    pub capabilities: Vec<String>,
}

#[napi(catch_unwind)]
pub fn contract_info() -> ContractInfo {
    ContractInfo {
        abi_major: 1,
        abi_minor: 0,
        capabilities: vec![
            "tool-output.spool.v1".to_string(),
            "reader.history.v1".to_string(),
            "reader.compaction-view.v1".to_string(),
            "reader.page.v1".to_string(),
            "reader.page-json.v1".to_string(),
            "reader.parts.v1".to_string(),
            "reader.media.v1".to_string(),
            "writer.message.v1".to_string(),
            "writer.part.v1".to_string(),
            "writer.remove.v1".to_string(),
            "writer.probe.v1".to_string(),
            "writer.tool-result.v1".to_string(),
            "writer.session.v1".to_string(),
            "graph.store.v1".to_string(),
            "graph.ctx.v1".to_string(),
            "graph.resolve.v1".to_string(),
        ],
    }
}

#[napi(object)]
pub struct SpoolOptions {
    pub file_path: String,
    pub max_lines: u32,
    pub max_bytes: u32,
    pub direction: String,
}

#[napi(catch_unwind)]
pub fn spool_start(options: SpoolOptions) -> Result<u32> {
    let direction = match options.direction.as_str() {
        "head" => Direction::Head,
        "tail" => Direction::Tail,
        other => {
            return Err(Error::new(
                Status::InvalidArg,
                format!("unknown direction: {other}"),
            ))
        }
    };
    let spool = OutputSpool::new(
        options.file_path,
        options.max_lines,
        options.max_bytes,
        direction,
    )
    .map_err(|error| Error::new(Status::GenericFailure, error))?;
    let id = NEXT_SPOOL_ID.fetch_add(1, Ordering::Relaxed);
    spools()
        .lock()
        .map_err(|_| Error::new(Status::GenericFailure, "spool registry poisoned"))?
        .insert(id, Arc::new(Mutex::new(spool)));
    Ok(id)
}

fn spool(id: u32) -> Result<Arc<Mutex<OutputSpool>>> {
    spools()
        .lock()
        .map_err(|_| Error::new(Status::GenericFailure, "spool registry poisoned"))?
        .get(&id)
        .cloned()
        .ok_or_else(|| Error::new(Status::InvalidArg, format!("unknown or closed spool: {id}")))
}

#[napi]
pub async fn spool_append(id: u32, chunk: Uint8Array) -> Result<()> {
    let spool = spool(id)?;
    tokio::task::spawn_blocking(move || {
        spool
            .lock()
            .map_err(|_| Error::new(Status::GenericFailure, "spool handle poisoned"))?
            .append(&chunk)
            .map_err(|error| Error::new(Status::GenericFailure, error))
    })
    .await
    .map_err(|error| {
        Error::new(
            Status::GenericFailure,
            format!("spool append join failed: {error}"),
        )
    })?
}

#[napi]
pub async fn spool_finish(id: u32) -> Result<SpoolFinish> {
    let spool = spools()
        .lock()
        .map_err(|_| Error::new(Status::GenericFailure, "spool registry poisoned"))?
        .remove(&id)
        .ok_or_else(|| Error::new(Status::InvalidArg, format!("unknown or closed spool: {id}")))?;
    let mut spool = Arc::try_unwrap(spool)
        .map_err(|_| Error::new(Status::GenericFailure, "spool still has active writers"))?;
    tokio::task::spawn_blocking(move || {
        spool
            .get_mut()
            .map_err(|_| Error::new(Status::GenericFailure, "spool handle poisoned"))?
            .finish()
            .map_err(|error| Error::new(Status::GenericFailure, error))
    })
    .await
    .map_err(|error| {
        Error::new(
            Status::GenericFailure,
            format!("spool finish join failed: {error}"),
        )
    })?
}

#[napi(catch_unwind)]
pub fn spool_abort(id: u32) -> Result<()> {
    let spool = spools()
        .lock()
        .map_err(|_| Error::new(Status::GenericFailure, "spool registry poisoned"))?
        .remove(&id);
    if let Some(spool) = spool {
        spool
            .lock()
            .map_err(|_| Error::new(Status::GenericFailure, "spool handle poisoned"))?
            .abort()
            .map_err(|error| Error::new(Status::GenericFailure, error))?;
    }
    Ok(())
}

#[napi(catch_unwind)]
pub fn writer_new(options: WriterOptions) -> Result<u32> {
    let session_id = options.session_id.clone();
    let writer = SessionWriter::new(options)
        .map_err(|error| Error::new(Status::GenericFailure, error.to_string()))?;
    {
        let mut active = active_writers()
            .lock()
            .map_err(|_| Error::new(Status::GenericFailure, "writer registry poisoned"))?;
        if !active.insert(session_id.clone()) {
            return Err(Error::new(
                Status::GenericFailure,
                format!("writer already active for session: {session_id}"),
            ));
        }
    }
    let id = NEXT_WRITER_ID.fetch_add(1, Ordering::Relaxed);
    writers()
        .lock()
        .map_err(|_| Error::new(Status::GenericFailure, "writer registry poisoned"))?
        .insert(id, Arc::new(Mutex::new(writer)));
    Ok(id)
}

fn writer(id: u32) -> Result<Arc<Mutex<SessionWriter>>> {
    writers()
        .lock()
        .map_err(|_| Error::new(Status::GenericFailure, "writer registry poisoned"))?
        .get(&id)
        .cloned()
        .ok_or_else(|| {
            Error::new(
                Status::InvalidArg,
                format!("unknown or closed writer: {id}"),
            )
        })
}

#[napi]
pub async fn writer_history_hash(id: u32) -> Result<String> {
    let writer = writer(id)?;
    tokio::task::spawn_blocking(move || {
        writer
            .lock()
            .map_err(|_| Error::new(Status::GenericFailure, "writer handle poisoned"))
            .map(|writer| writer.history_hash())
    })
    .await
    .map_err(|error| {
        Error::new(
            Status::GenericFailure,
            format!("writer history join failed: {error}"),
        )
    })?
}

#[napi]
pub async fn writer_upsert_message(id: u32, input: HistoryMessageInput) -> Result<WriterResult> {
    let writer = writer(id)?;
    tokio::task::spawn_blocking(move || {
        writer
            .lock()
            .map_err(|_| Error::new(Status::GenericFailure, "writer handle poisoned"))?
            .upsert_message(input)
            .map_err(|error| Error::new(Status::GenericFailure, error.to_string()))
    })
    .await
    .map_err(|error| {
        Error::new(
            Status::GenericFailure,
            format!("writer message join failed: {error}"),
        )
    })?
}

#[napi]
pub async fn writer_upsert_part(id: u32, input: HistoryPartInput) -> Result<WriterResult> {
    let writer = writer(id)?;
    tokio::task::spawn_blocking(move || {
        writer
            .lock()
            .map_err(|_| Error::new(Status::GenericFailure, "writer handle poisoned"))?
            .upsert_part(input)
            .map_err(|error| Error::new(Status::GenericFailure, error.to_string()))
    })
    .await
    .map_err(|error| {
        Error::new(
            Status::GenericFailure,
            format!("writer part join failed: {error}"),
        )
    })?
}

#[napi]
pub async fn writer_commit_tool_result(id: u32, input: ToolResultInput) -> Result<WriterResult> {
    let writer = writer(id)?;
    tokio::task::spawn_blocking(move || {
        writer
            .lock()
            .map_err(|_| Error::new(Status::GenericFailure, "writer handle poisoned"))?
            .commit_tool_result(input)
            .map_err(|error| Error::new(Status::GenericFailure, error.to_string()))
    })
    .await
    .map_err(|error| {
        Error::new(
            Status::GenericFailure,
            format!("writer tool result join failed: {error}"),
        )
    })?
}

#[napi]
pub async fn writer_remove_message(id: u32, input: RemoveMessageInput) -> Result<WriterResult> {
    let writer = writer(id)?;
    tokio::task::spawn_blocking(move || {
        writer
            .lock()
            .map_err(|_| Error::new(Status::GenericFailure, "writer handle poisoned"))?
            .remove_message(input)
            .map_err(|error| Error::new(Status::GenericFailure, error.to_string()))
    })
    .await
    .map_err(|error| {
        Error::new(
            Status::GenericFailure,
            format!("writer remove message join failed: {error}"),
        )
    })?
}

#[napi]
pub async fn writer_remove_part(id: u32, input: RemovePartInput) -> Result<WriterResult> {
    let writer = writer(id)?;
    tokio::task::spawn_blocking(move || {
        writer
            .lock()
            .map_err(|_| Error::new(Status::GenericFailure, "writer handle poisoned"))?
            .remove_part(input)
            .map_err(|error| Error::new(Status::GenericFailure, error.to_string()))
    })
    .await
    .map_err(|error| {
        Error::new(
            Status::GenericFailure,
            format!("writer remove part join failed: {error}"),
        )
    })?
}

#[napi]
pub async fn writer_probe_message(id: u32, input: HistoryMessageInput) -> Result<WriterResult> {
    let writer = writer(id)?;
    tokio::task::spawn_blocking(move || {
        writer
            .lock()
            .map_err(|_| Error::new(Status::GenericFailure, "writer handle poisoned"))?
            .probe_message(&input)
            .map_err(|error| Error::new(Status::GenericFailure, error.to_string()))
    })
    .await
    .map_err(|error| {
        Error::new(
            Status::GenericFailure,
            format!("writer probe message join failed: {error}"),
        )
    })?
}

#[napi]
pub async fn writer_probe_part(id: u32, input: HistoryPartInput) -> Result<WriterResult> {
    let writer = writer(id)?;
    tokio::task::spawn_blocking(move || {
        writer
            .lock()
            .map_err(|_| Error::new(Status::GenericFailure, "writer handle poisoned"))?
            .probe_part(&input)
            .map_err(|error| Error::new(Status::GenericFailure, error.to_string()))
    })
    .await
    .map_err(|error| {
        Error::new(
            Status::GenericFailure,
            format!("writer probe part join failed: {error}"),
        )
    })?
}

#[napi]
pub async fn writer_probe_remove_message(
    id: u32,
    input: RemoveMessageInput,
) -> Result<WriterResult> {
    let writer = writer(id)?;
    tokio::task::spawn_blocking(move || {
        writer
            .lock()
            .map_err(|_| Error::new(Status::GenericFailure, "writer handle poisoned"))?
            .probe_remove_message(&input)
            .map_err(|error| Error::new(Status::GenericFailure, error.to_string()))
    })
    .await
    .map_err(|error| {
        Error::new(
            Status::GenericFailure,
            format!("writer probe remove message join failed: {error}"),
        )
    })?
}

#[napi]
pub async fn writer_probe_remove_part(id: u32, input: RemovePartInput) -> Result<WriterResult> {
    let writer = writer(id)?;
    tokio::task::spawn_blocking(move || {
        writer
            .lock()
            .map_err(|_| Error::new(Status::GenericFailure, "writer handle poisoned"))?
            .probe_remove_part(&input)
            .map_err(|error| Error::new(Status::GenericFailure, error.to_string()))
    })
    .await
    .map_err(|error| {
        Error::new(
            Status::GenericFailure,
            format!("writer probe remove part join failed: {error}"),
        )
    })?
}

#[napi]
pub async fn writer_create_session(id: u32, input: SessionMetadataInput) -> Result<WriterResult> {
    let writer = writer(id)?;
    tokio::task::spawn_blocking(move || {
        writer
            .lock()
            .map_err(|_| Error::new(Status::GenericFailure, "writer handle poisoned"))?
            .create_session(input)
            .map_err(|error| Error::new(Status::GenericFailure, error.to_string()))
    })
    .await
    .map_err(|error| {
        Error::new(
            Status::GenericFailure,
            format!("writer create session join failed: {error}"),
        )
    })?
}

#[napi]
pub async fn writer_patch_session(id: u32, input: SessionMetadataInput) -> Result<WriterResult> {
    let writer = writer(id)?;
    tokio::task::spawn_blocking(move || {
        writer
            .lock()
            .map_err(|_| Error::new(Status::GenericFailure, "writer handle poisoned"))?
            .patch_session(input)
            .map_err(|error| Error::new(Status::GenericFailure, error.to_string()))
    })
    .await
    .map_err(|error| {
        Error::new(
            Status::GenericFailure,
            format!("writer patch session join failed: {error}"),
        )
    })?
}

#[napi]
pub async fn writer_delete_session(id: u32, input: SessionMetadataInput) -> Result<WriterResult> {
    let writer = writer(id)?;
    tokio::task::spawn_blocking(move || {
        writer
            .lock()
            .map_err(|_| Error::new(Status::GenericFailure, "writer handle poisoned"))?
            .delete_session(input)
            .map_err(|error| Error::new(Status::GenericFailure, error.to_string()))
    })
    .await
    .map_err(|error| {
        Error::new(
            Status::GenericFailure,
            format!("writer delete session join failed: {error}"),
        )
    })?
}

#[napi]
pub async fn writer_probe_create_session(
    id: u32,
    input: SessionMetadataInput,
) -> Result<WriterResult> {
    let writer = writer(id)?;
    tokio::task::spawn_blocking(move || {
        writer
            .lock()
            .map_err(|_| Error::new(Status::GenericFailure, "writer handle poisoned"))?
            .probe_create_session(&input)
            .map_err(|error| Error::new(Status::GenericFailure, error.to_string()))
    })
    .await
    .map_err(|error| {
        Error::new(
            Status::GenericFailure,
            format!("writer probe create session join failed: {error}"),
        )
    })?
}

#[napi]
pub async fn writer_probe_patch_session(
    id: u32,
    input: SessionMetadataInput,
) -> Result<WriterResult> {
    let writer = writer(id)?;
    tokio::task::spawn_blocking(move || {
        writer
            .lock()
            .map_err(|_| Error::new(Status::GenericFailure, "writer handle poisoned"))?
            .probe_patch_session(&input)
            .map_err(|error| Error::new(Status::GenericFailure, error.to_string()))
    })
    .await
    .map_err(|error| {
        Error::new(
            Status::GenericFailure,
            format!("writer probe patch session join failed: {error}"),
        )
    })?
}

#[napi]
pub async fn writer_probe_delete_session(
    id: u32,
    input: SessionMetadataInput,
) -> Result<WriterResult> {
    let writer = writer(id)?;
    tokio::task::spawn_blocking(move || {
        writer
            .lock()
            .map_err(|_| Error::new(Status::GenericFailure, "writer handle poisoned"))?
            .probe_delete_session(&input)
            .map_err(|error| Error::new(Status::GenericFailure, error.to_string()))
    })
    .await
    .map_err(|error| {
        Error::new(
            Status::GenericFailure,
            format!("writer probe delete session join failed: {error}"),
        )
    })?
}

#[napi(catch_unwind)]
pub fn writer_drop(id: u32) -> Result<bool> {
    let removed = writers()
        .lock()
        .map_err(|_| Error::new(Status::GenericFailure, "writer registry poisoned"))?
        .remove(&id);
    let Some(writer) = removed else {
        return Ok(false);
    };
    // T11 / DESIGN §7.7: always remove the session_id from ACTIVE_WRITERS, even
    // when a mutex is poisoned. Reading session_id is a read-only options field, so
    // recovering a poisoned guard is safe; the previous `?` early-return and
    // `if let Ok` skip leaked the id and wedged the session with a permanent
    // "writer already active" error.
    let session_id = writer
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .session_id()
        .to_string();
    active_writers()
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .remove(&session_id);
    drop(writer);
    pool::shrink_all();
    release_unused_memory();
    Ok(true)
}

#[cfg(target_os = "macos")]
fn release_unused_memory() {
    unsafe extern "C" {
        fn malloc_default_zone() -> *mut std::ffi::c_void;
        fn malloc_zone_pressure_relief(zone: *mut std::ffi::c_void, goal: usize);
    }
    // SAFETY: the default zone is process-global and remains valid for the
    // process lifetime. Passing goal = 0 asks macOS to release as many free
    // pages as possible without moving or invalidating live objects.
    unsafe {
        malloc_zone_pressure_relief(malloc_default_zone(), 0);
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
fn release_unused_memory() {
    unsafe extern "C" {
        fn malloc_trim(pad: usize) -> i32;
    }
    // SAFETY: malloc_trim is called with no arguments and affects only free
    // pages owned by the C allocator, never live Rust or JavaScript objects.
    unsafe {
        malloc_trim(0);
    }
}

#[cfg(not(unix))]
fn release_unused_memory() {}

const WORKER_THREADS_ENV: &str = "CHIMERA_SESSION_DATA_WORKER_THREADS";
pub const DEFAULT_MAX_WORKER_THREADS: usize = 1;
const MAX_BLOCKING_THREADS: usize = 16;

fn resolve_worker_threads(raw: Option<&str>) -> usize {
    if let Some(raw) = raw {
        if let Ok(parsed) = raw.trim().parse::<usize>() {
            if parsed > 0 {
                return parsed;
            }
        }
    }
    DEFAULT_MAX_WORKER_THREADS
}

pub fn worker_threads() -> usize {
    resolve_worker_threads(std::env::var(WORKER_THREADS_ENV).ok().as_deref())
}

#[napi_derive::module_init]
fn initialize_session_data() {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(worker_threads())
        .max_blocking_threads(MAX_BLOCKING_THREADS)
        .thread_name("chimera-session-data")
        .enable_time()
        .build();
    match runtime {
        Ok(runtime) => {
            #[cfg(test)]
            std::mem::forget(runtime);
            #[cfg(not(test))]
            napi::bindgen_prelude::create_custom_tokio_runtime(runtime);
        }
        Err(error) => {
            eprintln!("chimera-session-data: failed to build the tokio runtime: {error}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{release_unused_memory, resolve_worker_threads, DEFAULT_MAX_WORKER_THREADS};

    #[test]
    fn release_unused_memory_is_safe_to_call() {
        let mut scratch = vec![0x55u8; 256 * 1024];
        scratch[0] = 1;
        drop(scratch);
        release_unused_memory();
    }

    #[test]
    fn worker_threads_defaults_to_bounded_single_driver() {
        assert_eq!(resolve_worker_threads(None), DEFAULT_MAX_WORKER_THREADS);
        assert_eq!(resolve_worker_threads(Some("3")), 3);
        assert_eq!(resolve_worker_threads(Some("0")), DEFAULT_MAX_WORKER_THREADS);
        assert_eq!(resolve_worker_threads(Some("invalid")), DEFAULT_MAX_WORKER_THREADS);
    }
}
