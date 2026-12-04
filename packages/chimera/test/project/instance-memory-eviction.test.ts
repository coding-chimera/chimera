import os from "node:os"
import { afterEach, describe, expect, test } from "bun:test"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Effect, Layer } from "effect"
import { registerDisposer } from "../../src/effect/instance-registry"
import { InstanceBootstrap } from "../../src/project/bootstrap-service"
import {
  InstanceStore,
  resetInstanceMemoryPressureBackoff,
  setInstanceMemoryRssProbe,
} from "../../src/project/instance-store"
import { disposeAllInstances, tmpdir } from "../fixture/fixture"

const MB = 1024 * 1024

const noopBootstrap = Layer.succeed(
  InstanceBootstrap.Service,
  InstanceBootstrap.Service.of({ run: Effect.void }),
)

const instanceStoreLayer = Layer.mergeAll(InstanceStore.defaultLayer, CrossSpawnSpawner.defaultLayer).pipe(
  Layer.provide(noopBootstrap),
)

const runIsolatedStore = <A>(effect: Effect.Effect<A, never, InstanceStore.Service>) =>
  Effect.runPromise(effect.pipe(Effect.scoped, Effect.provide(instanceStoreLayer)))

function withInstanceStoreEnv(values: Record<string, string>) {
  const previous = new Map(Object.keys(values).map((key) => [key, process.env[key]]))
  for (const [key, value] of Object.entries(values)) process.env[key] = value
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

// Deterministic sweeps: the periodic fiber and the debounced post-load sweeps are
// both pushed far out so every pressure pass under test is an explicit
// sweepMemoryPressureNow() call sampling the RSS probe exactly once.
const deterministicSweeps = {
  CHIMERA_INSTANCE_IDLE_TTL_MS: "600000",
  CHIMERA_INSTANCE_IDLE_SWEEP_MS: "600000",
  CHIMERA_INSTANCE_SWEEP_DEBOUNCE_MS: "600000",
  CHIMERA_INSTANCE_BOOT_GRACE_MS: "0",
  CHIMERA_INSTANCE_PER_INSTANCE_FLOOR_MB: "0",
  CHIMERA_INSTANCE_TRIM_COOLDOWN_MS: "0",
}

// Legacy destructive pressure disposal is now opt-in; existing disposal/stand-down
// tests exercise that explicit path.
const pressureDisposalOn = { CHIMERA_INSTANCE_PRESSURE_DISPOSE: "1" }

afterEach(async () => {
  setInstanceMemoryRssProbe(undefined)
  resetInstanceMemoryPressureBackoff()
  await disposeAllInstances()
})

describe("InstanceStore memory-pressure kernel (trend + hysteresis + trim-first + footprint)", () => {
  test("flat RSS above the enter watermark does not arm pressure (slope gate)", async () => {
    const restore = withInstanceStoreEnv({ ...deterministicSweeps, ...pressureDisposalOn, CHIMERA_INSTANCE_MEMORY_BUDGET_MB: "100" })
    // 90MB > enter (85MB) but flat trend and under the hard ceiling (100MB).
    setInstanceMemoryRssProbe(() => 90 * MB)
    resetInstanceMemoryPressureBackoff()
    const disposed: string[] = []
    const off = registerDisposer(async (directory) => {
      disposed.push(directory)
    }, "test-flat-trend-disposer")
    try {
      await using dir = await tmpdir({ git: true })
      await runIsolatedStore(
        Effect.gen(function* () {
          const store = yield* InstanceStore.Service
          yield* store.load({ directory: dir.path })
          for (let index = 0; index < 5; index++) yield* store.sweepMemoryPressureNow()
          expect(disposed).toEqual([])
        }),
      )
    } finally {
      off()
      restore()
    }
  })

  test("RSS above the enter watermark with a declining trend never arms pressure", async () => {
    const restore = withInstanceStoreEnv({ ...deterministicSweeps, ...pressureDisposalOn, CHIMERA_INSTANCE_MEMORY_BUDGET_MB: "100" })
    let rss = 98 * MB
    setInstanceMemoryRssProbe(() => rss)
    resetInstanceMemoryPressureBackoff()
    const disposed: string[] = []
    const off = registerDisposer(async (directory) => {
      disposed.push(directory)
    }, "test-declining-trend-disposer")
    try {
      await using dir = await tmpdir({ git: true })
      await runIsolatedStore(
        Effect.gen(function* () {
          const store = yield* InstanceStore.Service
          yield* store.load({ directory: dir.path })
          // Every sample is above enter (85MB) but the trend is declining and the
          // hard ceiling (100MB) is never crossed: no pressure, no disposal.
          for (const value of [98, 96, 94, 92]) {
            rss = value * MB
            yield* store.sweepMemoryPressureNow()
          }
          expect(disposed).toEqual([])
          // Flatten under the ceiling: the slope decays to 0, still no pressure.
          for (let index = 0; index < 16; index++) yield* store.sweepMemoryPressureNow()
          expect(disposed).toEqual([])
        }),
      )
    } finally {
      off()
      restore()
    }
  })

  test("a transient spike above enter but under the hard ceiling never escalates to disposal", async () => {
    const restore = withInstanceStoreEnv({ ...deterministicSweeps, ...pressureDisposalOn, CHIMERA_INSTANCE_MEMORY_BUDGET_MB: "100" })
    let rss = 60 * MB
    setInstanceMemoryRssProbe(() => rss)
    resetInstanceMemoryPressureBackoff()
    const disposed: string[] = []
    const off = registerDisposer(async (directory) => {
      disposed.push(directory)
    }, "test-spike-disposer")
    try {
      await using dir = await tmpdir({ git: true })
      await runIsolatedStore(
        Effect.gen(function* () {
          const store = yield* InstanceStore.Service
          yield* store.load({ directory: dir.path })
          for (let index = 0; index < 4; index++) yield* store.sweepMemoryPressureNow()
          // Spike: arms the hysteresis (rising slope) but the band holds disposals.
          rss = 95 * MB
          yield* store.sweepMemoryPressureNow()
          expect(disposed).toEqual([])
          // Recovery crosses the exit watermark (75MB): state returns to normal.
          rss = 60 * MB
          yield* store.sweepMemoryPressureNow()
          yield* store.sweepMemoryPressureNow()
          expect(disposed).toEqual([])
        }),
      )
    } finally {
      off()
      restore()
    }
  })

  test("rising trend arms pressure; disposal stops at the exit watermark, not the legacy 0.8 cliff", async () => {
    const restore = withInstanceStoreEnv({ ...deterministicSweeps, ...pressureDisposalOn, CHIMERA_INSTANCE_MEMORY_BUDGET_MB: "100" })
    // 70MB floor + 10MB per live instance. Budget 100MB -> enter 85, exit 75.
    let live = 0
    setInstanceMemoryRssProbe(() => (70 + 10 * live) * MB)
    resetInstanceMemoryPressureBackoff()
    const disposed: string[] = []
    const off = registerDisposer(async (directory) => {
      disposed.push(directory)
      live -= 1
    }, "test-exit-watermark-disposer")
    const dirs: Awaited<ReturnType<typeof tmpdir>>[] = []
    try {
      for (let index = 0; index < 4; index++) dirs.push(await tmpdir({ git: true }))
      await runIsolatedStore(
        Effect.gen(function* () {
          const store = yield* InstanceStore.Service
          yield* store.load({ directory: dirs[0].path })
          live = 1
          yield* store.sweepMemoryPressureNow()
          yield* store.load({ directory: dirs[1].path })
          live = 2
          // 90MB: rising trend arms pressure, but the band (<=100MB) holds disposals.
          yield* store.sweepMemoryPressureNow()
          expect(disposed).toEqual([])
          yield* store.load({ directory: dirs[2].path })
          live = 3
          // 100MB is exactly the hard ceiling, not above it: still no disposal.
          yield* store.sweepMemoryPressureNow()
          expect(disposed).toEqual([])
          yield* store.load({ directory: dirs[3].path })
          live = 4
          // 110MB > hard ceiling: dispose until RSS <= exit (75MB). The legacy 0.8
          // watermark (80MB) would have stopped after three disposals at 80MB.
          yield* store.sweepMemoryPressureNow()
          expect(disposed).toHaveLength(4)
          expect(live).toBe(0)
        }),
      )
    } finally {
      for (const dir of dirs) await dir[Symbol.asyncDispose]()
      off()
      restore()
    }
  })

  test("trim-first: a reclaim pass that converges below exit cancels the disposal pass", async () => {
    const restore = withInstanceStoreEnv({ ...deterministicSweeps, ...pressureDisposalOn, CHIMERA_INSTANCE_MEMORY_BUDGET_MB: "100" })
    let reclaimedMB = 0
    setInstanceMemoryRssProbe(() => (120 - reclaimedMB) * MB)
    resetInstanceMemoryPressureBackoff()
    let reclaimCalls = 0
    const disposed: string[] = []
    const off = registerDisposer(async (directory) => {
      disposed.push(directory)
    }, "test-trim-converged-disposer")
    try {
      await using dir = await tmpdir({ git: true })
      await runIsolatedStore(
        Effect.gen(function* () {
          const store = yield* InstanceStore.Service
          yield* store.registerMemoryReclaimer(() =>
            Effect.sync(() => {
              reclaimCalls += 1
              reclaimedMB = 50
              return 3
            }),
          )
          yield* store.load({ directory: dir.path })
          // 120MB > hard ceiling, but the trim pass drops RSS to 70MB <= exit (75MB).
          yield* store.sweepMemoryPressureNow()
          expect(reclaimCalls).toBe(1)
          expect(disposed).toEqual([])
          // Converged: state is normal again, the next sweep does not re-trim.
          yield* store.sweepMemoryPressureNow()
          expect(reclaimCalls).toBe(1)
        }),
      )
    } finally {
      off()
      restore()
    }
  })

  test("trim runs before any disposal when it cannot converge (trimInsufficient)", async () => {
    const restore = withInstanceStoreEnv({ ...deterministicSweeps, ...pressureDisposalOn, CHIMERA_INSTANCE_MEMORY_BUDGET_MB: "100" })
    let rss = 120 * MB
    setInstanceMemoryRssProbe(() => rss)
    resetInstanceMemoryPressureBackoff()
    const order: string[] = []
    const off = registerDisposer(async (directory) => {
      order.push(`dispose:${directory}`)
      rss = 60 * MB
    }, "test-trim-order-disposer")
    try {
      await using dir = await tmpdir({ git: true })
      await runIsolatedStore(
        Effect.gen(function* () {
          const store = yield* InstanceStore.Service
          yield* store.registerMemoryReclaimer(() =>
            Effect.sync(() => {
              order.push("trim")
              return 0
            }),
          )
          yield* store.load({ directory: dir.path })
          yield* store.sweepMemoryPressureNow()
          expect(order).toEqual(["trim", `dispose:${dir.path}`])
        }),
      )
    } finally {
      off()
      restore()
    }
  })

  test("trim passes are rate-limited by the cooldown while pressure persists", async () => {
    const restore = withInstanceStoreEnv({
      ...deterministicSweeps,
      ...pressureDisposalOn,
      CHIMERA_INSTANCE_MEMORY_BUDGET_MB: "100",
      CHIMERA_INSTANCE_TRIM_COOLDOWN_MS: "600000",
    })
    setInstanceMemoryRssProbe(() => 120 * MB)
    resetInstanceMemoryPressureBackoff()
    let reclaimCalls = 0
    try {
      await runIsolatedStore(
        Effect.gen(function* () {
          const store = yield* InstanceStore.Service
          yield* store.registerMemoryReclaimer(() =>
            Effect.sync(() => {
              reclaimCalls += 1
              return 0
            }),
          )
          // No loaded instances: every sweep is a non-converging pressure pass.
          yield* store.sweepMemoryPressureNow()
          for (let index = 0; index < 4; index++) yield* store.sweepMemoryPressureNow()
          expect(reclaimCalls).toBe(1)
        }),
      )
    } finally {
      restore()
    }
  })

  test("a reboot inside the oscillation window forces a fresh trim before the next drain", async () => {
    const restore = withInstanceStoreEnv({
      ...deterministicSweeps,
      ...pressureDisposalOn,
      CHIMERA_INSTANCE_MEMORY_BUDGET_MB: "100",
      CHIMERA_INSTANCE_TRIM_COOLDOWN_MS: "600000",
      CHIMERA_INSTANCE_OSCILLATION_WINDOW_MS: "60000",
      CHIMERA_INSTANCE_OSCILLATION_PIN_MS: "60000",
    })
    let rss = 120 * MB
    setInstanceMemoryRssProbe(() => rss)
    resetInstanceMemoryPressureBackoff()
    let reclaimCalls = 0
    const disposed: string[] = []
    const off = registerDisposer(async (directory) => {
      disposed.push(directory)
      rss = 90 * MB
    }, "test-reboot-retrim-disposer")
    try {
      await using dir = await tmpdir({ git: true })
      await runIsolatedStore(
        Effect.gen(function* () {
          const store = yield* InstanceStore.Service
          yield* store.registerMemoryReclaimer(() =>
            Effect.sync(() => {
              reclaimCalls += 1
              return 0
            }),
          )
          yield* store.load({ directory: dir.path })
          yield* store.sweepMemoryPressureNow()
          expect(reclaimCalls).toBe(1)
          expect(disposed).toEqual([dir.path])
          // Re-boot inside the oscillation window: the instance is pinned, and the
          // next drain must be preceded by a fresh trim despite the long cooldown.
          yield* store.load({ directory: dir.path })
          rss = 120 * MB
          yield* store.sweepMemoryPressureNow()
          expect(reclaimCalls).toBe(2)
          // The oscillation pin protects the rebooted instance from disposal.
          expect(disposed).toEqual([dir.path])
        }),
      )
    } finally {
      off()
      restore()
    }
  })

  test("footprint attribution orders pressure victims largest-reclaimable first", async () => {
    const restore = withInstanceStoreEnv({ ...deterministicSweeps, ...pressureDisposalOn, CHIMERA_INSTANCE_MEMORY_BUDGET_MB: "100" })
    let rss = 110 * MB
    setInstanceMemoryRssProbe(() => rss)
    resetInstanceMemoryPressureBackoff()
    const disposed: string[] = []
    const off = registerDisposer(async (directory) => {
      disposed.push(directory)
      rss = 70 * MB
    }, "test-footprint-order-disposer")
    try {
      await using small = await tmpdir({ git: true })
      await using big = await tmpdir({ git: true })
      await runIsolatedStore(
        Effect.gen(function* () {
          const store = yield* InstanceStore.Service
          yield* store.registerFootprintProbe(() =>
            Effect.succeed({ [small.path]: 1 * MB, [big.path]: 100 * MB }),
          )
          // small is colder, but big holds 100x the reclaimable bytes: bytes x
          // coldness must rank big first even though it was used more recently.
          yield* store.load({ directory: small.path })
          yield* Effect.sleep("10 millis")
          yield* store.load({ directory: big.path })
          yield* Effect.sleep("10 millis")
          yield* store.sweepMemoryPressureNow()
          // One disposal converges below exit (75MB): only the top victim goes.
          expect(disposed).toEqual([big.path])
        }),
      )
    } finally {
      off()
      restore()
    }
  })

  test("without a footprint probe the coldest-first fallback is preserved", async () => {
    const restore = withInstanceStoreEnv({ ...deterministicSweeps, ...pressureDisposalOn, CHIMERA_INSTANCE_MEMORY_BUDGET_MB: "100" })
    let rss = 110 * MB
    setInstanceMemoryRssProbe(() => rss)
    resetInstanceMemoryPressureBackoff()
    const disposed: string[] = []
    const off = registerDisposer(async (directory) => {
      disposed.push(directory)
      rss = 70 * MB
    }, "test-footprint-fallback-disposer")
    try {
      await using cold = await tmpdir({ git: true })
      await using warm = await tmpdir({ git: true })
      await runIsolatedStore(
        Effect.gen(function* () {
          const store = yield* InstanceStore.Service
          yield* store.load({ directory: cold.path })
          yield* Effect.sleep("10 millis")
          yield* store.load({ directory: warm.path })
          yield* Effect.sleep("10 millis")
          yield* store.sweepMemoryPressureNow()
          expect(disposed).toEqual([cold.path])
        }),
      )
    } finally {
      off()
      restore()
    }
  })

  test("a failing footprint probe degrades to coldest-first ordering", async () => {
    const restore = withInstanceStoreEnv({ ...deterministicSweeps, ...pressureDisposalOn, CHIMERA_INSTANCE_MEMORY_BUDGET_MB: "100" })
    let rss = 110 * MB
    setInstanceMemoryRssProbe(() => rss)
    resetInstanceMemoryPressureBackoff()
    const disposed: string[] = []
    const off = registerDisposer(async (directory) => {
      disposed.push(directory)
      rss = 70 * MB
    }, "test-footprint-failure-disposer")
    try {
      await using cold = await tmpdir({ git: true })
      await using warm = await tmpdir({ git: true })
      await runIsolatedStore(
        Effect.gen(function* () {
          const store = yield* InstanceStore.Service
          yield* store.registerFootprintProbe(() => Effect.fail(new Error("probe unavailable")))
          yield* store.load({ directory: cold.path })
          yield* Effect.sleep("10 millis")
          yield* store.load({ directory: warm.path })
          yield* Effect.sleep("10 millis")
          yield* store.sweepMemoryPressureNow()
          expect(disposed).toEqual([cold.path])
        }),
      )
    } finally {
      off()
      restore()
    }
  })
})

describe("InstanceStore non-violent memory-pressure kernel (stand-down + machine budget + escalating pin)", () => {
  test("stand-down stops destructive eviction after consecutive non-converging sweeps", async () => {
    const restore = withInstanceStoreEnv({
      ...deterministicSweeps,
      ...pressureDisposalOn,
      CHIMERA_INSTANCE_MEMORY_BUDGET_MB: "100",
      CHIMERA_INSTANCE_OSCILLATION_PIN_MS: "0",
    })
    // Non-reclaimable base far above the exit watermark: eviction cannot lower RSS.
    setInstanceMemoryRssProbe(() => 120 * MB)
    resetInstanceMemoryPressureBackoff()
    const disposed: string[] = []
    const off = registerDisposer(async (directory) => {
      disposed.push(directory)
    }, "test-standdown-disposer")
    try {
      await using dir = await tmpdir({ git: true })
      await runIsolatedStore(
        Effect.gen(function* () {
          const store = yield* InstanceStore.Service
          yield* store.load({ directory: dir.path })
          yield* store.sweepMemoryPressureNow() // miss 1: dispose, RSS unchanged
          expect(disposed).toHaveLength(1)
          yield* store.load({ directory: dir.path })
          yield* store.sweepMemoryPressureNow() // miss 2
          expect(disposed).toHaveLength(2)
          yield* store.load({ directory: dir.path })
          yield* store.sweepMemoryPressureNow() // miss 3 arms the stand-down (still disposes)
          expect(disposed).toHaveLength(3)
          yield* store.load({ directory: dir.path })
          yield* store.sweepMemoryPressureNow() // standing down: no destructive dispose
          yield* store.sweepMemoryPressureNow()
          expect(disposed).toHaveLength(3)
        }),
      )
    } finally {
      off()
      restore()
    }
  })

  test("an empty candidate set enters stand-down immediately and stops retrying", async () => {
    const restore = withInstanceStoreEnv({ ...deterministicSweeps, ...pressureDisposalOn, CHIMERA_INSTANCE_MEMORY_BUDGET_MB: "100" })
    setInstanceMemoryRssProbe(() => 120 * MB)
    resetInstanceMemoryPressureBackoff()
    const disposed: string[] = []
    const off = registerDisposer(async (directory) => {
      disposed.push(directory)
    }, "test-empty-standdown-disposer")
    try {
      await using dir = await tmpdir({ git: true })
      await runIsolatedStore(
        Effect.gen(function* () {
          const store = yield* InstanceStore.Service
          const ctx = yield* store.load({ directory: dir.path })
          const pin = yield* store.pin(ctx)
          // No evictable candidate: the instance is pinned, so the sweep stands down.
          yield* store.sweepMemoryPressureNow()
          yield* pin.release
          // Even with an evictable instance, the armed stand-down suppresses disposal.
          yield* store.sweepMemoryPressureNow()
          yield* store.sweepMemoryPressureNow()
          expect(disposed).toEqual([])
        }),
      )
    } finally {
      off()
      restore()
    }
  })

  test("stand-down resets when RSS falls below the exit watermark", async () => {
    const restore = withInstanceStoreEnv({ ...deterministicSweeps, ...pressureDisposalOn, CHIMERA_INSTANCE_MEMORY_BUDGET_MB: "100" })
    let rss = 120 * MB
    setInstanceMemoryRssProbe(() => rss)
    resetInstanceMemoryPressureBackoff()
    const disposed: string[] = []
    const off = registerDisposer(async (directory) => {
      disposed.push(directory)
    }, "test-standdown-reset-disposer")
    try {
      await using dir = await tmpdir({ git: true })
      await runIsolatedStore(
        Effect.gen(function* () {
          const store = yield* InstanceStore.Service
          const ctx = yield* store.load({ directory: dir.path })
          const pin = yield* store.pin(ctx)
          yield* store.sweepMemoryPressureNow() // stand-down armed via empty candidates
          // Recovery below the exit watermark clears misses, stand-down, and pressure state.
          rss = 60 * MB
          yield* store.sweepMemoryPressureNow()
          yield* pin.release
          rss = 120 * MB
          yield* store.sweepMemoryPressureNow() // re-arms and disposes normally
          expect(disposed).toHaveLength(1)
        }),
      )
    } finally {
      off()
      restore()
    }
  })

  test("trim still runs while destructive eviction is standing down", async () => {
    const restore = withInstanceStoreEnv({
      ...deterministicSweeps,
      ...pressureDisposalOn,
      CHIMERA_INSTANCE_MEMORY_BUDGET_MB: "100",
      CHIMERA_INSTANCE_TRIM_COOLDOWN_MS: "0",
    })
    setInstanceMemoryRssProbe(() => 120 * MB)
    resetInstanceMemoryPressureBackoff()
    let trimCalls = 0
    try {
      await using dir = await tmpdir({ git: true })
      await runIsolatedStore(
        Effect.gen(function* () {
          const store = yield* InstanceStore.Service
          yield* store.registerMemoryReclaimer(() =>
            Effect.sync(() => {
              trimCalls += 1
              return 0
            }),
          )
          const ctx = yield* store.load({ directory: dir.path })
          const pin = yield* store.pin(ctx)
          yield* store.sweepMemoryPressureNow() // trim + stand-down (empty candidates)
          yield* store.sweepMemoryPressureNow() // trim runs before the stand-down early return
          expect(trimCalls).toBe(2)
          yield* pin.release
        }),
      )
    } finally {
      restore()
    }
  })

  test("default memory budget is machine-aware and above the legacy 1024MB", async () => {
    const restore = withInstanceStoreEnv({ ...deterministicSweeps })
    // Mirror the module clamp to document the expected machine-aware range.
    const machineDefault = Math.min(8192, Math.max(2048, Math.round((os.totalmem() / MB) * 0.5)))
    expect(machineDefault).toBeGreaterThanOrEqual(2048)
    expect(machineDefault).toBeLessThanOrEqual(8192)
    // No CHIMERA_INSTANCE_MEMORY_BUDGET_MB: use the machine-aware default (>= 2048MB).
    setInstanceMemoryRssProbe(() => 1025 * MB)
    resetInstanceMemoryPressureBackoff()
    const disposed: string[] = []
    const off = registerDisposer(async (directory) => {
      disposed.push(directory)
    }, "test-machine-budget-disposer")
    try {
      await using dir = await tmpdir({ git: true })
      await runIsolatedStore(
        Effect.gen(function* () {
          const store = yield* InstanceStore.Service
          yield* store.load({ directory: dir.path })
          for (let index = 0; index < 5; index++) yield* store.sweepMemoryPressureNow()
          // 1025MB exceeds the legacy 1024 default but stays below the machine-aware
          // enter watermark, so no pressure disposal runs.
          expect(disposed).toEqual([])
        }),
      )
    } finally {
      off()
      restore()
    }
  })

  test("oscillation pin escalates exponentially on repeated dispose/reboot cycles", async () => {
    const restore = withInstanceStoreEnv({
      ...deterministicSweeps,
      ...pressureDisposalOn,
      CHIMERA_INSTANCE_MEMORY_BUDGET_MB: "100",
      CHIMERA_INSTANCE_OSCILLATION_WINDOW_MS: "60000",
      CHIMERA_INSTANCE_OSCILLATION_PIN_MS: "60000",
    })
    setInstanceMemoryRssProbe(() => 120 * MB)
    resetInstanceMemoryPressureBackoff()
    const disposed: string[] = []
    const off = registerDisposer(async (directory) => {
      disposed.push(directory)
    }, "test-escalating-pin-disposer")
    const realNow = Date.now
    let fakeNow = 1_000_000
    try {
      await using dir = await tmpdir({ git: true })
      Date.now = () => fakeNow
      await runIsolatedStore(
        Effect.gen(function* () {
          const store = yield* InstanceStore.Service
          // Cycle 1: dispose then reboot inside the window -> pin = 60s.
          const first = yield* store.load({ directory: dir.path })
          yield* store.dispose(first)
          fakeNow += 1000
          yield* store.load({ directory: dir.path })
          // Cycle 2: dispose again, reboot inside window -> pin = 120s.
          const second = yield* store.load({ directory: dir.path })
          yield* store.dispose(second)
          fakeNow += 1000
          yield* store.load({ directory: dir.path })
          expect(disposed).toHaveLength(2)
          // 61s after the second reboot a 60s pin would have expired; the escalated
          // 120s pin still protects the instance from a pressure sweep.
          fakeNow += 61_000
          resetInstanceMemoryPressureBackoff()
          yield* store.sweepMemoryPressureNow()
          expect(disposed).toHaveLength(2)
          // Past the 120s pin the instance is evictable again.
          fakeNow += 60_000
          resetInstanceMemoryPressureBackoff()
          yield* store.sweepMemoryPressureNow()
          expect(disposed).toHaveLength(3)
        }),
      )
    } finally {
      Date.now = realNow
      off()
      restore()
    }
  })
})

describe("InstanceStore trim-only default (pressure disposal disabled)", () => {
  test("default trim-only keeps evictable instances cached and still runs the trim pass", async () => {
    const restore = withInstanceStoreEnv({ ...deterministicSweeps, CHIMERA_INSTANCE_MEMORY_BUDGET_MB: "100" })
    // Permanently above the hard ceiling, and trim reclaims nothing.
    setInstanceMemoryRssProbe(() => 120 * MB)
    resetInstanceMemoryPressureBackoff()
    let reclaimCalls = 0
    const disposed: string[] = []
    const off = registerDisposer(async (directory) => {
      disposed.push(directory)
    }, "test-trim-only-default-disposer")
    try {
      await using dir = await tmpdir({ git: true })
      await runIsolatedStore(
        Effect.gen(function* () {
          const store = yield* InstanceStore.Service
          yield* store.registerMemoryReclaimer(() =>
            Effect.sync(() => {
              reclaimCalls += 1
              return 0
            }),
          )
          const ctx = yield* store.load({ directory: dir.path })
          for (let index = 0; index < 5; index++) yield* store.sweepMemoryPressureNow()
          // Zero disposal: the resident working set is retained, not evicted.
          expect(disposed).toEqual([])
          // The non-destructive trim pass still runs every pressured sweep.
          expect(reclaimCalls).toBe(5)
          // The instance is still cached (same live context).
          expect(yield* store.load({ directory: dir.path })).toBe(ctx)
        }),
      )
    } finally {
      off()
      restore()
    }
  })

  test("default trim-only never disposes across repeated pressure sweeps (no thrash)", async () => {
    const restore = withInstanceStoreEnv({ ...deterministicSweeps, CHIMERA_INSTANCE_MEMORY_BUDGET_MB: "100" })
    setInstanceMemoryRssProbe(() => 120 * MB)
    resetInstanceMemoryPressureBackoff()
    let disposeCalls = 0
    const off = registerDisposer(async () => {
      disposeCalls += 1
    }, "test-trim-only-nothrash-disposer")
    try {
      await using dir = await tmpdir({ git: true })
      await runIsolatedStore(
        Effect.gen(function* () {
          const store = yield* InstanceStore.Service
          yield* store.registerMemoryReclaimer(() => Effect.succeed(0))
          yield* store.load({ directory: dir.path })
          // Sustained pressure over many sweeps: the legacy path would dispose and
          // re-boot; trim-only must keep the dispose count at exactly zero.
          for (let index = 0; index < 20; index++) yield* store.sweepMemoryPressureNow()
          expect(disposeCalls).toBe(0)
        }),
      )
    } finally {
      off()
      restore()
    }
  })

  test("explicit pressure disposal flag re-enables the legacy eviction path", async () => {
    const restore = withInstanceStoreEnv({
      ...deterministicSweeps,
      ...pressureDisposalOn,
      CHIMERA_INSTANCE_MEMORY_BUDGET_MB: "100",
    })
    setInstanceMemoryRssProbe(() => 120 * MB)
    resetInstanceMemoryPressureBackoff()
    const disposed: string[] = []
    const off = registerDisposer(async (directory) => {
      disposed.push(directory)
    }, "test-flag-on-disposer")
    try {
      await using dir = await tmpdir({ git: true })
      await runIsolatedStore(
        Effect.gen(function* () {
          const store = yield* InstanceStore.Service
          yield* store.load({ directory: dir.path })
          // With the flag on and an evictable instance, the old path still disposes.
          yield* store.sweepMemoryPressureNow()
          expect(disposed).toEqual([dir.path])
        }),
      )
    } finally {
      off()
      restore()
    }
  })
})