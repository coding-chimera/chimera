/**
 * TS arm of the chimera-schedule-core dual-arm parity PoC (W0 isolated;
 * no production wiring — see crates/chimera-schedule-core/CONTRACT.md).
 *
 * Three-way reconciliation per fixture case:
 *   1. LIVE TS recomputation (this file, via the shared `compute` dispatch
 *      exported by fixtures/gen.ts — single source of truth for the TS arm),
 *   2. the checked-in golden (fixtures/cases/<id>.json, emitted by gen.ts),
 *   3. the Rust arm output (fixtures/out/<id>.json, written by
 *      crates/chimera-schedule-core/tests/parity.rs under cargo test).
 * All three are reduced to canonical JSON (recursively sorted object keys,
 * preserved array order — the sort output IS the contract) and compared
 * byte-for-byte, mirroring test/graph/kernel-scala-parity.test.ts's canon
 * idea. (1) vs (2) catches TS drift since golden generation; (1) vs (3)
 * catches Rust/TS semantic divergence.
 *
 * Gates (mirroring CODEGRAPH_KERNEL_EXPECT in the kernel parity suite):
 *   - skipIf the fixtures or the Rust outputs are absent (run gen.ts and
 *     cargo test first — see CONTRACT.md runbook),
 *   - SCHEDULE_RUST_EXPECT=1 turns the skip into a hard failure.
 *
 * The collation canary pins the host's default localeCompare semantics to
 * the en-US/ICU rank table frozen in src/collation.rs; a different-locale
 * host fails loudly here instead of silently drifting the goldens.
 */
import { describe, expect, test } from "bun:test"
import * as fs from "fs"
import * as path from "path"
import { compute } from "../../../../crates/chimera-schedule-core/fixtures/gen"

const fixturesDir = path.join(import.meta.dirname, "../../../../crates/chimera-schedule-core/fixtures")
const casesDir = path.join(fixturesDir, "cases")
const outDir = path.join(fixturesDir, "out")

function jsonFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return []
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort()
}

const caseFiles = jsonFiles(casesDir)
const outFiles = jsonFiles(outDir)
const goldenExists = caseFiles.length > 0
const rustOutExists = outFiles.length > 0
const expectNative = process.env.SCHEDULE_RUST_EXPECT === "1"

/** Canonical form: recursively sorted keys, array order preserved. */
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

if (expectNative && (!goldenExists || !rustOutExists)) {
  test("SCHEDULE_RUST_EXPECT=1 requires generated fixtures and Rust outputs", () => {
    throw new Error(
      `SCHEDULE_RUST_EXPECT=1 but ${!goldenExists ? "golden fixtures are missing" : "Rust outputs are missing"} — ` +
        `run \`bun ../../crates/chimera-schedule-core/fixtures/gen.ts\` from packages/chimera and ` +
        `\`CARGO_BUILD_JOBS=1 cargo test --jobs 1 -- --test-threads=1\` in crates/chimera-schedule-core ` +
        `instead of silently skipping the schedule-rust-parity suite`,
    )
  })
}

describe.skipIf(!goldenExists || !rustOutExists)("schedule rust parity", () => {
  test("collation canary: host default locale matches the pinned en-US rank table", () => {
    const options = new Intl.Collator().resolvedOptions()
    expect(options.locale.startsWith("en")).toBe(true)
    expect(options.sensitivity).toBe("variant")
    expect(options.numeric).toBe(false)
    expect(options.caseFirst).toBe("false")
    expect(options.ignorePunctuation).toBe(false)
    // Pins from src/collation.rs (probed against the live Bun/JSC runtime).
    expect("a".localeCompare("A")).toBe(-1)
    expect("_".localeCompare("-")).toBe(-1)
    expect("$".localeCompare("0")).toBe(-1)
    expect("Aa".localeCompare("aB")).toBe(-1)
    expect("aB".localeCompare("Ab")).toBe(-1)
    expect("a-b".localeCompare("ab")).toBe(-1)
    expect("a1".localeCompare("a01")).toBe(1)
    expect("gpt-5.10".localeCompare("gpt-5.2")).toBe(-1)
  })

  for (const file of caseFiles) {
    const id = file.slice(0, -".json".length)
    test(`case ${id}`, () => {
      const item = JSON.parse(fs.readFileSync(path.join(casesDir, file), "utf8"))
      const live = compute(item.kind, item.input)
      const rustOutPath = path.join(outDir, `${id}.json`)
      expect(fs.existsSync(rustOutPath), `missing Rust arm output for ${id} — rerun cargo test`).toBe(true)
      const rust = JSON.parse(fs.readFileSync(rustOutPath, "utf8"))
      // TS drift since golden generation.
      expect(canon(live), `${id}: live TS vs golden`).toBe(canon(item.golden))
      // Dual-arm reconciliation.
      expect(canon(live), `${id}: live TS vs Rust arm`).toBe(canon(rust))
    })
  }

  test("negative: tampered Rust output field reports a diff", () => {
    const file = caseFiles.find((name) => {
      const item = JSON.parse(fs.readFileSync(path.join(casesDir, name), "utf8"))
      return item.kind === "buildSnapshot" && (item.golden.routes?.length ?? 0) >= 1
    })
    expect(file).toBeDefined()
    const id = file!.slice(0, -".json".length)
    const item = JSON.parse(fs.readFileSync(path.join(casesDir, file!), "utf8"))
    const live = compute(item.kind, item.input)
    const rust = JSON.parse(fs.readFileSync(path.join(outDir, `${id}.json`), "utf8"))
    const tampered = structuredClone(rust)
    tampered.routes[0].name = "TAMPERED"
    expect(canon(live)).not.toBe(canon(tampered))
  })

  test("negative: swapped Rust output route order reports a diff", () => {
    const file = caseFiles.find((name) => {
      const item = JSON.parse(fs.readFileSync(path.join(casesDir, name), "utf8"))
      return item.kind === "buildSnapshot" && (item.golden.routes?.length ?? 0) >= 2
    })
    expect(file).toBeDefined()
    const id = file!.slice(0, -".json".length)
    const item = JSON.parse(fs.readFileSync(path.join(casesDir, file!), "utf8"))
    const live = compute(item.kind, item.input)
    const rust = JSON.parse(fs.readFileSync(path.join(outDir, `${id}.json`), "utf8"))
    const tampered = structuredClone(rust)
    const [first, second] = [tampered.routes[0], tampered.routes[1]]
    tampered.routes[0] = second
    tampered.routes[1] = first
    expect(canon(live)).not.toBe(canon(tampered))
  })
})