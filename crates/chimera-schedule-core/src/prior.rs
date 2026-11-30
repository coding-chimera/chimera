//! Port of `packages/chimera/src/agent/subagent-capability-prior.ts` (pure).
//!
//! Constants (CAPABILITY_ANCHORS order included — `capabilityAnchor` picks
//! the FIRST exact match and the longest dash-prefix match with stable ties)
//! and the curve math. f64 precision: `sharedCurve` uses `(1 - t) ** p`
//! (p = 4.5); Rust `f64::powf` calls the platform libm while JSC uses its own
//! pow — the dual-arm parity sweeps (reconstructScore over every anchor ×
//! tier, sharedCurve over tier coordinates) pin whether they agree bit-for-bit
//! on this corpus. Any 1-ulp divergence shows up as a canonical-JSON diff.

use crate::identity::{js_len, normalize};
use crate::size::match_by_dash_prefix;
use serde::{Deserialize, Serialize};
use indexmap::IndexMap;

pub const CAPABILITY_PRIOR_VERSION: &str = "deepswe-v1.2-curve-v2";

pub const SEMANTIC_TIERS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];
pub const REASONING_TIER_ORDER: [&str; 6] = ["minimal", "low", "medium", "high", "xhigh", "max"];

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SemanticTier {
    Low,
    Medium,
    High,
    Xhigh,
    Max,
}

impl SemanticTier {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
            Self::Xhigh => "xhigh",
            Self::Max => "max",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "low" => Some(Self::Low),
            "medium" => Some(Self::Medium),
            "high" => Some(Self::High),
            "xhigh" => Some(Self::Xhigh),
            "max" => Some(Self::Max),
            _ => None,
        }
    }

    /// TIER_COORDINATES
    pub fn coordinate(self) -> f64 {
        match self {
            Self::Low => 0.0,
            Self::Medium => 0.25,
            Self::High => 0.5,
            Self::Xhigh => 0.75,
            Self::Max => 1.0,
        }
    }
}

/// semanticTier: trim + lowercase, must be a SEMANTIC tier (not minimal).
pub fn semantic_tier(tier: Option<&str>) -> Option<SemanticTier> {
    SemanticTier::parse(tier?.trim().to_lowercase().as_str())
}

pub fn tier_coordinate(tier: Option<&str>) -> Option<f64> {
    Some(semantic_tier(tier)?.coordinate())
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
pub struct CapabilityPriorParams {
    pub rho: f64,
    pub p: f64,
    pub q: f64,
}

pub const DEFAULT_CAPABILITY_PRIOR_PARAMS: CapabilityPriorParams =
    CapabilityPriorParams { rho: 0.75, p: 4.5, q: 0.75 };

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapabilityAnchor {
    pub identity: String,
    pub score: f64,
    pub anchor_tier: SemanticTier,
    pub source: AnchorSource,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub uncertainty: Option<f64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AnchorSource {
    Deepswe,
    Config,
}

/// CAPABILITY_ANCHORS in TS insertion order.
pub const CAPABILITY_ANCHORS: &[(&str, f64, SemanticTier, f64)] = &[
    ("claude-opus-5", 0.74, SemanticTier::Max, 0.04),
    ("gpt-5.6-sol", 0.73, SemanticTier::Max, 0.03),
    ("claude-fable-5", 0.7, SemanticTier::Max, 0.04),
    ("gpt-5.6-terra", 0.7, SemanticTier::Max, 0.03),
    ("qwen3.8-max-0902", 0.693, SemanticTier::Max, 0.05),
    ("kimi-k3", 0.69, SemanticTier::Max, 0.05),
    ("gpt-5.6-luna", 0.67, SemanticTier::Max, 0.04),
    ("gpt-5.5", 0.67, SemanticTier::Xhigh, 0.06),
    ("grok-4.6", 0.67, SemanticTier::Xhigh, 0.02),
    ("deepseek-v4-pro", 0.63, SemanticTier::Max, 0.06),
    ("claude-opus-4.8", 0.59, SemanticTier::Max, 0.02),
    ("qwen3.8-flash", 0.587, SemanticTier::Max, 0.04),
    ("qwen3.8-max", 0.57, SemanticTier::Xhigh, 0.03),
    ("muse-spark-1.2", 0.55, SemanticTier::Xhigh, 0.02),
    ("claude-sonnet-5", 0.54, SemanticTier::Max, 0.04),
    ("grok-4.5", 0.54, SemanticTier::High, 0.02),
    ("deepseek-v4-flash", 0.53, SemanticTier::Max, 0.04),
    ("muse-spark-1.1", 0.53, SemanticTier::Xhigh, 0.03),
    ("gpt-5.4", 0.52, SemanticTier::Xhigh, 0.02),
    ("gemini-3.6-flash", 0.49, SemanticTier::High, 0.05),
    ("glm-5.2", 0.44, SemanticTier::Max, 0.02),
    ("gemini-3.5-flash", 0.37, SemanticTier::Medium, 0.02),
    ("claude-sonnet-4.6", 0.3, SemanticTier::High, 0.04),
    ("gemini-3.1-pro", 0.12, SemanticTier::High, 0.02),
];

pub fn builtin_anchors() -> Vec<CapabilityAnchor> {
    CAPABILITY_ANCHORS
        .iter()
        .map(|(identity, score, tier, uncertainty)| CapabilityAnchor {
            identity: (*identity).to_string(),
            score: *score,
            anchor_tier: *tier,
            source: AnchorSource::Deepswe,
            uncertainty: Some(*uncertainty),
        })
        .collect()
}

/// capabilityAnchor: normalized exact first, else longest dash-prefix
/// (stable descending JS-length sort), else undefined.
pub fn capability_anchor(identity: Option<&str>, anchors: &[CapabilityAnchor]) -> Option<CapabilityAnchor> {
    let normalized = normalize(identity)?;
    if let Some(exact) = anchors.iter().find(|a| a.identity == normalized) {
        return Some(exact.clone());
    }
    let mut matches: Vec<&CapabilityAnchor> = anchors
        .iter()
        .filter(|a| match_by_dash_prefix(&a.identity, &normalized))
        .collect();
    matches.sort_by(|a, b| js_len(&b.identity).cmp(&js_len(&a.identity)));
    matches.first().map(|a| (*a).clone())
}

#[derive(Clone, Debug, Deserialize)]
pub struct CapabilityAnchorInput {
    pub score: f64,
    #[serde(default)]
    pub tier: Option<String>,
    #[serde(default)]
    pub uncertainty: Option<f64>,
}

/// configuredAnchors: skip entries without normalized identity, valid
/// semantic tier (default "max"), or finite score. Insertion order preserved.
pub fn configured_anchors(input: &IndexMap<String, CapabilityAnchorInput>) -> Vec<CapabilityAnchor> {
    input
        .iter()
        .filter_map(|(identity, value)| {
            let normalized = normalize(Some(identity))?;
            let tier = semantic_tier(Some(value.tier.as_deref().unwrap_or("max")))?;
            if !value.score.is_finite() {
                return None;
            }
            Some(CapabilityAnchor {
                identity: normalized,
                score: value.score,
                anchor_tier: tier,
                source: AnchorSource::Config,
                uncertainty: value.uncertainty,
            })
        })
        .collect()
}

/// validateCapabilityPriorParams — returns the error message like the TS
/// Error, or None when valid.
pub fn validate_params(params: &CapabilityPriorParams) -> Option<String> {
    if !params.rho.is_finite() || params.rho < 0.0 || params.rho >= 1.0 {
        return Some(format!(
            "Invalid capability prior rho: {}; expected a finite value in [0, 1)",
            crate::json::js_number_string(params.rho)
        ));
    }
    if !params.p.is_finite() || params.p <= 0.0 {
        return Some(format!(
            "Invalid capability prior p: {}; expected a finite value > 0",
            crate::json::js_number_string(params.p)
        ));
    }
    if !params.q.is_finite() || params.q <= 0.0 || params.q >= 1.0 {
        return Some(format!(
            "Invalid capability prior q: {}; expected a finite value in (0, 1)",
            crate::json::js_number_string(params.q)
        ));
    }
    None
}

/// sharedCurve: 1 - (1 - rho) * (1 - t)^p on t ∈ [0, 1].
pub fn shared_curve(t: f64, params: &CapabilityPriorParams) -> Option<f64> {
    if !t.is_finite() || t < 0.0 || t > 1.0 {
        return None;
    }
    if validate_params(params).is_some() {
        return None;
    }
    let result = 1.0 - (1.0 - params.rho) * (1.0 - t).powf(params.p);
    if result.is_finite() {
        Some(result)
    } else {
        None
    }
}

/// reconstructScore: anchor.score * (targetCurve / sourceCurve).
pub fn reconstruct_score(
    anchor: &CapabilityAnchor,
    tier: Option<&str>,
    params: &CapabilityPriorParams,
) -> Option<f64> {
    if !anchor.score.is_finite() || anchor.score < 0.0 || anchor.score > 1.0 {
        return None;
    }
    let target = tier_coordinate(tier)?;
    let source_coord = tier_coordinate(Some(anchor.anchor_tier.as_str()))?;
    let source_curve = shared_curve(source_coord, params)?;
    let target_curve = shared_curve(target, params)?;
    if source_curve == 0.0 {
        return None;
    }
    let result = anchor.score * (target_curve / source_curve);
    if result.is_finite() {
        Some(result)
    } else {
        None
    }
}

/// rationalCapability: score / (1 - q * score).
pub fn rational_capability(score: f64, params: &CapabilityPriorParams) -> Option<f64> {
    if !score.is_finite() || score < 0.0 || score > 1.0 {
        return None;
    }
    if validate_params(params).is_some() {
        return None;
    }
    let result = score / (1.0 - params.q * score);
    if result.is_finite() {
        Some(result)
    } else {
        None
    }
}

pub fn rational_capability_at_tier(
    anchor: &CapabilityAnchor,
    tier: Option<&str>,
    params: &CapabilityPriorParams,
) -> Option<f64> {
    let score = reconstruct_score(anchor, tier, params)?;
    rational_capability(score, params)
}

pub fn relative_max_gap(
    anchor: &CapabilityAnchor,
    tier: Option<&str>,
    params: &CapabilityPriorParams,
) -> Option<f64> {
    let max = rational_capability_at_tier(anchor, Some("max"), params)?;
    let at = rational_capability_at_tier(anchor, tier, params)?;
    let gap = max - at;
    if gap.is_finite() {
        Some(gap)
    } else {
        None
    }
}

fn non_ultra_tier_index(variant: &str) -> i8 {
    let lowered = variant.to_lowercase();
    REASONING_TIER_ORDER
        .iter()
        .position(|t| *t == lowered)
        .map(|i| i as i8)
        .unwrap_or(-1)
}

/// highestNonUltraVariant / lowestNonUltraVariant. Note: the TS tier index
/// here lowercases WITHOUT trimming (unlike scheduling tierIndex).
pub fn highest_non_ultra_variant(variants: &[String]) -> Option<String> {
    let candidates: Vec<&String> = variants.iter().filter(|v| v.to_lowercase() != "ultra").collect();
    if candidates.is_empty() {
        return None;
    }
    let mut tiered: Vec<&String> = candidates.iter().copied().filter(|v| non_ultra_tier_index(v) >= 0).collect();
    if tiered.is_empty() {
        return Some(candidates[candidates.len() - 1].clone());
    }
    tiered.sort_by(|a, b| non_ultra_tier_index(b).cmp(&non_ultra_tier_index(a)));
    Some(tiered[0].clone())
}

pub fn lowest_non_ultra_variant(variants: &[String]) -> Option<String> {
    let candidates: Vec<&String> = variants.iter().filter(|v| v.to_lowercase() != "ultra").collect();
    if candidates.is_empty() {
        return None;
    }
    let mut tiered: Vec<&String> = candidates.iter().copied().filter(|v| non_ultra_tier_index(v) >= 0).collect();
    if tiered.is_empty() {
        return Some(candidates[0].clone());
    }
    tiered.sort_by(|a, b| non_ultra_tier_index(a).cmp(&non_ultra_tier_index(b)));
    Some(tiered[0].clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn anchor_lookup_pins() {
        let anchors = builtin_anchors();
        let a = capability_anchor(Some("qwen3.8-max-0902"), &anchors).unwrap();
        assert_eq!(a.identity, "qwen3.8-max-0902");
        assert_eq!(a.score, 0.693);
        let a = capability_anchor(Some("qwen3.8-max"), &anchors).unwrap();
        assert_eq!(a.score, 0.57);
        // Dated deployment falls back to the dash-prefix anchor.
        let a = capability_anchor(Some("deepseek-v4-flash-0731"), &anchors).unwrap();
        assert_eq!(a.identity, "deepseek-v4-flash");
        assert!(capability_anchor(Some("no-such-model"), &anchors).is_none());
    }

    #[test]
    fn curve_pins_from_bun_probe() {
        let p = DEFAULT_CAPABILITY_PRIOR_PARAMS;
        assert_eq!(shared_curve(0.0, &p), Some(0.75));
        assert_eq!(shared_curve(0.25, &p), Some(0.931_496_037_395_957_5));
        assert_eq!(shared_curve(0.5, &p), Some(0.988_951_456_543_960_2));
        assert_eq!(shared_curve(0.75, &p), Some(0.999_511_718_75));
        assert_eq!(shared_curve(1.0, &p), Some(1.0));
        assert_eq!(shared_curve(1.1, &p), None);
    }

    #[test]
    fn non_ultra_pins() {
        let v: Vec<String> = ["ultra", "low", "max"].iter().map(|s| s.to_string()).collect();
        assert_eq!(highest_non_ultra_variant(&v).as_deref(), Some("max"));
        assert_eq!(lowest_non_ultra_variant(&v).as_deref(), Some("low"));
        let v: Vec<String> = ["ultra"].iter().map(|s| s.to_string()).collect();
        assert_eq!(highest_non_ultra_variant(&v), None);
        let v: Vec<String> = ["custom-b", "custom-a"].iter().map(|s| s.to_string()).collect();
        assert_eq!(highest_non_ultra_variant(&v).as_deref(), Some("custom-a"));
        assert_eq!(lowest_non_ultra_variant(&v).as_deref(), Some("custom-b"));
    }
}