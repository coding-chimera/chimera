import { afterEach, describe, expect, test } from "bun:test"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Effect, Fiber, Layer, Logger, References } from "effect"
import { InstanceRef } from "../../src/effect/instance-ref"
import { disposeInstance, registerDisposer } from "../../src/effect/instance-registry"
import { InstanceBootstrap } from "../../src/project/bootstrap-service"
import { Instance } from "../../src/project/instance"
import { WithInstance } from "../../src/project/with-instance"
import { InstanceStore, resetInstanceMemoryPressureBackoff, setInstanceMemoryRssProbe } from "../../src/project/instance-store"
import { disposeAllInstances, tmpdir, tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

let bootstrapRun: Effect.Effect<void> = Effect.void
const noopBootstrap = Layer.succeed(
  InstanceBootstrap.Service,
  InstanceBootstrap.Service.of({ run: Effect.suspend(() => bootstrapRun) }),
)

const instanceStoreLayer = Layer.mergeAll(InstanceStore.defaultLayer, CrossSpawnSpawner.defaultLayer).pipe(
  Layer.provide(noopBootstrap),
)

const it = testEffect(instanceStoreLayer)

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

afterEach(async () => {
  bootstrapRun = Effect.void
  await disposeAllInstances()
})

describe("InstanceStore", () => {
  it.live("loads instance context without installing ALS for the caller", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      const ctx = yield* store.load({ directory: dir })

      expect(ctx.directory).toBe(dir)
      expect(ctx.worktree).toBe(dir)
      expect(() => Instance.current).toThrow()
    }),
  )

  it.live("runs bootstrap with InstanceRef provided", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      let initializedDirectory: string | undefined

      bootstrapRun = Effect.gen(function* () {
        initializedDirectory = (yield* InstanceRef)?.directory
      })
      yield* store.load({ directory: dir })

      expect(initializedDirectory).toBe(dir)
      expect(() => Instance.current).toThrow()
    }),
  )

  it.live("caches loaded instance context by directory", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      let initialized = 0

      bootstrapRun = Effect.sync(() => {
        initialized++
      })
      const first = yield* store.load({ directory: dir })
      const second = yield* store.load({ directory: dir })

      expect(second).toBe(first)
      expect(initialized).toBe(1)
    }),
  )

  it.live("dedupes concurrent loads while init is in flight", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      const started = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      let initialized = 0

      bootstrapRun = Effect.promise(async () => {
        initialized++
        started.resolve()
        await release.promise
      })
      const first = yield* store.load({ directory: dir }).pipe(Effect.forkScoped)

      yield* Effect.promise(() => started.promise)

      bootstrapRun = Effect.sync(() => {
        initialized++
      })
      const second = yield* store.load({ directory: dir }).pipe(Effect.forkScoped)

      expect(initialized).toBe(1)
      release.resolve()

      const [firstCtx, secondCtx] = yield* Effect.all([Fiber.join(first), Fiber.join(second)])
      expect(secondCtx).toBe(firstCtx)
      expect(initialized).toBe(1)
    }),
  )

  it.live("removes failed loads from the cache", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      let attempts = 0

      bootstrapRun = Effect.sync(() => {
        attempts++
        throw new Error("init failed")
      })
      const failed = yield* store.load({ directory: dir }).pipe(
        Effect.as(false),
        Effect.catchCause(() => Effect.succeed(true)),
      )

      expect(failed).toBe(true)

      bootstrapRun = Effect.sync(() => {
        attempts++
      })
      const ctx = yield* store.load({ directory: dir })

      expect(ctx.directory).toBe(dir)
      expect(attempts).toBe(2)
    }),
  )

  it.live("reload replaces the cached context", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service

      const first = yield* store.load({ directory: dir })
      const second = yield* store.reload({ directory: dir })
      const cached = yield* store.load({ directory: dir })

      expect(second).not.toBe(first)
      expect(cached).toBe(second)
    }),
  )

  it.live("stale dispose does not delete an in-flight reload", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      const reloading = Promise.withResolvers<void>()
      const releaseReload = Promise.withResolvers<void>()
      const disposed: Array<string> = []
      const off = registerDisposer(async (directory) => {
        disposed.push(directory)
      })
      yield* Effect.addFinalizer(() => Effect.sync(off))

      const first = yield* store.load({ directory: dir })
      bootstrapRun = Effect.promise(async () => {
        reloading.resolve()
        await releaseReload.promise
      })
      const reload = yield* store.reload({ directory: dir }).pipe(Effect.forkScoped)

      yield* Effect.promise(() => reloading.promise)
      const staleDispose = yield* store.dispose(first).pipe(Effect.forkScoped)
      releaseReload.resolve()

      const second = yield* Fiber.join(reload)
      yield* Fiber.join(staleDispose)

      expect(disposed).toEqual([dir])
      expect(yield* store.load({ directory: dir })).toBe(second)
    }),
  )

  it.live("dedupes concurrent disposeAll calls", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      const disposing = Promise.withResolvers<void>()
      const releaseDispose = Promise.withResolvers<void>()
      const disposed: Array<string> = []
      const off = registerDisposer(async (directory) => {
        disposed.push(directory)
        disposing.resolve()
        await releaseDispose.promise
      })
      yield* Effect.addFinalizer(() => Effect.sync(off))

      yield* store.load({ directory: dir })
      const first = yield* store.disposeAll().pipe(Effect.forkScoped)
      yield* Effect.promise(() => disposing.promise)
      const second = yield* store.disposeAll().pipe(Effect.forkScoped)

      expect(disposed).toEqual([dir])
      releaseDispose.resolve()
      yield* Effect.all([Fiber.join(first), Fiber.join(second)])
      expect(disposed).toEqual([dir])
    }),
  )

  test("idle sweeper disposes inactive instances after TTL", async () => {
    const restore = withInstanceStoreEnv({
      CHIMERA_INSTANCE_IDLE_TTL_MS: "5",
      CHIMERA_INSTANCE_IDLE_SWEEP_MS: "5",
      CHIMERA_INSTANCE_MAX_ACTIVE_INSTANCES: "10",
    })
    const disposed: string[] = []
    const off = registerDisposer(async (directory) => {
      disposed.push(directory)
    }, "test-idle-instance-disposer")
    try {
      await using dir = await tmpdir({ git: true })
      await runIsolatedStore(
        Effect.gen(function* () {
          const store = yield* InstanceStore.Service
          yield* store.load({ directory: dir.path })
          yield* Effect.sleep("50 millis")
          expect(disposed).toContain(dir.path)
        }),
      )
    } finally {
      off()
      restore()
    }
  })

  test("LRU evicts inactive instances beyond active cap", async () => {
    const restore = withInstanceStoreEnv({
      CHIMERA_INSTANCE_IDLE_TTL_MS: "600000",
      CHIMERA_INSTANCE_IDLE_SWEEP_MS: "600000",
      CHIMERA_INSTANCE_MAX_ACTIVE_INSTANCES: "2",
      CHIMERA_INSTANCE_BOOT_GRACE_MS: "0",
      CHIMERA_INSTANCE_SWEEP_DEBOUNCE_MS: "5",
    })
    const disposed: string[] = []
    const off = registerDisposer(async (directory) => {
      disposed.push(directory)
    }, "test-lru-instance-disposer")
    try {
      await using dir1 = await tmpdir({ git: true })
      await using dir2 = await tmpdir({ git: true })
      await using dir3 = await tmpdir({ git: true })
      await using dir4 = await tmpdir({ git: true })
      await runIsolatedStore(
        Effect.gen(function* () {
          const store = yield* InstanceStore.Service
          yield* store.load({ directory: dir1.path })
          yield* store.load({ directory: dir2.path })
          yield* store.load({ directory: dir3.path })
          yield* store.load({ directory: dir4.path })
          yield* Effect.sleep("50 millis")
          expect(disposed).toContain(dir1.path)
          expect(disposed).toContain(dir2.path)
          expect(disposed).not.toContain(dir4.path)
        }),
      )
    } finally {
      off()
      restore()
    }
  })

  test("active provide lease is not evicted by LRU", async () => {
    const restore = withInstanceStoreEnv({
      CHIMERA_INSTANCE_IDLE_TTL_MS: "600000",
      CHIMERA_INSTANCE_IDLE_SWEEP_MS: "600000",
      CHIMERA_INSTANCE_MAX_ACTIVE_INSTANCES: "1",
      CHIMERA_INSTANCE_BOOT_GRACE_MS: "0",
      CHIMERA_INSTANCE_SWEEP_DEBOUNCE_MS: "5",
    })
    const disposed: string[] = []
    const off = registerDisposer(async (directory) => {
      disposed.push(directory)
    }, "test-active-instance-disposer")
    try {
      await using active = await tmpdir({ git: true })
      await using inactive = await tmpdir({ git: true })
      await runIsolatedStore(
        Effect.gen(function* () {
          const store = yield* InstanceStore.Service
          yield* store.provide(
            { directory: active.path },
            Effect.gen(function* () {
              yield* store.load({ directory: inactive.path })
              yield* Effect.sleep("50 millis")
              expect(disposed).toContain(inactive.path)
              expect(disposed).not.toContain(active.path)
            }),
          )
        }),
      )
    } finally {
      off()
      restore()
    }
  })

  test("active lease is not disposed by TTL", async () => {
    const restore = withInstanceStoreEnv({
      CHIMERA_INSTANCE_IDLE_TTL_MS: "5",
      CHIMERA_INSTANCE_IDLE_SWEEP_MS: "5",
      CHIMERA_INSTANCE_MAX_ACTIVE_INSTANCES: "10",
    })
    const disposed: string[] = []
    const off = registerDisposer(async (directory) => {
      disposed.push(directory)
    }, "test-leased-ttl-instance-disposer")
    try {
      await using dir = await tmpdir({ git: true })
      await runIsolatedStore(
        Effect.gen(function* () {
          const store = yield* InstanceStore.Service
          const lease = yield* store.lease({ directory: dir.path })
          yield* Effect.sleep("50 millis")
          expect(disposed).not.toContain(dir.path)

          yield* lease.release
          yield* lease.release
          yield* Effect.sleep("50 millis")
          expect(disposed).toContain(dir.path)
        }),
      )
    } finally {
      off()
      restore()
    }
  })

  test("stale lease release does not unpin a reloaded replacement", async () => {
    const restore = withInstanceStoreEnv({
      CHIMERA_INSTANCE_IDLE_TTL_MS: "600000",
      CHIMERA_INSTANCE_IDLE_SWEEP_MS: "600000",
      CHIMERA_INSTANCE_MAX_ACTIVE_INSTANCES: "1",
      CHIMERA_INSTANCE_BOOT_GRACE_MS: "0",
      CHIMERA_INSTANCE_SWEEP_DEBOUNCE_MS: "5",
    })
    const disposed: string[] = []
    const off = registerDisposer(async (directory) => {
      disposed.push(directory)
    }, "test-reload-lease-instance-disposer")
    try {
      await using active = await tmpdir({ git: true })
      await using inactive = await tmpdir({ git: true })
      await runIsolatedStore(
        Effect.gen(function* () {
          const store = yield* InstanceStore.Service
          const stale = yield* store.lease({ directory: active.path })
          const replacement = yield* store.reload({ directory: active.path })
          const current = yield* store.pin(replacement)
          const reloadDisposals = disposed.filter((directory) => directory === active.path).length

          yield* stale.release
          yield* stale.release
          yield* store.load({ directory: inactive.path })
          yield* Effect.sleep("50 millis")

          expect(yield* store.load({ directory: active.path })).toBe(replacement)
          expect(disposed.filter((directory) => directory === active.path)).toHaveLength(reloadDisposals)
          expect(disposed).toContain(inactive.path)
          yield* current.release
        }),
      )
    } finally {
      off()
      restore()
    }
  })
  test("LRU dispose followed by immediate re-boot pins the instance and converges", async () => {
    const restore = withInstanceStoreEnv({
      CHIMERA_INSTANCE_IDLE_TTL_MS: "600000",
      CHIMERA_INSTANCE_IDLE_SWEEP_MS: "600000",
      CHIMERA_INSTANCE_MAX_ACTIVE_INSTANCES: "1",
      CHIMERA_INSTANCE_BOOT_GRACE_MS: "0",
      CHIMERA_INSTANCE_SWEEP_DEBOUNCE_MS: "5",
      CHIMERA_INSTANCE_OSCILLATION_WINDOW_MS: "60000",
      CHIMERA_INSTANCE_OSCILLATION_PIN_MS: "60000",
    })
    const disposed: string[] = []
    const off = registerDisposer(async (directory) => {
      disposed.push(directory)
    }, "test-oscillation-instance-disposer")
    try {
      await using dir1 = await tmpdir({ git: true })
      await using dir2 = await tmpdir({ git: true })
      await runIsolatedStore(
        Effect.gen(function* () {
          const store = yield* InstanceStore.Service
          // Simulate two clients racing across an undersized cap: each load re-boots
          // the instance the previous sweep just evicted.
          for (let round = 0; round < 6; round++) {
            yield* store.load({ directory: dir1.path })
            yield* store.load({ directory: dir2.path })
            yield* Effect.sleep("20 millis")
          }
          const converged = disposed.length
          yield* store.load({ directory: dir1.path })
          yield* store.load({ directory: dir2.path })
          yield* Effect.sleep("20 millis")
          // Without the oscillation guard every round would add more disposals.
          expect(converged).toBeGreaterThan(0)
          expect(converged).toBeLessThanOrEqual(4)
          expect(disposed.length).toBe(converged)
        }),
      )
    } finally {
      off()
      restore()
    }
  })

  it.live("reports failing instance disposers", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const off = registerDisposer(async () => {
        throw new Error("dispose failed")
      }, "test-failing-disposer")
      yield* Effect.addFinalizer(() => Effect.sync(off))

      const results = yield* Effect.promise(() => disposeInstance(dir, { timeoutMs: 100 }))
      const result = results.find((item) => item.name === "test-failing-disposer")

      expect(result?.status).toBe("rejected")
      expect(result?.error).toBe("dispose failed")
      expect(result?.directory).toBe(dir)
    }),
  )

  it.live("times out hanging instance disposers", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const off = registerDisposer(() => new Promise<void>(() => {}), "test-hanging-disposer")
      yield* Effect.addFinalizer(() => Effect.sync(off))

      const started = Date.now()
      const results = yield* Effect.promise(() => disposeInstance(dir, { timeoutMs: 20 }))
      const result = results.find((item) => item.name === "test-hanging-disposer")

      expect(Date.now() - started).toBeLessThan(500)
      expect(result?.status).toBe("timed_out")
      expect(result?.error).toBe("Timed out after 20ms")
      expect(result?.directory).toBe(dir)
    }),
  )

  it.live("re-arms disposeAll after completion", () =>
    Effect.gen(function* () {
      const dir1 = yield* tmpdirScoped({ git: true })
      const dir2 = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      const disposed: Array<string> = []
      const off = registerDisposer(async (directory) => {
        disposed.push(directory)
      })
      yield* Effect.addFinalizer(() => Effect.sync(off))

      yield* store.load({ directory: dir1 })
      yield* store.disposeAll()
      expect(disposed).toEqual([dir1])

      yield* store.load({ directory: dir2 })
      yield* store.disposeAll()
      expect(disposed).toEqual([dir1, dir2])
    }),
  )

  it.live("provides legacy Promise callers with instance ALS", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })

      const directory = yield* Effect.promise(() =>
        WithInstance.provide({
          directory: dir,
          fn: () => Instance.directory,
        }),
      )

      expect(directory).toBe(dir)
      expect(() => Instance.current).toThrow()
    }),
  )

  test("presence heartbeat protects idle instances until its TTL expires", async () => {
    const restore = withInstanceStoreEnv({
      CHIMERA_INSTANCE_IDLE_TTL_MS: "40",
      CHIMERA_INSTANCE_IDLE_SWEEP_MS: "10",
      CHIMERA_INSTANCE_PRESENCE_TTL_MS: "60",
      CHIMERA_INSTANCE_BOOT_GRACE_MS: "0",
    })
    const disposed: string[] = []
    const off = registerDisposer(async (directory) => {
      disposed.push(directory)
    }, "test-presence-instance-disposer")
    try {
      await using dir = await tmpdir({ git: true })
      await using neverLoaded = await tmpdir({ git: true })
      await runIsolatedStore(
        Effect.gen(function* () {
          const store = yield* InstanceStore.Service
          yield* store.load({ directory: dir.path })
          // Directories without a loaded instance are ignored; presence never boots.
          yield* store.presence([dir.path, neverLoaded.path])
          yield* Effect.sleep("50 millis")
          expect(disposed).not.toContain(dir.path)
          expect(disposed).not.toContain(neverLoaded.path)
          yield* Effect.sleep("60 millis")
          expect(disposed).toContain(dir.path)
          expect(disposed).not.toContain(neverLoaded.path)
        }),
      )
    } finally {
      off()
      restore()
    }
  })

  test("instances beyond the legacy default cap stay loaded when no cap is configured", async () => {
    const restore = withInstanceStoreEnv({
      CHIMERA_INSTANCE_IDLE_TTL_MS: "600000",
      CHIMERA_INSTANCE_IDLE_SWEEP_MS: "15",
      CHIMERA_INSTANCE_BOOT_GRACE_MS: "0",
      CHIMERA_INSTANCE_SWEEP_DEBOUNCE_MS: "5",
    })
    const disposed: string[] = []
    const off = registerDisposer(async (directory) => {
      disposed.push(directory)
    }, "test-no-cap-instance-disposer")
    try {
      const dirs: Awaited<ReturnType<typeof tmpdir>>[] = []
      try {
        for (let index = 0; index < 6; index++) dirs.push(await tmpdir({ git: true }))
        await runIsolatedStore(
          Effect.gen(function* () {
            const store = yield* InstanceStore.Service
            // Six concurrent instances: the retired count cap defaulted to 4 and used to
            // evict the two coldest here. With no explicit cap, nothing is evicted.
            for (const dir of dirs) yield* store.load({ directory: dir.path })
            yield* Effect.sleep("60 millis")
            expect(disposed).toEqual([])
          }),
        )
      } finally {
        for (const dir of dirs) await dir[Symbol.asyncDispose]()
      }
    } finally {
      off()
      restore()
    }
  })

  test("memory pressure evicts coldest consumer-free instances until the watermark", async () => {
    const restore = withInstanceStoreEnv({
      CHIMERA_INSTANCE_IDLE_TTL_MS: "600000",
      CHIMERA_INSTANCE_IDLE_SWEEP_MS: "10",
      CHIMERA_INSTANCE_BOOT_GRACE_MS: "0",
      CHIMERA_INSTANCE_SWEEP_DEBOUNCE_MS: "5",
      CHIMERA_INSTANCE_PRESSURE_DISPOSE: "1",
      CHIMERA_INSTANCE_MEMORY_BUDGET_MB: "160",
    })
    const disposed: string[] = []
    // Synthetic RSS model: 60MB process floor + 30MB per live instance.
    // Budget 160MB -> pressure at 4 live instances (180MB); watermark 128MB ->
    // eviction stops at 2 live instances (120MB).
    let live = 0
    setInstanceMemoryRssProbe(() => (60 + 30 * live) * 1024 * 1024)
    const off = registerDisposer(async (directory) => {
      disposed.push(directory)
      live -= 1
    }, "test-pressure-instance-disposer")
    try {
      await using leased = await tmpdir({ git: true })
      await using cold = await tmpdir({ git: true })
      await using mid = await tmpdir({ git: true })
      await using hot = await tmpdir({ git: true })
      await runIsolatedStore(
        Effect.gen(function* () {
          const store = yield* InstanceStore.Service
          // The leased instance is the coldest but holds a request lease: it must
          // survive while warmer consumer-free instances are evicted first.
          const lease = yield* store.lease({ directory: leased.path })
          live = 1
          yield* Effect.sleep("5 millis")
          yield* store.load({ directory: cold.path })
          live = 2
          yield* Effect.sleep("5 millis")
          yield* store.load({ directory: mid.path })
          live = 3
          yield* Effect.sleep("5 millis")
          yield* store.load({ directory: hot.path })
          live = 4
          yield* Effect.sleep("80 millis")
          expect(disposed).toEqual([cold.path, mid.path])
          yield* lease.release
        }),
      )
    } finally {
      setInstanceMemoryRssProbe(undefined)
      off()
      restore()
    }
  })

  test("streaming pins plus presence heartbeats keep eight instances alive under pressure", async () => {
    const restore = withInstanceStoreEnv({
      CHIMERA_INSTANCE_IDLE_TTL_MS: "600000",
      CHIMERA_INSTANCE_IDLE_SWEEP_MS: "10",
      CHIMERA_INSTANCE_BOOT_GRACE_MS: "0",
      CHIMERA_INSTANCE_SWEEP_DEBOUNCE_MS: "5",
      CHIMERA_INSTANCE_PRESSURE_DISPOSE: "1",
      CHIMERA_INSTANCE_MEMORY_BUDGET_MB: "1",
      CHIMERA_INSTANCE_PRESENCE_TTL_MS: "60000",
      // Disable the per-instance floor so the pressure path still runs for this fixture.
      CHIMERA_INSTANCE_PER_INSTANCE_FLOOR_MB: "0",
    })
    const disposed: string[] = []
    // Always far over the 1MB budget: every sweep runs the pressure path.
    setInstanceMemoryRssProbe(() => 512 * 1024 * 1024)
    const off = registerDisposer(async (directory) => {
      disposed.push(directory)
    }, "test-consumer-signals-disposer")
    const dirs: Awaited<ReturnType<typeof tmpdir>>[] = []
    try {
      for (let index = 0; index < 8; index++) dirs.push(await tmpdir({ git: true }))
      await runIsolatedStore(
        Effect.gen(function* () {
          const store = yield* InstanceStore.Service
          const pins: InstanceStore.Lease[] = []
          for (const dir of dirs) {
            const ctx = yield* store.load({ directory: dir.path })
            // Streaming sessions hold pins for the whole run lifetime.
            pins.push(yield* store.pin(ctx))
          }
          yield* store.presence(dirs.map((dir) => dir.path))
          yield* Effect.sleep("100 millis")
          expect(disposed).toEqual([])
          for (const pin of pins) yield* pin.release
        }),
      )
    } finally {
      for (const dir of dirs) await dir[Symbol.asyncDispose]()
      setInstanceMemoryRssProbe(undefined)
      off()
      restore()
    }
  })

  test("memory pressure warning carries structured log annotations instead of an object message", async () => {
    const restore = withInstanceStoreEnv({
      CHIMERA_INSTANCE_IDLE_TTL_MS: "600000",
      CHIMERA_INSTANCE_IDLE_SWEEP_MS: "10",
      CHIMERA_INSTANCE_BOOT_GRACE_MS: "0",
      CHIMERA_INSTANCE_SWEEP_DEBOUNCE_MS: "5",
      CHIMERA_INSTANCE_PRESSURE_DISPOSE: "1",
      CHIMERA_INSTANCE_MEMORY_BUDGET_MB: "1",
    })
    // Far over the 1MB budget with no loaded instances: pressure runs, nothing is evictable.
    setInstanceMemoryRssProbe(() => 512 * 1024 * 1024)
    resetInstanceMemoryPressureBackoff()
    const logs: { message: unknown; annotations: Readonly<Record<string, unknown>> }[] = []
    const logger = Logger.make<unknown, void>((options) => {
      logs.push({ message: options.message, annotations: options.fiber.getRef(References.CurrentLogAnnotations) })
    })
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* InstanceStore.Service
          yield* Effect.sleep("40 millis")
        }).pipe(
          Effect.scoped,
          // The logger must be provided to the store layer's construction so the forked sweep
          // fiber inherits it; an outer Effect.provide is not visible to layer construction.
          Effect.provide(instanceStoreLayer.pipe(Layer.provide(Logger.layer([logger], { mergeWithExisting: false })))),
        ),
      )
      const warning = logs.find(
        (entry) =>
          Array.isArray(entry.message) &&
          entry.message.some(
            (part) => typeof part === "string" && part.includes("instance memory budget exceeded"),
          ),
      )
      if (!warning) throw new Error("expected a memory-pressure warning")
      // The message array must carry only the string: the structured fields moved into log
      // annotations instead of being a second message element that renders as "[object Object]".
      // With no loaded instances the candidate set is empty, which is reported distinctly from
      // "evicted but RSS did not drop".
      expect(warning.message).toEqual([
        "instance memory budget exceeded; no evictable consumer-free instances (all loaded instances are pinned, active, within boot grace, or disposing)",
      ])
      expect(warning.annotations).toMatchObject({
        rssMB: 512,
        budgetMB: 1,
        configuredBudgetMB: 1,
        watermarkMB: 1,
        evicted: 0,
        consecutiveMisses: expect.any(Number),
      })
    } finally {
      setInstanceMemoryRssProbe(undefined)
      resetInstanceMemoryPressureBackoff()
      restore()
    }
  })

  test("memory pressure warnings stop while eviction stands down and resume after recovery", async () => {
    const restore = withInstanceStoreEnv({
      CHIMERA_INSTANCE_IDLE_TTL_MS: "600000",
      CHIMERA_INSTANCE_IDLE_SWEEP_MS: "10",
      CHIMERA_INSTANCE_BOOT_GRACE_MS: "0",
      CHIMERA_INSTANCE_SWEEP_DEBOUNCE_MS: "5",
      CHIMERA_INSTANCE_PRESSURE_DISPOSE: "1",
      CHIMERA_INSTANCE_MEMORY_BUDGET_MB: "1",
    })
    let rss = 512 * 1024 * 1024
    setInstanceMemoryRssProbe(() => rss)
    resetInstanceMemoryPressureBackoff()
    const warnings: string[] = []
    const logger = Logger.make<unknown, void>((options) => {
      const message = Array.isArray(options.message) ? options.message.map(String).join(" ") : String(options.message)
      if (message.includes("instance memory budget exceeded")) warnings.push(message)
    })
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* InstanceStore.Service
          // Sweep cadence follows wall-clock timers, which can slip under suite
          // load; wait for the first non-converging warning instead of assuming
          // it happens within a fixed window, then verify cooldown stands down.
          for (let attempt = 0; attempt < 200 && warnings.length < 1; attempt++) {
            yield* Effect.sleep("25 millis")
          }
          yield* Effect.sleep("200 millis")
          // The first non-converging sweep warns once, then stands down destructive
          // eviction; later sweeps inside the cooldown early-return without a WARN.
          expect(warnings).toHaveLength(1)
          expect(warnings.some((message) => message.includes("eviction not converging"))).toBe(false)
          // A sweep at/below the budget resets misses and clears the stand-down...
          rss = 1024 * 1024
          yield* Effect.sleep("200 millis")
          expect(warnings).toHaveLength(1)
          // ...so the next pressure sweep warns again before standing down once more.
          rss = 512 * 1024 * 1024
          for (let attempt = 0; attempt < 200 && warnings.length <= 1; attempt++) {
            yield* Effect.sleep("25 millis")
          }
          expect(warnings).toHaveLength(2)
          expect(warnings.at(-1)).not.toContain("eviction not converging")
        }).pipe(
          Effect.scoped,
          Effect.provide(instanceStoreLayer.pipe(Layer.provide(Logger.layer([logger], { mergeWithExisting: false })))),
        ),
      )
    } finally {
      setInstanceMemoryRssProbe(undefined)
      resetInstanceMemoryPressureBackoff()
      restore()
    }
  })

  test("non-evictable instance floor raises the effective budget above the configured value", async () => {
    const restore = withInstanceStoreEnv({
      CHIMERA_INSTANCE_IDLE_TTL_MS: "600000",
      CHIMERA_INSTANCE_IDLE_SWEEP_MS: "10",
      // Long boot grace protects instances during the load->pin window; the pins themselves then raise the floor.
      CHIMERA_INSTANCE_BOOT_GRACE_MS: "60000",
      CHIMERA_INSTANCE_SWEEP_DEBOUNCE_MS: "5",
      CHIMERA_INSTANCE_PRESSURE_DISPOSE: "1",
      CHIMERA_INSTANCE_MEMORY_BUDGET_MB: "1",
      CHIMERA_INSTANCE_PER_INSTANCE_FLOOR_MB: "300",
    })
    // Two pinned instances imply a 600MB floor, above the 512MB RSS probe.
    setInstanceMemoryRssProbe(() => 512 * 1024 * 1024)
    resetInstanceMemoryPressureBackoff()
    const logs: { message: string; annotations: Readonly<Record<string, unknown>> }[] = []
    const logger = Logger.make<unknown, void>((options) => {
      const message = Array.isArray(options.message) ? options.message.map(String).join(" ") : String(options.message)
      logs.push({ message, annotations: options.fiber.getRef(References.CurrentLogAnnotations) })
    })
    const disposed: string[] = []
    const off = registerDisposer(async (directory) => {
      disposed.push(directory)
    }, "test-budget-floor-disposer")
    const dirs: Awaited<ReturnType<typeof tmpdir>>[] = []
    try {
      for (let index = 0; index < 2; index++) dirs.push(await tmpdir({ git: true }))
      await Effect.runPromise(
        Effect.gen(function* () {
          const store = yield* InstanceStore.Service
          const pins: InstanceStore.Lease[] = []
          for (const dir of dirs) {
            const ctx = yield* store.load({ directory: dir.path })
            pins.push(yield* store.pin(ctx))
          }
          yield* Effect.sleep("100 millis")
          for (const pin of pins) yield* pin.release
        }).pipe(
          Effect.scoped,
          // Provide the logger to the layer (periodic sweep fiber) and to the effect (load/release forks).
          Effect.provide(instanceStoreLayer.pipe(Layer.provide(Logger.layer([logger], { mergeWithExisting: false })))),
          Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
        ),
      )
      const raised = logs.find((entry) =>
          entry.message.includes("instance memory budget raised by non-evictable instance floor") &&
          entry.annotations.effectiveBudgetMB === 600,
      )
      if (!raised) throw new Error("expected the floor to raise the effective budget to 600MB")
      expect(raised.annotations).toMatchObject({
        configuredBudgetMB: 1,
        effectiveBudgetMB: 600,
        nonEvictableInstances: 2,
        perInstanceFloorMB: 300,
      })
    } finally {
      for (const dir of dirs) await dir[Symbol.asyncDispose]()
      setInstanceMemoryRssProbe(undefined)
      resetInstanceMemoryPressureBackoff()
      off()
      restore()
    }
  })

  test("memory pressure warns distinctly when no consumer-free instance is evictable", async () => {
    const restore = withInstanceStoreEnv({
      CHIMERA_INSTANCE_IDLE_TTL_MS: "600000",
      CHIMERA_INSTANCE_IDLE_SWEEP_MS: "10",
      CHIMERA_INSTANCE_BOOT_GRACE_MS: "60000",
      CHIMERA_INSTANCE_SWEEP_DEBOUNCE_MS: "5",
      CHIMERA_INSTANCE_PRESSURE_DISPOSE: "1",
      CHIMERA_INSTANCE_MEMORY_BUDGET_MB: "1",
      CHIMERA_INSTANCE_PER_INSTANCE_FLOOR_MB: "0",
    })
    setInstanceMemoryRssProbe(() => 512 * 1024 * 1024)
    resetInstanceMemoryPressureBackoff()
    const warnings: string[] = []
    const logger = Logger.make<unknown, void>((options) => {
      const message = Array.isArray(options.message) ? options.message.map(String).join(" ") : String(options.message)
      if (message.includes("instance memory budget exceeded")) warnings.push(message)
    })
    const disposed: string[] = []
    const off = registerDisposer(async (directory) => {
      disposed.push(directory)
    }, "test-empty-candidates-disposer")
    const dirs: Awaited<ReturnType<typeof tmpdir>>[] = []
    try {
      dirs.push(await tmpdir({ git: true }))
      await Effect.runPromise(
        Effect.gen(function* () {
          const store = yield* InstanceStore.Service
          const ctx = yield* store.load({ directory: dirs[0].path })
          const pin = yield* store.pin(ctx)
          yield* Effect.sleep("100 millis")
          expect(disposed).toEqual([])
          yield* pin.release
        }).pipe(
          Effect.scoped,
          Effect.provide(instanceStoreLayer.pipe(Layer.provide(Logger.layer([logger], { mergeWithExisting: false })))),
          Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
        ),
      )
      expect(warnings.some((message) => message.includes("no evictable consumer-free instances"))).toBe(true)
      expect(warnings.some((message) => message.includes("eviction not converging"))).toBe(false)
    } finally {
      for (const dir of dirs) await dir[Symbol.asyncDispose]()
      setInstanceMemoryRssProbe(undefined)
      resetInstanceMemoryPressureBackoff()
      off()
      restore()
    }
  })

  test("memory pressure reports non-convergence only after eviction fails to lower RSS", async () => {
    const restore = withInstanceStoreEnv({
      CHIMERA_INSTANCE_IDLE_TTL_MS: "600000",
      CHIMERA_INSTANCE_IDLE_SWEEP_MS: "10",
      CHIMERA_INSTANCE_BOOT_GRACE_MS: "0",
      CHIMERA_INSTANCE_SWEEP_DEBOUNCE_MS: "5",
      CHIMERA_INSTANCE_PRESSURE_DISPOSE: "1",
      CHIMERA_INSTANCE_MEMORY_BUDGET_MB: "1",
      CHIMERA_INSTANCE_PER_INSTANCE_FLOOR_MB: "0",
    })
    // Keep RSS below the budget while instances load so no pre-eviction misses accrue; then jump
    // RSS above it with a constant probe so eviction never lowers it (a non-converging sweep).
    let rss = 512 * 1024
    setInstanceMemoryRssProbe(() => rss)
    resetInstanceMemoryPressureBackoff()
    const warnings: string[] = []
    const logger = Logger.make<unknown, void>((options) => {
      const message = Array.isArray(options.message) ? options.message.map(String).join(" ") : String(options.message)
      if (message.includes("instance memory budget exceeded")) warnings.push(message)
    })
    const disposed: string[] = []
    const off = registerDisposer(async (directory) => {
      disposed.push(directory)
    }, "test-non-converging-disposer")
    const dirs: Awaited<ReturnType<typeof tmpdir>>[] = []
    try {
      for (let index = 0; index < 2; index++) dirs.push(await tmpdir({ git: true }))
      await Effect.runPromise(
        Effect.gen(function* () {
          const store = yield* InstanceStore.Service
          for (const dir of dirs) yield* store.load({ directory: dir.path })
          rss = 512 * 1024 * 1024
          yield* Effect.sleep("80 millis")
        }).pipe(
          Effect.scoped,
          Effect.provide(instanceStoreLayer.pipe(Layer.provide(Logger.layer([logger], { mergeWithExisting: false })))),
          Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
        ),
      )
      expect(disposed.length).toBeGreaterThan(0)
      expect(warnings.some((message) => message.includes("eviction not converging"))).toBe(true)
    } finally {
      for (const dir of dirs) await dir[Symbol.asyncDispose]()
      setInstanceMemoryRssProbe(undefined)
      resetInstanceMemoryPressureBackoff()
      off()
      restore()
    }
  })

  test("sweep reconciles dangling pins against the session-side authority", async () => {
    const restore = withInstanceStoreEnv({
      CHIMERA_INSTANCE_IDLE_TTL_MS: "5",
      CHIMERA_INSTANCE_IDLE_SWEEP_MS: "10",
      CHIMERA_INSTANCE_BOOT_GRACE_MS: "0",
      CHIMERA_INSTANCE_SWEEP_DEBOUNCE_MS: "5",
    })
    const disposed: string[] = []
    const reconciledDirectories: string[] = []
    const off = registerDisposer(async (directory) => {
      disposed.push(directory)
    }, "test-reconcile-instance-disposer")
    try {
      await using dir = await tmpdir({ git: true })
      await runIsolatedStore(
        Effect.gen(function* () {
          const store = yield* InstanceStore.Service
          const ctx = yield* store.load({ directory: dir.path })
          yield* store.registerPinReconciler(() =>
            Effect.gen(function* () {
              const instance = yield* InstanceRef
              if (instance) reconciledDirectories.push(instance.directory)
              return { expectedPins: 0, busyStatuses: 0, liveJobs: 0 }
            }),
          )
          // Simulate a leaked session pin whose release never runs.
          yield* store.pin(ctx)
          // Two consecutive sweeps must observe the same mismatch before correction
          // (two-strike confirmation), after which the dangling pin no longer blocks
          // idle-TTL reclamation.
          yield* Effect.sleep("120 millis")
          expect(disposed).toContain(dir.path)
          expect(reconciledDirectories).toContain(dir.path)
        }),
      )
    } finally {
      off()
      restore()
    }
  })
})

