//! Dual-arm JSON parity harness (Rust arm).
//!
//! Reads fixtures/cases/<id>.json (emitted by fixtures/gen.ts from the LIVE
//! TS implementations), recomputes each case through chimera_schedule_core::
//! compute, canonicalizes both arms (json::canon_string: recursively sorted
//! object keys, preserved array order, JS-normalized numbers) and compares
//! byte-for-byte — mirroring the canon idea of
//! test/graph/kernel-scala-parity.test.ts, with array order kept positional
//! because the sort output IS the contract under test.
//!
//! Also writes the Rust arm's canonical output to fixtures/out/<id>.json for
//! the TS-side dual-run test (packages/chimera/test/agent/
//! schedule-rust-parity.test.ts, hard gate SCHEDULE_RUST_EXPECT=1).
//!
//! Negative tests pin that a tampered field, a swapped route pair, and a
//! 1-ulp score change all report a diff (the harness cannot silently pass).
//!
//! Run (env.md discipline): CARGO_BUILD_JOBS=1 RAYON_NUM_THREADS=1
//! cargo test --jobs 1 --locked -- --test-threads=1

use chimera_schedule_core::{compute, json::canon_string};
use serde_json::Value;
use std::fs;
use std::path::PathBuf;

fn fixtures_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixtures")
}

struct Case {
    id: String,
    kind: String,
    input: Value,
    golden: Value,
}

fn load_cases() -> Vec<Case> {
    let cases_dir = fixtures_dir().join("cases");
    let mut paths: Vec<PathBuf> = fs::read_dir(&cases_dir)
        .unwrap_or_else(|e| panic!("cannot read {}: {e} — run `bun ../../crates/chimera-schedule-core/fixtures/gen.ts` from packages/chimera first", cases_dir.display()))
        .filter_map(|entry| entry.ok().map(|e| e.path()))
        .filter(|path| path.extension().map(|ext| ext == "json").unwrap_or(false))
        .collect();
    paths.sort();
    paths
        .into_iter()
        .map(|path| {
            let text = fs::read_to_string(&path).expect("read case file");
            let raw: Value = serde_json::from_str(&text).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
            Case {
                id: raw["id"].as_str().expect("case id").to_string(),
                kind: raw["kind"].as_str().expect("case kind").to_string(),
                input: raw["input"].clone(),
                golden: raw["golden"].clone(),
            }
        })
        .collect()
}

/// None = parity; Some = first-divergence report.
fn diff_report(computed: &Value, golden: &Value) -> Option<String> {
    let a = canon_string(computed);
    let b = canon_string(golden);
    if a == b {
        return None;
    }
    let pos = a.bytes().zip(b.bytes()).position(|(x, y)| x != y).unwrap_or(a.len().min(b.len()));
    let window = |s: &str| {
        let start = pos.saturating_sub(60);
        let end = (pos + 60).min(s.len());
        // Snap to char boundaries for display.
        let mut start = start;
        while start > 0 && !s.is_char_boundary(start) {
            start -= 1;
        }
        let mut end = end;
        while end < s.len() && !s.is_char_boundary(end) {
            end += 1;
        }
        s[start..end].to_string()
    };
    Some(format!(
        "first divergence at byte {pos}\n  rust:   …{}…\n  golden: …{}…\n  rust len {} vs golden len {}",
        window(&a),
        window(&b),
        a.len(),
        b.len()
    ))
}

#[test]
fn parity_all_cases() {
    let cases = load_cases();
    assert!(!cases.is_empty(), "no fixture cases found");
    let out_dir = fixtures_dir().join("out");
    fs::create_dir_all(&out_dir).expect("create out dir");
    let mut failures: Vec<String> = Vec::new();
    for case in &cases {
        let computed = match compute(&case.kind, &case.input) {
            Ok(value) => value,
            Err(error) => {
                failures.push(format!("{} ({}): compute error: {error}", case.id, case.kind));
                continue;
            }
        };
        // Rust-arm artifact for the TS-side dual-run reconciliation.
        fs::write(out_dir.join(format!("{}.json", case.id)), canon_string(&computed)).expect("write rust arm output");
        if let Some(diff) = diff_report(&computed, &case.golden) {
            failures.push(format!("{} ({}): {diff}", case.id, case.kind));
        }
    }
    assert!(
        failures.is_empty(),
        "{} parity failure(s) out of {} cases:\n{}",
        failures.len(),
        cases.len(),
        failures.join("\n\n")
    );
    eprintln!("parity: {} cases green", cases.len());
}

fn find_case(kind: &str, min_routes: usize) -> Case {
    load_cases()
        .into_iter()
        .find(|case| {
            case.kind == kind
                && case.golden["routes"]
                    .as_array()
                    .map(|routes| routes.len() >= min_routes)
                    .unwrap_or(false)
        })
        .unwrap_or_else(|| panic!("no {kind} case with >= {min_routes} routes"))
}

#[test]
fn negative_field_tamper_detected() {
    let case = find_case("buildSnapshot", 1);
    let computed = compute(&case.kind, &case.input).expect("compute");
    let mut tampered = case.golden.clone();
    tampered["routes"][0]["name"] = Value::String("TAMPERED".into());
    assert!(diff_report(&computed, &tampered).is_some(), "field tamper must report a diff");
}

#[test]
fn negative_route_order_swap_detected() {
    let case = find_case("buildSnapshot", 2);
    let computed = compute(&case.kind, &case.input).expect("compute");
    let mut tampered = case.golden.clone();
    let routes = tampered["routes"].as_array_mut().expect("routes array");
    routes.swap(0, 1);
    assert!(diff_report(&computed, &tampered).is_some(), "route order swap must report a diff");
}

#[test]
fn negative_ulp_score_tamper_detected() {
    let case = load_cases()
        .into_iter()
        .find(|case| {
            case.kind == "resolveSchedule"
                && case.golden.as_array().map(|items| !items.is_empty()).unwrap_or(false)
        })
        .expect("non-empty resolveSchedule case");
    let computed = compute(&case.kind, &case.input).expect("compute");
    let mut tampered = case.golden.clone();
    let score = tampered[0]["score"].as_f64().expect("score");
    // One ulp up — canonical JSON must distinguish it (shortest round-trip).
    tampered[0]["score"] = serde_json::json!(f64::from_bits(score.to_bits() + 1));
    assert!(diff_report(&computed, &tampered).is_some(), "1-ulp score change must report a diff");
}

#[test]
fn negative_identity_summary_tamper_detected() {
    let case = find_case("buildSnapshot", 1);
    let computed = compute(&case.kind, &case.input).expect("compute");
    let mut tampered = case.golden.clone();
    tampered["identities"][0]["routeCount"] = serde_json::json!(999);
    assert!(diff_report(&computed, &tampered).is_some(), "identity summary tamper must report a diff");
}