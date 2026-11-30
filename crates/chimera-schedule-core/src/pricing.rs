//! Port of `packages/chimera/src/agent/subagent-model-pricing.ts` (pure).
//!
//! Token-basket cost projection. f64 operation ORDER is preserved exactly
//! (input*price + (output+reasoning)*price + cacheRead*read + cacheWrite*write,
//! then / 1e6) because reassociation can change the last ulp.

use crate::prior::REASONING_TIER_ORDER;
use serde::{Deserialize, Serialize};

pub const TOKENS_PER_MILLION: f64 = 1_000_000.0;
pub const OVER_200K_INPUT_TOKENS: f64 = 200_000.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BillingDisposition {
    Subscription,
    Free,
    Metered,
    Unknown,
}

impl BillingDisposition {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Subscription => "subscription",
            Self::Free => "free",
            Self::Metered => "metered",
            Self::Unknown => "unknown",
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
pub struct CachePricing {
    pub read: f64,
    pub write: f64,
}

#[derive(Clone, Debug, Deserialize)]
pub struct TierPricing {
    pub input: f64,
    pub output: f64,
    pub cache: CachePricing,
    pub tier: TierDescriptor,
}

#[derive(Clone, Debug, Deserialize)]
pub struct TierDescriptor {
    #[serde(rename = "type")]
    pub kind: String,
    pub size: f64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelPricing {
    pub input: f64,
    pub output: f64,
    pub cache: CachePricing,
    #[serde(default)]
    pub tiers: Option<Vec<TierPricing>>,
    #[serde(default, rename = "experimentalOver200K")]
    pub experimental_over_200k: Option<ExperimentalOver200K>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ExperimentalOver200K {
    pub input: f64,
    pub output: f64,
    pub cache: CachePricing,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenBasket {
    pub input: f64,
    pub output: f64,
    pub reasoning: f64,
    pub cache_read: f64,
    pub cache_write: f64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum CostSource {
    #[serde(rename = "subscription")]
    Subscription,
    #[serde(rename = "explicit-free")]
    ExplicitFree,
    #[serde(rename = "provider-pricing")]
    ProviderPricing,
    #[serde(rename = "provider-pricing-over-200k")]
    ProviderPricingOver200k,
    #[serde(rename = "disposition")]
    Disposition,
    #[serde(rename = "metered")]
    Metered,
}

impl CostSource {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Subscription => "subscription",
            Self::ExplicitFree => "explicit-free",
            Self::ProviderPricing => "provider-pricing",
            Self::ProviderPricingOver200k => "provider-pricing-over-200k",
            Self::Disposition => "disposition",
            Self::Metered => "metered",
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "status", rename_all = "lowercase")]
pub enum CostProjection {
    Known { usd: f64, source: CostSource },
    Unknown { source: CostSource, reason: String },
}

/// WORKLOAD_BASE in TS insertion order.
const WORKLOAD_BASE: &[(&str, f64, f64, f64, f64)] = &[
    ("scout", 40_000.0, 4_000.0, 8_000.0, 2_000.0),
    ("builder", 80_000.0, 12_000.0, 16_000.0, 8_000.0),
    ("reviewer", 120_000.0, 8_000.0, 24_000.0, 4_000.0),
];

/// REASONING_TOKENS aligned with REASONING_TIER_ORDER.
const REASONING_TOKENS: [f64; 6] = [1_000.0, 2_000.0, 6_000.0, 12_000.0, 20_000.0, 32_000.0];

fn basket_for(workload: &str, tier_index: usize) -> Option<TokenBasket> {
    let base = WORKLOAD_BASE.iter().find(|(name, ..)| *name == workload);
    let (_, input, output, cache_read, cache_write) = base.or_else(|| WORKLOAD_BASE.iter().find(|(name, ..)| *name == "builder"))?;
    Some(TokenBasket {
        input: *input,
        output: *output,
        reasoning: REASONING_TOKENS[tier_index],
        cache_read: *cache_read,
        cache_write: *cache_write,
    })
}

/// resolveTokenBasket: tier must trim+lowercase into REASONING_TIER_ORDER;
/// unknown workload falls back to the builder basket.
pub fn resolve_token_basket(workload: Option<&str>, tier: Option<&str>) -> Option<TokenBasket> {
    let normalized = tier?.trim().to_lowercase();
    let index = REASONING_TIER_ORDER.iter().position(|t| *t == normalized)?;
    basket_for(workload.unwrap_or(""), index)
}

fn is_finite_non_negative(value: f64) -> bool {
    value.is_finite() && value >= 0.0
}

fn is_usable_basket(basket: &TokenBasket) -> bool {
    is_finite_non_negative(basket.input)
        && is_finite_non_negative(basket.output)
        && is_finite_non_negative(basket.reasoning)
        && is_finite_non_negative(basket.cache_read)
        && is_finite_non_negative(basket.cache_write)
}

struct EffectivePrices {
    input: f64,
    output: f64,
    read: f64,
    write: f64,
    over_200k: bool,
}

fn effective_pricing(pricing: &ModelPricing, basket: &TokenBasket) -> EffectivePrices {
    let context_tokens = basket.input + basket.cache_read;
    let mut tiers: Vec<&TierPricing> = pricing
        .tiers
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .filter(|item| item.tier.kind == "context" && context_tokens > item.tier.size)
        .collect();
    // sort((a,b) => b.tier.size - a.tier.size): descending, stable.
    tiers.sort_by(|a, b| b.tier.size.partial_cmp(&a.tier.size).expect("finite sizes"));
    if let Some(tier) = tiers.first() {
        return EffectivePrices {
            input: tier.input,
            output: tier.output,
            read: tier.cache.read,
            write: tier.cache.write,
            over_200k: false,
        };
    }
    if let Some(over) = &pricing.experimental_over_200k {
        if context_tokens > OVER_200K_INPUT_TOKENS {
            return EffectivePrices {
                input: over.input,
                output: over.output,
                read: over.cache.read,
                write: over.cache.write,
                over_200k: true,
            };
        }
    }
    EffectivePrices {
        input: pricing.input,
        output: pricing.output,
        read: pricing.cache.read,
        write: pricing.cache.write,
        over_200k: false,
    }
}

fn prices_valid(prices: &EffectivePrices) -> bool {
    [prices.input, prices.output, prices.read, prices.write].iter().all(|p| is_finite_non_negative(*p))
}

fn project_metered(pricing: Option<&ModelPricing>, basket: Option<&TokenBasket>) -> CostProjection {
    let unknown = |reason: &str| CostProjection::Unknown { source: CostSource::Metered, reason: reason.to_string() };
    let Some(pricing) = pricing else { return unknown("provider pricing is missing") };
    let Some(basket) = basket else { return unknown("token basket is missing") };
    if !is_usable_basket(basket) {
        return unknown("token basket contains negative or non-finite tokens");
    }
    let base = EffectivePrices {
        input: pricing.input,
        output: pricing.output,
        read: pricing.cache.read,
        write: pricing.cache.write,
        over_200k: false,
    };
    if !prices_valid(&base) {
        return unknown("provider pricing contains negative or non-finite values");
    }
    let effective = effective_pricing(pricing, basket);
    if !prices_valid(&effective) {
        return unknown("provider pricing contains negative or non-finite values");
    }
    if [effective.input, effective.output, effective.read, effective.write].iter().all(|p| *p == 0.0) {
        return unknown("provider pricing has no positive price evidence");
    }
    let usd = (basket.input * effective.input
        + (basket.output + basket.reasoning) * effective.output
        + basket.cache_read * effective.read
        + basket.cache_write * effective.write)
        / TOKENS_PER_MILLION;
    CostProjection::Known {
        usd,
        source: if effective.over_200k { CostSource::ProviderPricingOver200k } else { CostSource::ProviderPricing },
    }
}

/// projectCost.
pub fn project_cost(
    pricing: Option<&ModelPricing>,
    disposition: BillingDisposition,
    basket: Option<TokenBasket>,
    workload: Option<&str>,
    tier: Option<&str>,
) -> CostProjection {
    match disposition {
        BillingDisposition::Subscription => CostProjection::Known { usd: 0.0, source: CostSource::Subscription },
        BillingDisposition::Free => CostProjection::Known { usd: 0.0, source: CostSource::ExplicitFree },
        BillingDisposition::Unknown => CostProjection::Unknown {
            source: CostSource::Disposition,
            reason: "billing disposition is unknown".to_string(),
        },
        BillingDisposition::Metered => {
            let basket = basket.or_else(|| resolve_token_basket(workload, tier));
            project_metered(pricing, basket.as_ref())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pricing() -> ModelPricing {
        serde_json::from_value(serde_json::json!({
            "input": 1.0, "output": 2.0, "cache": { "read": 0.5, "write": 1.0 }
        }))
        .unwrap()
    }

    #[test]
    fn builder_low_cost_pin() {
        // From the TS test: deepseek-v4-pro builder low ≈ 0.124
        // (80000*1 + (12000+2000)*2 + 16000*0.5 + 8000*1) / 1e6 = 0.124
        let p = project_cost(Some(&pricing()), BillingDisposition::Metered, None, Some("builder"), Some("low"));
        match p {
            CostProjection::Known { usd, source } => {
                assert_eq!(usd, 0.124);
                assert_eq!(source, CostSource::ProviderPricing);
            }
            _ => panic!("expected known"),
        }
    }

    #[test]
    fn disposition_pins() {
        assert!(matches!(
            project_cost(None, BillingDisposition::Subscription, None, None, None),
            CostProjection::Known { usd: 0.0, source: CostSource::Subscription }
        ));
        assert!(matches!(
            project_cost(None, BillingDisposition::Unknown, None, None, None),
            CostProjection::Unknown { source: CostSource::Disposition, .. }
        ));
        let zero = serde_json::from_value::<ModelPricing>(serde_json::json!({
            "input": 0.0, "output": 0.0, "cache": { "read": 0.0, "write": 0.0 }
        }))
        .unwrap();
        match project_cost(Some(&zero), BillingDisposition::Metered, None, Some("scout"), Some("max")) {
            CostProjection::Unknown { reason, .. } => {
                assert_eq!(reason, "provider pricing has no positive price evidence");
            }
            _ => panic!("expected unknown"),
        }
    }

    #[test]
    fn basket_resolution_pins() {
        let b = resolve_token_basket(Some("scout"), Some(" LOW ")).unwrap();
        assert_eq!(b.input, 40_000.0);
        assert_eq!(b.reasoning, 2_000.0);
        // Unknown workload falls back to builder.
        let b = resolve_token_basket(Some("custom"), Some("max")).unwrap();
        assert_eq!(b.input, 80_000.0);
        assert_eq!(b.reasoning, 32_000.0);
        assert!(resolve_token_basket(Some("scout"), Some("bogus")).is_none());
        assert!(resolve_token_basket(Some("scout"), None).is_none());
    }
}