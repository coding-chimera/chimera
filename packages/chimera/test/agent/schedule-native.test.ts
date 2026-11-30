/**
 * Production wiring tests for the native `scheduling.view.v1` face
 * (src/agent/schedule-native.ts + subagent-model-scheduling-runtime.ts).
 *
 * Coverage:
 *   1. loader fail-closed contract (CONTRACT.md rules 4/5): kill switch,
 *      abiMajor mismatch, capability miss, missing artifact — every miss
 *      falls back to the TS arm. Mismatch/miss fixtures are temp .cjs modules
 *      loaded through the SAME createRequire path as the real .node; the live
 *      artifact is never modified.
 *   2. fixture reconciliation through the production loader: for every golden
 *      case, scheduleViewNative output == live TS compute == golden under the
 *      canonical comparison contract (rule 10: recursively sorted keys,
 *      preserved array order, JS-normalized numbers) — the same canon as
 *      test/agent/schedule-rust-parity.test.ts.
 *   3. runtime wiring: currentSnapshot calls the native compute exactly once
 *      with the resolved inputs, and the native view equals the TS arm view
 *      point-for-point; under the kill switch the same call takes the TS arm.
 *      The W3 revision cache + Deferred single-flight dedup live upstream in
 *      tool/registry.ts and are covered by test/tool/registry-cache.test.ts.
 *   4. drift guard (mirrors test/script/package-variant.test.ts's session-data
 *      staging test): build.ts / build-schedule-core.sh / the loader keep the
 *      bin/schedule-core install contract aligned.
 */
import { afterEach, describe, expect, test } from "bun:test"
import * as fs from "fs"
import path from "path"
import { Effect, Layer } from "effect"
import { ScheduleNative } from "@/agent/schedule-native"
import { SubagentModelSchedulingRuntime } from "@/agent/subagent-model-scheduling-runtime"
import { Auth } from "@/auth"
import { Config } from "@/config/config"
import { ConfigSubagentRouting } from "@/config/subagent-routing"
import { ProjectID } from "@/project/schema"
import { Provider } from "@/provider/provider"
import { ProviderID } from "@/provider/schema"
import { compute } from "../../../../crates/chimera-schedule-core/fixtures/gen"
import { kernelPrebuildPlatformDir, npmPlatformTargets } from "../../script/package-variant"
import { TestConfig } from "../fixture/config"
import { tmpdir } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const fixturesDir = path.join(import.meta.dirname, "../../../../crates/chimera-schedule-core/fixtures")
const casesDir = path.join(fixturesDir, "cases")
const caseFiles = fs.existsSync(casesDir)
  ? fs
      .readdirSync(casesDir)
      .filter((name) => name.endsWith(".json"))
      .sort()
  : []

// Availability probe at import time gates the native-only suites (mirrors
// test/session/data-plane.test.ts's nativeTest pattern).
const native = ScheduleNative.getScheduleDriver()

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

function setEnv(name: string, value: string | undefined) {
  const previous = process.env[name]
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
  return () => {
    if (previous === undefined) delete process.env[name]
    else process.env[name] = previous
  }
}

afterEach(() => {
  // Reset the lazy loader cache so the next test (or later test file in this
  // shared process) re-discovers the real artifact under a clean env.
  ScheduleNative.setScheduleDriverForTests(undefined)
})

describe("ScheduleNative loader fail-closed", () => {
  test("kill switch CHIMERA_SCHEDULING_VIEW_NATIVE=0 disables the face at load time", async () => {
    const restore = setEnv("CHIMERA_SCHEDULING_VIEW_NATIVE", "0")
    try {
      ScheduleNative.setScheduleDriverForTests(undefined)
      expect(ScheduleNative.getScheduleDriver()).toBeNull()
      expect(
        await ScheduleNative.scheduleViewNative(JSON.stringify({ kind: "buildSchedulingView", input: { routes: [] } })),
      ).toBeNull()
    } finally {
      restore()
    }
  })

  test("kill switch applies per call even with a loaded driver", async () => {
    const double: ScheduleNative.ScheduleDriver = {
      contractInfo: () => ({ abiMajor: 1, abiMinor: 0, capabilities: ["scheduling.view.v1"] }),
      scheduleView: async () => JSON.stringify({ ok: true }),
    }
    ScheduleNative.setScheduleDriverForTests(double)
    const restore = setEnv("CHIMERA_SCHEDULING_VIEW_NATIVE", "0")
    try {
      expect(await ScheduleNative.scheduleViewNative("{}")).toBeNull()
    } finally {
      restore()
    }
    // Switch removed: the same loaded driver answers again without a reload.
    expect(await ScheduleNative.scheduleViewNative("{}")).toBe(JSON.stringify({ ok: true }))
  })

  test("abiMajor mismatch fail-closes and never calls the mismatched face", async () => {
    await using tmp = await tmpdir()
    const artifact = path.join(tmp.path, "mismatch.cjs")
    await Bun.write(
      artifact,
      [
        "module.exports = {",
        '  contractInfo: () => ({ abiMajor: 2, abiMinor: 0, capabilities: ["scheduling.view.v1"] }),',
        '  scheduleView: async () => { throw new Error("mismatched face must never be called") },',
        "}",
      ].join("\n"),
    )
    const restore = setEnv("CHIMERA_SCHEDULING_VIEW_NATIVE_PATH", artifact)
    try {
      ScheduleNative.setScheduleDriverForTests(undefined)
      expect(ScheduleNative.getScheduleDriver()).toBeNull()
      expect(
        await ScheduleNative.scheduleViewNative(JSON.stringify({ kind: "buildSchedulingView", input: { routes: [] } })),
      ).toBeNull()
    } finally {
      restore()
    }
  })

  test("missing scheduling.view.v1 capability disables the face", async () => {
    await using tmp = await tmpdir()
    const artifact = path.join(tmp.path, "no-capability.cjs")
    await Bun.write(
      artifact,
      [
        "module.exports = {",
        "  contractInfo: () => ({ abiMajor: 1, abiMinor: 0, capabilities: [] }),",
        '  scheduleView: async () => { throw new Error("capability-less face must never be called") },',
        "}",
      ].join("\n"),
    )
    const restore = setEnv("CHIMERA_SCHEDULING_VIEW_NATIVE_PATH", artifact)
    try {
      ScheduleNative.setScheduleDriverForTests(undefined)
      expect(ScheduleNative.getScheduleDriver()).toBeNull()
      expect(await ScheduleNative.scheduleViewNative("{}")).toBeNull()
    } finally {
      restore()
    }
  })

  test("missing artifact falls back to the TS arm", async () => {
    await using tmp = await tmpdir()
    const restore = setEnv("CHIMERA_SCHEDULING_VIEW_NATIVE_PATH", path.join(tmp.path, "absent.node"))
    try {
      ScheduleNative.setScheduleDriverForTests(undefined)
      expect(ScheduleNative.getScheduleDriver()).toBeNull()
      expect(await ScheduleNative.scheduleViewNative("{}")).toBeNull()
    } finally {
      restore()
    }
  })
})

describe.skipIf(!native || caseFiles.length === 0)("schedule-native fixture parity", () => {
  for (const file of caseFiles) {
    const id = file.slice(0, -".json".length)
    test(`case ${id}`, async () => {
      const item = JSON.parse(fs.readFileSync(path.join(casesDir, file), "utf8"))
      const output = await ScheduleNative.scheduleViewNative(JSON.stringify({ kind: item.kind, input: item.input }))
      expect(output, `${id}: native face unavailable`).not.toBeNull()
      const parsed = JSON.parse(output!)
      expect(canon(parsed), `${id}: native vs live TS`).toBe(canon(compute(item.kind, item.input)))
      expect(canon(parsed), `${id}: native vs golden`).toBe(canon(item.golden))
    })
  }
})

// --- runtime wiring ---------------------------------------------------------
// Minimal resolved-input corpus reused from the golden fixtures (neutral
// provider ids): the bs-projection-neutral providers record feeds the mocked
// Provider.Service exactly like a live provider.list() result.
const projectionCase = caseFiles.includes("bs-projection-neutral.json")
  ? JSON.parse(fs.readFileSync(path.join(casesDir, "bs-projection-neutral.json"), "utf8"))
  : undefined
const runtimeProviders = (projectionCase?.input.providers ?? {}) as Record<ProviderID, Provider.Info>
const runtimeConfig = { provider: projectionCase?.input.configuredProviders } as Config.Info
const runtimeAuths = { "test-a": { type: "api" } } as unknown as Record<string, Auth.Info>

const runtimeLayer = Layer.mergeAll(
  TestConfig.layer({ get: () => Effect.succeed(runtimeConfig) }),
  Layer.mock(Provider.Service)({ list: () => Effect.succeed(runtimeProviders) }),
  Layer.mock(Auth.Service)({ all: () => Effect.succeed(runtimeAuths) }),
  Layer.mock(ConfigSubagentRouting.Service)({ get: () => Effect.succeed(ConfigSubagentRouting.empty()) }),
)
const it = testEffect(runtimeLayer)

describe.skipIf(!native || !projectionCase)("schedule-native runtime wiring", () => {
  it.effect("currentSnapshot uses the native compute once and matches the TS arm view", () =>
    Effect.gen(function* () {
      const real = ScheduleNative.getScheduleDriver()!
      let calls = 0
      ScheduleNative.setScheduleDriverForTests({
        contractInfo: () => real.contractInfo(),
        scheduleView: async (inputJson) => {
          calls += 1
          return real.scheduleView(inputJson)
        },
      })
      const restore = setEnv("CHIMERA_SCHEDULING_VIEW_NATIVE", undefined)
      try {
        const runtime = yield* SubagentModelSchedulingRuntime.make
        const input = { ruleset: [], projectID: ProjectID.make("test-project-1") }
        const nativeView = (yield* runtime.currentSnapshot(input)).view
        expect(nativeView).toBeDefined()
        expect(calls).toBe(1)

        // Kill switch: the identical resolved inputs take the TS arm; the
        // resulting view must equal the native view point-for-point.
        const restoreOff = setEnv("CHIMERA_SCHEDULING_VIEW_NATIVE", "0")
        let tsView
        try {
          tsView = (yield* runtime.currentSnapshot(input)).view
        } finally {
          restoreOff()
        }
        expect(tsView).toBeDefined()
        expect(calls).toBe(1)
        expect(canon(tsView)).toBe(canon(nativeView))
      } finally {
        restore()
        ScheduleNative.setScheduleDriverForTests(undefined)
      }
    }),
  )
})

describe("schedule-core staging drift guard", () => {
  test("build.ts, build-schedule-core.sh and the loader keep the install contract", async () => {
    const projectDir = path.resolve(import.meta.dir, "../..")
    const build = await fs.promises.readFile(path.join(projectDir, "script/build.ts"), "utf8")
    expect(build).toContain('path.join(targetBinDir, "schedule-core")')
    expect(build).toContain('"chimera-schedule-core.node"')
    const loader = await fs.promises.readFile(path.join(projectDir, "src/agent/schedule-native.ts"), "utf8")
    expect(loader).toContain(
      'path.join(path.dirname(process.execPath), "schedule-core", "chimera-schedule-core.node")',
    )
    // Every npm platform leg must be producible by build-schedule-core.sh's
    // platform mapping (mirrors the session-data staging drift guard).
    const script = await fs.promises.readFile(path.join(projectDir, "script/build-schedule-core.sh"), "utf8")
    for (const dir of new Set(npmPlatformTargets.map(kernelPrebuildPlatformDir))) {
      expect(script).toContain(`echo "${dir}"`)
    }
  })
})
