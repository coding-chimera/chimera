//! Port of `packages/chimera/src/agent/subagent-model-scheduling.ts` (the
//! whole file is pure — no Effect orchestration lives here; the runtime
//! wrapper `subagent-model-scheduling-runtime.ts` stays TS).
//!
//! f64 discipline: every arithmetic expression keeps the TS operation order
//! (scoring sums, normalized() min/max, cost fallback max*1.1, pow-based
//! normToTps). `Math.round` is ported as json::js_round (ties toward +∞),
//! `toFixed(2)` as json::js_to_fixed_2, number interpolation as
//! json::js_number_string. Comparator chains mirror the JS `a - b || …`
//! short-circuit semantics via cmp_num (0/-0 fall through).

use crate::catalog::ModelRoute;
use crate::collation::{locale_compare, utf16_len};
use crate::json::{js_number_string, js_round, js_stringify, js_to_fixed_2};
use crate::pricing::{self, BillingDisposition, CostSource, ModelPricing};
use crate::prior::{
    self, CapabilityAnchor, CapabilityAnchorInput, CAPABILITY_PRIOR_VERSION,
    DEFAULT_CAPABILITY_PRIOR_PARAMS, REASONING_TIER_ORDER,
};
use crate::size::SizeClass;
use crate::speed::{self, RouteSpeedEvidence, SpeedSource};
use regex::Regex;
use serde::{Deserialize, Serialize};
use indexmap::IndexMap;
use serde_json::{Map, Value};
use std::cmp::Ordering;
use std::sync::OnceLock;

pub const DISCLOSURE_MAX_CHARS: usize = 1500;
pub const FALLBACK_HEURISTIC_QUALITY: f64 = 0.45;
pub const DEFAULT_TOP_TIER_DISABLED_MIN_SIZE_CLASS: SizeClass = SizeClass::XL;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum SpendPolicy {
    #[serde(rename = "subscription-first")]
    SubscriptionFirst,
    #[serde(rename = "metered-first")]
    MeteredFirst,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum EvidenceSource {
    #[serde(rename = "deepswe-anchor")]
    DeepsweAnchor,
    #[serde(rename = "curve")]
    Curve,
    #[serde(rename = "blended")]
    Blended,
    #[serde(rename = "local")]
    Local,
    #[serde(rename = "heuristic")]
    Heuristic,
    #[serde(rename = "none")]
    None,
}

impl EvidenceSource {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::DeepsweAnchor => "deepswe-anchor",
            Self::Curve => "curve",
            Self::Blended => "blended",
            Self::Local => "local",
            Self::Heuristic => "heuristic",
            Self::None => "none",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum QuotaGateState {
    #[serde(rename = "ok")]
    Ok,
    #[serde(rename = "strained")]
    Strained,
    #[serde(rename = "exhausted")]
    Exhausted,
    #[serde(rename = "no-data")]
    NoData,
}

impl QuotaGateState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::Strained => "strained",
            Self::Exhausted => "exhausted",
            Self::NoData => "no-data",
        }
    }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
pub struct WorkloadWeights {
    pub quality: f64,
    pub speed: f64,
    pub cost: f64,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub size: Option<f64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkloadArchetype {
    pub name: String,
    pub description: String,
    pub min_quality: f64,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub effort_cap: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub min_size_class: Option<SizeClass>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub max_size_class: Option<SizeClass>,
    pub weights: WorkloadWeights,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub budget_usd_per_worker: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub exclude_models: Option<Vec<String>>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkloadArchetypeOverride {
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub min_quality: Option<f64>,
    #[serde(default)]
    pub effort_cap: Option<String>,
    #[serde(default)]
    pub min_size_class: Option<SizeClass>,
    #[serde(default)]
    pub max_size_class: Option<SizeClass>,
    #[serde(default)]
    pub weights: Option<WorkloadWeights>,
    #[serde(default)]
    pub budget_usd_per_worker: Option<f64>,
    #[serde(default)]
    pub exclude_models: Option<Vec<String>>,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchedulingPolicy {
    pub spend: SpendPolicy,
    pub quota_floor_percent: f64,
    pub quota_strain_percent: f64,
    pub rl_strain_threshold: f64,
}

pub const DEFAULT_POLICY: SchedulingPolicy = SchedulingPolicy {
    spend: SpendPolicy::SubscriptionFirst,
    quota_floor_percent: 5.0,
    quota_strain_percent: 25.0,
    rl_strain_threshold: 3.0,
};

#[derive(Clone, Debug, Default, Deserialize)]
pub struct BillingOverride {
    #[serde(default)]
    pub billing: Option<BillingDisposition>,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct SchedulingConfigInput {
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub spend: Option<SpendPolicy>,
    #[serde(default, rename = "quotaFloorPercent")]
    pub quota_floor_percent: Option<f64>,
    #[serde(default, rename = "quotaStrainPercent")]
    pub quota_strain_percent: Option<f64>,
    #[serde(default, rename = "rlStrainThreshold")]
    pub rl_strain_threshold: Option<f64>,
    #[serde(default)]
    pub archetypes: Option<IndexMap<String, WorkloadArchetypeOverride>>,
    #[serde(default)]
    pub overrides: Option<IndexMap<String, BillingOverride>>,
    #[serde(default)]
    pub capability_anchors: Option<IndexMap<String, CapabilityAnchorInput>>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaGate {
    pub state: QuotaGateState,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub remaining_percent: Option<f64>,
}

#[derive(Clone, Debug, Serialize)]
pub struct QualityProfile {
    pub value: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tier: Option<String>,
    pub source: EvidenceSource,
}

#[derive(Clone, Debug, Serialize)]
pub struct SpeedProfile {
    pub norm: f64,
    pub source: SpeedSource,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tps: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub samples: Option<f64>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnitCost {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usd: Option<f64>,
    pub source: CostSource,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct ModelCostProfile {
    pub route: String,
    pub identity: String,
    pub regime: BillingDisposition,
    pub quality: QualityProfile,
    pub speed: SpeedProfile,
    #[serde(rename = "unitCost")]
    pub unit_cost: UnitCost,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quota: Option<QuotaGate>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleRecommendation {
    pub archetype: String,
    pub route: String,
    pub identity: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub variant: Option<String>,
    pub regime: BillingDisposition,
    pub score: f64,
    pub quality: RecommendationQuality,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub unit_cost_usd: Option<f64>,
    pub unit_cost_source: CostSource,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub unit_cost_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub quota: Option<QuotaGate>,
    pub speed_norm: f64,
    pub speed_source: SpeedSource,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub size_class: Option<SizeClass>,
    pub rationale: String,
    pub overflow: bool,
    pub unproven: bool,
    pub effort_mismatch: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RecommendationQuality {
    pub value: f64,
    pub source: EvidenceSource,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SchedulingView {
    pub archetypes: Vec<WorkloadArchetype>,
    pub recommendations: IndexMap<String, Vec<ScheduleRecommendation>>,
    #[serde(rename = "priorVersion")]
    pub prior_version: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EffortResolution {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub variant: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tier: Option<String>,
    pub quality: f64,
    pub quality_source: EvidenceSource,
    pub effort_mismatch: bool,
}

/// HEURISTIC_TIER_QUALITY — looked up by the RAW variant string in TS.
fn heuristic_tier_quality(variant: &str) -> Option<f64> {
    match variant {
        "low" => Some(0.4),
        "medium" => Some(0.45),
        "high" => Some(0.5),
        "xhigh" => Some(0.52),
        "max" => Some(0.54),
        _ => None,
    }
}

/// SIZE_SMALLNESS
fn size_smallness(size_class: Option<SizeClass>) -> f64 {
    match size_class {
        None => 0.5,
        Some(SizeClass::S) => 1.0,
        Some(SizeClass::M) => 0.67,
        Some(SizeClass::L) => 0.33,
        Some(SizeClass::XL) => 0.0,
    }
}

fn fast_identity_pattern() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)fast|flash").expect("valid pattern"))
}

pub fn default_archetypes() -> Vec<WorkloadArchetype> {
    vec![
        WorkloadArchetype {
            name: "scout".into(),
            description: "Read-only discovery and localization; prefer fast, inexpensive models.".into(),
            min_quality: 0.3,
            effort_cap: None,
            min_size_class: None,
            max_size_class: Some(SizeClass::L),
            weights: WorkloadWeights { quality: 0.1, speed: 0.45, cost: 0.3, size: Some(0.15) },
            budget_usd_per_worker: None,
            exclude_models: None,
        },
        WorkloadArchetype {
            name: "builder".into(),
            description: "Parallel implementation; require stronger cognition while capping reasoning effort.".into(),
            min_quality: 0.5,
            effort_cap: Some("xhigh".into()),
            min_size_class: None,
            max_size_class: None,
            weights: WorkloadWeights { quality: 0.5, speed: 0.1, cost: 0.25, size: Some(0.1) },
            budget_usd_per_worker: None,
            exclude_models: None,
        },
        WorkloadArchetype {
            name: "reviewer".into(),
            description: "Review and audit follow-up; favor quality with moderate reasoning effort.".into(),
            min_quality: 0.5,
            effort_cap: Some("medium".into()),
            min_size_class: Some(SizeClass::XL),
            max_size_class: None,
            weights: WorkloadWeights { quality: 0.5, speed: 0.2, cost: 0.3, size: Some(0.0) },
            budget_usd_per_worker: None,
            exclude_models: None,
        },
    ]
}

fn merge_archetype(base: &WorkloadArchetype, over: Option<&WorkloadArchetypeOverride>) -> WorkloadArchetype {
    let mut merged = base.clone();
    let Some(over) = over else { return merged };
    if let Some(v) = &over.description {
        merged.description = v.clone();
    }
    if let Some(v) = over.min_quality {
        merged.min_quality = v;
    }
    if let Some(v) = &over.effort_cap {
        merged.effort_cap = Some(v.clone());
    }
    if let Some(v) = over.min_size_class {
        merged.min_size_class = Some(v);
    }
    if let Some(v) = over.max_size_class {
        merged.max_size_class = Some(v);
    }
    if let Some(v) = &over.weights {
        merged.weights = v.clone();
    }
    if let Some(v) = over.budget_usd_per_worker {
        merged.budget_usd_per_worker = Some(v);
    }
    if let Some(v) = &over.exclude_models {
        merged.exclude_models = Some(v.clone());
    }
    merged.name = base.name.clone();
    merged
}

/// resolveArchetypes: defaults (merged with same-name overrides) then custom
/// workloads in config insertion order.
pub fn resolve_archetypes(config: Option<&SchedulingConfigInput>) -> Vec<WorkloadArchetype> {
    let empty = IndexMap::new();
    let configured = config.and_then(|c| c.archetypes.as_ref()).unwrap_or(&empty);
    let defaults = default_archetypes();
    let mut result: Vec<WorkloadArchetype> = defaults
        .iter()
        .map(|base| merge_archetype(base, configured.get(&base.name)))
        .collect();
    for (name, over) in configured {
        if defaults.iter().any(|d| d.name == *name) {
            continue;
        }
        let base = WorkloadArchetype {
            name: name.clone(),
            description: "Custom delegation workload.".into(),
            min_quality: 0.5,
            effort_cap: None,
            min_size_class: None,
            max_size_class: None,
            weights: WorkloadWeights { quality: 0.4, speed: 0.3, cost: 0.3, size: None },
            budget_usd_per_worker: None,
            exclude_models: None,
        };
        result.push(merge_archetype(&base, Some(over)));
    }
    result
}

/// exclusionMatch: first entry equal to the full route, providerID, or identity.
pub fn exclusion_match(
    exclude_models: Option<&[String]>,
    model: &str,
    provider_id: &str,
    identity: Option<&str>,
) -> Option<String> {
    exclude_models?.iter().find(|entry| {
        entry.as_str() == model || entry.as_str() == provider_id || identity == Some(entry.as_str())
    }).cloned()
}

/// validateWorkload: error message or None.
pub fn validate_workload(workload: Option<&str>, archetypes: &[WorkloadArchetype]) -> Option<String> {
    let workload = workload?;
    if archetypes.iter().any(|a| a.name == workload) {
        return None;
    }
    Some(format!(
        "Unknown workload: {}. Valid workloads: {}",
        workload,
        archetypes.iter().map(|a| a.name.as_str()).collect::<Vec<_>>().join(", ")
    ))
}

pub fn resolve_policy(config: Option<&SchedulingConfigInput>) -> SchedulingPolicy {
    SchedulingPolicy {
        spend: config.and_then(|c| c.spend).unwrap_or(DEFAULT_POLICY.spend),
        quota_floor_percent: config.and_then(|c| c.quota_floor_percent).unwrap_or(DEFAULT_POLICY.quota_floor_percent),
        quota_strain_percent: config.and_then(|c| c.quota_strain_percent).unwrap_or(DEFAULT_POLICY.quota_strain_percent),
        rl_strain_threshold: config.and_then(|c| c.rl_strain_threshold).unwrap_or(DEFAULT_POLICY.rl_strain_threshold),
    }
}

pub fn detect_regime(auth_type: Option<&str>, over: Option<BillingDisposition>) -> BillingDisposition {
    if let Some(over) = over {
        return over;
    }
    match auth_type {
        Some("oauth") => BillingDisposition::Subscription,
        Some("api") | Some("wellknown") => BillingDisposition::Metered,
        _ => BillingDisposition::Unknown,
    }
}

pub fn quota_gate(
    remaining_percent: Option<f64>,
    rl_effective: Option<f64>,
    insufficient_quota_recent: Option<bool>,
    policy: Option<&SchedulingPolicy>,
) -> QuotaGate {
    let policy = policy.unwrap_or(&DEFAULT_POLICY);
    let rl = rl_effective.unwrap_or(0.0);
    if insufficient_quota_recent == Some(true)
        || remaining_percent.map(|r| r <= policy.quota_floor_percent) == Some(true)
    {
        return QuotaGate { state: QuotaGateState::Exhausted, remaining_percent };
    }
    if remaining_percent.map(|r| r <= policy.quota_strain_percent) == Some(true) || rl >= policy.rl_strain_threshold {
        return QuotaGate { state: QuotaGateState::Strained, remaining_percent };
    }
    if remaining_percent.is_none() && rl == 0.0 {
        return QuotaGate { state: QuotaGateState::NoData, remaining_percent: None };
    }
    QuotaGate { state: QuotaGateState::Ok, remaining_percent }
}

/// tierIndex: trim + lowercase indexOf into REASONING_TIER_ORDER, -1 on miss.
fn tier_index(variant: &str) -> i8 {
    let normalized = variant.trim().to_lowercase();
    REASONING_TIER_ORDER.iter().position(|t| *t == normalized).map(|i| i as i8).unwrap_or(-1)
}

fn size_class_rank(size_class: Option<SizeClass>) -> i8 {
    size_class.map(|sc| sc.rank()).unwrap_or(-1)
}

fn exceeds_max_size_class(size_class: Option<SizeClass>, max: Option<SizeClass>) -> bool {
    match (size_class, max) {
        (Some(sc), Some(max)) => size_class_rank(Some(sc)) > size_class_rank(Some(max)),
        _ => false,
    }
}

fn below_min_size_class(size_class: Option<SizeClass>, min: Option<SizeClass>) -> bool {
    match (size_class, min) {
        (Some(sc), Some(min)) => size_class_rank(Some(sc)) < size_class_rank(Some(min)),
        _ => false,
    }
}

/// normToTps: TPS_MIN * (TPS_MAX / TPS_MIN) ** norm = 10 * 15^norm.
pub fn norm_to_tps(norm: f64) -> f64 {
    speed::TPS_MIN * (speed::TPS_MAX / speed::TPS_MIN).powf(norm)
}

/// resolveEffort: lowest eligible tier meeting minQuality at that tier,
/// else the highest eligible tier (flagged unproven downstream).
pub fn resolve_effort(
    route: &ModelRoute,
    archetype: &WorkloadArchetype,
    top_tier_disabled_min_size_class: Option<SizeClass>,
    anchors: Option<&[CapabilityAnchor]>,
) -> EffortResolution {
    let builtin;
    let anchors = match anchors {
        Some(a) => a,
        None => {
            builtin = prior::builtin_anchors();
            &builtin
        }
    };
    let anchor = prior::capability_anchor(Some(&route.identity), anchors);
    let mut tiered: Vec<String> = route.variants.iter().filter(|v| tier_index(v) >= 0).cloned().collect();
    tiered.sort_by(|a, b| tier_index(a).cmp(&tier_index(b)));
    let min_size_class = top_tier_disabled_min_size_class.unwrap_or(DEFAULT_TOP_TIER_DISABLED_MIN_SIZE_CLASS);
    let top_tier_disabled = size_class_rank(route.size_class) >= size_class_rank(Some(min_size_class));
    let offered: &[String] = if top_tier_disabled && !tiered.is_empty() { &tiered[..tiered.len() - 1] } else { &tiered };
    let cap = archetype.effort_cap.as_deref().map(tier_index).unwrap_or(-1);
    let eligible: Vec<&String> = if cap < 0 {
        offered.iter().collect()
    } else {
        offered.iter().filter(|v| tier_index(v) <= cap).collect()
    };
    if eligible.is_empty() {
        return EffortResolution {
            variant: None,
            tier: None,
            quality: FALLBACK_HEURISTIC_QUALITY,
            quality_source: EvidenceSource::Heuristic,
            effort_mismatch: !route.variants.is_empty(),
        };
    }
    let quality_at = |variant: &str| -> (f64, EvidenceSource) {
        if let Some(anchor) = &anchor {
            if let Some(reconstructed) = prior::reconstruct_score(anchor, Some(variant), &DEFAULT_CAPABILITY_PRIOR_PARAMS) {
                let source = if variant == anchor.anchor_tier.as_str() {
                    EvidenceSource::DeepsweAnchor
                } else {
                    EvidenceSource::Curve
                };
                return (reconstructed, source);
            }
        }
        (heuristic_tier_quality(variant).unwrap_or(FALLBACK_HEURISTIC_QUALITY), EvidenceSource::Heuristic)
    };
    let selected = eligible
        .iter()
        .copied()
        .find(|v| quality_at(v).0 >= archetype.min_quality)
        .unwrap_or_else(|| *eligible.last().expect("non-empty"));
    let (quality, source) = quality_at(selected);
    EffortResolution {
        variant: Some((*selected).clone()),
        tier: Some((*selected).clone()),
        quality,
        quality_source: source,
        effort_mismatch: false,
    }
}

#[allow(clippy::too_many_arguments)]
fn build_profile(
    route: &ModelRoute,
    regime: BillingDisposition,
    pricing: Option<&ModelPricing>,
    quota: Option<&QuotaGate>,
    workload: &str,
    effort: Option<&str>,
    quality: QualityProfile,
    speed_evidence: Option<&RouteSpeedEvidence>,
) -> ModelCostProfile {
    let speed = speed::blended_speed_norm(
        speed_evidence,
        crate::size::static_speed_norm(route.size_class, &route.identity),
        effort,
    );
    let cost = pricing::project_cost(pricing, regime, None, Some(workload), Some(effort.unwrap_or("medium")));
    let speed_profile = if speed.source == SpeedSource::Heuristic {
        SpeedProfile { norm: speed.norm, source: speed.source, tps: None, samples: None }
    } else {
        SpeedProfile {
            norm: speed.norm,
            source: speed.source,
            tps: Some(norm_to_tps(speed.norm)),
            samples: Some(speed_evidence.map(|e| e.samples).unwrap_or(0.0)),
        }
    };
    let unit_cost = match cost {
        pricing::CostProjection::Known { usd, source } => UnitCost { usd: Some(usd), source, reason: None },
        pricing::CostProjection::Unknown { source, reason } => UnitCost { usd: None, source, reason: Some(reason) },
    };
    let quota = if regime == BillingDisposition::Subscription {
        Some(quota.cloned().unwrap_or(QuotaGate { state: QuotaGateState::NoData, remaining_percent: None }))
    } else {
        None
    };
    ModelCostProfile {
        route: route.model.clone(),
        identity: route.identity.clone(),
        regime,
        quality,
        speed: speed_profile,
        unit_cost,
        quota,
    }
}

/// normalized: (value - min) / (max - min); 0.5 when all values equal.
fn normalized(value: f64, values: &[f64]) -> f64 {
    let min = values.iter().copied().reduce(f64::min).expect("non-empty");
    let max = values.iter().copied().reduce(f64::max).expect("non-empty");
    if min == max {
        return 0.5;
    }
    (value - min) / (max - min)
}

#[derive(Clone, Debug)]
struct Candidate {
    route: ModelRoute,
    profile: ModelCostProfile,
    variant: Option<String>,
    effort_mismatch: bool,
    quality: f64,
    score: f64,
    unproven: bool,
    overflow: bool,
}

fn cmp_num(a: f64, b: f64) -> Ordering {
    (a - b).partial_cmp(&0.0).unwrap_or(Ordering::Equal)
}

fn score_candidates(candidates: &mut [Candidate], archetype: &WorkloadArchetype) {
    let quality: Vec<f64> = candidates.iter().map(|c| c.quality).collect();
    let speed: Vec<f64> = candidates.iter().map(|c| c.profile.speed.norm).collect();
    let known_positive_costs: Vec<f64> = candidates
        .iter()
        .filter_map(|c| c.profile.unit_cost.usd.filter(|u| *u > 0.0))
        .collect();
    let fallback_cost = if known_positive_costs.is_empty() {
        f64::EPSILON
    } else {
        known_positive_costs.iter().copied().reduce(f64::max).expect("non-empty") * 1.1
    };
    let cost: Vec<f64> = candidates.iter().map(|c| c.profile.unit_cost.usd.unwrap_or(fallback_cost)).collect();
    let size_weight = archetype.weights.size.unwrap_or(0.0);
    for (index, candidate) in candidates.iter_mut().enumerate() {
        candidate.score = archetype.weights.quality * normalized(candidate.quality, &quality)
            + archetype.weights.speed * normalized(candidate.profile.speed.norm, &speed)
            + archetype.weights.cost * (1.0 - normalized(cost[index], &cost))
            + (if size_weight > 0.0 { size_weight * size_smallness(candidate.route.size_class) } else { 0.0 })
            + (if candidate.route.preferred { 0.05 } else { 0.0 });
    }
}

fn candidate_order(a: &Candidate, b: &Candidate) -> Ordering {
    cmp_num(a.unproven as u8 as f64, b.unproven as u8 as f64)
        .then_with(|| cmp_num(b.score, a.score))
        .then_with(|| cmp_num(b.profile.speed.norm, a.profile.speed.norm))
        .then_with(|| cmp_num(b.route.preferred as u8 as f64, a.route.preferred as u8 as f64))
        .then_with(|| cmp_num(b.route.identity_confidence.rank() as f64, a.route.identity_confidence.rank() as f64))
        .then_with(|| locale_compare(&a.route.model, &b.route.model))
}

fn speed_rationale(candidate: &Candidate) -> String {
    let speed = &candidate.profile.speed;
    if speed.source == SpeedSource::Local || speed.source == SpeedSource::Blended {
        let tps = js_round(speed.tps.unwrap_or_else(|| norm_to_tps(speed.norm)));
        return format!(
            "{}{} tps {} (n={})",
            if speed.source == SpeedSource::Blended { "~" } else { "" },
            js_number_string(tps),
            speed.source.as_str(),
            js_number_string(speed.samples.unwrap_or(0.0))
        );
    }
    let norm = js_round(speed.norm * 100.0) / 100.0;
    match candidate.route.size_class {
        None => format!("{} static", js_number_string(norm)),
        Some(sc) => format!(
            "{} static ({}{})",
            js_number_string(norm),
            sc.as_str(),
            if fast_identity_pattern().is_match(&candidate.route.identity) { "+fast" } else { "" }
        ),
    }
}

fn rationale(candidate: &Candidate) -> String {
    let quality = format!(
        "{}% {}",
        js_number_string(js_round(candidate.quality * 100.0)),
        candidate.profile.quality.source.as_str()
    );
    let quota = candidate
        .profile
        .quota
        .as_ref()
        .map(|q| match q.remaining_percent {
            None => format!(", quota {}", q.state.as_str()),
            Some(rp) => format!(", quota {}% ({})", js_number_string(rp), q.state.as_str()),
        })
        .unwrap_or_default();
    let cost = match candidate.profile.regime {
        BillingDisposition::Subscription => format!("$0 subscription{}", quota),
        BillingDisposition::Free => "$0 free".to_string(),
        _ => match candidate.profile.unit_cost.usd {
            None => "cost unknown".to_string(),
            Some(usd) => format!("${}/task {}", js_to_fixed_2(usd), candidate.profile.unit_cost.source.as_str()),
        },
    };
    let parts: Vec<String> = [
        Some(quality),
        Some(cost),
        Some(speed_rationale(candidate)),
        candidate.route.size_class.map(|sc| format!("size {}", sc.as_str())),
        candidate.unproven.then(|| "unproven".to_string()),
        candidate.effort_mismatch.then(|| "effort-mismatch".to_string()),
    ]
    .into_iter()
    .flatten()
    .filter(|part| !part.is_empty())
    .collect();
    parts.join(" · ")
}

fn recommendation(candidate: &Candidate, archetype: &WorkloadArchetype) -> ScheduleRecommendation {
    ScheduleRecommendation {
        archetype: archetype.name.clone(),
        route: candidate.route.model.clone(),
        identity: candidate.route.identity.clone(),
        variant: candidate.variant.clone(),
        regime: candidate.profile.regime,
        score: candidate.score,
        quality: RecommendationQuality { value: candidate.quality, source: candidate.profile.quality.source },
        unit_cost_usd: candidate.profile.unit_cost.usd,
        unit_cost_source: candidate.profile.unit_cost.source,
        unit_cost_reason: candidate.profile.unit_cost.reason.clone(),
        quota: candidate.profile.quota.clone(),
        speed_norm: candidate.profile.speed.norm,
        speed_source: candidate.profile.speed.source,
        size_class: candidate.route.size_class,
        rationale: rationale(candidate),
        overflow: candidate.overflow,
        unproven: candidate.unproven,
        effort_mismatch: candidate.effort_mismatch,
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveScheduleInput {
    pub routes: Vec<ModelRoute>,
    pub archetype: WorkloadArchetype,
    #[serde(default)]
    pub pricing: Option<IndexMap<String, ModelPricing>>,
    #[serde(default)]
    pub regimes: Option<IndexMap<String, BillingDisposition>>,
    #[serde(default)]
    pub quota: Option<IndexMap<String, QuotaGate>>,
    #[serde(default)]
    pub policy: Option<SchedulingPolicy>,
    #[serde(default)]
    pub speed_evidence: Option<IndexMap<String, RouteSpeedEvidence>>,
    #[serde(default)]
    pub top_tier_disabled_min_size_class: Option<SizeClass>,
    #[serde(default)]
    pub anchors: Option<Vec<CapabilityAnchor>>,
    #[serde(default)]
    pub limit: Option<f64>,
}

/// resolveSchedule: filter → effort → profile → score → regime layering →
/// dedupe by route (first wins) → limit → recommendations.
pub fn resolve_schedule(input: &ResolveScheduleInput) -> Vec<ScheduleRecommendation> {
    let policy = input.policy.as_ref().unwrap_or(&DEFAULT_POLICY);
    let empty_regimes = IndexMap::new();
    let regimes = input.regimes.as_ref().unwrap_or(&empty_regimes);
    let mut candidates: Vec<Candidate> = Vec::new();
    for route in &input.routes {
        if route.suppressed || route.dormant {
            continue;
        }
        if exclusion_match(input.archetype.exclude_models.as_deref(), &route.model, &route.provider_id, Some(&route.identity)).is_some() {
            continue;
        }
        if exceeds_max_size_class(route.size_class, input.archetype.max_size_class) {
            continue;
        }
        if below_min_size_class(route.size_class, input.archetype.min_size_class) {
            continue;
        }
        let effort = resolve_effort(route, &input.archetype, input.top_tier_disabled_min_size_class, input.anchors.as_deref());
        let regime = regimes
            .get(&route.model)
            .or_else(|| regimes.get(&route.identity))
            .or_else(|| regimes.get(&route.provider_id))
            .copied()
            .unwrap_or(BillingDisposition::Unknown);
        let profile = build_profile(
            route,
            regime,
            input.pricing.as_ref().and_then(|p| p.get(&route.model)),
            input.quota.as_ref().and_then(|q| q.get(&route.model)),
            &input.archetype.name,
            effort.variant.as_deref(),
            QualityProfile { value: effort.quality, tier: effort.tier.clone(), source: effort.quality_source },
            input.speed_evidence.as_ref().and_then(|s| s.get(&route.model)),
        );
        if profile.quota.as_ref().map(|q| q.state) == Some(QuotaGateState::Exhausted) {
            continue;
        }
        let unproven = effort.quality_source == EvidenceSource::Heuristic || effort.quality < input.archetype.min_quality;
        if let (Some(budget), Some(usd)) = (input.archetype.budget_usd_per_worker, profile.unit_cost.usd) {
            if usd > budget {
                continue;
            }
        }
        candidates.push(Candidate {
            route: route.clone(),
            profile,
            variant: effort.variant,
            effort_mismatch: effort.effort_mismatch,
            quality: effort.quality,
            score: 0.0,
            unproven,
            overflow: false,
        });
    }
    if candidates.is_empty() {
        return Vec::new();
    }
    score_candidates(&mut candidates, &input.archetype);
    let mut zero_paid: Vec<Candidate> = candidates
        .iter()
        .filter(|c| c.profile.regime == BillingDisposition::Subscription || c.profile.regime == BillingDisposition::Free)
        .cloned()
        .collect();
    zero_paid.sort_by(candidate_order);
    let mut metered: Vec<Candidate> = candidates
        .iter()
        .filter(|c| c.profile.regime != BillingDisposition::Subscription && c.profile.regime != BillingDisposition::Free)
        .cloned()
        .collect();
    metered.sort_by(candidate_order);
    let eligible_zero_paid: Vec<Candidate> = zero_paid
        .iter()
        .filter(|c| {
            c.profile.regime == BillingDisposition::Free
                || c.profile.quota.as_ref().map(|q| q.state) == Some(QuotaGateState::Ok)
                || c.profile.quota.as_ref().map(|q| q.state) == Some(QuotaGateState::NoData)
        })
        .cloned()
        .collect();
    let strained_subscription: Vec<Candidate> = zero_paid
        .iter()
        .filter(|c| c.profile.quota.as_ref().map(|q| q.state) == Some(QuotaGateState::Strained))
        .cloned()
        .collect();
    let with_overflow = |items: &[Candidate]| -> Vec<Candidate> {
        items.iter().cloned().map(|mut c| { c.overflow = true; c }).collect()
    };
    let ordered: Vec<Candidate> = match policy.spend {
        SpendPolicy::SubscriptionFirst => {
            if !eligible_zero_paid.is_empty() {
                let mut ordered = vec![eligible_zero_paid[0].clone()];
                ordered.extend(with_overflow(&metered));
                ordered.extend(eligible_zero_paid[1..].iter().cloned());
                ordered.extend(with_overflow(&strained_subscription));
                ordered
            } else {
                let mut ordered = metered;
                ordered.extend(with_overflow(&strained_subscription));
                ordered
            }
        }
        SpendPolicy::MeteredFirst => {
            if !metered.is_empty() {
                let mut ordered = metered;
                ordered.extend(with_overflow(&eligible_zero_paid));
                ordered.extend(with_overflow(&strained_subscription));
                ordered
            } else {
                let mut ordered = eligible_zero_paid;
                ordered.extend(with_overflow(&strained_subscription));
                ordered
            }
        }
    };
    let mut unique: IndexMap<String, Candidate> = IndexMap::new();
    for candidate in ordered {
        unique.entry(candidate.route.model.clone()).or_insert(candidate);
    }
    let limit = input.limit.unwrap_or(3.0).max(1.0).trunc() as usize;
    unique.values().take(limit).map(|c| recommendation(c, &input.archetype)).collect()
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildSchedulingViewInput {
    pub routes: Vec<ModelRoute>,
    #[serde(default)]
    pub config: Option<SchedulingConfigInput>,
    #[serde(default)]
    pub auth_types: Option<IndexMap<String, Option<String>>>,
    #[serde(default)]
    pub pricing: Option<IndexMap<String, ModelPricing>>,
    #[serde(default)]
    pub quota: Option<IndexMap<String, QuotaGate>>,
    #[serde(default)]
    pub speed_evidence: Option<IndexMap<String, RouteSpeedEvidence>>,
    #[serde(default)]
    pub top_tier_disabled_min_size_class: Option<SizeClass>,
    #[serde(default)]
    pub limit: Option<f64>,
}

/// buildSchedulingView: archetypes + per-archetype recommendations + priorVersion.
pub fn build_scheduling_view(input: &BuildSchedulingViewInput) -> SchedulingView {
    let archetypes = resolve_archetypes(input.config.as_ref());
    let policy = resolve_policy(input.config.as_ref());
    let anchors: Option<Vec<CapabilityAnchor>> = input
        .config
        .as_ref()
        .and_then(|c| c.capability_anchors.as_ref())
        .map(|configured| {
            let mut anchors = prior::configured_anchors(configured);
            anchors.extend(prior::builtin_anchors());
            anchors
        });
    let empty_auth = IndexMap::new();
    let auth_types = input.auth_types.as_ref().unwrap_or(&empty_auth);
    let empty_overrides = IndexMap::new();
    let overrides = input.config.as_ref().and_then(|c| c.overrides.as_ref()).unwrap_or(&empty_overrides);
    let mut regimes: IndexMap<String, BillingDisposition> = IndexMap::new();
    for route in &input.routes {
        let billing = overrides
            .get(&route.model)
            .and_then(|o| o.billing)
            .or_else(|| overrides.get(&route.identity).and_then(|o| o.billing))
            .or_else(|| overrides.get(&route.provider_id).and_then(|o| o.billing));
        let regime = detect_regime(auth_types.get(&route.provider_id).and_then(|s| s.as_deref()), billing);
        regimes.insert(route.model.clone(), regime);
    }
    let recommendations: IndexMap<String, Vec<ScheduleRecommendation>> = archetypes
        .iter()
        .map(|archetype| {
            (
                archetype.name.clone(),
                resolve_schedule(&ResolveScheduleInput {
                    routes: input.routes.clone(),
                    archetype: archetype.clone(),
                    pricing: input.pricing.clone(),
                    regimes: Some(regimes.clone()),
                    quota: input.quota.clone(),
                    policy: Some(policy),
                    speed_evidence: input.speed_evidence.clone(),
                    top_tier_disabled_min_size_class: input.top_tier_disabled_min_size_class,
                    anchors: anchors.clone(),
                    limit: input.limit,
                }),
            )
        })
        .collect();
    SchedulingView { archetypes, recommendations, prior_version: CAPABILITY_PRIOR_VERSION.to_string() }
}

fn display_recommendation(item: &ScheduleRecommendation) -> String {
    format!(
        "{}{} [{}]{}",
        item.route,
        item.variant.as_ref().map(|v| format!(" variant {}", v)).unwrap_or_default(),
        item.rationale,
        if item.overflow { " (overflow)" } else { "" }
    )
}

const SCHEDULING_DISCLOSURE_PREFIX: &str = "## Subagent Model Scheduling\n\nDeclare workload on every task/chimera_swarm dispatch (drives scheduling and records attribution for future telemetry):\n";
const SCHEDULING_DISCLOSURE_FOOTER: &str = "\nNo model selector + workload => scheduler picks; workload + explicit model => records attribution for future telemetry. Split heterogeneous workloads by archetype.";

/// disclosure(view): budget-bounded scheduling guidance.
pub fn disclosure(view: &SchedulingView, max_chars: usize) -> Option<String> {
    let mut lines: Vec<String> = Vec::new();
    for archetype in &view.archetypes {
        let empty: Vec<ScheduleRecommendation> = Vec::new();
        let recommendations = view.recommendations.get(&archetype.name).unwrap_or(&empty);
        if recommendations.is_empty() {
            lines.push(format!("- {}: no feasible current route", archetype.name));
            continue;
        }
        let marker = if recommendations.iter().any(|item| !item.unproven) {
            ""
        } else {
            " no-proven-candidate (unproven fallback)"
        };
        if recommendations.iter().all(|item| item.overflow) {
            lines.push(format!("- {}: {}{}", archetype.name, archetype.description, marker));
            lines.push(format!("  overflow only: {}", display_recommendation(&recommendations[0])));
            continue;
        }
        lines.push(format!("- {}: {}{}", archetype.name, archetype.description, marker));
        lines.push(format!("  pick: {}", display_recommendation(&recommendations[0])));
        if let Some(alt) = recommendations.get(1) {
            lines.push(format!("  alt: {}", display_recommendation(alt)));
        }
    }
    for included in (0..=lines.len()).rev() {
        let omitted = lines.len() - included;
        let omission = if omitted > 0 {
            format!("\n- {} scheduling lines omitted by the {}-character budget.", omitted, max_chars)
        } else {
            String::new()
        };
        let text = format!(
            "{}{}{}{}",
            SCHEDULING_DISCLOSURE_PREFIX,
            lines[..included].join("\n"),
            omission,
            SCHEDULING_DISCLOSURE_FOOTER
        );
        if utf16_len(&text) <= max_chars {
            return Some(text);
        }
    }
    None
}

/// disclosureProjection(view): byte-contract JSON string (insertion order).
pub fn disclosure_projection(view: &SchedulingView) -> String {
    let archetypes: Vec<Value> = view
        .archetypes
        .iter()
        .map(|item| {
            let mut map = Map::new();
            map.insert("name".into(), Value::String(item.name.clone()));
            map.insert("description".into(), Value::String(item.description.clone()));
            Value::Object(map)
        })
        .collect();
    let mut recommendations = Map::new();
    for (name, items) in &view.recommendations {
        let projected: Vec<Value> = items
            .iter()
            .map(|item| {
                let mut map = Map::new();
                map.insert("route".into(), Value::String(item.route.clone()));
                if let Some(variant) = &item.variant {
                    map.insert("variant".into(), Value::String(variant.clone()));
                }
                map.insert("score".into(), serde_json::to_value(item.score).expect("finite f64"));
                map.insert("rationale".into(), Value::String(item.rationale.clone()));
                map.insert("overflow".into(), Value::Bool(item.overflow));
                Value::Object(map)
            })
            .collect();
        recommendations.insert(name.clone(), Value::Array(projected));
    }
    let mut root = Map::new();
    root.insert("priorVersion".into(), Value::String(view.prior_version.clone()));
    root.insert("archetypes".into(), Value::Array(archetypes));
    root.insert("recommendations".into(), Value::Object(recommendations));
    js_stringify(&Value::Object(root))
}

#[derive(Clone, Debug, Serialize)]
#[serde(untagged)]
pub enum Selection {
    Error { error: String },
    Ok {
        workload: String,
        model: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        variant: Option<String>,
        recommendation: ScheduleRecommendation,
    },
}

/// selectionForWorkload: first non-overflow recommendation, else error.
pub fn selection_for_workload(view: &SchedulingView, workload: &str) -> Selection {
    if let Some(error) = validate_workload(Some(workload), &view.archetypes) {
        return Selection::Error { error };
    }
    let empty: Vec<ScheduleRecommendation> = Vec::new();
    let recommendation = view
        .recommendations
        .get(workload)
        .unwrap_or(&empty)
        .iter()
        .find(|item| !item.overflow);
    let Some(recommendation) = recommendation else {
        return Selection::Error {
            error: format!("No currently eligible route for workload: {}; overflow routes are advisory only", workload),
        };
    };
    Selection::Ok {
        workload: workload.to_string(),
        model: recommendation.route.clone(),
        variant: recommendation.variant.clone(),
        recommendation: recommendation.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::identity::IdentityConfidence;

    fn route(identity: &str, provider_id: &str, variants: &[&str]) -> ModelRoute {
        ModelRoute {
            identity: identity.to_string(),
            identity_confidence: IdentityConfidence::Explicit,
            provider_id: provider_id.to_string(),
            model_id: identity.to_string(),
            model: format!("{}/{}", provider_id, identity),
            name: identity.to_string(),
            variants: variants.iter().map(|s| s.to_string()).collect(),
            size_class: crate::size::resolve_size_class(identity, None),
            source: "config".to_string(),
            dormant: false,
            preferred: false,
            suppressed: false,
        }
    }

    fn archetype(name: &str) -> WorkloadArchetype {
        default_archetypes().into_iter().find(|a| a.name == name).unwrap()
    }

    fn pricing() -> ModelPricing {
        serde_json::from_value(serde_json::json!({
            "input": 1.0, "output": 2.0, "cache": { "read": 0.5, "write": 1.0 }
        }))
        .unwrap()
    }

    #[test]
    fn builder_low_curve_pin() {
        let result = resolve_schedule(&ResolveScheduleInput {
            routes: vec![route("deepseek-v4-pro", "test-metered", &["low", "max"])],
            archetype: archetype("builder"),
            pricing: Some(IndexMap::from([("test-metered/deepseek-v4-pro".to_string(), pricing())])),
            regimes: Some(IndexMap::from([("test-metered".to_string(), BillingDisposition::Metered)])),
            quota: None,
            policy: None,
            speed_evidence: None,
            top_tier_disabled_min_size_class: None,
            anchors: None,
            limit: None,
        });
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].variant.as_deref(), Some("low"));
        assert_eq!(result[0].quality.source, EvidenceSource::Curve);
        assert_eq!(result[0].unit_cost_usd, Some(0.124));
        assert!(result[0].unproven);
        assert!(result[0].rationale.contains("curve"));
        assert!(result[0].rationale.contains("provider-pricing"));
    }

    #[test]
    fn subscription_first_layering_pin() {
        let result = resolve_schedule(&ResolveScheduleInput {
            routes: vec![
                route("kimi-k3", "test-metered", &["medium", "max"]),
                route("gpt-5.6-sol", "test-sub", &["medium", "max"]),
            ],
            archetype: archetype("reviewer"),
            pricing: Some(IndexMap::from([(
                "test-metered/kimi-k3".to_string(),
                serde_json::from_value(serde_json::json!({
                    "input": 3.0, "output": 15.0, "cache": { "read": 0.3, "write": 3.75 }
                }))
                .unwrap(),
            )])),
            regimes: Some(IndexMap::from([
                ("test-metered".to_string(), BillingDisposition::Metered),
                ("test-sub".to_string(), BillingDisposition::Subscription),
            ])),
            quota: None,
            policy: None,
            speed_evidence: None,
            top_tier_disabled_min_size_class: None,
            anchors: None,
            limit: None,
        });
        assert_eq!(result.iter().map(|r| r.route.as_str()).collect::<Vec<_>>(), ["test-sub/gpt-5.6-sol", "test-metered/kimi-k3"]);
        assert_eq!(result[0].unit_cost_usd, Some(0.0));
        assert_eq!(result[0].quota.as_ref().unwrap().state, QuotaGateState::NoData);
        assert!(result[1].overflow);
    }

    #[test]
    fn effort_mismatch_pin() {
        let cap = WorkloadArchetype { min_quality: 0.1, effort_cap: Some("low".into()), ..archetype("builder") };
        let r = resolve_effort(&route("gpt-5.6-sol", "test", &["ultra"]), &cap, None, None);
        assert_eq!(r.variant, None);
        assert!(r.effort_mismatch);
        let r = resolve_effort(&route("gpt-5.6-sol", "test", &[]), &cap, None, None);
        assert!(!r.effort_mismatch);
        let r = resolve_effort(&route("gpt-5.5", "test", &["ultra", "low"]), &cap, None, None);
        assert_eq!(r.variant.as_deref(), Some("low"));
    }

    #[test]
    fn xl_top_tier_disabled_pin() {
        let open = WorkloadArchetype {
            name: "open".into(),
            description: String::new(),
            min_quality: 0.5,
            effort_cap: None,
            min_size_class: None,
            max_size_class: None,
            weights: WorkloadWeights { quality: 1.0, speed: 0.0, cost: 0.0, size: None },
            budget_usd_per_worker: None,
            exclude_models: None,
        };
        let qwen = resolve_effort(&route("qwen3.8-max", "test", &["low", "medium", "high", "xhigh"]), &open, None, None);
        assert_ne!(qwen.variant.as_deref(), Some("xhigh"));
        let large = resolve_effort(&route("deepseek-v4-pro", "test", &["low", "max"]), &open, None, None);
        assert_eq!(large.variant.as_deref(), Some("max"));
    }
}