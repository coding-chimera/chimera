//! Port of `packages/chimera/src/agent/subagent-model-catalog.ts` — the pure
//! snapshot surface: `buildSnapshot`, `summarize`, `visible`,
//! `applyPreferences` (+ `latestEvent`/`preferenceView`), `routes`,
//! `disclosure`, `disclosureProjection`.
//!
//! NOT ported (stay TS): the Effect wrappers `snapshot()` / `withPreferences()`
//! / `resolveRoute()`, the tagged error classes, and `suggest()` (fuzzysort
//! dependency — fuzzy scoring is a separate library surface, not snapshot
//! data). `ModelIdentity.group` is likewise out of the snapshot path.
//!
//! Ordering contract (see collation.rs): route/identity sorts use
//! `locale_compare`; variant-name and providerIDs/variants union sorts use
//! `utf16_compare` (TS default `.sort()` / `.toSorted()` without comparator).
//! All sorts are stable on both arms.

use crate::collation::{locale_compare, utf16_compare, utf16_len};
use crate::identity::{self, IdentityConfidence, ModelIdentityInput};
use crate::json::{js_number_string, js_stringify};
use crate::permission::{self, Action, Ruleset};
use crate::routing::{self, Entry, State};
use crate::size::{self, SizeClass};
use serde::{Deserialize, Serialize};
use indexmap::IndexMap;
use serde_json::{json, Value};
use std::cmp::Ordering;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ModelRoute {
    pub identity: String,
    #[serde(rename = "identityConfidence")]
    pub identity_confidence: IdentityConfidence,
    #[serde(rename = "providerID")]
    pub provider_id: String,
    #[serde(rename = "modelID")]
    pub model_id: String,
    pub model: String,
    pub name: String,
    pub variants: Vec<String>,
    #[serde(rename = "sizeClass", skip_serializing_if = "Option::is_none", default)]
    pub size_class: Option<SizeClass>,
    pub source: String,
    pub dormant: bool,
    pub preferred: bool,
    pub suppressed: bool,
}

#[derive(Clone, Debug, Serialize)]
pub struct IdentitySummary {
    pub identity: String,
    #[serde(rename = "identityConfidence")]
    pub identity_confidence: IdentityConfidence,
    #[serde(rename = "routeCount")]
    pub route_count: u64,
    #[serde(rename = "providerIDs")]
    pub provider_ids: Vec<String>,
    pub variants: Vec<String>,
    #[serde(rename = "preferredProviderID", skip_serializing_if = "Option::is_none")]
    pub preferred_provider_id: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Snapshot {
    pub routes: Vec<ModelRoute>,
    pub identities: Vec<IdentitySummary>,
}

// Deserialize-only mirror of the TS IdentitySummary (fixture inputs embed
// pre-built snapshots; the summaries are recomputed, never read back).
impl<'de> Deserialize<'de> for IdentitySummary {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        #[derive(Deserialize)]
        struct Raw {
            identity: String,
            #[serde(rename = "identityConfidence")]
            identity_confidence: IdentityConfidence,
            #[serde(rename = "routeCount")]
            route_count: u64,
            #[serde(rename = "providerIDs")]
            provider_ids: Vec<String>,
            variants: Vec<String>,
            #[serde(rename = "preferredProviderID", default)]
            preferred_provider_id: Option<String>,
        }
        let raw = Raw::deserialize(deserializer)?;
        Ok(IdentitySummary {
            identity: raw.identity,
            identity_confidence: raw.identity_confidence,
            route_count: raw.route_count,
            provider_ids: raw.provider_ids,
            variants: raw.variants,
            preferred_provider_id: raw.preferred_provider_id,
        })
    }
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct MediaFlags {
    #[serde(default)]
    pub text: Option<bool>,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct CapabilitiesInput {
    #[serde(default)]
    pub input: Option<MediaFlags>,
    #[serde(default)]
    pub output: Option<MediaFlags>,
    #[serde(default)]
    pub toolcall: Option<bool>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ApiInput {
    #[serde(default)]
    pub id: Option<String>,
}

/// Only the fields buildSnapshot reads from Provider.Model. Unknown fields
/// (key/env/options/headers/cost/limit/…) are ignored by serde — the
/// snapshot projection must never carry them.
#[derive(Clone, Debug, Deserialize)]
pub struct ModelInput {
    pub name: String,
    #[serde(default)]
    pub api: Option<ApiInput>,
    #[serde(default)]
    pub capabilities: Option<CapabilitiesInput>,
    #[serde(default)]
    pub variants: Option<IndexMap<String, Value>>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ProviderInput {
    pub source: String,
    #[serde(default)]
    pub models: IndexMap<String, ModelInput>,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct ConfiguredModel {
    #[serde(default)]
    pub capability_model_id: Option<String>,
    #[serde(default)]
    pub size_class: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct ConfiguredProvider {
    #[serde(default)]
    pub models: IndexMap<String, ConfiguredModel>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildSnapshotInput {
    pub providers: IndexMap<String, ProviderInput>,
    #[serde(default)]
    pub configured_providers: Option<IndexMap<String, ConfiguredProvider>>,
}

fn cmp_num(a: f64, b: f64) -> Ordering {
    // JS comparator `a - b`: sign decides; NaN behaves as 0 (out of domain).
    (a - b).partial_cmp(&0.0).unwrap_or(Ordering::Equal)
}

/// summarize: group by identity (first-seen order), merge, then sort the
/// providerIDs/variants unions with the DEFAULT sort (UTF-16) and the groups
/// with localeCompare(identity) || localeCompare(confidence).
fn summarize(items: &[ModelRoute]) -> Vec<IdentitySummary> {
    let mut groups: IndexMap<String, IdentitySummary> = IndexMap::new();
    for route in items {
        if let Some(existing) = groups.get_mut(&route.identity) {
            existing.route_count += 1;
            if !existing.provider_ids.contains(&route.provider_id) {
                existing.provider_ids.push(route.provider_id.clone());
            }
            for variant in &route.variants {
                if !existing.variants.contains(variant) {
                    existing.variants.push(variant.clone());
                }
            }
            if route.preferred {
                existing.preferred_provider_id = Some(route.provider_id.clone());
            }
            if route.identity_confidence.rank() > existing.identity_confidence.rank() {
                existing.identity_confidence = route.identity_confidence;
            }
            continue;
        }
        groups.insert(
            route.identity.clone(),
            IdentitySummary {
                identity: route.identity.clone(),
                identity_confidence: route.identity_confidence,
                route_count: 1,
                provider_ids: vec![route.provider_id.clone()],
                variants: route.variants.clone(),
                preferred_provider_id: if route.preferred { Some(route.provider_id.clone()) } else { None },
            },
        );
    }
    let mut summaries: Vec<IdentitySummary> = groups
        .into_values()
        .map(|mut item| {
            item.provider_ids.sort_by(|a, b| utf16_compare(a, b));
            item.variants.sort_by(|a, b| utf16_compare(a, b));
            item
        })
        .collect();
    summaries.sort_by(|a, b| {
        locale_compare(&a.identity, &b.identity)
            .then_with(|| locale_compare(a.identity_confidence.as_str(), b.identity_confidence.as_str()))
    });
    summaries
}

/// buildSnapshot: capability-filtered routes, resolved identities, sorted.
pub fn build_snapshot(input: &BuildSnapshotInput) -> Snapshot {
    let empty = IndexMap::new();
    let configured = input.configured_providers.as_ref().unwrap_or(&empty);
    let mut routes: Vec<ModelRoute> = Vec::new();
    for (provider_id, provider) in &input.providers {
        for (model_id, model) in &provider.models {
            let caps = model.capabilities.as_ref();
            let capable = caps.and_then(|c| c.input.as_ref()).and_then(|m| m.text) == Some(true)
                && caps.and_then(|c| c.output.as_ref()).and_then(|m| m.text) == Some(true)
                && caps.and_then(|c| c.toolcall) == Some(true);
            if !capable {
                continue;
            }
            let configured_model = configured.get(provider_id).and_then(|p| p.models.get(model_id));
            let resolved = identity::resolve(&ModelIdentityInput {
                provider_id: provider_id.clone(),
                model_id: model_id.clone(),
                api_id: model.api.as_ref().and_then(|a| a.id.clone()),
                explicit_capability_model_id: configured_model.and_then(|m| m.capability_model_id.clone()),
            });
            // Object.keys(model.variants ?? {}).sort() — DEFAULT sort.
            let mut variants: Vec<String> =
                model.variants.as_ref().map(|v| v.keys().cloned().collect()).unwrap_or_default();
            variants.sort_by(|a, b| utf16_compare(a, b));
            let size_class = size::resolve_size_class(
                &resolved.identity,
                configured_model.and_then(|m| m.size_class.as_deref()),
            );
            routes.push(ModelRoute {
                identity: resolved.identity,
                identity_confidence: resolved.identity_confidence,
                provider_id: provider_id.clone(),
                model_id: model_id.clone(),
                model: format!("{}/{}", provider_id, model_id),
                name: model.name.clone(),
                variants,
                size_class,
                source: provider.source.clone(),
                dormant: false,
                preferred: false,
                suppressed: false,
            });
        }
    }
    routes.sort_by(|a, b| {
        locale_compare(&a.identity, &b.identity)
            .then_with(|| locale_compare(a.identity_confidence.as_str(), b.identity_confidence.as_str()))
            .then_with(|| locale_compare(&a.provider_id, &b.provider_id))
            .then_with(|| locale_compare(&a.model_id, &b.model_id))
    });
    let identities = summarize(&routes);
    Snapshot { routes, identities }
}

/// visible: task_model deny rules hide routes; ask/allow stay.
pub fn visible(snap: &Snapshot, ruleset: &Ruleset) -> Snapshot {
    let routes: Vec<ModelRoute> = snap
        .routes
        .iter()
        .filter(|route| {
            permission::evaluate("task_model", &route.model, std::slice::from_ref(ruleset)).action != Action::Deny
        })
        .cloned()
        .collect();
    let identities = summarize(&routes);
    Snapshot { routes, identities }
}

#[derive(Clone, Copy, Debug)]
struct Rank {
    tier: u8,
    score: f64,
}

#[derive(Clone, Copy, Debug)]
struct LatestEvent {
    suppressed: bool,
}

/// latestEvent: suppression wins revision ties; both absent → undefined.
fn latest_event(entry: Option<&Entry>) -> Option<LatestEvent> {
    let entry = entry?;
    let preference = entry.preference.as_ref().map(|p| p.revision).unwrap_or(-1.0);
    let suppression = entry.suppressed_revision.unwrap_or(-1.0);
    if preference < 0.0 && suppression < 0.0 {
        return None;
    }
    Some(LatestEvent { suppressed: suppression >= preference })
}

struct PreferenceView {
    rank: Option<Rank>,
    dormant: bool,
    suppressed: bool,
}

/// preferenceView: tier 4 project-route > 3 global-route > 2 project-provider
/// > 1 global-provider; first tier with an event wins outright.
fn preference_view(route: &ModelRoute, state: &State, project_id: &str) -> PreferenceView {
    let project = if project_id == routing::PROJECT_ID_GLOBAL {
        None
    } else {
        state.projects.get(project_id)
    };
    let project_activity = state.activity.projects.get(project_id).copied().unwrap_or(0.0);
    let candidates: [(u8, f64, Option<&Entry>); 4] = [
        (4, project_activity, routing::route_entry(project, &route.identity, &route.model)),
        (3, state.activity.global, routing::route_entry(Some(&state.global), &route.identity, &route.model)),
        (2, project_activity, routing::provider_entry(project, &route.provider_id)),
        (1, state.activity.global, routing::provider_entry(Some(&state.global), &route.provider_id)),
    ];
    let Some((tier, activity, entry)) = candidates.iter().find(|(_, _, entry)| latest_event(*entry).is_some()) else {
        return PreferenceView { rank: None, dormant: false, suppressed: false };
    };
    let event = latest_event(*entry).expect("checked above");
    if event.suppressed {
        return PreferenceView { rank: None, dormant: false, suppressed: true };
    }
    let value = routing::score(entry.and_then(|e| e.preference.as_ref()), *activity, &routing::DEFAULT_POLICY);
    let active = value > routing::DEFAULT_POLICY.dormant_score;
    PreferenceView {
        rank: if active { Some(Rank { tier: *tier, score: value }) } else { None },
        dormant: !active,
        suppressed: false,
    }
}

/// applyPreferences: per-route preference views, per-identity winner
/// (unique top rank; exact tier+score ties stay ambiguous), final sort.
pub fn apply_preferences(snap: &Snapshot, state: &State, project_id: &str) -> Snapshot {
    let views: Vec<(&ModelRoute, PreferenceView)> =
        snap.routes.iter().map(|route| (route, preference_view(route, state, project_id))).collect();
    let mut winners: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut groups: IndexMap<String, Vec<&(&ModelRoute, PreferenceView)>> = IndexMap::new();
    for item in &views {
        groups.entry(item.0.identity.clone()).or_default().push(item);
    }
    for items in groups.values() {
        let mut ranked: Vec<&&(&ModelRoute, PreferenceView)> = items
            .iter()
            .filter(|item| !item.1.suppressed && !item.1.dormant && item.1.rank.is_some())
            .collect();
        ranked.sort_by(|a, b| {
            let ar = a.1.rank.expect("filtered");
            let br = b.1.rank.expect("filtered");
            cmp_num(br.tier as f64, ar.tier as f64)
                .then_with(|| cmp_num(br.score, ar.score))
                .then_with(|| locale_compare(&a.0.provider_id, &b.0.provider_id))
                .then_with(|| locale_compare(&a.0.model_id, &b.0.model_id))
        });
        let Some(first) = ranked.first() else { continue };
        if let Some(second) = ranked.get(1) {
            let fr = first.1.rank.expect("filtered");
            let sr = second.1.rank.expect("filtered");
            if fr.tier == sr.tier && fr.score == sr.score {
                continue;
            }
        }
        winners.insert(first.0.model.clone());
    }
    let mut routes: Vec<ModelRoute> = views
        .iter()
        .map(|(route, view)| ModelRoute {
            dormant: view.dormant,
            preferred: winners.contains(&route.model),
            suppressed: view.suppressed,
            ..(*route).clone()
        })
        .collect();
    routes.sort_by(|a, b| {
        locale_compare(&a.identity, &b.identity)
            .then_with(|| cmp_num(b.preferred as u8 as f64, a.preferred as u8 as f64))
            .then_with(|| cmp_num(a.dormant as u8 as f64, b.dormant as u8 as f64))
            .then_with(|| cmp_num(a.suppressed as u8 as f64, b.suppressed as u8 as f64))
            .then_with(|| locale_compare(&a.provider_id, &b.provider_id))
            .then_with(|| locale_compare(&a.model_id, &b.model_id))
    });
    let active: Vec<ModelRoute> = routes.iter().filter(|r| !r.dormant && !r.suppressed).cloned().collect();
    let identities = summarize(&active);
    Snapshot { routes, identities }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoutesQuery {
    pub model_identity: String,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub include_suppressed: Option<bool>,
}

/// routes(): exact normalized-identity query with optional provider narrowing.
pub fn routes_query(snap: &Snapshot, query: &RoutesQuery) -> Vec<ModelRoute> {
    let identity = identity::normalize(Some(&query.model_identity));
    snap.routes
        .iter()
        .filter(|route| {
            identity::normalize(Some(&route.identity)) == identity
                && (query.provider.is_none() || query.provider.as_deref() == Some(route.provider_id.as_str()))
                && (query.include_suppressed == Some(true) || !route.suppressed)
        })
        .cloned()
        .collect()
}

pub const DISCLOSURE_MAX_CHARS: usize = 4000;

const DISCLOSURE_PREFIX: &str = "## Available Subagent Model Identities\n\n";
const DISCLOSURE_FOOTER: &str = "\nUse `subagent_model_routes` for routes: call it directly by exact id when in your tool list or `Revealed Deferred Tools`; else reveal it once with `tool_search`, then call by name. Never re-search a revealed tool.";

/// disclosure: budget-bounded identity list; never slices a line.
pub fn disclosure(snap: &Snapshot, max_chars: usize) -> Option<String> {
    if snap.identities.is_empty() {
        return None;
    }
    let lines: Vec<String> = snap
        .identities
        .iter()
        .map(|item| {
            let preferred = item
                .preferred_provider_id
                .as_ref()
                .map(|p| format!("; preferred {}", p))
                .unwrap_or_default();
            let variants = if item.variants.is_empty() {
                String::new()
            } else {
                format!("; variants: {}", item.variants.join(", "))
            };
            format!(
                "- {}: {} {}{}{}",
                serde_json::to_string(&item.identity).expect("string cannot fail"),
                item.route_count,
                if item.route_count == 1 { "route" } else { "routes" },
                variants,
                preferred
            )
        })
        .collect();
    for included in (0..=lines.len()).rev() {
        let omitted = lines.len() - included;
        let omitted_line = if omitted > 0 {
            format!(
                "\n- {} {} omitted by the {}-character budget.",
                omitted,
                if omitted == 1 { "identity" } else { "identities" },
                max_chars
            )
        } else {
            String::new()
        };
        let text = format!("{}{}{}{}", DISCLOSURE_PREFIX, lines[..included].join("\n"), omitted_line, DISCLOSURE_FOOTER);
        if utf16_len(&text) <= max_chars {
            return Some(text);
        }
    }
    None
}

/// disclosureProjection: JSON.stringify of the route projection — key order
/// is part of the byte contract, so js_stringify (insertion order) is used.
pub fn disclosure_projection(snap: &Snapshot) -> String {
    let projection: Vec<Value> = snap
        .routes
        .iter()
        .map(|route| {
            json!({
                "identity": route.identity,
                "providerID": route.provider_id,
                "modelID": route.model_id,
                "variants": route.variants,
                "preferred": route.preferred,
                "dormant": route.dormant,
                "suppressed": route.suppressed,
            })
        })
        .collect();
    js_stringify(&Value::Array(projection))
}

/// Helper for rationale-style interpolation of counts.
pub fn number_text(f: f64) -> String {
    js_number_string(f)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn model_input(name: &str, api_id: Option<&str>) -> ModelInput {
        ModelInput {
            name: name.to_string(),
            api: api_id.map(|id| ApiInput { id: Some(id.to_string()) }),
            capabilities: Some(CapabilitiesInput {
                input: Some(MediaFlags { text: Some(true) }),
                output: Some(MediaFlags { text: Some(true) }),
                toolcall: Some(true),
            }),
            variants: None,
        }
    }

    fn provider(models: IndexMap<String, ModelInput>) -> ProviderInput {
        ProviderInput { source: "config".to_string(), models }
    }

    #[test]
    fn capability_filter_and_api_identity() {
        let mut models = IndexMap::new();
        models.insert("full".to_string(), model_input("Full", Some("full")));
        let mut no_tool = model_input("NoTool", Some("no-toolcall"));
        no_tool.capabilities.as_mut().unwrap().toolcall = Some(false);
        models.insert("no-toolcall".to_string(), no_tool);
        let input = BuildSnapshotInput {
            providers: IndexMap::from([("test-a".to_string(), provider(models))]),
            configured_providers: None,
        };
        let snap = build_snapshot(&input);
        assert_eq!(snap.routes.len(), 1);
        assert_eq!(snap.routes[0].model_id, "full");
        assert_eq!(snap.routes[0].identity, "full");
        assert_eq!(snap.routes[0].identity_confidence, IdentityConfidence::ApiExact);
    }

    #[test]
    fn collation_order_case_and_punctuation() {
        // Byte order would sort "ALPHA" < "Alpha" < "alpha"; locale order is
        // alpha < Alpha < ALPHA. Punctuation ranks (probe): "a_b" < "a-b" < "a.b" < "ab".
        let mut models = IndexMap::new();
        for id in ["ALPHA", "alpha", "Alpha", "a-b", "a.b", "a_b", "ab"] {
            models.insert(id.to_string(), model_input(id, None));
        }
        let input = BuildSnapshotInput {
            providers: IndexMap::from([("test-a".to_string(), provider(models))]),
            configured_providers: None,
        };
        let snap = build_snapshot(&input);
        let ids: Vec<&str> = snap.routes.iter().map(|r| r.model_id.as_str()).collect();
        assert_eq!(ids, ["a_b", "a-b", "a.b", "ab", "alpha", "Alpha", "ALPHA"]);
    }

    #[test]
    fn variants_use_default_sort_not_locale() {
        let mut model = model_input("M", Some("m"));
        model.variants = Some(IndexMap::from([
            ("ultra".to_string(), json!({})),
            ("Max".to_string(), json!({})),
            ("high".to_string(), json!({})),
        ]));
        let input = BuildSnapshotInput {
            providers: IndexMap::from([("test-a".to_string(), provider(IndexMap::from([("m".to_string(), model)])))]),
            configured_providers: None,
        };
        let snap = build_snapshot(&input);
        // UTF-16 order: "Max" (M=77) < "high" (h=104) < "ultra".
        assert_eq!(snap.routes[0].variants, ["Max", "high", "ultra"]);
    }
}