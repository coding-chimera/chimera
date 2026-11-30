//! Port of `packages/chimera/src/provider/model-identity.ts` (pure parts).
//!
//! `normalize` = trim + toLowerCase, empty → undefined. JS trim also strips
//! U+FEFF (BOM) which Rust's `str::trim` does not; fixture domain is ASCII
//! (documented divergence, no BOM inputs). `resolve` priority:
//! explicit capability_model_id > api.id > provider-scoped synthetic identity.
//! `group` (used by other TS surfaces) is NOT ported — out of the snapshot
//! path; `resolve`/`normalize`/keys are.

use crate::collation::utf16_len;
use serde::{Deserialize, Serialize};
use serde_json::json;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum IdentityConfidence {
    #[serde(rename = "provider-scoped")]
    ProviderScoped,
    #[serde(rename = "api-exact")]
    ApiExact,
    #[serde(rename = "explicit")]
    Explicit,
}

impl IdentityConfidence {
    /// CONFIDENCE_RANK in both TS modules.
    pub fn rank(self) -> u8 {
        match self {
            Self::ProviderScoped => 0,
            Self::ApiExact => 1,
            Self::Explicit => 2,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::ProviderScoped => "provider-scoped",
            Self::ApiExact => "api-exact",
            Self::Explicit => "explicit",
        }
    }
}

/// ModelIdentity.normalize: trim + lowercase; empty/undefined → None.
pub fn normalize(value: Option<&str>) -> Option<String> {
    let normalized = value?.trim().to_lowercase();
    if normalized.is_empty() {
        None
    } else {
        Some(normalized)
    }
}

/// JSON.stringify(["identity", identity]) — compact, same escaping.
pub fn identity_key(identity: &str) -> String {
    serde_json::to_string(&json!(["identity", identity])).expect("array of strings cannot fail")
}

/// JSON.stringify(["provider-scoped", providerID, modelID]).
pub fn provider_scoped_key(provider_id: &str, model_id: &str) -> String {
    serde_json::to_string(&json!(["provider-scoped", provider_id, model_id]))
        .expect("array of strings cannot fail")
}

/// JS encodeURIComponent: unreserved = A-Z a-z 0-9 - _ . ! ~ * ' ( )
/// everything else percent-encoded as UTF-8 bytes (uppercase hex).
pub fn encode_uri_component(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'!' | b'~' | b'*'
            | b'\'' | b'(' | b')' => out.push(b as char),
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

/// `route:${encodeURIComponent(providerID)}/${encodeURIComponent(modelID)}`
pub fn provider_scoped_identity(provider_id: &str, model_id: &str) -> String {
    format!(
        "route:{}/{}",
        encode_uri_component(provider_id),
        encode_uri_component(model_id)
    )
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedIdentity {
    pub key: String,
    pub identity: String,
    pub identity_confidence: IdentityConfidence,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelIdentityInput {
    #[serde(default, rename = "providerID")]
    pub provider_id: String,
    #[serde(default, rename = "modelID")]
    pub model_id: String,
    #[serde(default, rename = "apiID")]
    pub api_id: Option<String>,
    #[serde(default, rename = "explicitCapabilityModelID")]
    pub explicit_capability_model_id: Option<String>,
}

/// ModelIdentity.resolve.
pub fn resolve(input: &ModelIdentityInput) -> ResolvedIdentity {
    if let Some(explicit) = normalize(input.explicit_capability_model_id.as_deref()) {
        return ResolvedIdentity {
            key: identity_key(&explicit),
            identity: explicit,
            identity_confidence: IdentityConfidence::Explicit,
        };
    }
    if let Some(api) = normalize(input.api_id.as_deref()) {
        return ResolvedIdentity {
            key: identity_key(&api),
            identity: api,
            identity_confidence: IdentityConfidence::ApiExact,
        };
    }
    let provider_id = normalize(Some(&input.provider_id)).unwrap_or_default();
    let model_id = normalize(Some(&input.model_id)).unwrap_or_default();
    ResolvedIdentity {
        key: provider_scoped_key(&provider_id, &model_id),
        identity: provider_scoped_identity(&provider_id, &model_id),
        identity_confidence: IdentityConfidence::ProviderScoped,
    }
}

/// JS `.length` for identity strings (UTF-16 units) — used by the
/// longest-prefix tie-breaks in size/prior resolution.
pub fn js_len(s: &str) -> usize {
    utf16_len(s)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_pins() {
        assert_eq!(normalize(Some(" GPT-5.6 ")).as_deref(), Some("gpt-5.6"));
        assert_eq!(normalize(Some("   ")), None);
        assert_eq!(normalize(None), None);
    }

    #[test]
    fn resolve_priority() {
        let input = ModelIdentityInput {
            provider_id: "test-a".into(),
            model_id: "deployment".into(),
            api_id: Some("API-ID".into()),
            explicit_capability_model_id: Some(" Explicit ".into()),
        };
        let r = resolve(&input);
        assert_eq!(r.identity, "explicit");
        assert_eq!(r.identity_confidence, IdentityConfidence::Explicit);
        let r = resolve(&ModelIdentityInput {
            explicit_capability_model_id: None,
            ..input.clone()
        });
        assert_eq!(r.identity, "api-id");
        assert_eq!(r.identity_confidence, IdentityConfidence::ApiExact);
        let r = resolve(&ModelIdentityInput {
            api_id: None,
            explicit_capability_model_id: None,
            ..input
        });
        assert_eq!(r.identity, "route:test-a/deployment");
        assert_eq!(r.identity_confidence, IdentityConfidence::ProviderScoped);
        assert_eq!(r.key, r#"["provider-scoped","test-a","deployment"]"#);
    }

    #[test]
    fn uri_component_pins() {
        assert_eq!(encode_uri_component("a b/c"), "a%20b%2Fc");
        assert_eq!(encode_uri_component("-_.!~*'()"), "-_.!~*'()");
        assert_eq!(encode_uri_component("é"), "%C3%A9");
    }
}