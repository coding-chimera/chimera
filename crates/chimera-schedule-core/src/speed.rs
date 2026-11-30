//! Port of `packages/chimera/src/agent/subagent-speed-evidence.ts` — the pure
//! snapshot-path surface only: TPS constants, `tpsToNorm`, `measuredDecode`,
//! `blendedSpeedNorm`. The telemetry aggregation (`aggregateSpeedEvents`,
//! `speedSampleFromEvent`, `recentSpeedEvidence` Effect wrapper) stays TS —
//! it is not part of the snapshot computation.
//!
//! f64 notes: `tpsToNorm` uses Math.log — Rust `f64::ln` calls the platform
//! libm; the parity sweep pins agreement. The pooled decode mean preserves
//! the TS reduce order (insertion order of decodeTokPerSec) because float
//! addition is not associative.

use serde::{Deserialize, Serialize};
use indexmap::IndexMap;

pub const TPS_MIN: f64 = 10.0;
pub const TPS_MAX: f64 = 150.0;
pub const BLEND_PRIOR_SAMPLES: f64 = 5.0;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteSpeedEvidence {
    pub samples: f64,
    pub trustworthy: bool,
    #[serde(default)]
    pub ttft_ms: Option<f64>,
    #[serde(default)]
    pub prefill_tok_per_sec: Option<f64>,
    pub decode_tok_per_sec: IndexMap<String, f64>,
    #[serde(default)]
    pub decode_samples: Option<IndexMap<String, f64>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SpeedSource {
    Local,
    Blended,
    Heuristic,
}

impl SpeedSource {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Local => "local",
            Self::Blended => "blended",
            Self::Heuristic => "heuristic",
        }
    }
}

/// tpsToNorm: log-scale normalization onto [TPS_MIN, TPS_MAX].
pub fn tps_to_norm(tps: f64) -> f64 {
    if !tps.is_finite() || tps <= TPS_MIN {
        return 0.0;
    }
    if tps >= TPS_MAX {
        return 1.0;
    }
    (tps.ln() - TPS_MIN.ln()) / (TPS_MAX.ln() - TPS_MIN.ln())
}

/// measuredDecode: per-tier rate when present, else the sample-weighted
/// pooled mean over all tiers (weights default to 1).
fn measured_decode(evidence: &RouteSpeedEvidence, tier: Option<&str>) -> Option<f64> {
    if let Some(tier) = tier {
        if let Some(per_tier) = evidence.decode_tok_per_sec.get(tier) {
            return Some(*per_tier);
        }
    }
    if evidence.decode_tok_per_sec.is_empty() {
        return None;
    }
    let empty = IndexMap::new();
    let weights = evidence.decode_samples.as_ref().unwrap_or(&empty);
    let mut weighted = 0.0;
    let mut total_weight = 0.0;
    for (tier_key, rate) in &evidence.decode_tok_per_sec {
        let w = weights.get(tier_key).copied().unwrap_or(1.0);
        weighted += rate * w;
        total_weight += w;
    }
    if total_weight == 0.0 {
        return None;
    }
    Some(weighted / total_weight)
}

#[derive(Clone, Copy, Debug, Serialize)]
pub struct BlendedSpeed {
    pub norm: f64,
    pub source: SpeedSource,
}

/// blendedSpeedNorm: untrustworthy/absent evidence → static heuristic;
/// >= BLEND_PRIOR_SAMPLES → pure local; else sample-weighted blend.
pub fn blended_speed_norm(
    evidence: Option<&RouteSpeedEvidence>,
    static_norm: f64,
    tier: Option<&str>,
) -> BlendedSpeed {
    let Some(evidence) = evidence else {
        return BlendedSpeed { norm: static_norm, source: SpeedSource::Heuristic };
    };
    if evidence.samples == 0.0 || !evidence.trustworthy {
        return BlendedSpeed { norm: static_norm, source: SpeedSource::Heuristic };
    }
    let Some(measured) = measured_decode(evidence, tier) else {
        return BlendedSpeed { norm: static_norm, source: SpeedSource::Heuristic };
    };
    if evidence.samples >= BLEND_PRIOR_SAMPLES {
        return BlendedSpeed { norm: tps_to_norm(measured), source: SpeedSource::Local };
    }
    BlendedSpeed {
        norm: (evidence.samples * tps_to_norm(measured)
            + (BLEND_PRIOR_SAMPLES - evidence.samples) * static_norm)
            / BLEND_PRIOR_SAMPLES,
        source: SpeedSource::Blended,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn evidence(samples: f64, trustworthy: bool) -> RouteSpeedEvidence {
        RouteSpeedEvidence {
            samples,
            trustworthy,
            ttft_ms: None,
            prefill_tok_per_sec: None,
            decode_tok_per_sec: IndexMap::from([("low".to_string(), 108.0)]),
            decode_samples: Some(IndexMap::from([("low".to_string(), samples)])),
        }
    }

    #[test]
    fn tps_norm_pins() {
        assert_eq!(tps_to_norm(5.0), 0.0);
        assert_eq!(tps_to_norm(10.0), 0.0);
        assert_eq!(tps_to_norm(150.0), 1.0);
        assert_eq!(tps_to_norm(200.0), 1.0);
        assert_eq!(tps_to_norm(108.0), 0.878_693_509_138_667_2);
    }

    #[test]
    fn blend_pins() {
        let local = blended_speed_norm(Some(&evidence(12.0, true)), 0.6, Some("low"));
        assert_eq!(local.source, SpeedSource::Local);
        assert_eq!(local.norm, tps_to_norm(108.0));

        let blended = blended_speed_norm(Some(&evidence(2.0, true)), 0.6, Some("low"));
        assert_eq!(blended.source, SpeedSource::Blended);
        assert_eq!(blended.norm, (2.0 * tps_to_norm(108.0) + 3.0 * 0.6) / 5.0);

        let untrusted = blended_speed_norm(Some(&evidence(12.0, false)), 0.6, Some("low"));
        assert_eq!(untrusted.source, SpeedSource::Heuristic);
        assert_eq!(untrusted.norm, 0.6);

        let absent = blended_speed_norm(None, 0.6, Some("low"));
        assert_eq!(absent.source, SpeedSource::Heuristic);
    }

    #[test]
    fn pooled_mean_pin() {
        let mut e = evidence(3.0, true);
        e.decode_tok_per_sec = IndexMap::from([("low".to_string(), 100.0), ("max".to_string(), 50.0)]);
        e.decode_samples = Some(IndexMap::from([("low".to_string(), 1.0), ("max".to_string(), 3.0)]));
        // tier miss → pooled (100*1 + 50*3) / 4 = 62.5
        let b = blended_speed_norm(Some(&e), 0.6, Some("high"));
        assert_eq!(b.source, SpeedSource::Blended);
        assert_eq!(b.norm, (3.0 * tps_to_norm(62.5) + 2.0 * 0.6) / 5.0);
    }
}