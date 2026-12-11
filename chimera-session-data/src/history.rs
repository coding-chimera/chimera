use napi_derive::napi;
use rusqlite::{types::Value as SqlValue, Connection};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock, Weak};

const CLEARED_TOOL_OUTPUT: &str = "[Old tool result content cleared]";
const SHARED_REPLICA_PRUNE_THRESHOLD: usize = 128;

#[napi(object)]
#[derive(Clone, Debug)]
pub struct HistoryMessageInput {
    pub id: String,
    pub time_created: i64,
    pub time_updated: i64,
    pub data: String,
    pub event_id: Option<String>,
    pub event_data: Option<String>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct HistoryPartInput {
    pub id: String,
    pub message_id: String,
    pub time_created: i64,
    pub time_updated: i64,
    pub data: String,
    pub event_id: Option<String>,
    pub event_data: Option<String>,
}

#[napi(object)]
pub struct HistoryCounts {
    pub messages: u32,
    pub parts: u32,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct HistoryView {
    pub history_hash: String,
    pub json: String,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct CompactionView {
    pub history_hash: String,
    pub json: String,
    pub has_remote_compaction: bool,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct ReaderCursor {
    pub id: String,
    pub time: i64,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct ReaderPageOptions {
    pub limit: u32,
    pub before: Option<ReaderCursor>,
    /// Mirror the compaction view prune semantics; page defaults to false.
    pub prune_compacted: bool,
    /// "full" | "omit"; None is equivalent to "full".
    pub media: Option<String>,
    /// Only the first page/first probe sets this: distinguish an empty session
    /// from a session that does not exist when the result set is empty.
    pub probe_session: bool,
    /// Part query batch size by message id; None defaults to 20 (HYDRATE_BATCH).
    pub hydrate_batch: Option<u32>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct ReaderItem {
    pub info: Value,
    pub parts: Vec<Value>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct MediaOmission {
    pub part_id: String,
    /// None = the FilePart's own url; Some(i) = ToolStateCompleted.attachments[i].
    pub attachment_index: Option<u32>,
    pub mime: String,
    pub bytes: u32,
    pub filename: Option<String>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct ReaderPage {
    pub items: Vec<ReaderItem>,
    pub more: bool,
    /// Present only when `more`; the TS side owns cursor string encoding.
    pub next: Option<ReaderCursor>,
    /// Present only when `probe_session` && items is empty.
    pub session_exists: Option<bool>,
    pub media: Vec<MediaOmission>,
}
#[napi(object)]
#[derive(Clone, Debug)]
pub struct ReaderPageJson {
    /// Projected `WithParts[]` page array as a JSON string; TS parses it once.
    pub json: String,
    pub more: bool,
    /// Present only when `more`; the TS side owns cursor string encoding.
    pub next: Option<ReaderCursor>,
    /// Present only when `probe_session` && items is empty.
    pub session_exists: Option<bool>,
    pub media: Vec<MediaOmission>,
}
#[napi(object)]
#[derive(Clone, Debug)]
pub struct ReaderParts {
    pub parts: Vec<Value>,
    pub media: Vec<MediaOmission>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct MediaBlob {
    pub url: String,
    pub mime: String,
    pub bytes: u32,
}

#[derive(Clone, Debug)]
struct MessageEntry {
    time_updated: i64,
    data_hash: String,
    data: Option<String>,
}

#[derive(Clone, Debug)]
struct PartEntry {
    message_id: String,
    time_updated: i64,
    data_hash: String,
    data: Option<String>,
}

#[derive(Debug)]
pub struct HistoryReplica {
    session_id: String,
    database_path: Option<String>,
    read_pool: Option<Arc<crate::pool::ReadPool>>,
    messages: BTreeMap<(i64, String), MessageEntry>,
    parts: BTreeMap<(i64, String), PartEntry>,
}

impl HistoryReplica {
    pub fn new(session_id: String) -> Self {
        Self {
            session_id,
            database_path: None,
            read_pool: None,
            messages: BTreeMap::new(),
            parts: BTreeMap::new(),
        }
    }

    pub fn counts(&self) -> HistoryCounts {
        HistoryCounts {
            messages: self.messages.len() as u32,
            parts: self.parts.len() as u32,
        }
    }

    pub fn upsert_message(&mut self, input: HistoryMessageInput) -> Result<bool, String> {
        let parsed = parse_data(&input.data)?;
        Ok(self.upsert_message_parsed(input.id, input.time_created, input.time_updated, &parsed))
    }

    pub(crate) fn upsert_message_parsed(
        &mut self,
        id: String,
        time_created: i64,
        time_updated: i64,
        parsed: &Value,
    ) -> bool {
        let (data_hash, data) = if self.database_path.is_some() {
            (data_hash_value(parsed), None)
        } else {
            let canonical = canonical_json(parsed);
            (data_hash(&canonical), Some(canonical))
        };
        let key = (time_created, id.clone());
        let changed = self
            .messages
            .get(&key)
            .map(|old| old.time_updated != time_updated || old.data_hash != data_hash)
            .unwrap_or(true);
        self.messages.retain(|(_, existing_id), _| existing_id != &id);
        self.messages.insert(
            key,
            MessageEntry {
                time_updated,
                data_hash,
                data,
            },
        );
        changed
    }

    pub fn upsert_part(&mut self, input: HistoryPartInput) -> Result<bool, String> {
        let parsed = parse_data(&input.data)?;
        Ok(self.upsert_part_parsed(
            input.id,
            input.message_id,
            input.time_created,
            input.time_updated,
            &parsed,
        ))
    }

    pub(crate) fn upsert_part_parsed(
        &mut self,
        id: String,
        message_id: String,
        _time_created: i64,
        time_updated: i64,
        parsed: &Value,
    ) -> bool {
        let (data_hash, data) = if self.database_path.is_some() {
            (data_hash_value(parsed), None)
        } else {
            let canonical = canonical_json(parsed);
            (data_hash(&canonical), Some(canonical))
        };
        let key = (time_updated, id.clone());
        let changed = self
            .parts
            .get(&key)
            .map(|old| old.time_updated != time_updated || old.data_hash != data_hash)
            .unwrap_or(true);
        self.parts.retain(|(_, existing_id), _| existing_id != &id);
        self.parts.insert(
            key,
            PartEntry {
                message_id,
                time_updated,
                data_hash,
                data,
            },
        );
        changed
    }

    pub fn remove_message(&mut self, id: &str) -> bool {
        let messages = self.messages.len();
        let parts = self.parts.len();
        self.messages.retain(|(_, message_id), _| message_id != id);
        self.parts.retain(|(_, _), part| part.message_id != id);
        messages != self.messages.len() || parts != self.parts.len()
    }

    pub fn remove_part(&mut self, id: &str) -> bool {
        let parts = self.parts.len();
        self.parts.retain(|(_, part_id), _| part_id != id);
        parts != self.parts.len()
    }

    /// Drop every cached message/part row, e.g. after the owning session row is
    /// deleted and SQLite cascades the history away.
    pub fn clear(&mut self) {
        self.messages.clear();
        self.parts.clear();
    }

    pub fn history_hash(&self) -> String {
        let mut hasher = Sha256::new();
        write_field(&mut hasher, b"session-data/history-v1");
        write_field(&mut hasher, self.session_id.as_bytes());
        write_field(&mut hasher, &(self.messages.len() as u64).to_le_bytes());
        write_field(&mut hasher, &(self.parts.len() as u64).to_le_bytes());
        for ((time_created, id), message) in &self.messages {
            write_field(&mut hasher, b"message");
            write_field(&mut hasher, id.as_bytes());
            write_field(&mut hasher, &time_created.to_le_bytes());
            write_field(&mut hasher, &message.time_updated.to_le_bytes());
            write_field(&mut hasher, message.data_hash.as_bytes());
        }
        for ((time_updated, id), part) in &self.parts {
            write_field(&mut hasher, b"part");
            write_field(&mut hasher, id.as_bytes());
            write_field(&mut hasher, part.message_id.as_bytes());
            write_field(&mut hasher, &time_updated.to_le_bytes());
            write_field(&mut hasher, part.data_hash.as_bytes());
        }
        format!("hh1:{}", hex(&hasher.finalize()))
    }
    pub fn view(&self, expected_history_hash: Option<&str>) -> Result<HistoryView, String> {
        let history_hash = self.history_hash();
        if let Some(expected) = expected_history_hash {
            if expected != history_hash {
                return Err(format!(
                    "history revision conflict: expected {expected}, current {history_hash}"
                ));
            }
        }
        let messages = self.project(false)?;
        let json = serde_json::to_string(&Value::Array(messages))
            .map_err(|error| format!("failed to serialize history view: {error}"))?;
        Ok(HistoryView { history_hash, json })
    }

    pub fn compaction_view(
        &self,
        mode: &str,
        expected_history_hash: Option<&str>,
    ) -> Result<CompactionView, String> {
        if mode != "local" && mode != "text" {
            return Err(format!("invalid compaction view mode: {mode}"));
        }
        let history_hash = self.history_hash();
        if let Some(expected) = expected_history_hash {
            if expected != history_hash {
                return Err(format!(
                    "history revision conflict: expected {expected}, current {history_hash}"
                ));
            }
        }
        let (messages, has_remote_compaction) = if self.database_path.is_some() {
            self.project_sparse_compacted(mode)?
        } else {
            let (messages, has_remote_compaction, _) = scan_compacted(self.project(true)?, mode);
            (messages, has_remote_compaction)
        };
        let json = serde_json::to_string(&Value::Array(messages))
            .map_err(|error| format!("failed to serialize history view: {error}"))?;
        Ok(CompactionView {
            history_hash,
            json,
            has_remote_compaction,
        })
    }

    /// Generic paginated read: newest-first window of `(time_created, id)` keys
    /// returned oldest-first, with parts hydrated in bounded batches.
    pub fn read_page(&self, options: &ReaderPageOptions) -> Result<ReaderPage, String> {
        let media = MediaMode::parse(options.media.as_deref())?;
        let limit = options.limit as usize;
        let hydrate_batch = options.hydrate_batch.unwrap_or(20).max(1) as usize;
        let before = options.before.as_ref().map(|cursor| (cursor.time, cursor.id.clone()));
        let keys = self
            .messages
            .keys()
            .rev()
            .filter(|key| before.as_ref().map_or(true, |cursor| **key < *cursor))
            .take(limit.saturating_add(1))
            .cloned()
            .collect::<Vec<_>>();
        let more = keys.len() > limit;
        let slice = &keys[..keys.len().min(limit)];
        let connection = self.connection()?;
        let mut media_omissions = Vec::new();
        let mut items = Vec::with_capacity(slice.len());
        if !slice.is_empty() {
            let (mut message_data, mut part_data) = self.load_page_rows(connection.as_deref(), slice, hydrate_batch)?;
            for (_, message_id) in slice.iter().rev() {
                let data = message_data
                    .remove(message_id)
                    .ok_or_else(|| format!("history message missing from SQLite: {message_id}"))?;
                let info = row_value(
                    data,
                    &[
                        ("id", message_id.as_str()),
                        ("sessionID", self.session_id.as_str()),
                    ],
                )?;
                let parts = self.project_parts(
                    part_data.remove(message_id).unwrap_or_default(),
                    message_id,
                    options.prune_compacted,
                    media,
                    &mut media_omissions,
                )?;
                items.push(ReaderItem { info, parts });
            }
        }
        let next = if more {
            slice.last().map(|(time, id)| ReaderCursor {
                id: id.clone(),
                time: *time,
            })
        } else {
            None
        };
        let session_exists = if options.probe_session && items.is_empty() {
            Some(self.session_exists(connection.as_deref())?)
        } else {
            None
        };
        Ok(ReaderPage {
            items,
            more,
            next,
            session_exists,
            media: media_omissions,
        })
}

    /// Raw-passthrough page read for the `format:json` exit. Full-media,
    /// unpruned reads splice ids onto the raw DB row bytes without serde
    /// parsing the inner values; media-omit and pruned reads fall back to the
    /// object face and serialize it once.
    pub fn read_page_json(&self, options: &ReaderPageOptions) -> Result<ReaderPageJson, String> {
        let media = MediaMode::parse(options.media.as_deref())?;
        if media != MediaMode::Full || options.prune_compacted {
            let page = self.read_page(options)?;
            let items = page
                .items
                .into_iter()
                .map(|item| {
                    let mut object = serde_json::Map::new();
                    object.insert("info".to_string(), item.info);
                    object.insert("parts".to_string(), Value::Array(item.parts));
                    Value::Object(object)
                })
                .collect::<Vec<_>>();
            let json = serde_json::to_string(&items)
                .map_err(|error| format!("failed to serialize reader page: {error}"))?;
            return Ok(ReaderPageJson {
                json,
                more: page.more,
                next: page.next,
                session_exists: page.session_exists,
                media: page.media,
            });
        }
        let limit = options.limit as usize;
        let hydrate_batch = options.hydrate_batch.unwrap_or(20).max(1) as usize;
        let before = options.before.as_ref().map(|cursor| (cursor.time, cursor.id.clone()));
        let keys = self
            .messages
            .keys()
            .rev()
            .filter(|key| before.as_ref().map_or(true, |cursor| **key < *cursor))
            .take(limit.saturating_add(1))
            .cloned()
            .collect::<Vec<_>>();
        let more = keys.len() > limit;
        let slice = &keys[..keys.len().min(limit)];
        let connection = self.connection()?;
        let mut json = String::from("[");
        if !slice.is_empty() {
            let (mut message_data, mut part_data) =
                self.load_page_rows_raw(connection.as_deref(), slice, hydrate_batch)?;
            let cap = message_data.values().map(|data| data.len()).sum::<usize>()
                + part_data
                    .values()
                    .map(|rows| rows.iter().map(|(_, data)| data.len()).sum::<usize>())
                    .sum::<usize>()
                + slice.len() * 96
                + 64;
            json.reserve(cap);
            for (index, (_, message_id)) in slice.iter().rev().enumerate() {
                if index > 0 {
                    json.push(',');
                }
                json.push_str("{\"info\":");
                let data = message_data
                    .remove(message_id)
                    .ok_or_else(|| format!("history message missing from SQLite: {message_id}"))?;
                push_raw_object(
                    &mut json,
                    &data,
                    &[
                        ("id", message_id.as_str()),
                        ("sessionID", self.session_id.as_str()),
                    ],
                )?;
                json.push_str(",\"parts\":[");
                let mut rows = part_data.remove(message_id).unwrap_or_default();
                rows.sort_by(|(left, _), (right, _)| left.cmp(right));
                for (part_index, (part_id, data)) in rows.iter().enumerate() {
                    if part_index > 0 {
                        json.push(',');
                    }
                    push_raw_object(
                        &mut json,
                        data,
                        &[
                            ("id", part_id.as_str()),
                            ("sessionID", self.session_id.as_str()),
                            ("messageID", message_id.as_str()),
                        ],
                    )?;
                }
                json.push_str("]}");
            }
        }
        json.push(']');
        let next = if more {
            slice.last().map(|(time, id)| ReaderCursor {
                id: id.clone(),
                time: *time,
            })
        } else {
            None
        };
        let session_exists = if options.probe_session && slice.is_empty() {
            Some(self.session_exists(connection.as_deref())?)
        } else {
            None
        };
        Ok(ReaderPageJson {
            json,
            more,
            next,
            session_exists,
            media: Vec::new(),
        })
    }

    /// Ascending part-id order for one message (never `time_updated`).
    pub fn read_parts(&self, message_id: &str, media: Option<&str>) -> Result<ReaderParts, String> {
        let media = MediaMode::parse(media)?;
        let connection = self.connection()?;
        let rows = self.part_rows(connection.as_deref(), message_id, None)?;
        let mut media_omissions = Vec::new();
        let parts = self.project_parts(rows, message_id, false, media, &mut media_omissions)?;
        Ok(ReaderParts {
            parts,
            media: media_omissions,
        })
    }

    /// The last `limit` parts of one message, still returned in ascending id order.
    pub fn read_parts_tail(
        &self,
        message_id: &str,
        limit: u32,
        media: Option<&str>,
    ) -> Result<ReaderParts, String> {
        let media = MediaMode::parse(media)?;
        let connection = self.connection()?;
        let rows = self.part_rows(connection.as_deref(), message_id, Some(limit as usize))?;
        let mut media_omissions = Vec::new();
        let parts = self.project_parts(rows, message_id, false, media, &mut media_omissions)?;
        Ok(ReaderParts {
            parts,
            media: media_omissions,
        })
    }

    /// On-demand media read: return the original `data:` URL for a part (or one
    /// of its tool attachments) without caching, writing, or touching history_hash.
    pub fn read_media_blob(
        &self,
        part_id: &str,
        attachment_index: Option<u32>,
    ) -> Result<MediaBlob, String> {
        let data = self.part_data_by_id(part_id)?;
        let value: Value =
            serde_json::from_str(&data).map_err(|error| format!("invalid history JSON: {error}"))?;
        let (url, mime) = match attachment_index {
            None => {
                let url = value
                    .get("url")
                    .and_then(Value::as_str)
                    .ok_or_else(|| format!("part has no url: {part_id}"))?;
                let mime = value
                    .get("mime")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .or_else(|| data_url_mime(url))
                    .ok_or_else(|| format!("part has no mime: {part_id}"))?;
                (url.to_string(), mime)
            }
            Some(index) => {
                let attachment = value
                    .get("state")
                    .and_then(|state| state.get("attachments"))
                    .and_then(Value::as_array)
                    .and_then(|attachments| attachments.get(index as usize))
                    .ok_or_else(|| format!("attachment {index} missing on part: {part_id}"))?;
                let url = attachment
                    .get("url")
                    .and_then(Value::as_str)
                    .ok_or_else(|| format!("attachment {index} has no url on part: {part_id}"))?;
                let mime = attachment
                    .get("mime")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .or_else(|| data_url_mime(url))
                    .ok_or_else(|| format!("attachment {index} has no mime on part: {part_id}"))?;
                (url.to_string(), mime)
            }
        };
        Ok(MediaBlob {
            bytes: url.len() as u32,
            url,
            mime,
        })
    }

    /// Check out a pooled read-only connection on demand. The replica lives
    /// behind a bounded per-database read pool so 300+ concurrent sessions share
    /// at most a handful of read-only SQLite handles and controlled mmap state.
    fn connection(&self) -> Result<Option<crate::pool::ReadConnGuard>, String> {
        if let Some(pool) = &self.read_pool {
            return pool.checkout().map(Some);
        }
        let Some(path) = &self.database_path else {
            return Ok(None);
        };
        crate::pool::acquire_read_pool(path).checkout().map(Some)
    }

    fn load_page_rows(
        &self,
        connection: Option<&Connection>,
        ids: &[(i64, String)],
        hydrate_batch: usize,
    ) -> Result<(HashMap<String, Value>, HashMap<String, Vec<(String, Value)>>), String> {
        match connection {
            Some(connection) => {
                let placeholders = ids
                    .iter()
                    .enumerate()
                    .map(|(index, _)| format!("?{}", index + 2))
                    .collect::<Vec<_>>()
                    .join(", ");
                let message_parameters = || {
                    let mut values = vec![SqlValue::Text(self.session_id.clone())];
                    values.extend(ids.iter().map(|(_, id)| SqlValue::Text(id.clone())));
                    values
                };
                let mut message_statement = connection
                    .prepare_cached(&format!(
                        "SELECT id, data FROM message WHERE session_id = ?1 AND id IN ({placeholders})"
                    ))
                    .map_err(|error| error.to_string())?;
                let message_rows = message_statement
                    .query_map(rusqlite::params_from_iter(message_parameters()), |row| {
                        Ok((row.get::<_, String>(0)?, parse_row_json(row, 1)?))
                    })
                    .map_err(|error| error.to_string())?;
                let mut message_data = HashMap::new();
                for row in message_rows {
                    let (id, data) = row.map_err(|error| error.to_string())?;
                    message_data.insert(id, data);
                }
                let mut part_data: HashMap<String, Vec<(String, Value)>> = HashMap::new();
                for chunk in ids.chunks(hydrate_batch) {
                    let placeholders = chunk
                        .iter()
                        .enumerate()
                        .map(|(index, _)| format!("?{}", index + 2))
                        .collect::<Vec<_>>()
                        .join(", ");
                    let parameters = || {
                        let mut values = vec![SqlValue::Text(self.session_id.clone())];
                        values.extend(chunk.iter().map(|(_, id)| SqlValue::Text(id.clone())));
                        values
                    };
                    let mut part_statement = connection
                        .prepare_cached(&format!(
                            "SELECT id, message_id, data FROM part WHERE session_id = ?1 AND message_id IN ({placeholders}) ORDER BY message_id, id"
                        ))
                        .map_err(|error| error.to_string())?;
                    let part_rows = part_statement
                        .query_map(rusqlite::params_from_iter(parameters()), |row| {
                            Ok((
                                row.get::<_, String>(0)?,
                                row.get::<_, String>(1)?,
                                parse_row_json(row, 2)?,
                            ))
                        })
                        .map_err(|error| error.to_string())?;
                    for row in part_rows {
                        let (id, message_id, data) = row.map_err(|error| error.to_string())?;
                        part_data.entry(message_id).or_default().push((id, data));
                    }
                }
                Ok((message_data, part_data))
            }
            None => {
                let mut message_data = HashMap::new();
                for key in ids {
                    let entry = self
                        .messages
                        .get(key)
                        .ok_or_else(|| format!("history message missing from replica: {}", key.1))?;
                    message_data.insert(key.1.clone(), parse_data(entry.data.as_deref().unwrap_or_default())?);
                }
                let wanted = ids
                    .iter()
                    .map(|(_, id)| id.as_str())
                    .collect::<HashSet<_>>();
                let mut part_data: HashMap<String, Vec<(String, Value)>> = HashMap::new();
                for ((_, part_id), part) in &self.parts {
                    if wanted.contains(part.message_id.as_str()) {
                        part_data
                            .entry(part.message_id.clone())
                            .or_default()
                            .push((
                                part_id.clone(),
                                parse_data(part.data.as_deref().unwrap_or_default())?,
                            ));
                    }
                }
                for entries in part_data.values_mut() {
                    entries.sort_by(|(left, _), (right, _)| left.cmp(right));
                }
                Ok((message_data, part_data))
            }
        }
    }

    /// Mirror of `load_page_rows` that keeps each `data` column as the raw
    /// JSON string instead of parsing it, so the raw-passthrough path never
    /// allocates a `Value` for multi-MB tool output or base64 media.
    fn load_page_rows_raw(
        &self,
        connection: Option<&Connection>,
        ids: &[(i64, String)],
        hydrate_batch: usize,
    ) -> Result<(HashMap<String, String>, HashMap<String, Vec<(String, String)>>), String> {
        match connection {
            Some(connection) => {
                let placeholders = ids
                    .iter()
                    .enumerate()
                    .map(|(index, _)| format!("?{}", index + 2))
                    .collect::<Vec<_>>()
                    .join(", ");
                let message_parameters = || {
                    let mut values = vec![SqlValue::Text(self.session_id.clone())];
                    values.extend(ids.iter().map(|(_, id)| SqlValue::Text(id.clone())));
                    values
                };
                let mut message_statement = connection
                    .prepare_cached(&format!(
                        "SELECT id, data FROM message WHERE session_id = ?1 AND id IN ({placeholders})"
                    ))
                    .map_err(|error| error.to_string())?;
                let message_rows = message_statement
                    .query_map(rusqlite::params_from_iter(message_parameters()), |row| {
                        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                    })
                    .map_err(|error| error.to_string())?;
                let mut message_data = HashMap::new();
                for row in message_rows {
                    let (id, data) = row.map_err(|error| error.to_string())?;
                    message_data.insert(id, data);
                }
                let mut part_data: HashMap<String, Vec<(String, String)>> = HashMap::new();
                for chunk in ids.chunks(hydrate_batch) {
                    let placeholders = chunk
                        .iter()
                        .enumerate()
                        .map(|(index, _)| format!("?{}", index + 2))
                        .collect::<Vec<_>>()
                        .join(", ");
                    let parameters = || {
                        let mut values = vec![SqlValue::Text(self.session_id.clone())];
                        values.extend(chunk.iter().map(|(_, id)| SqlValue::Text(id.clone())));
                        values
                    };
                    let mut part_statement = connection
                        .prepare_cached(&format!(
                            "SELECT id, message_id, data FROM part WHERE session_id = ?1 AND message_id IN ({placeholders}) ORDER BY message_id, id"
                        ))
                        .map_err(|error| error.to_string())?;
                    let part_rows = part_statement
                        .query_map(rusqlite::params_from_iter(parameters()), |row| {
                            Ok((
                                row.get::<_, String>(0)?,
                                row.get::<_, String>(1)?,
                                row.get::<_, String>(2)?,
                            ))
                        })
                        .map_err(|error| error.to_string())?;
                    for row in part_rows {
                        let (id, message_id, data) = row.map_err(|error| error.to_string())?;
                        part_data.entry(message_id).or_default().push((id, data));
                    }
                }
                Ok((message_data, part_data))
            }
            None => {
                let mut message_data = HashMap::new();
                for key in ids {
                    let entry = self
                        .messages
                        .get(key)
                        .ok_or_else(|| format!("history message missing from replica: {}", key.1))?;
                    message_data.insert(key.1.clone(), entry.data.clone().unwrap_or_default());
                }
                let wanted = ids
                    .iter()
                    .map(|(_, id)| id.as_str())
                    .collect::<HashSet<_>>();
                let mut part_data: HashMap<String, Vec<(String, String)>> = HashMap::new();
                for ((_, part_id), part) in &self.parts {
                    if wanted.contains(part.message_id.as_str()) {
                        part_data
                            .entry(part.message_id.clone())
                            .or_default()
                            .push((part_id.clone(), part.data.clone().unwrap_or_default()));
                    }
                }
                for entries in part_data.values_mut() {
                    entries.sort_by(|(left, _), (right, _)| left.cmp(right));
                }
                Ok((message_data, part_data))
            }
        }
    }

    fn project_parts(
        &self,
        rows: Vec<(String, Value)>,
        message_id: &str,
        prune_compacted: bool,
        media: MediaMode,
        media_omissions: &mut Vec<MediaOmission>,
    ) -> Result<Vec<Value>, String> {
        let mut parts = Vec::with_capacity(rows.len());
        for (part_id, data) in rows {
            let mut value = row_value(
                data,
                &[
                    ("id", part_id.as_str()),
                    ("sessionID", self.session_id.as_str()),
                    ("messageID", message_id),
                ],
            )?;
            if prune_compacted {
                prune_compacted_part(&mut value);
            }
            if media == MediaMode::Omit {
                omit_media(&mut value, &part_id, media_omissions);
            }
            parts.push(value);
        }
        Ok(parts)
    }

    fn part_rows(
        &self,
        connection: Option<&Connection>,
        message_id: &str,
        tail: Option<usize>,
    ) -> Result<Vec<(String, Value)>, String> {
        match connection {
            Some(connection) => {
                let (sql, parameters) = match tail {
                    Some(limit) => (
                        "SELECT id, data FROM part WHERE message_id = ?1 ORDER BY id DESC LIMIT ?2",
                        vec![
                            SqlValue::Text(message_id.to_string()),
                            SqlValue::Integer(limit as i64),
                        ],
                    ),
                    None => (
                        "SELECT id, data FROM part WHERE message_id = ?1 ORDER BY id",
                        vec![SqlValue::Text(message_id.to_string())],
                    ),
                };
                let mut statement = connection
                    .prepare(sql)
                    .map_err(|error| error.to_string())?;
                let rows = statement
                    .query_map(rusqlite::params_from_iter(parameters), |row| {
                        Ok((row.get::<_, String>(0)?, parse_row_json(row, 1)?))
                    })
                    .map_err(|error| error.to_string())?;
                let mut out = Vec::new();
                for row in rows {
                    out.push(row.map_err(|error| error.to_string())?);
                }
                if tail.is_some() {
                    out.reverse();
                }
                Ok(out)
            }
            None => {
                let mut rows = self
                    .parts
                    .iter()
                    .filter(|(_, part)| part.message_id == message_id)
                    .map(|((_, id), part)| {
                        Ok((
                            id.clone(),
                            parse_data(part.data.as_deref().unwrap_or_default())?,
                        ))
                    })
                    .collect::<Result<Vec<_>, String>>()?;
                rows.sort_by(|(left, _), (right, _)| left.cmp(right));
                if let Some(limit) = tail {
                    if limit < rows.len() {
                        rows = rows[rows.len() - limit..].to_vec();
                    }
                }
                Ok(rows)
            }
        }
    }

    fn part_data_by_id(&self, part_id: &str) -> Result<String, String> {
        match self.connection()? {
            Some(connection) => {
                let mut statement = connection
                    .prepare(
                        "SELECT part.data FROM part JOIN message ON part.message_id = message.id WHERE part.id = ?1 AND message.session_id = ?2",
                    )
                    .map_err(|error| error.to_string())?;
                let mut rows = statement
                    .query(rusqlite::params_from_iter(vec![
                        SqlValue::Text(part_id.to_string()),
                        SqlValue::Text(self.session_id.clone()),
                    ]))
                    .map_err(|error| error.to_string())?;
                match rows.next().map_err(|error| error.to_string())? {
                    Some(row) => row.get::<_, String>(0).map_err(|error| error.to_string()),
                    None => Err(format!("part not found: {part_id}")),
                }
            }
            None => self
                .parts
                .iter()
                .find(|((_, id), _)| id == part_id)
                .map(|(_, part)| part.data.clone().unwrap_or_default())
                .ok_or_else(|| format!("part not found: {part_id}")),
        }
    }

    fn session_exists(&self, connection: Option<&Connection>) -> Result<bool, String> {
        match connection {
            Some(connection) => {
                let mut statement = connection
                    .prepare("SELECT 1 FROM session WHERE id = ?1 LIMIT 1")
                    .map_err(|error| error.to_string())?;
                let mut rows = statement
                    .query(rusqlite::params_from_iter(vec![SqlValue::Text(
                        self.session_id.clone(),
                    )]))
                    .map_err(|error| error.to_string())?;
                Ok(rows.next().map_err(|error| error.to_string())?.is_some())
            }
            None => Ok(true),
        }
    }

    fn project(&self, prune_compacted: bool) -> Result<Vec<Value>, String> {
        if self.database_path.is_some() {
            return self.project_sparse(prune_compacted);
        }
        self.project_cached(prune_compacted)
    }

    fn project_cached(&self, prune_compacted: bool) -> Result<Vec<Value>, String> {
        let mut parts_by_message: BTreeMap<&str, Vec<(&String, &PartEntry)>> = BTreeMap::new();
        for ((_, part_id), part) in &self.parts {
            parts_by_message
                .entry(part.message_id.as_str())
                .or_default()
                .push((part_id, part));
        }
        let mut messages = Vec::with_capacity(self.messages.len());
        for ((_, message_id), message) in &self.messages {
            let info = row_object(
                message.data.as_deref().unwrap_or_default(),
                &[
                    ("id", message_id.as_str()),
                    ("sessionID", self.session_id.as_str()),
                ],
            )?;
            let mut parts = Vec::new();
            if let Some(entries) = parts_by_message.get(message_id.as_str()) {
                let mut entries = entries.clone();
                entries.sort_by(|(left, _), (right, _)| left.cmp(right));
                for (part_id, part) in entries {
                    let mut value = row_object(
                        part.data.as_deref().unwrap_or_default(),
                        &[
                            ("id", part_id.as_str()),
                            ("sessionID", self.session_id.as_str()),
                            ("messageID", part.message_id.as_str()),
                        ],
                    )?;
                    if prune_compacted {
                        prune_compacted_part(&mut value);
                    }
                    parts.push(value);
                }
            }
            messages.push(serde_json::json!({ "info": info, "parts": parts }));
        }
        Ok(messages)
    }

    fn project_sparse(&self, prune_compacted: bool) -> Result<Vec<Value>, String> {
        let connection = self
            .connection()?
            .ok_or_else(|| "history database path is missing".to_string())?;
        let ids = self.messages.keys().rev().cloned().collect::<Vec<_>>();
        let mut messages = Vec::with_capacity(ids.len());
        for page in ids.chunks(50) {
            let mut next = self.read_sparse_page(&connection, page, prune_compacted)?;
            next.extend(messages);
            messages = next;
        }
        Ok(messages)
    }

    fn project_sparse_compacted(&self, mode: &str) -> Result<(Vec<Value>, bool), String> {
        let connection = self
            .connection()?
            .ok_or_else(|| "history database path is missing".to_string())?;
        let ids = self.messages.keys().rev().cloned().collect::<Vec<_>>();
        let mut messages = Vec::with_capacity(ids.len());
        for page in ids.chunks(50) {
            let mut next = self.read_sparse_page(&connection, page, true)?;
            next.extend(messages);
            messages = next;
            let (view, has_remote_compaction, consumed) = scan_compacted(messages.clone(), mode);
            if consumed < messages.len() || page.len() < 50 {
                return Ok((view, has_remote_compaction));
            }
        }
        let (view, has_remote_compaction, _) = scan_compacted(messages, mode);
        Ok((view, has_remote_compaction))
    }

    fn read_sparse_page(
        &self,
        connection: &Connection,
        ids: &[(i64, String)],
        prune_compacted: bool,
    ) -> Result<Vec<Value>, String> {
        let placeholders = ids
            .iter()
            .enumerate()
            .map(|(index, _)| format!("?{}", index + 2))
            .collect::<Vec<_>>()
            .join(", ");
        let parameters = || {
            let mut values = vec![SqlValue::Text(self.session_id.clone())];
            values.extend(ids.iter().map(|(_, id)| SqlValue::Text(id.clone())));
            values
        };
        let mut message_statement = connection
            .prepare(&format!(
                "SELECT id, data FROM message WHERE session_id = ?1 AND id IN ({placeholders})"
            ))
            .map_err(|error| error.to_string())?;
        let message_rows = message_statement
            .query_map(rusqlite::params_from_iter(parameters()), |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|error| error.to_string())?;
        let mut message_data = BTreeMap::new();
        for row in message_rows {
            let (id, data) = row.map_err(|error| error.to_string())?;
            message_data.insert(id, data);
        }

        let mut part_statement = connection
            .prepare(&format!(
                "SELECT id, message_id, data FROM part WHERE session_id = ?1 AND message_id IN ({placeholders})"
            ))
            .map_err(|error| error.to_string())?;
        let part_rows = part_statement
            .query_map(rusqlite::params_from_iter(parameters()), |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })
            .map_err(|error| error.to_string())?;
        let mut part_data: BTreeMap<String, Vec<(String, String)>> = BTreeMap::new();
        for row in part_rows {
            let (id, message_id, data) = row.map_err(|error| error.to_string())?;
            part_data.entry(message_id).or_default().push((id, data));
        }

        let mut messages = Vec::with_capacity(ids.len());
        for (_, message_id) in ids.iter().rev() {
            let data = message_data
                .get(message_id)
                .ok_or_else(|| format!("history message missing from SQLite: {message_id}"))?;
            let info = row_object(
                data,
                &[
                    ("id", message_id.as_str()),
                    ("sessionID", self.session_id.as_str()),
                ],
            )?;
            let mut parts = Vec::new();
            if let Some(entries) = part_data.get(message_id) {
                let mut entries = entries.clone();
                entries.sort_by(|(left, _), (right, _)| left.cmp(right));
                for (part_id, data) in entries {
                    let mut value = row_object(
                        &data,
                        &[
                            ("id", part_id.as_str()),
                            ("sessionID", self.session_id.as_str()),
                            ("messageID", message_id.as_str()),
                        ],
                    )?;
                    if prune_compacted {
                        prune_compacted_part(&mut value);
                    }
                    parts.push(value);
                }
            }
            messages.push(serde_json::json!({ "info": info, "parts": parts }));
        }
        Ok(messages)
    }
    pub fn rebuild(session_id: String, db_path: String) -> Result<Self, String> {
        let read_pool = crate::pool::acquire_read_pool(&db_path);
        let connection = read_pool.checkout()?;
        let mut replica = Self::new(session_id.clone());
        replica.database_path = Some(db_path);
        replica.read_pool = Some(read_pool);
        let mut messages = connection
            .prepare_cached("SELECT id, time_created, time_updated, data FROM message WHERE session_id = ?1 ORDER BY time_created, id")
            .map_err(|error| error.to_string())?;
        let rows = messages
            .query_map([&session_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, i64>(2)?,
                    parse_row_json(row, 3)?,
                ))
            })
            .map_err(|error| error.to_string())?;
        for row in rows {
            let (id, time_created, time_updated, parsed) =
                row.map_err(|error| error.to_string())?;
            replica.upsert_message_parsed(id, time_created, time_updated, &parsed);
        }
        let mut parts = connection
            .prepare_cached("SELECT id, message_id, time_created, time_updated, data FROM part WHERE session_id = ?1 ORDER BY message_id, id")
            .map_err(|error| error.to_string())?;
        let rows = parts
            .query_map([&session_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, i64>(3)?,
                    parse_row_json(row, 4)?,
                ))
            })
            .map_err(|error| error.to_string())?;
        for row in rows {
            let (id, message_id, time_created, time_updated, parsed) =
                row.map_err(|error| error.to_string())?;
            replica.upsert_part_parsed(id, message_id, time_created, time_updated, &parsed);
        }
        Ok(replica)
    }

    pub(crate) fn rebuild_shared(
        session_id: String,
        db_path: String,
    ) -> Result<Arc<Mutex<Self>>, String> {
        let fresh = Self::rebuild(session_id.clone(), db_path.clone())?;
        if crate::pool::is_memory_path(&db_path) {
            return Ok(Arc::new(Mutex::new(fresh)));
        }
        let mut map = shared_replicas()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if map.len() > SHARED_REPLICA_PRUNE_THRESHOLD {
            map.retain(|_, weak| weak.strong_count() > 0);
        }
        let key = (db_path, session_id);
        if let Some(existing) = map.get(&key).and_then(Weak::upgrade) {
            drop(map);
            let mut guard = existing
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            *guard = fresh;
            drop(guard);
            return Ok(existing);
        }
        let shared = Arc::new(Mutex::new(fresh));
        map.insert(key, Arc::downgrade(&shared));
        Ok(shared)
    }

    #[cfg(test)]
    pub(crate) fn read_pool_opened_count(&self) -> Option<usize> {
        self.read_pool.as_ref().map(|pool| pool.opened_count())
    }
}

static SHARED_REPLICAS: OnceLock<Mutex<HashMap<(String, String), Weak<Mutex<HistoryReplica>>>>> =
    OnceLock::new();

fn shared_replicas() -> &'static Mutex<HashMap<(String, String), Weak<Mutex<HistoryReplica>>>> {
    SHARED_REPLICAS.get_or_init(|| Mutex::new(HashMap::new()))
}

struct ShaWriter<'a>(&'a mut Sha256);

impl std::io::Write for ShaWriter<'_> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.update(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn update_canonical_json(hasher: &mut Sha256, value: &Value) {
    match value {
        Value::Null => hasher.update(b"null"),
        Value::Bool(value) => hasher.update(if *value {
            b"true".as_slice()
        } else {
            b"false".as_slice()
        }),
        Value::Number(value) => {
            let _ = serde_json::to_writer(ShaWriter(hasher), value);
        }
        Value::String(value) => {
            let _ = serde_json::to_writer(ShaWriter(hasher), value);
        }
        Value::Array(values) => {
            hasher.update(b"[");
            for (index, item) in values.iter().enumerate() {
                if index > 0 {
                    hasher.update(b",");
                }
                update_canonical_json(hasher, item);
            }
            hasher.update(b"]");
        }
        Value::Object(values) => {
            let mut entries = values.iter().collect::<Vec<_>>();
            entries.sort_by(|(left, _), (right, _)| left.cmp(right));
            hasher.update(b"{");
            for (index, (key, value)) in entries.into_iter().enumerate() {
                if index > 0 {
                    hasher.update(b",");
                }
                let _ = serde_json::to_writer(ShaWriter(hasher), key);
                hasher.update(b":");
                update_canonical_json(hasher, value);
            }
            hasher.update(b"}");
        }
    }
}

pub(crate) fn data_hash_value(value: &Value) -> String {
    let mut hasher = Sha256::new();
    update_canonical_json(&mut hasher, value);
    format!("sha256:{}", hex(&hasher.finalize()))
}

#[cfg_attr(not(test), allow(dead_code))]
fn canonical_data(data: &str) -> Result<String, String> {
    let value: Value =
        serde_json::from_str(data).map_err(|error| format!("invalid history JSON: {error}"))?;
    Ok(canonical_json(&value))
}

fn data_hash(canonical: &str) -> String {
    format!("sha256:{}", hex(&Sha256::digest(canonical.as_bytes())))
}

fn row_object(data: &str, ids: &[(&str, &str)]) -> Result<Value, String> {
    row_value(parse_data(data)?, ids)
}

fn row_value(mut value: Value, ids: &[(&str, &str)]) -> Result<Value, String> {
    let object = value
        .as_object_mut()
        .ok_or_else(|| "history row data must be a JSON object".to_string())?;
    for (key, id) in ids {
        object.insert((*key).to_string(), Value::String((*id).to_string()));
    }
    Ok(value)
}

/// Splice `ids` onto the front of a raw JSON object string without parsing it.
/// Everything after the leading `{` is preserved verbatim, so parity with the
/// object face holds by construction (no number/unicode normalization).
fn push_raw_object(out: &mut String, data: &str, ids: &[(&str, &str)]) -> Result<(), String> {
    let trimmed = data.trim_start();
    if !trimmed.starts_with('{') {
        return Err("history row data must be a JSON object".to_string());
    }
    out.push('{');
    for (key, id) in ids {
        out.push_str(&serde_json::to_string(key).map_err(|error| error.to_string())?);
        out.push(':');
        out.push_str(&serde_json::to_string(id).map_err(|error| error.to_string())?);
        out.push(',');
    }
    let rest = &trimmed[1..];
    if rest.trim_start().starts_with('}') {
        out.pop();
    }
    out.push_str(rest);
    Ok(())
}

/// Test-only convenience wrapper: allocate a fresh string per object.
/// Production paths write straight into the page buffer via [`push_raw_object`].
#[cfg(test)]
fn project_raw_object(data: &str, ids: &[(&str, &str)]) -> Result<String, String> {
    let mut out = String::new();
    push_raw_object(&mut out, data, ids)?;
    Ok(out)
}

fn parse_data(data: &str) -> Result<Value, String> {
    serde_json::from_str(data).map_err(|error| format!("invalid history JSON: {error}"))
}

/// Parse a JSON TEXT column from the borrowed row bytes. `row.get::<_, String>`
/// copies the whole value into a fresh `String` (and validates UTF-8) before we
/// hand it to `serde_json`; parsing from the borrowed slice skips that extra
/// copy for multi-MB part rows.
fn parse_row_json(row: &rusqlite::Row<'_>, index: usize) -> rusqlite::Result<Value> {
    let bytes = row.get_ref(index)?.as_bytes()?;
    serde_json::from_slice(bytes).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(
            index,
            rusqlite::types::Type::Text,
            Box::new(error),
        )
    })
}

fn prune_compacted_part(part: &mut Value) {
    if part.get("type").and_then(Value::as_str) != Some("tool") {
        return;
    }
    let Some(state) = part.get_mut("state").and_then(Value::as_object_mut) else {
        return;
    };
    let compacted = state.get("time").and_then(|time| time.get("compacted"));
    if !matches!(compacted, Some(value) if !value.is_null()) {
        return;
    }
    state.insert(
        "output".to_string(),
        Value::String(CLEARED_TOOL_OUTPUT.to_string()),
    );
    state.remove("attachments");
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum MediaMode {
    Full,
    Omit,
}

impl MediaMode {
    fn parse(value: Option<&str>) -> Result<Self, String> {
        match value {
            None | Some("full") => Ok(MediaMode::Full),
            Some("omit") => Ok(MediaMode::Omit),
            Some(other) => Err(format!("invalid media mode: {other}")),
        }
    }
}

/// MIME type from a `data:<mime>[;...],<payload>` URL, if it declares one.
fn data_url_mime(url: &str) -> Option<String> {
    let rest = url.strip_prefix("data:")?;
    let end = rest.find(|c| c == ';' || c == ',').unwrap_or(rest.len());
    let mime = &rest[..end];
    (!mime.is_empty()).then(|| mime.to_string())
}

/// Replace `data:` media URLs with stable placeholders and record the omitted
/// bytes in the sidecar. Non-`data:` URLs are references already and stay put.
fn omit_media(part: &mut Value, part_id: &str, media_omissions: &mut Vec<MediaOmission>) {
    match part.get("type").and_then(Value::as_str) {
        Some("file") => {
            let Some(url) = part.get("url").and_then(Value::as_str) else {
                return;
            };
            if !url.starts_with("data:") {
                return;
            }
            let mime = part
                .get("mime")
                .and_then(Value::as_str)
                .map(str::to_string)
                .or_else(|| data_url_mime(url))
                .unwrap_or_default();
            let filename = part.get("filename").and_then(Value::as_str).map(str::to_string);
            let bytes = url.len() as u32;
            let placeholder = format!("chimera-media://omitted/{part_id}/self");
            if let Some(object) = part.as_object_mut() {
                object.insert("url".to_string(), Value::String(placeholder));
            }
            media_omissions.push(MediaOmission {
                part_id: part_id.to_string(),
                attachment_index: None,
                mime,
                bytes,
                filename,
            });
        }
        Some("tool") => {
            let Some(state) = part.get_mut("state").and_then(Value::as_object_mut) else {
                return;
            };
            if state.get("status").and_then(Value::as_str) != Some("completed") {
                return;
            }
            let Some(attachments) = state.get_mut("attachments").and_then(Value::as_array_mut) else {
                return;
            };
            for (index, attachment) in attachments.iter_mut().enumerate() {
                let Some(url) = attachment.get("url").and_then(Value::as_str) else {
                    continue;
                };
                if !url.starts_with("data:") {
                    continue;
                }
                let mime = attachment
                    .get("mime")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .or_else(|| data_url_mime(url))
                    .unwrap_or_default();
                let filename = attachment
                    .get("filename")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                let bytes = url.len() as u32;
                let placeholder = format!("chimera-media://omitted/{part_id}/{index}");
                if let Some(object) = attachment.as_object_mut() {
                    object.insert("url".to_string(), Value::String(placeholder));
                }
                media_omissions.push(MediaOmission {
                    part_id: part_id.to_string(),
                    attachment_index: Some(index as u32),
                    mime,
                    bytes,
                    filename,
                });
            }
        }
        _ => {}
    }
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64().map(|value| value != 0.0).unwrap_or(true),
        Value::String(value) => !value.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// Mirrors the wire-renderer replay exception: an aborted assistant whose error is
/// `MessageAbortedError` is still replayable when it carries real content, i.e. at
/// least one part that is neither `step-start` nor `reasoning`.
fn is_replayable_aborted(error: &Value, parts: &[Value]) -> bool {
    error.get("name").and_then(Value::as_str) == Some("MessageAbortedError")
        && parts.iter().any(|part| {
            !matches!(
                part.get("type").and_then(Value::as_str),
                Some("step-start") | Some("reasoning")
            )
        })
}

fn message_id(message: &Value) -> Option<&str> {
    message.get("info")?.get("id")?.as_str()
}

fn message_role(message: &Value) -> Option<&str> {
    message.get("info")?.get("role")?.as_str()
}

fn message_parts(message: &Value) -> &[Value] {
    message
        .get("parts")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
}

fn is_compaction_part(part: &Value) -> bool {
    part.get("type").and_then(Value::as_str) == Some("compaction")
}

fn first_compaction_part(message: &Value) -> Option<&Value> {
    message_parts(message)
        .iter()
        .find(|part| is_compaction_part(part))
}

fn message_has_remote_compaction(message: &Value) -> bool {
    message_parts(message)
        .iter()
        .any(|part| is_compaction_part(part) && part.get("remote").is_some())
}

fn message_has_tail_compaction(message: &Value) -> bool {
    message_parts(message)
        .iter()
        .any(|part| is_compaction_part(part) && part.get("tail_start_id").is_some())
}

fn first_tail_compaction_part(message: &Value) -> Option<&Value> {
    message_parts(message)
        .iter()
        .find(|part| is_compaction_part(part) && part.get("tail_start_id").is_some())
}

/// Port of `scanCompacted` from `packages/chimera/src/session/message-v2.ts`.
///
/// `messages` is the chronological (ascending) projection; the boundary walk
/// consumes it newest-first and returns the chronological view plus whether a
/// remote compaction part appeared inside the consumed prefix.
fn scan_compacted(messages: Vec<Value>, mode: &str) -> (Vec<Value>, bool, usize) {
    let mut consumed = 0;
    let mut result: Vec<Value> = Vec::new();
    let mut completed: BTreeMap<String, String> = BTreeMap::new();
    let mut skipped: BTreeSet<String> = BTreeSet::new();
    let mut has_remote_compaction = false;
    let mut retain: Option<String> = None;
    for message in messages.iter().rev() {
        consumed += 1;
        if !has_remote_compaction && message_has_remote_compaction(message) {
            has_remote_compaction = true;
        }
        result.push(message.clone());
        if let Some(retain_id) = &retain {
            if message_id(message) == Some(retain_id.as_str()) {
                break;
            }
            continue;
        }
        let Some(id) = message_id(message).map(str::to_string) else {
            continue;
        };
        let completed_summary = completed.get(&id).cloned();
        if message_role(message) == Some("user") {
            if let Some(completed_summary) = completed_summary {
                let Some(part) = first_compaction_part(message) else {
                    continue;
                };
                if mode == "text" && part.get("remote").map(truthy).unwrap_or(false) {
                    skipped.insert(id.clone());
                    skipped.insert(completed_summary);
                    continue;
                }
                let tail = part.get("tail_start_id").cloned().unwrap_or(Value::Null);
                if !truthy(&tail) {
                    break;
                }
                let tail_id = tail.as_str().unwrap_or_default().to_string();
                retain = Some(tail_id.clone());
                if id == tail_id {
                    break;
                }
                continue;
            }
        }
        if message_role(message) == Some("assistant") {
            let info = &message["info"];
            if truthy(&info["summary"])
                && truthy(&info["finish"])
                && (!truthy(&info["error"])
                    || is_replayable_aborted(&info["error"], message_parts(message)))
            {
                if let (Some(parent), Some(assistant_id)) =
                    (info["parentID"].as_str(), info["id"].as_str())
                {
                    completed.insert(parent.to_string(), assistant_id.to_string());
                }
            }
        }
    }
    result.reverse();
    let filtered = if skipped.is_empty() {
        result
    } else {
        result
            .into_iter()
            .filter(|message| {
                message_id(message)
                    .map(|id| !skipped.contains(id))
                    .unwrap_or(true)
            })
            .collect()
    };
    let compaction_index = filtered.iter().rposition(|message| {
        message_role(message) == Some("user") && message_has_tail_compaction(message)
    });
    let mut messages = filtered;
    if let Some(compaction_index) = compaction_index {
        let summary_index = messages
            .iter()
            .enumerate()
            .find(|(index, message)| {
                *index > compaction_index
                    && message_role(message) == Some("assistant")
                    && truthy(&message["info"]["summary"])
                    && message["info"]["parentID"] == messages[compaction_index]["info"]["id"]
            })
            .map(|(index, _)| index);
        let tail_id = first_tail_compaction_part(&messages[compaction_index])
            .and_then(|part| part.get("tail_start_id"))
            .filter(|tail| truthy(tail))
            .and_then(Value::as_str)
            .map(str::to_string);
        let tail_index = tail_id.and_then(|tail_id| {
            messages
                .iter()
                .position(|message| message_id(message) == Some(tail_id.as_str()))
        });
        if let (Some(summary_index), Some(tail_index)) = (summary_index, tail_index) {
            if tail_index < compaction_index && summary_index > compaction_index {
                let mut reordered = Vec::with_capacity(messages.len());
                reordered.extend_from_slice(&messages[compaction_index..=summary_index]);
                reordered.extend_from_slice(&messages[tail_index..compaction_index]);
                reordered.extend_from_slice(&messages[summary_index + 1..]);
                messages = reordered;
            }
        }
    }
    (messages, has_remote_compaction, consumed)
}

pub(crate) fn canonical_json(value: &Value) -> String {
    match value {
        Value::Null => "null".to_string(),
        Value::Bool(value) => value.to_string(),
        Value::Number(value) => value.to_string(),
        Value::String(value) => serde_json::to_string(value).unwrap_or_default(),
        Value::Array(values) => format!(
            "[{}]",
            values
                .iter()
                .map(canonical_json)
                .collect::<Vec<_>>()
                .join(",")
        ),
        Value::Object(values) => {
            let mut entries = values.iter().collect::<Vec<_>>();
            entries.sort_by(|(left, _), (right, _)| left.cmp(right));
            format!(
                "{{{}}}",
                entries
                    .into_iter()
                    .map(|(key, value)| format!(
                        "{}:{}",
                        serde_json::to_string(key).unwrap_or_default(),
                        canonical_json(value)
                    ))
                    .collect::<Vec<_>>()
                    .join(",")
            )
        }
    }
}

fn write_field(hasher: &mut Sha256, value: &[u8]) {
    hasher.update((value.len() as u64).to_le_bytes());
    hasher.update(value);
}

fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut output = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        output.push(DIGITS[(byte >> 4) as usize] as char);
        output.push(DIGITS[(byte & 0x0f) as usize] as char);
    }
    output
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn message(id: &str, created: i64, updated: i64, data: &str) -> HistoryMessageInput {
        HistoryMessageInput {
            id: id.to_string(),
            time_created: created,
            time_updated: updated,
            data: data.to_string(),
            event_id: None,
            event_data: None,
        }
    }

    fn part(id: &str, message_id: &str, updated: i64, data: &str) -> HistoryPartInput {
        HistoryPartInput {
            id: id.to_string(),
            message_id: message_id.to_string(),
            time_created: updated,
            time_updated: updated,
            data: data.to_string(),
            event_id: None,
            event_data: None,
        }
    }

    #[test]
    fn history_hash_is_stable_for_json_key_order_and_incremental_updates() {
        let mut history = HistoryReplica::new("ses_test".to_string());
        history
            .upsert_message(message("msg_a", 1, 1, r#"{"role":"user","z":1,"a":2}"#))
            .unwrap();
        let first = history.history_hash();
        history
            .upsert_message(message("msg_a", 1, 1, r#"{"a":2,"role":"user","z":1}"#))
            .unwrap();
        assert_eq!(history.history_hash(), first);
        history
            .upsert_part(part(
                "prt_a",
                "msg_a",
                2,
                r#"{"type":"text","text":"你好"}"#,
            ))
            .unwrap();
        assert_ne!(history.history_hash(), first);
        let second = history.history_hash();
        history
            .upsert_part(part(
                "prt_a",
                "msg_a",
                2,
                r#"{"text":"你好","type":"text"}"#,
            ))
            .unwrap();
        assert_eq!(history.history_hash(), second);
        assert!(history.remove_part("prt_a"));
        assert_eq!(history.history_hash(), first);
        assert!(history.remove_message("msg_a"));
        assert_eq!(history.counts().messages, 0);
        assert_eq!(history.counts().parts, 0);
    }

    #[test]
    fn rebuild_reads_existing_sqlite_rows_without_writing() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!("chimera-history-{nonce}.db"));
        {
            let connection = Connection::open(&path).unwrap();
            connection
                .execute_batch(
"CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
                     CREATE TABLE part (id TEXT, session_id TEXT, message_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);",
                )
                .unwrap();
            connection
                .execute(
                    "INSERT INTO message VALUES ('msg_a','ses_test',1,2,?1)",
                    [r#"{"role":"user"}"#],
                )
                .unwrap();
            connection
                .execute(
                    "INSERT INTO part VALUES ('prt_a','ses_test','msg_a',2,2,?1)",
                    [r#"{"type":"text"}"#],
                )
                .unwrap();
        }
        let history =
            HistoryReplica::rebuild("ses_test".to_string(), path.to_string_lossy().into_owned())
                .unwrap();
        assert_eq!(history.counts().messages, 1);
        assert_eq!(history.counts().parts, 1);
        assert!(history.history_hash().starts_with("hh1:"));
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn canonical_json_sorts_objects_recursively() {
        let value = json!({"z":1,"a":{"z":2,"b":3}});
        assert_eq!(canonical_json(&value), r#"{"a":{"b":3,"z":2},"z":1}"#);
    }
    fn message_with_events(
        id: &str,
        created: i64,
        data: &str,
        event_id: &str,
        event_data: &str,
    ) -> HistoryMessageInput {
        HistoryMessageInput {
            id: id.to_string(),
            time_created: created,
            time_updated: created,
            data: data.to_string(),
            event_id: Some(event_id.to_string()),
            event_data: Some(event_data.to_string()),
        }
    }

    #[test]
    fn view_projects_ordered_rows_and_canonical_ids() {
        let mut history = HistoryReplica::new("ses_test".to_string());
        history
            .upsert_message(message("msg_b", 2, 2, r#"{"role":"assistant"}"#))
            .unwrap();
        history
            .upsert_message(message(
                "msg_a",
                1,
                1,
                r#"{"role":"user","id":"bogus","sessionID":"bogus"}"#,
            ))
            .unwrap();
        history
            .upsert_part(part("prt_z", "msg_a", 3, r#"{"type":"text","text":"z"}"#))
            .unwrap();
        history
            .upsert_part(part(
                "prt_a",
                "msg_a",
                9,
                r#"{"type":"text","text":"你好","messageID":"bogus"}"#,
            ))
            .unwrap();
        history
            .upsert_part(part("prt_m", "msg_b", 1, r#"{"type":"text","text":"m"}"#))
            .unwrap();

        let hash = history.history_hash();
        let view = history.view(Some(&hash)).unwrap();
        assert_eq!(view.history_hash, hash);
        let value: Value = serde_json::from_str(&view.json).unwrap();
        let rows = value.as_array().unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["info"]["id"], "msg_a");
        assert_eq!(rows[0]["info"]["sessionID"], "ses_test");
        assert_eq!(rows[0]["info"]["role"], "user");
        assert_eq!(rows[1]["info"]["id"], "msg_b");
        assert_eq!(rows[1]["info"]["sessionID"], "ses_test");

        let part_ids = rows[0]["parts"]
            .as_array()
            .unwrap()
            .iter()
            .map(|part| part["id"].as_str().unwrap())
            .collect::<Vec<_>>();
        assert_eq!(part_ids, vec!["prt_a", "prt_z"]);
        assert_eq!(rows[0]["parts"][0]["messageID"], "msg_a");
        assert_eq!(rows[0]["parts"][0]["sessionID"], "ses_test");
        assert_eq!(rows[0]["parts"][0]["text"], "你好");
        assert_eq!(rows[1]["parts"][0]["id"], "prt_m");
        assert_eq!(rows[1]["parts"][0]["messageID"], "msg_b");
    }

    #[test]
    fn view_rejects_stale_expected_hash() {
        let mut history = HistoryReplica::new("ses_test".to_string());
        history
            .upsert_message(message("msg_a", 1, 1, r#"{"role":"user"}"#))
            .unwrap();
        let hash = history.history_hash();
        assert!(history.view(Some(&hash)).is_ok());
        history
            .upsert_part(part("prt_a", "msg_a", 2, r#"{"type":"text","text":"hi"}"#))
            .unwrap();
        let error = history.view(Some(&hash)).unwrap_err();
        assert!(error.contains("revision conflict"));
        assert!(history.view(None).is_ok());
    }

    #[test]
    fn view_reflects_removals() {
        let mut history = HistoryReplica::new("ses_test".to_string());
        history
            .upsert_message(message("msg_a", 1, 1, r#"{"role":"user"}"#))
            .unwrap();
        history
            .upsert_part(part("prt_a", "msg_a", 2, r#"{"type":"text","text":"hi"}"#))
            .unwrap();
        history
            .upsert_part(part("prt_b", "msg_a", 3, r#"{"type":"text","text":"yo"}"#))
            .unwrap();
        assert!(history.remove_part("prt_a"));
        let value: Value = serde_json::from_str(&history.view(None).unwrap().json).unwrap();
        let parts = value[0]["parts"].as_array().unwrap();
        assert_eq!(parts.len(), 1);
        assert_eq!(parts[0]["id"], "prt_b");
        assert!(history.remove_message("msg_a"));
        let empty = history.view(None).unwrap();
        assert_eq!(empty.json, "[]");
        assert_eq!(empty.history_hash, history.history_hash());
    }

    #[test]
    fn view_does_not_leak_event_fields() {
        let mut history = HistoryReplica::new("ses_test".to_string());
        history
            .upsert_message(message_with_events(
                "msg_a",
                1,
                r#"{"role":"user"}"#,
                "evt_msg_secret",
                r#"{"secret":"msg-event"}"#,
            ))
            .unwrap();
        let mut part_input = part("prt_a", "msg_a", 2, r#"{"type":"text","text":"hi"}"#);
        part_input.event_id = Some("evt_part_secret".to_string());
        part_input.event_data = Some(r#"{"secret":"part-event"}"#.to_string());
        history.upsert_part(part_input).unwrap();

        let mut plain = HistoryReplica::new("ses_test".to_string());
        plain
            .upsert_message(message("msg_a", 1, 1, r#"{"role":"user"}"#))
            .unwrap();
        plain
            .upsert_part(part("prt_a", "msg_a", 2, r#"{"type":"text","text":"hi"}"#))
            .unwrap();
        assert_eq!(history.history_hash(), plain.history_hash());

        let view = history.view(None).unwrap();
        assert_eq!(view.history_hash, plain.history_hash());
        for needle in [
            "evt_msg_secret",
            "msg-event",
            "evt_part_secret",
            "part-event",
        ] {
            assert!(!view.json.contains(needle), "view leaked {needle}");
        }
    }
    fn ids(json: &str) -> Vec<String> {
        serde_json::from_str::<Value>(json)
            .unwrap()
            .as_array()
            .unwrap()
            .iter()
            .map(|message| message["info"]["id"].as_str().unwrap().to_string())
            .collect()
    }

    #[test]
    fn compaction_view_reorders_bounded_reads_prefix() {
        let mut history = HistoryReplica::new("ses_test".to_string());
        history
            .upsert_message(message("msg_u1", 1, 1, r#"{"role":"user"}"#))
            .unwrap();
        history
            .upsert_message(message("msg_a1", 2, 2, r#"{"role":"assistant"}"#))
            .unwrap();
        history
            .upsert_message(message("msg_ut", 3, 3, r#"{"role":"user"}"#))
            .unwrap();
        history
            .upsert_message(message("msg_at", 4, 4, r#"{"role":"assistant"}"#))
            .unwrap();
        history
            .upsert_message(message("msg_uc", 5, 5, r#"{"role":"user"}"#))
            .unwrap();
        history
            .upsert_message(message(
                "msg_s",
                6,
                6,
                r#"{"role":"assistant","summary":"done","finish":"stop","parentID":"msg_uc"}"#,
            ))
            .unwrap();
        history
            .upsert_part(part(
                "prt_c",
                "msg_uc",
                5,
                r#"{"type":"compaction","auto":false,"tail_start_id":"msg_ut"}"#,
            ))
            .unwrap();

        let view = history.compaction_view("local", None).unwrap();
        assert!(!view.has_remote_compaction);
        assert_eq!(ids(&view.json), vec!["msg_uc", "msg_s", "msg_ut", "msg_at"]);
    }

    fn compaction_fixture(summary: &str, summary_parts: &[(&str, &str)]) -> HistoryReplica {
        let mut history = HistoryReplica::new("ses_test".to_string());
        for (id, created, data) in [
            ("msg_u1", 1, r#"{"role":"user"}"#),
            ("msg_a1", 2, r#"{"role":"assistant"}"#),
            ("msg_uc", 3, r#"{"role":"user"}"#),
            ("msg_s", 4, summary),
        ] {
            history
                .upsert_message(message(id, created, created, data))
                .unwrap();
        }
        history
            .upsert_part(part(
                "prt_c",
                "msg_uc",
                3,
                r#"{"type":"compaction","auto":false}"#,
            ))
            .unwrap();
        for (id, data) in summary_parts {
            history.upsert_part(part(id, "msg_s", 4, data)).unwrap();
        }
        history
    }

    #[test]
    fn compaction_view_accepts_aborted_summary_with_content() {
        let mut history = HistoryReplica::new("ses_test".to_string());
        history
            .upsert_message(message("msg_u1", 1, 1, r#"{"role":"user"}"#))
            .unwrap();
        history
            .upsert_message(message("msg_a1", 2, 2, r#"{"role":"assistant"}"#))
            .unwrap();
        history
            .upsert_message(message("msg_ut", 3, 3, r#"{"role":"user"}"#))
            .unwrap();
        history
            .upsert_message(message("msg_at", 4, 4, r#"{"role":"assistant"}"#))
            .unwrap();
        history
            .upsert_message(message("msg_uc", 5, 5, r#"{"role":"user"}"#))
            .unwrap();
        history
            .upsert_message(message(
                "msg_s",
                6,
                6,
                r#"{"role":"assistant","summary":"done","finish":"stop","parentID":"msg_uc","error":{"name":"MessageAbortedError","data":{"message":"Aborted"}}}"#,
            ))
            .unwrap();
        history
            .upsert_part(part(
                "prt_c",
                "msg_uc",
                5,
                r#"{"type":"compaction","auto":false,"tail_start_id":"msg_ut"}"#,
            ))
            .unwrap();
        history
            .upsert_part(part(
                "prt_s",
                "msg_s",
                6,
                r#"{"type":"text","text":"summary text"}"#,
            ))
            .unwrap();

        let view = history.compaction_view("local", None).unwrap();
        assert!(!view.has_remote_compaction);
        assert_eq!(ids(&view.json), vec!["msg_uc", "msg_s", "msg_ut", "msg_at"]);
    }

    #[test]
    fn compaction_view_rejects_aborted_summary_without_content() {
        let history = compaction_fixture(
            r#"{"role":"assistant","summary":"done","finish":"stop","parentID":"msg_uc","error":{"name":"MessageAbortedError","data":{"message":"Aborted"}}}"#,
            &[
                ("prt_s1", r#"{"type":"step-start"}"#),
                ("prt_s2", r#"{"type":"reasoning","text":"thinking"}"#),
            ],
        );

        let view = history.compaction_view("local", None).unwrap();
        assert_eq!(ids(&view.json), vec!["msg_u1", "msg_a1", "msg_uc", "msg_s"]);
    }

    #[test]
    fn compaction_view_rejects_non_abort_error_summary() {
        let history = compaction_fixture(
            r#"{"role":"assistant","summary":"done","finish":"stop","parentID":"msg_uc","error":{"name":"APIError","data":{"message":"boom"}}}"#,
            &[("prt_s", r#"{"type":"text","text":"summary text"}"#)],
        );

        let view = history.compaction_view("local", None).unwrap();
        assert_eq!(ids(&view.json), vec!["msg_u1", "msg_a1", "msg_uc", "msg_s"]);
    }

    #[test]
    fn compaction_view_rejects_aborted_summary_without_finish() {
        let history = compaction_fixture(
            r#"{"role":"assistant","summary":"done","parentID":"msg_uc","error":{"name":"MessageAbortedError","data":{"message":"Aborted"}}}"#,
            &[("prt_s", r#"{"type":"text","text":"summary text"}"#)],
        );

        let view = history.compaction_view("local", None).unwrap();
        assert_eq!(ids(&view.json), vec!["msg_u1", "msg_a1", "msg_uc", "msg_s"]);
    }

    #[test]
    fn compaction_view_text_mode_skips_remote_pair_and_reads_pre_history() {
        let mut history = HistoryReplica::new("ses_test".to_string());
        history
            .upsert_message(message("msg_u1", 1, 1, r#"{"role":"user"}"#))
            .unwrap();
        history
            .upsert_message(message("msg_a1", 2, 2, r#"{"role":"assistant"}"#))
            .unwrap();
        history
            .upsert_message(message("msg_ur", 3, 3, r#"{"role":"user"}"#))
            .unwrap();
        history
            .upsert_message(message(
                "msg_sr",
                4,
                4,
                r#"{"role":"assistant","summary":"remote","finish":"stop","parentID":"msg_ur"}"#,
            ))
            .unwrap();
        history
            .upsert_message(message("msg_u2", 5, 5, r#"{"role":"user"}"#))
            .unwrap();
        history
            .upsert_message(message("msg_a2", 6, 6, r#"{"role":"assistant"}"#))
            .unwrap();
        history
            .upsert_part(part(
                "prt_r",
                "msg_ur",
                3,
                r#"{"type":"compaction","auto":false,"remote":{"modelID":"m"}}"#,
            ))
            .unwrap();

        let view = history.compaction_view("text", None).unwrap();
        assert!(view.has_remote_compaction);
        assert_eq!(
            ids(&view.json),
            vec!["msg_u1", "msg_a1", "msg_u2", "msg_a2"]
        );
    }

    #[test]
    fn compaction_view_prunes_compacted_tool_parts_only() {
        let mut history = HistoryReplica::new("ses_test".to_string());
        history
            .upsert_message(message("msg_u", 1, 1, r#"{"role":"user"}"#))
            .unwrap();
        history
            .upsert_part(part(
                "prt_a",
                "msg_u",
                2,
                r#"{"type":"tool","tool":"bash","state":{"status":"completed","input":{},"output":"SECRET","title":"t","metadata":{},"time":{"start":1,"end":2,"compacted":5},"attachments":[{"id":"file_1","type":"file"}]}}"#,
            ))
            .unwrap();
        history
            .upsert_part(part(
                "prt_b",
                "msg_u",
                3,
                r#"{"type":"tool","tool":"bash","state":{"status":"completed","input":{},"output":"FRESH","title":"t","metadata":{},"time":{"start":1,"end":2},"attachments":[{"id":"file_2","type":"file"}]}}"#,
            ))
            .unwrap();

        let view = history.compaction_view("local", None).unwrap();
        let value: Value = serde_json::from_str(&view.json).unwrap();
        let parts = value[0]["parts"].as_array().unwrap();
        assert_eq!(parts[0]["id"], "prt_a");
        assert_eq!(parts[0]["state"]["output"], CLEARED_TOOL_OUTPUT);
        assert!(parts[0]["state"].get("attachments").is_none());
        assert_eq!(parts[1]["id"], "prt_b");
        assert_eq!(parts[1]["state"]["output"], "FRESH");
        assert!(parts[1]["state"].get("attachments").is_some());

        let plain: Value = serde_json::from_str(&history.view(None).unwrap().json).unwrap();
        assert_eq!(plain[0]["parts"][0]["state"]["output"], "SECRET");
        assert!(plain[0]["parts"][0]["state"].get("attachments").is_some());
    }

    #[test]
    fn compaction_view_rejects_stale_hash_and_invalid_mode() {
        let mut history = HistoryReplica::new("ses_test".to_string());
        history
            .upsert_message(message("msg_a", 1, 1, r#"{"role":"user"}"#))
            .unwrap();
        let hash = history.history_hash();
        assert!(history.compaction_view("local", Some(&hash)).is_ok());
        history
            .upsert_part(part("prt_a", "msg_a", 2, r#"{"type":"text","text":"hi"}"#))
            .unwrap();
        let error = history.compaction_view("local", Some(&hash)).unwrap_err();
        assert!(error.contains("revision conflict"));
        let error = history.compaction_view("bogus", None).unwrap_err();
        assert!(error.contains("invalid compaction view mode"));
    }

    #[test]
    fn compaction_view_without_compaction_keeps_chronological_order() {
        let mut history = HistoryReplica::new("ses_test".to_string());
        history
            .upsert_message(message("msg_c", 3, 3, r#"{"role":"user"}"#))
            .unwrap();
        history
            .upsert_message(message("msg_a", 1, 1, r#"{"role":"user"}"#))
            .unwrap();
        history
            .upsert_message(message("msg_b", 2, 2, r#"{"role":"user"}"#))
            .unwrap();

        let view = history.compaction_view("local", None).unwrap();
        assert!(!view.has_remote_compaction);
        assert_eq!(ids(&view.json), vec!["msg_a", "msg_b", "msg_c"]);
    }

    fn reader_options(media: Option<&str>, prune_compacted: bool) -> ReaderPageOptions {
        ReaderPageOptions {
            limit: 50,
            before: None,
            prune_compacted,
            media: media.map(str::to_string),
            probe_session: false,
            hydrate_batch: None,
        }
    }

    fn media_history() -> HistoryReplica {
        let mut history = HistoryReplica::new("ses_test".to_string());
        history
            .upsert_message(message("msg_a", 1, 1, r#"{"role":"user"}"#))
            .unwrap();
        history
            .upsert_part(part(
                "prt_file",
                "msg_a",
                2,
                r#"{"type":"file","mime":"image/png","filename":"test.png","url":"data:image/png;base64,AAAA"}"#,
            ))
            .unwrap();
        history
            .upsert_part(part(
                "prt_tool_compact",
                "msg_a",
                3,
                r#"{"type":"tool","tool":"bash","state":{"status":"completed","output":"SECRET","input":{},"title":"t","metadata":{},"time":{"start":1,"end":2,"compacted":5},"attachments":[{"type":"file","mime":"image/png","url":"data:image/png;base64,AA=="}]}}"#,
            ))
            .unwrap();
        history
            .upsert_part(part(
                "prt_tool_fresh",
                "msg_a",
                4,
                r#"{"type":"tool","tool":"bash","state":{"status":"completed","output":"FRESH","input":{},"title":"t","metadata":{},"time":{"start":1,"end":2},"attachments":[{"type":"file","mime":"image/jpeg","url":"data:image/jpeg;base64,BB=="}]}}"#,
            ))
            .unwrap();
        history
    }

    fn find_part<'a>(parts: &'a [Value], id: &str) -> &'a Value {
        parts
            .iter()
            .find(|part| part["id"] == Value::String(id.to_string()))
            .unwrap_or_else(|| panic!("missing part {id}"))
    }

    #[test]
    fn reader_page_full_media_keeps_payload_and_prune_clears_compacted_tool() {
        let history = media_history();
        let page = history.read_page(&reader_options(None, false)).unwrap();
        assert!(!page.more);
        assert!(page.media.is_empty());
        let parts = &page.items[0].parts;
        assert_eq!(
            find_part(parts, "prt_file")["url"],
            "data:image/png;base64,AAAA"
        );
        let compacted = find_part(parts, "prt_tool_compact");
        assert_eq!(compacted["state"]["output"], "SECRET");
        assert!(compacted["state"].get("attachments").is_some());

        let pruned = history.read_page(&reader_options(None, true)).unwrap();
        assert!(pruned.media.is_empty());
        let parts = &pruned.items[0].parts;
        assert_eq!(
            find_part(parts, "prt_file")["url"],
            "data:image/png;base64,AAAA"
        );
        let compacted = find_part(parts, "prt_tool_compact");
        assert_eq!(compacted["state"]["output"], CLEARED_TOOL_OUTPUT);
        assert!(compacted["state"].get("attachments").is_none());
        let fresh = find_part(parts, "prt_tool_fresh");
        assert_eq!(fresh["state"]["output"], "FRESH");
        assert!(fresh["state"].get("attachments").is_some());
    }

    #[test]
    fn reader_page_omit_media_replaces_data_urls_and_reports_sidecar() {
        let history = media_history();
        let page = history.read_page(&reader_options(Some("omit"), false)).unwrap();
        let parts = &page.items[0].parts;
        assert_eq!(
            find_part(parts, "prt_file")["url"],
            "chimera-media://omitted/prt_file/self"
        );
        let compacted = find_part(parts, "prt_tool_compact");
        assert_eq!(compacted["state"]["output"], "SECRET");
        assert_eq!(
            compacted["state"]["attachments"][0]["url"],
            "chimera-media://omitted/prt_tool_compact/0"
        );
        let fresh = find_part(parts, "prt_tool_fresh");
        assert_eq!(
            fresh["state"]["attachments"][0]["url"],
            "chimera-media://omitted/prt_tool_fresh/0"
        );
        assert_eq!(page.media.len(), 3);
        let file = page
            .media
            .iter()
            .find(|entry| entry.part_id == "prt_file")
            .unwrap();
        assert_eq!(file.attachment_index, None);
        assert_eq!(file.mime, "image/png");
        assert_eq!(file.filename.as_deref(), Some("test.png"));
        assert_eq!(file.bytes, "data:image/png;base64,AAAA".len() as u32);
        let attachment = page
            .media
            .iter()
            .find(|entry| entry.part_id == "prt_tool_compact")
            .unwrap();
        assert_eq!(attachment.attachment_index, Some(0));
        assert_eq!(attachment.mime, "image/png");
    }

    #[test]
    fn reader_page_omit_with_prune_skips_removed_attachments() {
        let history = media_history();
        let page = history.read_page(&reader_options(Some("omit"), true)).unwrap();
        let parts = &page.items[0].parts;
        let compacted = find_part(parts, "prt_tool_compact");
        assert_eq!(compacted["state"]["output"], CLEARED_TOOL_OUTPUT);
        assert!(compacted["state"].get("attachments").is_none());
        assert_eq!(page.media.len(), 2);
        assert!(page.media.iter().all(|entry| entry.part_id != "prt_tool_compact"));
    }

    #[test]
    fn reader_page_rejects_invalid_media_mode() {
        let history = media_history();
        let error = history
            .read_page(&reader_options(Some("bogus"), false))
            .unwrap_err();
        assert!(error.contains("invalid media mode"));
    }

    #[test]
    fn reader_parts_and_tail_use_ascending_id_order() {
        let mut history = HistoryReplica::new("ses_test".to_string());
        history
            .upsert_message(message("msg_a", 1, 1, r#"{"role":"user"}"#))
            .unwrap();
        for (id, updated, text) in [
            ("prt_b", 5, "b"),
            ("prt_a", 9, "a"),
            ("prt_c", 1, "c"),
        ] {
            history
                .upsert_part(part(id, "msg_a", updated, &format!(r#"{{"type":"text","text":"{text}"}}"#)))
                .unwrap();
        }
        let parts = history.read_parts("msg_a", None).unwrap();
        let ids = parts
            .parts
            .iter()
            .map(|part| part["id"].as_str().unwrap().to_string())
            .collect::<Vec<_>>();
        assert_eq!(ids, vec!["prt_a", "prt_b", "prt_c"]);

        let tail = history.read_parts_tail("msg_a", 2, None).unwrap();
        let ids = tail
            .parts
            .iter()
            .map(|part| part["id"].as_str().unwrap().to_string())
            .collect::<Vec<_>>();
        assert_eq!(ids, vec!["prt_b", "prt_c"]);
    }

    #[test]
    fn reader_media_blob_returns_original_url_without_pruning() {
        let history = media_history();
        let blob = history.read_media_blob("prt_file", None).unwrap();
        assert_eq!(blob.url, "data:image/png;base64,AAAA");
        assert_eq!(blob.mime, "image/png");
        assert_eq!(blob.bytes, blob.url.len() as u32);

        let attachment = history.read_media_blob("prt_tool_compact", Some(0)).unwrap();
        assert_eq!(attachment.url, "data:image/png;base64,AA==");
        assert_eq!(attachment.mime, "image/png");

        assert!(history.read_media_blob("prt_missing", None).is_err());
        assert!(history.read_media_blob("prt_tool_compact", Some(9)).is_err());
    }

    #[test]
    fn project_raw_object_splices_keys_and_preserves_bytes() {
        let empty = project_raw_object("{}", &[("id", "x"), ("sessionID", "y")]).unwrap();
        let parsed: Value = serde_json::from_str(&empty).unwrap();
        assert_eq!(parsed["id"], "x");
        assert_eq!(parsed["sessionID"], "y");
        assert_eq!(parsed.as_object().unwrap().len(), 2);

        let non_empty =
            project_raw_object(r#"{"role":"user"}"#, &[("id", "x"), ("sessionID", "y")])
                .unwrap();
        let parsed: Value = serde_json::from_str(&non_empty).unwrap();
        assert_eq!(parsed["role"], "user");
        assert_eq!(parsed["id"], "x");
        assert_eq!(parsed["sessionID"], "y");

        let spaced = project_raw_object(r#"  { "a":1 }"#, &[("id", "x")]).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&spaced).unwrap()["a"], 1);

        let unicode = project_raw_object(r#"{"text":"ok"}"#, &[("id", "中文")]).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&unicode).unwrap()["id"], "中文");

        let large = "x".repeat(2 * 1024 * 1024);
        let data = format!(r#"{{"output":"{large}"}}"#);
        let projected =
            project_raw_object(&data, &[("id", "prt_big"), ("sessionID", "ses_test")])
                .unwrap();
        assert!(projected.contains(large.as_str()));
        let parsed: Value = serde_json::from_str(&projected).unwrap();
        assert_eq!(parsed["output"].as_str().unwrap().len(), large.len());

        assert!(project_raw_object("[]", &[("id", "x")]).is_err());
        assert!(project_raw_object("", &[("id", "x")]).is_err());
    }

    fn json_history() -> HistoryReplica {
        let mut history = HistoryReplica::new("ses_test".to_string());
        history
            .upsert_message(message("msg_a", 1, 1, r#"{"role":"user"}"#))
            .unwrap();
        history
            .upsert_part(part("prt_z", "msg_a", 5, r#"{"type":"text","text":"你好"}"#))
            .unwrap();
        history
            .upsert_part(part("prt_a", "msg_a", 9, r#"{"type":"text","text":"a"}"#))
            .unwrap();
        let output = "y".repeat(64 * 1024);
        history
            .upsert_part(part(
                "prt_tool",
                "msg_a",
                10,
                &format!(
                    r#"{{"type":"tool","tool":"bash","state":{{"status":"completed","output":"{output}","time":{{"start":1,"end":2}}}}}}"#
                ),
            ))
            .unwrap();
        history
            .upsert_part(part(
                "prt_file",
                "msg_a",
                11,
                r#"{"type":"file","mime":"image/png","filename":"test.png","url":"data:image/png;base64,AAAA"}"#,
            ))
            .unwrap();
        history
            .upsert_message(message("msg_b", 2, 2, r#"{"role":"assistant"}"#))
            .unwrap();
        history
            .upsert_part(part("prt_b", "msg_b", 3, r#"{"type":"text","text":"b"}"#))
            .unwrap();
        history
    }

    fn page_items_value(page: &ReaderPage) -> Value {
        Value::Array(
            page.items
                .iter()
                .map(|item| {
                    let mut object = serde_json::Map::new();
                    object.insert("info".to_string(), item.info.clone());
                    object.insert("parts".to_string(), Value::Array(item.parts.clone()));
                    Value::Object(object)
                })
                .collect(),
        )
    }

    #[test]
    fn read_page_json_raw_matches_object_face() {
        let history = json_history();

        let raw = history.read_page_json(&reader_options(None, false)).unwrap();
        let parsed: Value = serde_json::from_str(&raw.json).unwrap();
        let expected = page_items_value(&history.read_page(&reader_options(None, false)).unwrap());
        assert_eq!(canonical_json(&parsed), canonical_json(&expected));
        assert!(!raw.more);
        assert!(raw.next.is_none());
        assert!(raw.media.is_empty());

        let omit = history.read_page_json(&reader_options(Some("omit"), false)).unwrap();
        let omit_parsed: Value = serde_json::from_str(&omit.json).unwrap();
        let omit_expected = history.read_page(&reader_options(Some("omit"), false)).unwrap();
        assert_eq!(
            canonical_json(&omit_parsed),
            canonical_json(&page_items_value(&omit_expected))
        );
        assert_eq!(omit.media.len(), omit_expected.media.len());

        let pruned = history.read_page_json(&reader_options(None, true)).unwrap();
        let pruned_parsed: Value = serde_json::from_str(&pruned.json).unwrap();
        let pruned_expected = history.read_page(&reader_options(None, true)).unwrap();
        assert_eq!(
            canonical_json(&pruned_parsed),
            canonical_json(&page_items_value(&pruned_expected))
        );
    }

    #[test]
    fn read_page_json_single_buffer_matches_legacy_multicopy_bytes() {
        let history = json_history();
        let options = reader_options(None, false);
        let single = history.read_page_json(&options).unwrap();

        // Rebuild the same page with the pre-refactor multi-copy assembly
        // (per-object String -> format! envelope -> join) and prove the
        // single-buffer output is byte-identical.
        let limit = options.limit as usize;
        let hydrate_batch = options.hydrate_batch.unwrap_or(20).max(1) as usize;
        let keys = history
            .messages
            .keys()
            .rev()
            .take(limit.saturating_add(1))
            .cloned()
            .collect::<Vec<_>>();
        let slice = &keys[..keys.len().min(limit)];
        let connection = history.connection().unwrap();
        let (mut message_data, mut part_data) = history
            .load_page_rows_raw(connection.as_deref(), slice, hydrate_batch)
            .unwrap();
        let mut items = Vec::new();
        for (_, message_id) in slice.iter().rev() {
            let data = message_data.remove(message_id).unwrap();
            let info_raw = project_raw_object(
                &data,
                &[
                    ("id", message_id.as_str()),
                    ("sessionID", history.session_id.as_str()),
                ],
            )
            .unwrap();
            let mut rows = part_data.remove(message_id).unwrap_or_default();
            rows.sort_by(|(left, _), (right, _)| left.cmp(right));
            let parts_raw = rows
                .iter()
                .map(|(part_id, data)| {
                    project_raw_object(
                        data,
                        &[
                            ("id", part_id.as_str()),
                            ("sessionID", history.session_id.as_str()),
                            ("messageID", message_id.as_str()),
                        ],
                    )
                    .unwrap()
                })
                .collect::<Vec<_>>();
            items.push(format!(
                "{{\"info\":{},\"parts\":[{}]}}",
                info_raw,
                parts_raw.join(",")
            ));
        }
        let legacy = format!("[{}]", items.join(","));
        assert_eq!(single.json, legacy);
    }
    #[test]
    fn read_page_json_reports_more_next_and_session_exists() {
        let mut history = HistoryReplica::new("ses_test".to_string());
        for (id, time) in [("msg_a", 1), ("msg_b", 2), ("msg_c", 3)] {
            history
                .upsert_message(message(id, time, time, r#"{"role":"user"}"#))
                .unwrap();
        }
        let mut options = reader_options(None, false);
        options.limit = 2;
        options.probe_session = true;
        let page = history.read_page_json(&options).unwrap();
        assert!(page.more);
        assert_eq!(
            page.next.as_ref().map(|cursor| (cursor.id.as_str(), cursor.time)),
            Some(("msg_b", 2))
        );
        assert_eq!(page.session_exists, None);
        let parsed: Value = serde_json::from_str(&page.json).unwrap();
        let ids = parsed
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["info"]["id"].as_str().unwrap().to_string())
            .collect::<Vec<_>>();
        assert_eq!(ids, vec!["msg_b", "msg_c"]);

        let empty = HistoryReplica::new("ses_test_empty".to_string());
        let mut options = reader_options(None, false);
        options.probe_session = true;
        let page = empty.read_page_json(&options).unwrap();
        assert_eq!(page.json, "[]");
        assert_eq!(page.session_exists, Some(true));
    }

    #[test]
    fn streaming_canonical_hash_matches_string_canonical_json() {
        let sample = json!({
            "z": 1,
            "a": [true, false, null, -3.5, 42, "line\n\"quote\"\\slash"],
            "nested": { "k2": "v2", "k1": { "deep": [1, 2, 3] } }
        });
        assert_eq!(
            data_hash_value(&sample),
            data_hash(&canonical_json(&sample))
        );
    }
}
