//! Canonical JSON + JS number semantics for dual-arm parity.
//!
//! # Canonical form (mirrors test/graph/kernel-scala-parity.test.ts canon)
//!
//! The kernel parity harness compares `JSON.stringify(node, Object.keys(node).sort())`
//! multisets byte-for-byte. We mirror the *idea* with one deliberate change:
//!
//! - Object keys are recursively sorted (UTF-16 code-unit order, same as
//!   `Object.keys(x).sort()`), so field-insertion-order drift between the TS
//!   and Rust arms cannot produce false diffs.
//! - Array order is PRESERVED and compared positionally. In the kernel harness
//!   node/edge arrays are semantic multisets; here the array order IS the
//!   contract under test (the collation/sort output), so a multiset comparison
//!   would mask exactly the regressions this PoC must catch. Negative tests
//!   pin that a swapped pair of routes reports a diff.
//! - Numbers are normalized: integer-valued finite doubles with |x| < 2^53
//!   serialize as integers (`1`, not `1.0` — serde_json would write `1.0` for
//!   an f64 while `JSON.stringify(1.0)` writes `1`); `-0` normalizes to `0`
//!   (`JSON.stringify(-0) === "0"`); other doubles use the shortest
//!   round-trip decimal, which Rust's `Display` and JS `JSON.stringify` agree
//!   on inside the fixture domain (|x| in [1e-6, 1e21) — outside it JS switches
//!   to exponent form and Rust does not; fixtures stay in-domain).
//! - Non-finite numbers serialize as `null`, matching `JSON.stringify`.
//!
//! # JS number helpers
//!
//! `js_round` (Math.round: ties toward +∞, NOT Rust's half-away-from-zero),
//! `js_to_fixed_2` (Number.prototype.toFixed(2): ties pick the larger n),
//! `js_number_string` (String(n) / template interpolation) are pinned by unit
//! tests against values probed from the live Bun runtime.

use serde_json::Value;
use std::fmt::Write as _;

/// Shortest round-trip JS-style number text for interpolation into strings
/// (`String(n)` / `${n}`). Domain: |n| < 1e21 and (integer or >= 1e-6);
/// outside it JS uses exponent notation — see module docs.
pub fn js_number_string(f: f64) -> String {
    if !f.is_finite() {
        return if f.is_nan() { "NaN".into() } else if f > 0.0 { "Infinity".into() } else { "-Infinity".into() };
    }
    if f == 0.0 {
        return "0".into(); // String(-0) === "0"
    }
    if f == f.trunc() && f.abs() < 1e21 {
        return format!("{}", f as i64);
    }
    format!("{}", f)
}

/// `Math.round`: nearest integer, ties toward +∞.
/// Rust `f64::round` is half-away-from-zero and differs for negative ties
/// (`Math.round(-0.5) === -0`, `(-0.5f64).round() == -1`).
pub fn js_round(x: f64) -> f64 {
    if !x.is_finite() {
        return x;
    }
    let r = x.round();
    if x < 0.0 && x.fract() == -0.5 {
        r + 1.0
    } else {
        r
    }
}

/// `Number.prototype.toFixed(2)` for the non-negative cost domain.
/// Spec: pick integer n minimizing |n/100 - x|, ties pick the LARGER n
/// (0.125 → "0.13"). Implemented as js_round(x * 100); the multiplication
/// can theoretically round across a tie boundary differently from the exact
/// decimal expansion toFixed uses — pathological doubles only, fixtures are
/// in-domain (documented residual risk).
pub fn js_to_fixed_2(f: f64) -> String {
    let cents = js_round(f * 100.0) as i64;
    format!("{}.{:02}", cents / 100, (cents % 100).abs())
}

/// Write a serde_json number in JS JSON.stringify form.
fn write_number(out: &mut String, n: &serde_json::Number) {
    if let Some(i) = n.as_i64() {
        let _ = write!(out, "{}", i);
        return;
    }
    if let Some(u) = n.as_u64() {
        let _ = write!(out, "{}", u);
        return;
    }
    let f = n.as_f64().unwrap_or(f64::NAN);
    if !f.is_finite() {
        out.push_str("null");
        return;
    }
    if f == 0.0 {
        out.push('0');
        return;
    }
    if f == f.trunc() && f.abs() < 9.007_199_254_740_992e15 {
        let _ = write!(out, "{}", f as i64);
        return;
    }
    let _ = write!(out, "{}", f);
}

fn write_string(out: &mut String, s: &str) {
    // serde_json string escaping matches JSON.stringify for the fixture
    // domain (both escape control chars, quote, backslash; raw UTF-8 else).
    out.push_str(&serde_json::to_string(s).expect("string serialization cannot fail"));
}

fn serialize(out: &mut String, value: &Value, sort_keys: bool) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => write_number(out, n),
        Value::String(s) => write_string(out, s),
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                serialize(out, item, sort_keys);
            }
            out.push(']');
        }
        Value::Object(map) => {
            let mut entries: Vec<(&String, &Value)> = map.iter().collect();
            if sort_keys {
                entries.sort_by(|a, b| crate::collation::utf16_compare(a.0, b.0));
            }
            out.push('{');
            for (i, (k, v)) in entries.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_string(out, k);
                out.push(':');
                serialize(out, v, sort_keys);
            }
            out.push('}');
        }
    }
}

/// Canonical parity form: recursively sorted object keys, preserved array
/// order, JS-normalized numbers. Both arms are reduced to this form and
/// compared byte-for-byte.
pub fn canon_string(value: &Value) -> String {
    let mut out = String::new();
    serialize(&mut out, value, true);
    out
}

/// `JSON.stringify(value)` (compact, insertion order preserved) with JS
/// number text. Used for outputs that are themselves JSON strings
/// (disclosureProjection), where key order is part of the byte contract.
pub fn js_stringify(value: &Value) -> String {
    let mut out = String::new();
    serialize(&mut out, value, false);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn js_round_pins() {
        assert_eq!(js_round(0.5), 1.0);
        assert_eq!(js_round(2.5), 3.0);
        assert_eq!(js_round(-0.5), 0.0); // Math.round(-0.5) === -0
        assert_eq!(js_round(-1.5), -1.0);
        assert_eq!(js_round(0.499_999_999_999_999_94), 0.0);
        assert_eq!(js_round(107.6), 108.0);
    }

    #[test]
    fn to_fixed_pins() {
        assert_eq!(js_to_fixed_2(0.125), "0.13");
        assert_eq!(js_to_fixed_2(1.005), "1.00");
        assert_eq!(js_to_fixed_2(0.124), "0.12");
        assert_eq!(js_to_fixed_2(0.0), "0.00");
        assert_eq!(js_to_fixed_2(1.0), "1.00");
    }

    #[test]
    fn number_string_pins() {
        assert_eq!(js_number_string(0.35), "0.35");
        assert_eq!(js_number_string(1.0), "1");
        assert_eq!(js_number_string(-0.0), "0");
        assert_eq!(js_number_string(0.300_000_000_000_000_04), "0.30000000000000004");
        assert_eq!(js_number_string(108.0), "108");
    }

    #[test]
    fn canon_normalizes_numbers_and_sorts_keys() {
        let a = json!({"b": 1.0, "a": -0.0, "c": [3, 1.5, 2]});
        let b = json!({"a": 0, "c": [3, 1.5, 2], "b": 1});
        assert_eq!(canon_string(&a), canon_string(&b));
        assert_eq!(canon_string(&a), r#"{"a":0,"b":1,"c":[3,1.5,2]}"#);
    }

    #[test]
    fn canon_preserves_array_order() {
        let a = json!([1, 2]);
        let b = json!([2, 1]);
        assert_ne!(canon_string(&a), canon_string(&b));
    }

    #[test]
    fn js_stringify_keeps_insertion_order() {
        let v = json!({"priorVersion": "x", "archetypes": [{"name": "scout"}]});
        assert_eq!(js_stringify(&v), r#"{"priorVersion":"x","archetypes":[{"name":"scout"}]}"#);
        // f64 1.0 must stringify as 1 (JSON.stringify semantics).
        assert_eq!(js_stringify(&json!({"score": 1.0})), r#"{"score":1}"#);
    }
}