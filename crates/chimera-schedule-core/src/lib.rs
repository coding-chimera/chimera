//! # chimera-schedule-core — pure scheduling snapshot lib + `scheduling.view.v1` napi face
//!
//! Pure-Rust port of the TS subagent scheduling-snapshot pure functions,
//! proven by dual-arm byte-for-byte JSON parity (191 golden cases + negative
//! tests). Since the 2026-11-30 standing policy (RUST_FULL_MIGRATION_PLAN.md
//! §16: verified pure-function ports wire into production default-on), this
//! sibling crate also carries its own N-API production face ([`napi`],
//! CONTRACT.md status: implemented). `chimera-session-data` is never modified.
//!
//! ## Ported surface (TS source of truth in packages/chimera/src)
//!
//! | Rust module | TS source |
//! |---|---|
//! | [`collation`] | localeCompare / default-sort semantics (empirical pin) |
//! | [`json`] | JSON.stringify / Math.round / toFixed number semantics |
//! | [`identity`] | provider/model-identity.ts (normalize/resolve/keys) |
//! | [`size`] | agent/subagent-model-size.ts |
//! | [`prior`] | agent/subagent-capability-prior.ts |
//! | [`pricing`] | agent/subagent-model-pricing.ts |
//! | [`speed`] | agent/subagent-speed-evidence.ts (blendedSpeedNorm/TPS only) |
//! | [`routing`] | config/subagent-routing.ts (pure state/score parts) |
//! | [`permission`] | util/wildcard.ts match + permission/evaluate.ts |
//! | [`catalog`] | agent/subagent-model-catalog.ts (buildSnapshot/visible/applyPreferences/routes/disclosure/projection) |
//! | [`scheduling`] | agent/subagent-model-scheduling.ts (full pure surface) |
//!
//! ## Deliberately NOT ported (stay TS)
//!
//! - Effect orchestration: `SubagentModelCatalog.snapshot/withPreferences/
//!   resolveRoute`, `subagent-model-scheduling-runtime.ts` (currentSnapshot),
//!   routing state file IO/locking/mutations, Permission service flow.
//! - `suggest()` (fuzzysort), `ModelIdentity.group`, tagged error classes,
//!   speed telemetry aggregation (`aggregateSpeedEvents` & friends).
//! - The napi face ([`napi`]) exposes ONLY the stateless `compute` dispatch
//!   (`scheduleView`) plus `contractInfo`; no Effect/service handles cross the
//!   FFI. Wiring conventions are frozen in CONTRACT.md (capability
//!   `scheduling.view.v1`, sibling-crate host, default-on with the
//!   `CHIMERA_SCHEDULING_VIEW_NATIVE=0` emergency kill switch).
//!
//! ## Parity harness
//!
//! `fixtures/gen.ts` (bun, read-only against production TS) emits
//! `fixtures/cases/<id>.json` = { id, kind, input, golden }. `tests/parity.rs`
//! recomputes every case through [`compute`], canonicalizes both arms
//! ([`json::canon_string`]) and compares byte-for-byte; it also writes the
//! Rust arm's output to `fixtures/out/<id>.json`, which the TS-side test
//! `packages/chimera/test/agent/schedule-rust-parity.test.ts` compares
//! against a LIVE TS recomputation (dual-arm reconciliation, hard gate
//! `SCHEDULE_RUST_EXPECT=1`).

pub mod catalog;
pub mod collation;
pub mod identity;
pub mod json;
pub mod permission;
pub mod pricing;
pub mod prior;
pub mod routing;
pub mod scheduling;
pub mod size;
pub mod speed;
mod napi;


use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value};

fn de<T: DeserializeOwned>(input: &Value) -> Result<T, String> {
    serde_json::from_value(input.clone()).map_err(|e| format!("input deserialize: {e}"))
}

fn de_owned<T: DeserializeOwned>(input: Value) -> Result<T, String> {
    serde_json::from_value(input).map_err(|e| format!("input deserialize: {e}"))
}

fn val<T: serde::Serialize>(output: T) -> Result<Value, String> {
    serde_json::to_value(output).map_err(|e| format!("output serialize: {e}"))
}

fn to_json<T: serde::Serialize>(output: T) -> Result<String, String> {
    serde_json::to_string(&output).map_err(|e| format!("output serialize: {e}"))
}

macro_rules! dispatch_compute {
    ($kind:expr, $input:expr, $de:ident, $emit:ident) => {
        match $kind {
        "buildSnapshot" => $emit(catalog::build_snapshot(&$de($input)?)),
        "visible" => {
            #[derive(Deserialize)]
            struct In {
                snapshot: catalog::Snapshot,
                ruleset: permission::Ruleset,
            }
            let input: In = $de($input)?;
            $emit(catalog::visible(&input.snapshot, &input.ruleset))
        }
        "applyPreferences" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct In {
                snapshot: catalog::Snapshot,
                state: routing::State,
                #[serde(rename = "projectID")]
                project_id: String,
            }
            let input: In = $de($input)?;
            $emit(catalog::apply_preferences(&input.snapshot, &input.state, &input.project_id))
        }
        "catalogRoutes" => {
            #[derive(Deserialize)]
            struct In {
                snapshot: catalog::Snapshot,
                query: catalog::RoutesQuery,
            }
            let input: In = $de($input)?;
            $emit(catalog::routes_query(&input.snapshot, &input.query))
        }
        "catalogDisclosure" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct In {
                snapshot: catalog::Snapshot,
                #[serde(default)]
                max_chars: Option<usize>,
            }
            let input: In = $de($input)?;
            $emit(catalog::disclosure(&input.snapshot, input.max_chars.unwrap_or(catalog::DISCLOSURE_MAX_CHARS)))
        }
        "catalogDisclosureProjection" => {
            #[derive(Deserialize)]
            struct In {
                snapshot: catalog::Snapshot,
            }
            let input: In = $de($input)?;
            $emit(catalog::disclosure_projection(&input.snapshot))
        }
        "resolveSchedule" => $emit(scheduling::resolve_schedule(&$de($input)?)),
        "buildSchedulingView" => $emit(scheduling::build_scheduling_view(&$de($input)?)),
        "resolveEffort" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Opts {
                #[serde(default)]
                top_tier_disabled_min_size_class: Option<size::SizeClass>,
                #[serde(default)]
                anchors: Option<Vec<prior::CapabilityAnchor>>,
            }
            #[derive(Deserialize)]
            struct In {
                route: catalog::ModelRoute,
                archetype: scheduling::WorkloadArchetype,
                #[serde(default)]
                opts: Option<Opts>,
            }
            let input: In = $de($input)?;
            let opts = input.opts.unwrap_or(Opts { top_tier_disabled_min_size_class: None, anchors: None });
            $emit(scheduling::resolve_effort(
                &input.route,
                &input.archetype,
                opts.top_tier_disabled_min_size_class,
                opts.anchors.as_deref(),
            ))
        }
        "schedulingDisclosure" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct In {
                view: scheduling::SchedulingView,
                #[serde(default)]
                max_chars: Option<usize>,
            }
            let input: In = $de($input)?;
            $emit(scheduling::disclosure(&input.view, input.max_chars.unwrap_or(scheduling::DISCLOSURE_MAX_CHARS)))
        }
        "schedulingDisclosureProjection" => {
            #[derive(Deserialize)]
            struct In {
                view: scheduling::SchedulingView,
            }
            let input: In = $de($input)?;
            $emit(scheduling::disclosure_projection(&input.view))
        }
        "selectionForWorkload" => {
            #[derive(Deserialize)]
            struct In {
                view: scheduling::SchedulingView,
                workload: String,
            }
            let input: In = $de($input)?;
            $emit(scheduling::selection_for_workload(&input.view, &input.workload))
        }
        "validateWorkload" => {
            #[derive(Deserialize)]
            struct In {
                #[serde(default)]
                workload: Option<String>,
                archetypes: Vec<scheduling::WorkloadArchetype>,
            }
            let input: In = $de($input)?;
            $emit(scheduling::validate_workload(input.workload.as_deref(), &input.archetypes))
        }
        "exclusionMatch" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct RouteLike {
                model: String,
                #[serde(rename = "providerID")]
                provider_id: String,
                #[serde(default)]
                identity: Option<String>,
            }
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct ArchetypeLike {
                #[serde(default)]
                exclude_models: Option<Vec<String>>,
            }
            #[derive(Deserialize)]
            struct In {
                archetype: ArchetypeLike,
                route: RouteLike,
            }
            let input: In = $de($input)?;
            $emit(scheduling::exclusion_match(
                input.archetype.exclude_models.as_deref(),
                &input.route.model,
                &input.route.provider_id,
                input.route.identity.as_deref(),
            ))
        }
        "resolveSizeClass" => {
            #[derive(Deserialize)]
            struct In {
                identity: String,
                #[serde(default)]
                configured: Option<String>,
            }
            let input: In = $de($input)?;
            $emit(size::resolve_size_class(&input.identity, input.configured.as_deref()))
        }
        "staticSpeedNorm" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct In {
                #[serde(default)]
                size_class: Option<size::SizeClass>,
                identity: String,
            }
            let input: In = $de($input)?;
            $emit(size::static_speed_norm(input.size_class, &input.identity))
        }
        "tpsToNorm" => {
            #[derive(Deserialize)]
            struct In {
                tps: f64,
            }
            let input: In = $de($input)?;
            $emit(speed::tps_to_norm(input.tps))
        }
        "blendedSpeedNorm" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct In {
                #[serde(default)]
                evidence: Option<speed::RouteSpeedEvidence>,
                static_norm: f64,
                #[serde(default)]
                tier: Option<String>,
            }
            let input: In = $de($input)?;
            $emit(speed::blended_speed_norm(input.evidence.as_ref(), input.static_norm, input.tier.as_deref()))
        }
        "projectCost" => {
            #[derive(Deserialize)]
            struct In {
                #[serde(default)]
                pricing: Option<pricing::ModelPricing>,
                disposition: pricing::BillingDisposition,
                #[serde(default)]
                basket: Option<pricing::TokenBasket>,
                #[serde(default)]
                workload: Option<String>,
                #[serde(default)]
                tier: Option<String>,
            }
            let input: In = $de($input)?;
            $emit(pricing::project_cost(
                input.pricing.as_ref(),
                input.disposition,
                input.basket,
                input.workload.as_deref(),
                input.tier.as_deref(),
            ))
        }
        "resolveTokenBasket" => {
            #[derive(Deserialize)]
            struct In {
                #[serde(default)]
                workload: Option<String>,
                #[serde(default)]
                tier: Option<String>,
            }
            let input: In = $de($input)?;
            $emit(pricing::resolve_token_basket(input.workload.as_deref(), input.tier.as_deref()))
        }
        "capabilityAnchor" => {
            #[derive(Deserialize)]
            struct In {
                #[serde(default)]
                identity: Option<String>,
                #[serde(default)]
                anchors: Option<Vec<prior::CapabilityAnchor>>,
            }
            let input: In = $de($input)?;
            let builtin = prior::builtin_anchors();
            let anchors = input.anchors.as_deref().unwrap_or(&builtin);
            $emit(prior::capability_anchor(input.identity.as_deref(), anchors))
        }
        "configuredAnchors" => {
            #[derive(Deserialize)]
            struct In {
                anchors: indexmap::IndexMap<String, prior::CapabilityAnchorInput>,
            }
            let input: In = $de($input)?;
            $emit(prior::configured_anchors(&input.anchors))
        }
        "reconstructScore" => {
            #[derive(Deserialize)]
            struct In {
                anchor: prior::CapabilityAnchor,
                #[serde(default)]
                tier: Option<String>,
                #[serde(default)]
                params: Option<prior::CapabilityPriorParams>,
            }
            let input: In = $de($input)?;
            $emit(prior::reconstruct_score(
                &input.anchor,
                input.tier.as_deref(),
                &input.params.unwrap_or(prior::DEFAULT_CAPABILITY_PRIOR_PARAMS),
            ))
        }
        "sharedCurve" => {
            #[derive(Deserialize)]
            struct In {
                t: f64,
                #[serde(default)]
                params: Option<prior::CapabilityPriorParams>,
            }
            let input: In = $de($input)?;
            $emit(prior::shared_curve(input.t, &input.params.unwrap_or(prior::DEFAULT_CAPABILITY_PRIOR_PARAMS)))
        }
        "rationalCapability" => {
            #[derive(Deserialize)]
            struct In {
                score: f64,
                #[serde(default)]
                params: Option<prior::CapabilityPriorParams>,
            }
            let input: In = $de($input)?;
            $emit(prior::rational_capability(input.score, &input.params.unwrap_or(prior::DEFAULT_CAPABILITY_PRIOR_PARAMS)))
        }
        "routingScore" => {
            #[derive(Deserialize)]
            struct In {
                #[serde(default)]
                signal: Option<routing::PreferenceSignal>,
                activity: f64,
                #[serde(default)]
                policy: Option<routing::Policy>,
            }
            let input: In = $de($input)?;
            $emit(routing::score(input.signal.as_ref(), input.activity, &input.policy.unwrap_or(routing::DEFAULT_POLICY)))
        }
        "quotaGate" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct In {
                #[serde(default)]
                remaining_percent: Option<f64>,
                #[serde(default)]
                rl_effective: Option<f64>,
                #[serde(default)]
                insufficient_quota_recent: Option<bool>,
                #[serde(default)]
                policy: Option<scheduling::SchedulingPolicy>,
            }
            let input: In = $de($input)?;
            $emit(scheduling::quota_gate(
                input.remaining_percent,
                input.rl_effective,
                input.insufficient_quota_recent,
                input.policy.as_ref(),
            ))
        }
        "detectRegime" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct In {
                #[serde(default)]
                auth_type: Option<String>,
                #[serde(default, rename = "override")]
                over: Option<pricing::BillingDisposition>,
            }
            let input: In = $de($input)?;
            $emit(scheduling::detect_regime(input.auth_type.as_deref(), input.over))
        }
        "resolveArchetypes" => {
            #[derive(Deserialize)]
            struct In {
                #[serde(default)]
                config: Option<scheduling::SchedulingConfigInput>,
            }
            let input: In = $de($input)?;
            $emit(scheduling::resolve_archetypes(input.config.as_ref()))
        }
        "resolvePolicy" => {
            #[derive(Deserialize)]
            struct In {
                #[serde(default)]
                config: Option<scheduling::SchedulingConfigInput>,
            }
            let input: In = $de($input)?;
            $emit(scheduling::resolve_policy(input.config.as_ref()))
        }
        "identityResolve" => $emit(identity::resolve(&$de($input)?)),
        "wildcardMatch" => {
            #[derive(Deserialize)]
            struct In {
                str: String,
                pattern: String,
            }
            let input: In = $de($input)?;
            $emit(permission::wildcard_match(&input.str, &input.pattern))
        }
        "permissionEvaluate" => {
            #[derive(Deserialize)]
            struct In {
                permission: String,
                pattern: String,
                rulesets: Vec<permission::Ruleset>,
            }
            let input: In = $de($input)?;
            $emit(permission::evaluate(&input.permission, &input.pattern, &input.rulesets))
        }
        "nonUltraVariants" => {
            #[derive(Deserialize)]
            struct In {
                variants: Vec<String>,
            }
            let input: In = $de($input)?;
            $emit(json!({
                "highest": prior::highest_non_ultra_variant(&input.variants),
                "lowest": prior::lowest_non_ultra_variant(&input.variants),
            }))
        }
        // Constant-table + f64 precision sweeps. The iteration lists MUST
        // match fixtures/gen.ts exactly (parity catches any drift).
        "reconstructScoreSweep" => {
            let mut rows = Vec::new();
            for anchor in prior::builtin_anchors() {
                for tier in prior::SEMANTIC_TIERS {
                    rows.push(json!({
                        "identity": anchor.identity,
                        "anchorTier": anchor.anchor_tier.as_str(),
                        "tier": tier,
                        "score": prior::reconstruct_score(&anchor, Some(tier), &prior::DEFAULT_CAPABILITY_PRIOR_PARAMS),
                    }));
                }
            }
            $emit(rows)
        }
        "tpsToNormSweep" => {
            #[derive(Deserialize)]
            struct In {
                values: Vec<f64>,
            }
            let input: In = $de($input)?;
            $emit(input.values.iter().map(|tps| speed::tps_to_norm(*tps)).collect::<Vec<_>>())
        }
        "routingScoreSweep" => {
            let mut rows = Vec::new();
            for weight in [1.0, 8.0, 0.5] {
                for activity in [0.0, 1.0, 31.0, 32.0, 64.0, 95.0, 96.0, 224.0] {
                    let signal = routing::PreferenceSignal { weight, activity: 0.0, revision: 1.0 };
                    rows.push(json!({
                        "weight": weight,
                        "activity": activity,
                        "score": routing::score(Some(&signal), activity, &routing::DEFAULT_POLICY),
                    }));
                }
            }
            $emit(rows)
        }
        "staticSpeedNormSweep" => {
            let identities = [
                "kimi-k3", "qwen3.8-max", "deepseek-v4-flash", "gpt-5.6-luna",
                "mystery-fast", "mystery-flash", "mystery-pro", "mystery-sol",
                "mystery-terra", "mystery-opus", "mystery-fable", "mystery-ultra",
                "mystery-k3", "mystery-max", "mystery-lite", "mystery-spark",
                "mystery-k2.7", "plain-model",
            ];
            let mut rows = Vec::new();
            for identity in identities {
                for size_class in [None, Some(size::SizeClass::S), Some(size::SizeClass::M), Some(size::SizeClass::L), Some(size::SizeClass::XL)] {
                    rows.push(json!({
                        "identity": identity,
                        "sizeClass": size_class.map(|sc| sc.as_str()),
                        "norm": size::static_speed_norm(size_class, identity),
                    }));
                }
            }
            $emit(rows)
        }
        "sharedCurveSweep" => {
            let mut rows = Vec::new();
            for t in [0.0, 0.1, 0.25, 0.5, 0.75, 0.9, 1.0] {
                rows.push(json!({
                    "t": t,
                    "curve": prior::shared_curve(t, &prior::DEFAULT_CAPABILITY_PRIOR_PARAMS),
                }));
            }
            $emit(rows)
        }
        "normToTpsSweep" => {
            let mut rows = Vec::new();
            for norm in [0.0, 0.15, 0.35, 0.5, 0.6, 0.85, 1.0] {
                rows.push(json!({ "norm": norm, "tps": scheduling::norm_to_tps(norm) }));
            }
            $emit(rows)
        }
        _ => Err(format!("unknown fixture kind: {}", $kind)),
        }
    };
}

/// The PoC harness dispatch: one fixture `kind` → one pure computation.
/// Mirrored by `fixtures/gen.ts` (golden generation) and the TS-side parity
/// test (live recomputation). Unknown kinds and malformed inputs are errors,
/// never panics — the future FFI surface must keep that property.
pub fn compute(kind: &str, input: &Value) -> Result<Value, String> {
    dispatch_compute!(kind, input, de, val)
}

/// Owned N-API fast path: consumes `input` without cloning the request DOM and
/// serializes the computed output directly to JSON without building an
/// intermediate `serde_json::Value` tree.
pub fn compute_owned_to_json(kind: &str, input: Value) -> Result<String, String> {
    dispatch_compute!(kind, input, de_owned, to_json)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn owned_dispatch_matches_borrowed_compute_json() {
        let cases = [
            ("buildSchedulingView", json!({ "routes": [] })),
            ("capabilityAnchor", json!({ "identity": "deepseek-v4-pro" })),
        ];
        for (kind, input) in cases {
            let expected = serde_json::to_string(&compute(kind, &input).expect("borrowed ok"))
                .expect("serialize ok");
            let actual = compute_owned_to_json(kind, input).expect("owned ok");
            assert_eq!(actual, expected, "kind={kind}");
        }

        let err = compute_owned_to_json("no-such-kind", json!({})).expect_err("unknown kind errs");
        assert!(err.contains("unknown fixture kind: no-such-kind"));
    }
}