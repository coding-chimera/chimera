//! Port of `packages/chimera/src/agent/subagent-model-size.ts` (pure).
//!
//! SIZE_CLASS_TABLE order is load-bearing: `prefixSizeClass` picks the
//! longest dash-prefix match and ties keep table insertion order (stable
//! `toSorted` by descending length). The table below preserves the TS
//! object's insertion order exactly.
//!
//! Regexes are ported with the `regex` crate, case-insensitive, matching the
//! JS `/…/i` semantics for the ASCII domain (JS non-`u` /i and Rust (?i)
//! agree on ASCII; Unicode edge folding divergences are out of domain).

use crate::identity::{js_len, normalize};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::sync::OnceLock;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum SizeClass {
    S,
    M,
    L,
    XL,
}

pub const SIZE_CLASSES: [SizeClass; 4] = [SizeClass::S, SizeClass::M, SizeClass::L, SizeClass::XL];

impl SizeClass {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::S => "S",
            Self::M => "M",
            Self::L => "L",
            Self::XL => "XL",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "S" => Some(Self::S),
            "M" => Some(Self::M),
            "L" => Some(Self::L),
            "XL" => Some(Self::XL),
            _ => None,
        }
    }

    /// SIZE_CLASSES.indexOf — rank for size gating.
    pub fn rank(self) -> i8 {
        match self {
            Self::S => 0,
            Self::M => 1,
            Self::L => 2,
            Self::XL => 3,
        }
    }
}

/// matchByDashPrefix: candidate === entry || candidate.startsWith(entry + "-")
pub fn match_by_dash_prefix(entry: &str, candidate: &str) -> bool {
    candidate == entry || candidate.starts_with(&format!("{}-", entry))
}

/// TS SIZE_CLASS_TABLE in insertion order (tie-break source).
const SIZE_CLASS_TABLE: &[(&str, SizeClass)] = &[
    ("kimi-k3", SizeClass::XL),
    ("qwen3.8-max", SizeClass::XL),
    ("gpt-5.6-sol", SizeClass::XL),
    ("claude-fable-5", SizeClass::XL),
    ("deepseek-v4-pro", SizeClass::L),
    ("deepseek-v4.1-flash", SizeClass::L),
    ("claude-opus-5", SizeClass::L),
    ("claude-opus-4.8", SizeClass::L),
    ("glm-5.2", SizeClass::L),
    ("deepseek-v4-flash", SizeClass::M),
    ("gpt-5.6-terra", SizeClass::M),
    ("claude-sonnet-5", SizeClass::M),
    ("claude-sonnet-4.6", SizeClass::M),
    ("qwen3.8-flash", SizeClass::S),
    ("gpt-5.6-luna", SizeClass::S),
    ("claude-haiku", SizeClass::S),
];

fn prefix_size_class(normalized: &str) -> Option<SizeClass> {
    let mut matches: Vec<&(&str, SizeClass)> = SIZE_CLASS_TABLE
        .iter()
        .filter(|(entry, _)| match_by_dash_prefix(entry, normalized))
        .collect();
    if matches.is_empty() {
        return None;
    }
    // toSorted((a,b) => b.length - a.length): descending JS length, stable.
    matches.sort_by(|a, b| js_len(b.0).cmp(&js_len(a.0)));
    Some(matches[0].1)
}

/// resolveSizeClass: valid configured override wins; else exact table hit;
/// else longest dash-prefix match; else undefined.
pub fn resolve_size_class(identity: &str, configured: Option<&str>) -> Option<SizeClass> {
    if let Some(sc) = configured.and_then(SizeClass::parse) {
        return Some(sc);
    }
    let normalized = normalize(Some(identity))?;
    if let Some((_, sc)) = SIZE_CLASS_TABLE.iter().find(|(entry, _)| *entry == normalized) {
        return Some(*sc);
    }
    prefix_size_class(&normalized)
}

const SIZE_CLASS_SPEED: [(SizeClass, f64); 4] = [
    (SizeClass::XL, 0.15),
    (SizeClass::L, 0.35),
    (SizeClass::M, 0.6),
    (SizeClass::S, 0.85),
];

fn speed_for(sc: SizeClass) -> f64 {
    SIZE_CLASS_SPEED.iter().find(|(k, _)| *k == sc).expect("total table").1
}

fn demote(sc: SizeClass) -> SizeClass {
    match sc {
        SizeClass::XL => SizeClass::L,
        SizeClass::L => SizeClass::M,
        SizeClass::M => SizeClass::S,
        SizeClass::S => SizeClass::S,
    }
}

fn fast_identity_pattern() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)fast|flash").expect("valid pattern"))
}

fn legacy_fast_pattern() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)flash|luna|spark|lite|fast|k2\.7").expect("valid pattern"))
}

fn legacy_slow_pattern() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)pro|sol|terra|opus|fable|ultra|k3|max").expect("valid pattern"))
}

fn legacy_static_speed(identity: &str) -> f64 {
    if legacy_fast_pattern().is_match(identity) {
        return 1.0;
    }
    if legacy_slow_pattern().is_match(identity) {
        return 0.3;
    }
    0.6
}

/// staticSpeedNorm: no size class → legacy pattern heuristic; else the
/// size-class speed, demoted one class when the identity looks fast.
pub fn static_speed_norm(size_class: Option<SizeClass>, identity: &str) -> f64 {
    match size_class {
        None => legacy_static_speed(identity),
        Some(sc) => {
            let effective = if fast_identity_pattern().is_match(identity) { demote(sc) } else { sc };
            speed_for(effective)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn size_resolution_pins() {
        assert_eq!(resolve_size_class("qwen3.8-max", None), Some(SizeClass::XL));
        assert_eq!(resolve_size_class("qwen3.8-max", Some("S")), Some(SizeClass::S));
        assert_eq!(resolve_size_class("qwen3.8-max", Some("bogus")), Some(SizeClass::XL));
        assert_eq!(resolve_size_class("deepseek-v4-flash-0731", None), Some(SizeClass::M));
        assert_eq!(resolve_size_class("gpt-5.2", None), None);
        assert_eq!(resolve_size_class("  ", None), None);
        // Longest prefix wins: qwen3.8-max-0902 → qwen3.8-max (XL).
        assert_eq!(resolve_size_class("qwen3.8-max-0902", None), Some(SizeClass::XL));
    }

    #[test]
    fn static_speed_pins() {
        assert_eq!(static_speed_norm(Some(SizeClass::L), "deepseek-v4-pro"), 0.35);
        assert_eq!(static_speed_norm(Some(SizeClass::M), "deepseek-v4-flash"), 0.85); // demoted M→S
        assert_eq!(static_speed_norm(None, "deepseek-v4-pro"), 0.3);
        assert_eq!(static_speed_norm(None, "gpt-5.6-luna"), 1.0);
        assert_eq!(static_speed_norm(None, "mystery-model"), 0.6);
        assert_eq!(static_speed_norm(None, "helper-k2.7"), 1.0);
        assert_eq!(static_speed_norm(Some(SizeClass::S), "plain-flash"), 0.85); // S demotes to S
    }
}