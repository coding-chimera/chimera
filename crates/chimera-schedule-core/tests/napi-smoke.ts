/**
 * N-API smoke for the chimera-schedule-core `scheduling.view.v1` face
 * (CONTRACT.md, implemented). Loads the staged .node through bun's existing
 * dlopen channel (no new binary is executed) and verifies:
 *   1. contractInfo() shape: { abiMajor: 1, abiMinor: 0,
 *      capabilities: ["scheduling.view.v1"] } (mirrors session-data).
 *   2. scheduleView is async (Promise) and its output for one fixture case
 *      equals the golden byte-for-byte under the canonical comparison
 *      contract (CONTRACT.md rule 10: recursively sorted keys, preserved
 *      array order, JS-normalized numbers) — the same canon as
 *      tests/parity.rs / test/agent/schedule-rust-parity.test.ts. Also
 *      compares against the Rust arm artifact fixtures/out/<id>.json.
 *   3. Structured-error negatives: unknown kind, malformed JSON, missing
 *      kind — all reject with napi Errors, never panic across the FFI.
 *
 * Run (after `cargo test` + `packages/chimera/script/build-schedule-core.sh`):
 *   bun tests/napi-smoke.ts            (from the crate dir)
 *   bun ../../crates/chimera-schedule-core/tests/napi-smoke.ts   (from packages/chimera)
 *
 * Override the artifact path with SCHEDULE_CORE_NODE_PATH.
 *
 * Reverse mirror pointer (CONTRACT.md rule 8): the napi face lives in
 * crates/chimera-schedule-core/src/napi.rs; the TS source of truth for the
 * dispatch is fixtures/gen.ts `compute` + the production pure modules under
 * packages/chimera/src. The production TS wrapper (wiring batch B2) points
 * back to src/napi.rs.
 */
import * as assert from "node:assert/strict"
import * as fs from "fs"
import * as path from "path"
import { createRequire } from "module"

const crateDir = path.join(import.meta.dirname, "..")
const library = process.platform === "darwin" ? "dylib" : process.platform === "win32" ? "dll" : "so"
const candidates = [
  process.env.SCHEDULE_CORE_NODE_PATH,
  path.join(crateDir, "prebuilds", `${process.platform}-${process.arch}`, "chimera-schedule-core.node"),
  path.join(crateDir, "target", "release", `libchimera_schedule_core.${library}`),
].filter((candidate): candidate is string => Boolean(candidate))

const require = createRequire(import.meta.url)
const loaded = candidates
  .map((candidate) => {
    try {
      return { candidate, addon: require(candidate) }
    } catch {
      return undefined
    }
  })
  .find((entry) => entry !== undefined)
assert.ok(loaded, `no loadable chimera-schedule-core artifact among:\n${candidates.join("\n")}\nrun packages/chimera/script/build-schedule-core.sh first`)
const { candidate, addon } = loaded
console.log(`loaded ${candidate}`)

// 1. contractInfo shape (fail-closed ABI gate input, CONTRACT.md rule 4).
assert.deepEqual(addon.contractInfo(), {
  abiMajor: 1,
  abiMinor: 0,
  capabilities: ["scheduling.view.v1"],
})
console.log("contractInfo: { abiMajor: 1, abiMinor: 0, capabilities: [scheduling.view.v1] } OK")

/** Canonical form: recursively sorted keys, array order preserved (rule 10). */
function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys)
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => [key, sortKeys(item)]),
    )
  }
  return value
}
const canon = (value: unknown) => JSON.stringify(sortKeys(value))

// 2. One fixture through the napi face == golden (canonical byte equality).
const caseId = "bv-speed-evidence"
const item = JSON.parse(fs.readFileSync(path.join(crateDir, "fixtures", "cases", `${caseId}.json`), "utf8"))
const promise = addon.scheduleView(JSON.stringify({ kind: item.kind, input: item.input }))
assert.ok(promise instanceof Promise, "scheduleView must return a Promise (AsyncTask)")
const output = await promise
assert.equal(typeof output, "string", "scheduleView must resolve to a JSON string")
const parsed = JSON.parse(output)
assert.equal(canon(parsed), canon(item.golden), `${caseId}: scheduleView output vs golden (canonical bytes)`)
const rustArmPath = path.join(crateDir, "fixtures", "out", `${caseId}.json`)
if (fs.existsSync(rustArmPath)) {
  assert.equal(canon(parsed), canon(JSON.parse(fs.readFileSync(rustArmPath, "utf8"))), `${caseId}: scheduleView output vs Rust arm artifact`)
}
console.log(`scheduleView(${caseId}, ${item.kind}): canonical byte parity with golden OK (${output.length} bytes)`)

// 3. Structured-error negatives (rule 7: never panic across FFI).
await assert.rejects(
  () => addon.scheduleView(JSON.stringify({ kind: "no-such-kind", input: {} })),
  /unknown fixture kind/,
)
await assert.rejects(() => addon.scheduleView("{not json"), /input JSON parse/)
await assert.rejects(() => addon.scheduleView(JSON.stringify({ input: {} })), /missing or non-string "kind"/)
await assert.rejects(() => addon.scheduleView(JSON.stringify({ kind: "capabilityAnchor" })), /missing "input"/)
console.log("negative cases: unknown kind / malformed JSON / missing kind / missing input all reject with structured errors OK")

console.log("napi smoke: PASS")