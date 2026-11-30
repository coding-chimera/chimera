//! N-API production face — `scheduling.view.v1` (CONTRACT.md, implemented).
//!
//! Sibling-crate wiring: this crate grows its own napi surface; the
//! `chimera-session-data` addon is NEVER modified (channel ruling 2026-11-30).
//! Conventions (ContractInfo shape, napi8+async, spawn_blocking AsyncTask,
//! structured errors) mirror `chimera-session-data/src/lib.rs` (read-only
//! reference).
//!
//! TS source of truth (mirror comments, CONTRACT.md rule 8):
//! - the `scheduleView` dispatch mirrors [`crate::compute`], which mirrors the
//!   `compute` dispatch in `crates/chimera-schedule-core/fixtures/gen.ts`
//!   (golden generator) and the production pure functions under
//!   `packages/chimera/src/agent/subagent-model-{catalog,scheduling,size,
//!   pricing,capability-prior,speed-evidence}.ts`,
//!   `packages/chimera/src/config/subagent-routing.ts`,
//!   `packages/chimera/src/provider/model-identity.ts`,
//!   `packages/chimera/src/util/wildcard.ts`,
//!   `packages/chimera/src/permission/evaluate.ts`.
//! - the TS wrapper/loader (wiring batch B2, `packages/chimera/src`) carries
//!   the reverse pointer back to this file; Effect orchestration stays TS.
//!
//! Wire shape (frozen by CONTRACT.md):
//! - `scheduleView(inputJson: string) -> Promise<string>`: inputJson is
//!   `{"kind": <fixture kind>, "input": <compute input>}` — exactly the
//!   `compute(kind, input)` dispatch shape used by fixtures/gen.ts. Output is
//!   the JSON serialization of `compute`'s result Value (serde_json
//!   preserve_order + float_roundtrip, same as the parity harness). Parity
//!   against goldens compares canonical JSON (CONTRACT.md rule 10).
//! - `contractInfo() -> { abiMajor: 1, abiMinor: 0, capabilities:
//!   ["scheduling.view.v1"] }` — mirrors session-data's ContractInfo; the TS
//!   loader fail-closes on abiMajor mismatch (rule 4).
//! - Errors are structured napi Errors (InvalidArg / GenericFailure); no
//!   panic ever crosses the FFI (rule 7): the whole compute+serde pipeline
//!   runs inside `catch_unwind` on the blocking pool.

use napi::bindgen_prelude::*;
use napi_derive::napi;
use serde_json::Value;

/// Mirrors `chimera-session-data/src/lib.rs` ContractInfo (abi_major/abi_minor/
/// capabilities → JS abiMajor/abiMinor/capabilities) and the TS interface in
/// `packages/chimera/src/session/data-plane.ts`.
#[napi(object)]
pub struct ContractInfo {
    pub abi_major: u32,
    pub abi_minor: u32,
    pub capabilities: Vec<String>,
}

#[napi]
pub fn contract_info() -> ContractInfo {
    ContractInfo {
        abi_major: 1,
        abi_minor: 0,
        capabilities: vec!["scheduling.view.v1".to_string()],
    }
}

/// Async (napi AsyncTask via the `async` feature): compute + serde run on the
/// tokio blocking pool, never on the JS main thread — mirroring session-data's
/// `spawn_blocking` pattern. `catch_unwind` converts any internal panic into a
/// structured error so nothing unwinds across the FFI boundary.
#[napi]
pub async fn schedule_view(input_json: String) -> Result<String> {
    tokio::task::spawn_blocking(move || {
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let request: Value = serde_json::from_str(&input_json)
                .map_err(|e| Error::new(Status::InvalidArg, format!("input JSON parse: {e}")))?;
            let kind = request
                .get("kind")
                .and_then(Value::as_str)
                .ok_or_else(|| Error::new(Status::InvalidArg, "missing or non-string \"kind\""))?;
            let input = request
                .get("input")
                .ok_or_else(|| Error::new(Status::InvalidArg, "missing \"input\""))?;
            let output = crate::compute(kind, input).map_err(|e| Error::new(Status::GenericFailure, e))?;
            serde_json::to_string(&output)
                .map_err(|e| Error::new(Status::GenericFailure, format!("output serialize: {e}")))
        }))
        .unwrap_or_else(|payload| {
            let message = payload
                .downcast_ref::<&str>()
                .map(|s| s.to_string())
                .or_else(|| payload.downcast_ref::<String>().cloned())
                .unwrap_or_else(|| "non-string panic payload".to_string());
            Err(Error::new(
                Status::GenericFailure,
                format!("schedule view panicked: {message}"),
            ))
        })
    })
    .await
    .map_err(|error| {
        Error::new(
            Status::GenericFailure,
            format!("schedule view join failed: {error}"),
        )
    })?
}