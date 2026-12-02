//! Self-contained Rust-arm parity tests for the generic session reader faces.
//!
//! These tests build a minimal SQLite seed DB with rusqlite (no TS fixtures and
//! no W3 `fixtures/reader/cases` dependency), rebuild a `HistoryReplica`, and
//! assert `read_page` / `read_parts` / `read_parts_tail` / `read_media_blob`
//! output. Canonical comparison reuses `chimera_schedule_core::json::canon_string`
//! so key order is absorbed while array order stays contractual.
//!
//! Negative cases pin that tampering, swapping, or a 1-ulp number change is
//! detected by the same canon comparison the dual-arm harness would use.

use chimera_schedule_core::json::canon_string;
use chimera_session_data::history::{HistoryReplica, ReaderPage, ReaderPageOptions, ReaderParts};
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

const SESSION: &str = "ses_test_reader";
const EMPTY_SESSION: &str = "ses_test_empty";
const MISSING_SESSION: &str = "ses_test_missing";
const FILE_URL: &str = "data:image/png;base64,AAAA";
const TOOL_URL: &str = "data:image/png;base64,AA==";

static TEMP_DB_SEQ: AtomicU64 = AtomicU64::new(0);

/// Unique per process *and* per call: `cargo test` runs these cases on parallel
/// threads inside one process, so a bare nanosecond stamp can collide and two
/// cases would then race on the same `CREATE TABLE`. pid + stamp + counter
/// keeps every seed DB disjoint without pulling in an extra crate.
fn temp_db_path() -> PathBuf {
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let seq = TEMP_DB_SEQ.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!(
        "chimera-reader-parity-{}-{nonce}-{seq}.db",
        std::process::id()
    ))
}

fn seed_db() -> PathBuf {
    let path = temp_db_path();
    let connection = Connection::open(&path).unwrap();
    connection
        .execute_batch(
            "CREATE TABLE session (id TEXT PRIMARY KEY);
             CREATE TABLE message (
               id TEXT, session_id TEXT, time_created INTEGER,
               time_updated INTEGER, data TEXT
             );
             CREATE TABLE part (
               id TEXT, session_id TEXT, message_id TEXT,
               time_created INTEGER, time_updated INTEGER, data TEXT
             );",
        )
        .unwrap();

    connection
        .execute("INSERT INTO session (id) VALUES (?1)", params![SESSION])
        .unwrap();
    connection
        .execute(
            "INSERT INTO session (id) VALUES (?1)",
            params![EMPTY_SESSION],
        )
        .unwrap();

    let message = |id: &str, created: i64, data: &str| {
        connection
            .execute(
                "INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?1, ?2, ?3, ?3, ?4)",
                params![id, SESSION, created, data],
            )
            .unwrap();
    };
    // `msg_b`/`msg_c` share time_created=2 so ordering must fall through to id.
    message("msg_a", 1, r#"{"role":"user"}"#);
    message("msg_b", 2, r#"{"role":"assistant"}"#);
    message("msg_c", 2, r#"{"role":"user"}"#);
    message("msg_d", 3, r#"{"role":"assistant"}"#);
    message("msg_e", 4, r#"{"role":"user"}"#);
    message("msg_f", 5, r#"{"role":"assistant"}"#);

    let part = |id: &str, message_id: &str, updated: i64, data: &str| {
        connection
            .execute(
                "INSERT INTO part (id, session_id, message_id, time_created, time_updated, data) VALUES (?1, ?2, ?3, ?4, ?4, ?5)",
                params![id, SESSION, message_id, updated, data],
            )
            .unwrap();
    };
    part("prt_a1", "msg_a", 1, r#"{"type":"text","text":"你好"}"#);
    part(
        "prt_b1",
        "msg_b",
        2,
        r#"{"type":"file","mime":"image/png","filename":"test.png","url":"data:image/png;base64,AAAA"}"#,
    );
    // Insert out of id order: ascending id order is the contract, not insert order.
    part("prt_c2", "msg_c", 2, r#"{"type":"text","text":"c2"}"#);
    part("prt_c1", "msg_c", 2, r#"{"type":"text","text":"c1"}"#);
    part(
        "prt_d1",
        "msg_d",
        3,
        r#"{"type":"tool","tool":"bash","state":{"status":"completed","output":"SECRET","input":{},"title":"t","metadata":{},"time":{"start":1,"end":2,"compacted":5},"attachments":[{"type":"file","mime":"image/png","url":"data:image/png;base64,AA=="}]}}"#,
    );
    part(
        "prt_d2",
        "msg_d",
        3,
        r#"{"type":"tool","tool":"bash","state":{"status":"completed","output":"FRESH","input":{},"title":"t","metadata":{},"time":{"start":1,"end":2},"attachments":[{"type":"file","mime":"image/jpeg","url":"data:image/jpeg;base64,BB=="}]}}"#,
    );
    part("prt_f1", "msg_f", 5, r#"{"type":"text","text":"f1"}"#);
    // msg_e intentionally has no parts.
    path
}

fn replica(session: &str, path: &PathBuf) -> HistoryReplica {
    HistoryReplica::rebuild(session.to_string(), path.to_string_lossy().into_owned()).unwrap()
}

fn options(limit: u32, media: Option<&str>, prune: bool, probe: bool) -> ReaderPageOptions {
    ReaderPageOptions {
        limit,
        before: None,
        prune_compacted: prune,
        media: media.map(str::to_string),
        probe_session: probe,
        hydrate_batch: None,
    }
}

fn with_before(mut options: ReaderPageOptions, id: &str, time: i64) -> ReaderPageOptions {
    options.before = Some(chimera_session_data::history::ReaderCursor {
        id: id.to_string(),
        time,
    });
    options
}

fn item_ids(page: &ReaderPage) -> Vec<String> {
    page.items
        .iter()
        .map(|item| item.info["id"].as_str().unwrap().to_string())
        .collect()
}

fn part_ids(parts: &ReaderParts) -> Vec<String> {
    parts
        .parts
        .iter()
        .map(|part| part["id"].as_str().unwrap().to_string())
        .collect()
}

fn find_part<'a>(parts: &'a [Value], id: &str) -> &'a Value {
    parts
        .iter()
        .find(|part| part["id"] == Value::String(id.to_string()))
        .unwrap_or_else(|| panic!("missing part {id}"))
}

fn item_parts<'a>(page: &'a ReaderPage, message_id: &str) -> &'a [Value] {
    page.items
        .iter()
        .find(|item| item.info["id"] == Value::String(message_id.to_string()))
        .map(|item| item.parts.as_slice())
        .unwrap_or_else(|| panic!("missing message {message_id}"))
}

fn page_value(page: &ReaderPage) -> Value {
    Value::Array(
        page.items
            .iter()
            .map(|item| {
                json!({
                    "info": item.info.clone(),
                    "parts": item.parts.clone(),
                })
            })
            .collect(),
    )
}

fn parts_value(parts: &ReaderParts) -> Value {
    Value::Array(parts.parts.clone())
}

#[test]
fn page_pagination_more_and_tie_ordering() {
    let path = seed_db();
    let history = replica(SESSION, &path);

    let first = history.read_page(&options(2, None, false, true)).unwrap();
    assert!(first.more);
    assert_eq!(item_ids(&first), vec!["msg_e", "msg_f"]);
    assert_eq!(first.session_exists, None);
    let next = first.next.expect("first page must expose a cursor");
    assert_eq!(next.id, "msg_e");
    assert_eq!(next.time, 4);

    let second = history
        .read_page(&with_before(options(2, None, false, false), &next.id, next.time))
        .unwrap();
    assert!(second.more);
    // (3,msg_d) then (2,msg_c); ascending return puts msg_c before msg_d.
    assert_eq!(item_ids(&second), vec!["msg_c", "msg_d"]);
    let next = second.next.expect("second page must expose a cursor");
    assert_eq!(next.id, "msg_c");
    assert_eq!(next.time, 2);

    let third = history
        .read_page(&with_before(options(2, None, false, false), &next.id, next.time))
        .unwrap();
    assert!(!third.more);
    assert_eq!(item_ids(&third), vec!["msg_a", "msg_b"]);
    assert!(third.next.is_none());

    let _ = std::fs::remove_file(path);
}

#[test]
fn parts_and_parts_tail_use_ascending_id_order() {
    let path = seed_db();
    let history = replica(SESSION, &path);

    let parts = history.read_parts("msg_c", None).unwrap();
    assert_eq!(part_ids(&parts), vec!["prt_c1", "prt_c2"]);

    let tail = history.read_parts_tail("msg_c", 1, None).unwrap();
    assert_eq!(part_ids(&tail), vec!["prt_c2"]);

    let empty = history.read_parts("msg_e", None).unwrap();
    assert!(empty.parts.is_empty());

    let _ = std::fs::remove_file(path);
}

#[test]
fn media_full_and_omit_with_prune_combinations() {
    let path = seed_db();
    let history = replica(SESSION, &path);

    let full = history.read_page(&options(10, Some("full"), false, false)).unwrap();
    assert!(full.media.is_empty());
    let parts = item_parts(&full, "msg_d");
    assert_eq!(find_part(parts, "prt_d1")["state"]["output"], "SECRET");
    assert!(find_part(parts, "prt_d1")["state"]
        .get("attachments")
        .is_some());
    let msg_b = item_parts(&full, "msg_b");
    assert_eq!(find_part(msg_b, "prt_b1")["url"], FILE_URL);

    let omit = history.read_page(&options(10, Some("omit"), false, false)).unwrap();
    let msg_b = item_parts(&omit, "msg_b");
    assert_eq!(
        find_part(msg_b, "prt_b1")["url"],
        "chimera-media://omitted/prt_b1/self"
    );
    let msg_d = item_parts(&omit, "msg_d");
    assert_eq!(find_part(msg_d, "prt_d1")["state"]["output"], "SECRET");
    assert_eq!(
        find_part(msg_d, "prt_d1")["state"]["attachments"][0]["url"],
        "chimera-media://omitted/prt_d1/0"
    );
    assert_eq!(
        find_part(msg_d, "prt_d2")["state"]["attachments"][0]["url"],
        "chimera-media://omitted/prt_d2/0"
    );
    assert_eq!(omit.media.len(), 3);
    let file = omit
        .media
        .iter()
        .find(|entry| entry.part_id == "prt_b1")
        .unwrap();
    assert_eq!(file.attachment_index, None);
    assert_eq!(file.mime, "image/png");
    assert_eq!(file.filename.as_deref(), Some("test.png"));
    assert_eq!(file.bytes, FILE_URL.len() as u32);

    let pruned = history.read_page(&options(10, Some("full"), true, false)).unwrap();
    let msg_d = item_parts(&pruned, "msg_d");
    assert_eq!(
        find_part(msg_d, "prt_d1")["state"]["output"],
        "[Old tool result content cleared]"
    );
    assert!(find_part(msg_d, "prt_d1")["state"]
        .get("attachments")
        .is_none());
    assert_eq!(find_part(msg_d, "prt_d2")["state"]["output"], "FRESH");

    let omit_pruned = history
        .read_page(&options(10, Some("omit"), true, false))
        .unwrap();
    assert_eq!(omit_pruned.media.len(), 2);
    assert!(omit_pruned
        .media
        .iter()
        .all(|entry| entry.part_id != "prt_d1"));
    let msg_d = item_parts(&omit_pruned, "msg_d");
    assert!(find_part(msg_d, "prt_d1")["state"]
        .get("attachments")
        .is_none());

    let _ = std::fs::remove_file(path);
}

#[test]
fn media_blob_returns_original_data_url() {
    let path = seed_db();
    let history = replica(SESSION, &path);

    let blob = history.read_media_blob("prt_b1", None).unwrap();
    assert_eq!(blob.url, FILE_URL);
    assert_eq!(blob.mime, "image/png");
    assert_eq!(blob.bytes, FILE_URL.len() as u32);

    let attachment = history.read_media_blob("prt_d1", Some(0)).unwrap();
    assert_eq!(attachment.url, TOOL_URL);
    assert_eq!(attachment.mime, "image/png");
    assert_eq!(attachment.bytes, TOOL_URL.len() as u32);

    assert!(history.read_media_blob("prt_missing", None).is_err());
    assert!(history.read_media_blob("prt_d1", Some(9)).is_err());

    let _ = std::fs::remove_file(path);
}

#[test]
fn probe_session_distinguishes_empty_from_missing() {
    let path = seed_db();
    let empty = replica(EMPTY_SESSION, &path);
    let page = empty.read_page(&options(10, None, false, true)).unwrap();
    assert!(page.items.is_empty());
    assert!(!page.more);
    assert_eq!(page.session_exists, Some(true));

    let missing = replica(MISSING_SESSION, &path);
    let page = missing.read_page(&options(10, None, false, true)).unwrap();
    assert!(page.items.is_empty());
    assert_eq!(page.session_exists, Some(false));

    // A later page never probes: no session_exists is reported.
    let later = missing
        .read_page(&with_before(options(10, None, false, false), "msg_a", 1))
        .unwrap();
    assert_eq!(later.session_exists, None);

    let _ = std::fs::remove_file(path);
}

#[test]
fn canon_equality_and_negative_sensitivity() {
    let path = seed_db();
    let history = replica(SESSION, &path);

    let first = history.read_page(&options(2, None, false, false)).unwrap();
    let actual = page_value(&first);
    let expected = json!([
        {
            "info": {"role": "user", "id": "msg_e", "sessionID": SESSION},
            "parts": []
        },
        {
            "info": {"role": "assistant", "id": "msg_f", "sessionID": SESSION},
            "parts": [
                {"type": "text", "text": "f1", "id": "prt_f1", "sessionID": SESSION, "messageID": "msg_f"}
            ]
        }
    ]);
    assert_eq!(canon_string(&actual), canon_string(&expected));

    // Tampering with a part's text must diff.
    let mut tampered = actual.clone();
    tampered[1]["parts"][0]["text"] = json!("wrong");
    assert_ne!(canon_string(&actual), canon_string(&tampered));

    // Swapping messages must diff (array order is contractual).
    let mut swapped_messages = actual.clone();
    swapped_messages.as_array_mut().unwrap().swap(0, 1);
    assert_ne!(canon_string(&actual), canon_string(&swapped_messages));

    // Swapping parts inside one message must diff.
    let parts = history.read_parts("msg_c", None).unwrap();
    let parts_actual = parts_value(&parts);
    let mut swapped_parts = parts_actual.clone();
    swapped_parts.as_array_mut().unwrap().swap(0, 1);
    assert_ne!(canon_string(&parts_actual), canon_string(&swapped_parts));

    // A 1-ulp numeric change must diff.
    let before = json!({"cost": 0.1});
    let after = json!({"cost": 0.10000000000000002});
    assert_ne!(canon_string(&before), canon_string(&after));

    // Key reordering is absorbed by canon (not a contract violation).
    let ordered = json!({"a": 1, "b": 2});
    let reordered = json!({"b": 2, "a": 1});
    assert_eq!(canon_string(&ordered), canon_string(&reordered));

    let _ = std::fs::remove_file(path);
}

const RAW_SESSION: &str = "ses_test_raw";
const RAW_EMPTY_SESSION: &str = "ses_test_raw_empty";

fn seed_raw_db() -> PathBuf {
    let path = temp_db_path();
    let connection = Connection::open(&path).unwrap();
    connection
        .execute_batch(
            "CREATE TABLE session (id TEXT PRIMARY KEY);
             CREATE TABLE message (
               id TEXT, session_id TEXT, time_created INTEGER,
               time_updated INTEGER, data TEXT
             );
             CREATE TABLE part (
               id TEXT, session_id TEXT, message_id TEXT,
               time_created INTEGER, time_updated INTEGER, data TEXT
             );",
        )
        .unwrap();
    for session in [RAW_SESSION, RAW_EMPTY_SESSION] {
        connection
            .execute("INSERT INTO session (id) VALUES (?1)", params![session])
            .unwrap();
    }
    let message = |id: &str, created: i64, data: &str| {
        connection
            .execute(
                "INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?1, ?2, ?3, ?3, ?4)",
                params![id, RAW_SESSION, created, data],
            )
            .unwrap();
    };
    let part = |id: &str, message_id: &str, updated: i64, data: &str| {
        connection
            .execute(
                "INSERT INTO part (id, session_id, message_id, time_created, time_updated, data) VALUES (?1, ?2, ?3, ?4, ?4, ?5)",
                params![id, RAW_SESSION, message_id, updated, data],
            )
            .unwrap();
    };
    message("msg_a", 1, r#"{"role":"user"}"#);
    message("msg_b", 2, r#"{"role":"assistant"}"#);
    message("msg_c", 3, r#"{"role":"user"}"#);
    // Insert parts out of id order: ascending id order is the contract.
    part(
        "prt_a2",
        "msg_a",
        1,
        r#"{"type":"file","mime":"image/png","filename":"test.png","url":"data:image/png;base64,AAAA"}"#,
    );
    part("prt_a1", "msg_a", 1, r#"{"type":"text","text":"你好"}"#);
    let output = "z".repeat(128 * 1024);
    part(
        "prt_b1",
        "msg_b",
        2,
        &format!(
            r#"{{"type":"tool","tool":"bash","state":{{"status":"completed","output":"{output}","time":{{"start":1,"end":2}}}}}}"#
        ),
    );
    part("prt_b2", "msg_b", 2, r#"{"type":"text","text":"b2"}"#);
    path
}

#[test]
fn page_json_raw_passthrough_matches_object_face() {
    let path = seed_raw_db();
    let history = replica(RAW_SESSION, &path);

    for limit in [1u32, 2, 10] {
        let opts = options(limit, Some("full"), false, false);
        let raw = history.read_page_json(&opts).unwrap();
        let parsed: Value = serde_json::from_str(&raw.json).unwrap();
        let expected = history.read_page(&opts).unwrap();
        assert_eq!(
            canon_string(&parsed),
            canon_string(&page_value(&expected)),
            "raw/serde canon mismatch at limit {limit}"
        );
        assert_eq!(raw.more, expected.more);
        assert_eq!(
            raw.next.as_ref().map(|cursor| (cursor.id.clone(), cursor.time)),
            expected.next.as_ref().map(|cursor| (cursor.id.clone(), cursor.time))
        );
        assert!(raw.media.is_empty());
    }

    // The large tool output survives the splice byte-for-byte (length check).
    let raw = history.read_page_json(&options(10, None, false, false)).unwrap();
    let parsed: Value = serde_json::from_str(&raw.json).unwrap();
    let tool = parsed[1]["parts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|part| part["type"] == json!("tool"))
        .unwrap();
    assert_eq!(tool["state"]["output"].as_str().unwrap().len(), 128 * 1024);

    let _ = std::fs::remove_file(path);
}

#[test]
fn page_json_fallback_paths_match_object_face() {
    let path = seed_raw_db();
    let history = replica(RAW_SESSION, &path);

    for (media, prune) in [(Some("omit"), false), (None, true), (Some("omit"), true)] {
        let opts = options(10, media, prune, false);
        let json_page = history.read_page_json(&opts).unwrap();
        let parsed: Value = serde_json::from_str(&json_page.json).unwrap();
        let expected = history.read_page(&opts).unwrap();
        assert_eq!(
            canon_string(&parsed),
            canon_string(&page_value(&expected)),
            "fallback canon mismatch for media {media:?} prune {prune}"
        );
        assert_eq!(json_page.media.len(), expected.media.len());
    }

    let _ = std::fs::remove_file(path);
}

#[test]
fn page_json_probe_session_and_negative_tamper() {
    let path = seed_raw_db();

    let empty = replica(RAW_EMPTY_SESSION, &path);
    let page = empty
        .read_page_json(&options(10, None, false, true))
        .unwrap();
    assert_eq!(page.json, "[]");
    assert_eq!(page.session_exists, Some(true));

    let missing = replica(MISSING_SESSION, &path);
    let page = missing
        .read_page_json(&options(10, None, false, true))
        .unwrap();
    assert_eq!(page.session_exists, Some(false));

    // Negative: tampering with a projected part text must diff the canon.
    let history = replica(RAW_SESSION, &path);
    let raw = history
        .read_page_json(&options(10, None, false, false))
        .unwrap();
    let actual: Value = serde_json::from_str(&raw.json).unwrap();
    let mut tampered = actual.clone();
    tampered[0]["parts"][0]["text"] = json!("wrong");
    assert_ne!(canon_string(&actual), canon_string(&tampered));

    let _ = std::fs::remove_file(path);
}