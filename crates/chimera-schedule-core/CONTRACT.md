# CONTRACT.md — `scheduling.view.v1` capability (IMPLEMENTED)

Status: **implemented**. The pure-lib parity PoC (191 golden cases
byte-for-byte green + 4 negative tests, cargo 34+5 green, TS arm 194 pass)
is wired into production through this crate's OWN napi face (`src/napi.rs`).
Per the 2026-11-30 standing policy (RUST_FULL_MIGRATION_PLAN.md §16),
verified pure-function ports wire default-on — no opt-in gate. This document
freezes the conventions the production surface MUST keep following, so the
PoC's parity evidence transfers without reinterpretation.

## Wiring shape (implemented)

- Host: **this sibling crate** (`crates/chimera-schedule-core`), NOT the
  `chimera-session-data` addon. Channel ruling 2026-11-30: `history.rs` is
  owned by another workstream; session-data is read-only reference for
  conventions (ContractInfo shape, napi8+async, spawn_blocking, build
  script). This crate exposes the pure snapshot computation
  (`buildSnapshot` / `visible` / `applyPreferences` / `resolveSchedule` /
  `buildSchedulingView` + the pure helpers) over the same JSON shapes this
  PoC's fixtures use.
- Exports (`src/napi.rs`):
  - `scheduleView(inputJson: string) -> Promise<string>` — napi AsyncTask;
    compute + serde run on the tokio blocking pool, off the JS main thread.
    Input JSON = `{"kind": <fixture kind>, "input": <compute input>}` (the
    `compute(kind, input)` dispatch shape of `fixtures/gen.ts`); output =
    JSON string of the `compute` result Value. Errors are structured napi
    Errors; `catch_unwind` guarantees no panic crosses the FFI.
  - `contractInfo() -> { abiMajor: 1, abiMinor: 0, capabilities:
    ["scheduling.view.v1"] }` — mirrors session-data's ContractInfo.
- Artifact: `chimera-schedule-core.node`; prebuild path
  `crates/chimera-schedule-core/prebuilds/<platform>-<arch>/chimera-schedule-core.node`
  (never committed — `prebuilds/.gitignore`); install location
  `bin/schedule-core/chimera-schedule-core.node`. Build script:
  `packages/chimera/script/build-schedule-core.sh` (mirrors
  `build-session-data.sh`, single-job cargo discipline).
- TS side keeps ALL Effect orchestration: `currentSnapshot`
  (`subagent-model-scheduling-runtime.ts`), provider/config reads, routing
  state file IO, permission service flow. The addon receives already-resolved
  plain data (providers record, routing state, auth types, pricing, quota,
  speed evidence) and returns plain data. No service handles cross the FFI.
- Motivation (investigation evidence): `describeTask`'s
  `buildSnapshot`/`buildSchedulingView` build the full object graph
  (10,398 models / 326 providers in the measured corpus) and sort it on the
  JSC heap; under GC pressure this measured ~60× slower than the quiet path.
  Rust computation does not touch the JSC heap. The PoC proves the semantics
  are portable; the perf claim itself is re-measured at wiring time.

## The 12 rules (audit-extracted conventions, applied to this face)

1. **Per-face independent numbering.** `scheduling.view.v1` carries its own
   capability version, independent of the addon's other faces (history /
   spool / writer) and of the addon ABI major. A change to this face never
   renumbers another face.
2. **Additive-only evolution.** New optional input fields / new output fields
   / new fixture kinds are additive. Additive changes do NOT bump the ABI
   major and do NOT break old callers; unknown input fields are ignored by
   both arms (serde default / TS structural typing already behave this way).
3. **Wire layout change = hard fail.** Renaming/removing a field, changing a
   field's type, or changing array-order semantics is a breaking layout
   change: it requires a new face version (`scheduling.view.v2`) and a
   fail-closed rejection of the old layout, never a silent reinterpretation.
4. **Major mismatch fail-closed.** The TS loader checks the addon's reported
   capability major before first use; on mismatch it disables the face and
   falls back to the TS implementation (which stays in-tree as the reference
   arm), logging once. It never "best-effort" calls a mismatched face.
5. **Per-face kill switch, DEFAULT-ON.** `CHIMERA_SCHEDULING_VIEW_NATIVE=0`
   disables ONLY this face at runtime without touching other addon faces.
   It is an EMERGENCY fallback only: per the 2026-11-30 standing policy
   (RUST_FULL_MIGRATION_PLAN.md §16) the face is enabled by default once
   dual-arm parity + unit tests are green (they are). The TS implementation
   stays in-tree as the fallback/reference arm.
6. **Opaque handles + poison.** Any registry/handle the face introduces is an
   opaque integer (mirroring session-data's `u32` handles); a poisoned lock
   or invalid handle maps to a structured error (`GenericFailure` style),
   never a panic and never a silent success. The PoC itself is stateless —
   pure functions over owned data — so it needs no handles; this rule binds
   the future wiring if it caches snapshots.
7. **Errors never panic across FFI.** Every export returns `Result`; input
   deserialization failures, unknown kinds, and internal invariant violations
   become structured errors. The PoC's `compute()` already returns
   `Result<Value, String>` and contains no `unwrap` on input-derived data
   (fixture harness `unwrap`s are test-only).
8. **Mirror comments on both sides.** Every exported function carries a
   comment naming its TS source-of-truth file + function, and the TS wrapper
   carries the reverse pointer. The PoC modules already do this; the wiring
   batch must keep the pair in sync in the same change.
9. **Dual-arm parity is the acceptance oracle.** The TS implementation stays
   in-tree as the reference arm. `fixtures/gen.ts` regenerates goldens from
   the LIVE TS code; `tests/parity.rs` (Rust arm) and
   `packages/chimera/test/agent/schedule-rust-parity.test.ts` (TS arm, hard
   gate `SCHEDULE_RUST_EXPECT=1`) must both be green before the face is
   enabled by default. Negative tests (field tamper / order swap / 1-ulp
   score change) must keep failing loudly.
10. **Canonical comparison contract.** Parity compares canonical JSON:
    recursively sorted object keys (UTF-16 order), PRESERVED array order
    (the sort output is the contract), JS-normalized numbers (integer-valued
    doubles without `.0`, `-0` → `0`, shortest round-trip otherwise). Any
    change to the canonical form is itself a wire-layout change (rule 3).
11. **Collation is pinned, not implicit.** Sort semantics are the deterministic
    rank-table mapping in `src/collation.rs` (ICU en-US / variant /
    non-ignorable / lowercase-first, empirically probed from the live Bun
    runtime). The TS-side canary test fails loudly if a host's default
    locale collation differs; regenerating goldens on a different-locale host
    is a deliberate, reviewed act, never automatic.
12. **Content discipline.** Fixtures use neutral provider ids (`test-*`);
    no internal provider prefixes, endpoints, credentials, or machine-local
    paths enter the crate, fixtures, or contract. Model identities are public
    product names only where the size/anchor tables key on them.

## PoC scope boundaries (what this crate does NOT prove)

- No performance measurement (the 60× GC-pressure claim is re-verified at
  wiring time with the real corpus; fixtures here are test-corpus scale).
- No non-ASCII collation (rank table covers printable ASCII; documented in
  `src/collation.rs`), no win32 wildcard case-insensitivity, no JS exponent
  number form outside [1e-6, 1e21) — all out of the fixture domain.
- `f64::powf`/`ln` (platform libm) vs JSC `Math.pow`/`Math.log` agreement is
  an EMPIRICAL result of the parity sweeps, not a guarantee for all inputs;
  a future libm/JSC divergence on new inputs shows up as a parity diff and
  must be re-adjudicated (documented in `src/prior.rs` / `src/speed.rs`).
- `suggest()` (fuzzysort), `ModelIdentity.group`, Effect wrappers, routing
  mutations, telemetry aggregation stay TS forever unless separately scoped.

## Regeneration / verification runbook

```sh
# 1. TS arm goldens (from packages/chimera; read-only against production):
bun ../../crates/chimera-schedule-core/fixtures/gen.ts

# 2. Rust arm parity + negative tests (env.md single-job discipline;
#    first run after a dependency change regenerates Cargo.lock, then --locked):
CARGO_BUILD_JOBS=1 RAYON_NUM_THREADS=1 env -u CARGO_TARGET_DIR \
  cargo test --jobs 1 -- --test-threads=1

# 3. TS arm dual-run reconciliation (hard gate):
SCHEDULE_RUST_EXPECT=1 bun test --timeout 30000 test/agent/schedule-rust-parity.test.ts

# 4. Release .node + prebuild staging (single crate, single job, RSS-monitored):
packages/chimera/script/build-schedule-core.sh

# 5. N-API smoke (bun loads the staged .node; scheduleView vs golden canon
#    byte equality + contractInfo shape + structured-error negatives):
bun ../../crates/chimera-schedule-core/tests/napi-smoke.ts
```