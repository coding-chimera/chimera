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

afterEach(async () => {
  setInstanceMemoryRssProbe(undefined)
  resetInstanceMemoryPressureBackoff()
  await disposeAllInstances()
})

describe("InstanceStore memory-pressure kernel (trend + hysteresis + trim-first + footprint)", () => {
  test("flat RSS above the enter watermark does not arm pressure (slope gate)", async () => {
    const restore = withInstanceStoreEnv({ ...deterministicSweeps, CHIMERA_INSTANCE_MEMORY_BUDGET_MB: "100" })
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
    const restore = withInstanceStoreEnv({ ...deterministicSweeps, CHIMERA_INSTANCE_MEMORY_BUDGET_MB: "100" })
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
    const restore = withInstanceStoreEnv({ ...deterministicSweeps, CHIMERA_INSTANCE_MEMORY_BUDGET_MB: "100" })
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
    const restore = withInstanceStoreEnv({ ...deterministicSweeps, CHIMERA_INSTANCE_MEMORY_BUDGET_MB: "100" })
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
    const restore = withInstanceStoreEnv({ ...deterministicSweeps, CHIMERA_INSTANCE_MEMORY_BUDGET_MB: "100" })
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
    const restore = withInstanceStoreEnv({ ...deterministicSweeps, CHIMERA_INSTANCE_MEMORY_BUDGET_MB: "100" })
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
    const restore = withInstanceStoreEnv({ ...deterministicSweeps, CHIMERA_INSTANCE_MEMORY_BUDGET_MB: "100" })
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
    const restore = withInstanceStoreEnv({ ...deterministicSweeps, CHIMERA_INSTANCE_MEMORY_BUDGET_MB: "100" })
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
    const restore = withInstanceStoreEnv({ ...deterministicSweeps, CHIMERA_INSTANCE_MEMORY_BUDGET_MB: "100" })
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