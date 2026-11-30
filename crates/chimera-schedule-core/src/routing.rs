//! Port of the PURE data parts of
//! `packages/chimera/src/config/subagent-routing.ts`:
//! State/Entry shapes, DEFAULT_POLICY, `score` (half-life decay), `dormant`,
//! `providerEntry`, `routeEntry`, `empty`. The Effect service, file IO,
//! locking, canonical-state serialization and mutations stay TS.
//!
//! f64 note: `score` uses `2 ** (-elapsed / halfLifeDelegations)`; Rust
//! `(2f64).powf(x)` vs JSC Math.pow is pinned by the routingScore sweep.
//! The dormant boundary (activity 96, weight 1 → exactly 0.125) is a
//! deliberate fixture: `value > dormantScore` must be false there.

use serde::{Deserialize, Serialize};
use indexmap::IndexMap;

/// ProjectID.global sentinel (src/project/schema.ts).
pub const PROJECT_ID_GLOBAL: &str = "global";

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreferenceSignal {
    pub weight: f64,
    pub activity: f64,
    pub revision: f64,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    #[serde(default)]
    pub preference: Option<PreferenceSignal>,
    #[serde(default)]
    pub suppressed_revision: Option<f64>,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct PreferenceLayer {
    #[serde(default)]
    pub providers: IndexMap<String, Entry>,
    #[serde(default)]
    pub routes: IndexMap<String, IndexMap<String, Entry>>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct Activity {
    pub global: f64,
    #[serde(default)]
    pub projects: IndexMap<String, f64>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct State {
    pub version: i64,
    pub revision: f64,
    pub activity: Activity,
    pub global: PreferenceLayer,
    #[serde(default)]
    pub projects: IndexMap<String, PreferenceLayer>,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Policy {
    pub half_life_delegations: f64,
    pub dormant_score: f64,
    pub signal_weight: f64,
    pub max_weight: f64,
}

pub const DEFAULT_POLICY: Policy = Policy {
    half_life_delegations: 32.0,
    dormant_score: 0.125,
    signal_weight: 1.0,
    max_weight: 8.0,
};

pub fn empty_layer() -> PreferenceLayer {
    PreferenceLayer::default()
}

pub fn empty() -> State {
    State {
        version: 1,
        revision: 0.0,
        activity: Activity { global: 0.0, projects: IndexMap::new() },
        global: empty_layer(),
        projects: IndexMap::new(),
    }
}

/// score: weight * 2^(-elapsed/halfLife), elapsed clamped at 0.
pub fn score(signal: Option<&PreferenceSignal>, activity: f64, policy: &Policy) -> f64 {
    let Some(signal) = signal else { return 0.0 };
    let elapsed = (activity - signal.activity).max(0.0);
    signal.weight * (2.0f64).powf(-elapsed / policy.half_life_delegations)
}

/// dormant: signal present AND score <= dormantScore.
pub fn dormant(signal: Option<&PreferenceSignal>, activity: f64, policy: &Policy) -> bool {
    signal.is_some() && score(signal, activity, policy) <= policy.dormant_score
}

pub fn provider_entry<'a>(layer: Option<&'a PreferenceLayer>, provider_id: &str) -> Option<&'a Entry> {
    layer?.providers.get(provider_id)
}

pub fn route_entry<'a>(
    layer: Option<&'a PreferenceLayer>,
    identity: &str,
    model: &str,
) -> Option<&'a Entry> {
    layer?.routes.get(identity)?.get(model)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn signal(weight: f64, activity: f64) -> PreferenceSignal {
        PreferenceSignal { weight, activity, revision: 1.0 }
    }

    #[test]
    fn decay_pins() {
        assert_eq!(score(None, 100.0, &DEFAULT_POLICY), 0.0);
        assert_eq!(score(Some(&signal(1.0, 0.0)), 96.0, &DEFAULT_POLICY), 0.125);
        assert_eq!(score(Some(&signal(8.0, 0.0)), 0.0, &DEFAULT_POLICY), 8.0);
        // elapsed clamped at 0 when activity < signal.activity.
        assert_eq!(score(Some(&signal(2.0, 50.0)), 10.0, &DEFAULT_POLICY), 2.0);
        assert!(dormant(Some(&signal(1.0, 0.0)), 96.0, &DEFAULT_POLICY));
        assert!(!dormant(Some(&signal(1.0, 0.0)), 95.0, &DEFAULT_POLICY));
        assert!(!dormant(None, 1000.0, &DEFAULT_POLICY));
    }
}