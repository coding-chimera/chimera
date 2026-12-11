import { afterEach, describe, expect, test } from "bun:test"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Effect, Layer } from "effect"
import { MessageV2 } from "@/session/message-v2"
import { Session as SessionNs } from "@/session/session"
import { SessionStatus } from "@/session/status"
import { SessionDataPlane } from "@/session/data-plane"
import { MessageID, SessionID } from "@/contracts/session-ids"
import { Database } from "@/storage/db"
import { SessionTable } from "@/storage/tables/session.sql"
import { disposeInstance, registerDisposer } from "../../src/effect/instance-registry"
import { InstanceBootstrap } from "../../src/project/bootstrap-service"
import {
  InstanceStore,
  resetInstanceMemoryPressureBackoff,
  setInstanceMemoryRssProbe,
} from "../../src/project/instance-store"
import { disposeAllInstances, provideInstance, tmpdir, tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const MB = 1024 * 1024

const noopBootstrap = Layer.succeed(
  InstanceBootstrap.Service,
  InstanceBootstrap.Service.of({ run: Effect.void }),
)

const instanceStoreLayer = Layer.mergeAll(InstanceStore.defaultLayer, CrossSpawnSpawner.defaultLayer).pipe(
  Layer.provide(noopBootstrap),
)

// provideMerge (not a sibling mergeAll) so the Session layer's construction-time
// serviceOption(InstanceStore.Service) capture sees the store — the production
// root-provideMerge wiring pattern.
const sessionWithStore = SessionNs.defaultLayer.pipe(Layer.provideMerge(instanceStoreLayer))

const it = testEffect(sessionWithStore)

const runComposed = <A>(effect: Effect.Effect<A, never, SessionNs.Service | InstanceStore.Service>) =>
  Effect.runPromise(effect.pipe(Effect.scoped, Effect.provide(sessionWithStore)))

function withEnv(values: Record<string, string>) {
  const previous = new Map(Object.keys(values).map((key) => [key, process.env[key]]))
  for (const [key, value] of Object.entries(values)) process.env[key] = value
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

const deterministicStoreEnv = {
  CHIMERA_INSTANCE_IDLE_TTL_MS: "600000",
  CHIMERA_INSTANCE_IDLE_SWEEP_MS: "600000",
  CHIMERA_INSTANCE_SWEEP_DEBOUNCE_MS: "600000",
  CHIMERA_INSTANCE_BOOT_GRACE_MS: "0",
  CHIMERA_INSTANCE_PER_INSTANCE_FLOOR_MB: "0",
  CHIMERA_INSTANCE_TRIM_COOLDOWN_MS: "0",
}

function writerFixture() {
  let opened = 0
  let dropped = 0
  const committed: SessionDataPlane.WriterResult = { status: "committed", changed: true }
  const driver: SessionDataPlane.WriterDriver = {
    writerNew: () => {
      opened += 1
      return 7
    },
    writerHistoryHash: async () => "hh1:test",
    writerUpsertMessage: async () => committed,
    writerUpsertPart: async () => committed,
    writerRemoveMessage: async () => committed,
    writerRemovePart: async () => committed,
    writerProbeMessage: async () => committed,
    writerProbePart: async () => committed,
    writerProbeRemoveMessage: async () => committed,
    writerProbeRemovePart: async () => committed,
    writerCommitToolResult: async () => committed,
    writerCreateSession: async () => committed,
    writerPatchSession: async () => committed,
    writerDeleteSession: async () => committed,
    writerProbeCreateSession: async () => committed,
    writerProbePatchSession: async () => committed,
    writerProbeDeleteSession: async () => committed,
    writerDrop: () => {
      dropped += 1
      return true
    },
  }
  return { driver, opened: () => opened, dropped: () => dropped }
}

function historyFixture(neverRebuild?: ReadonlySet<string>) {
  let warmed = 0
  let dropped = 0
  let nextHandle = 100
  const driver: SessionDataPlane.HistoryDriver = {
    historyNew: () => 0,
    historyRebuild: async (sessionID) => {
      if (neverRebuild?.has(sessionID)) return new Promise<number>(() => {})
      warmed += 1
      return nextHandle++
    },
    historyUpsertMessage: () => true,
    historyUpsertPart: () => true,
    historyRemoveMessage: () => true,
    historyRemovePart: () => true,
    historyHash: () => "hh1:test",
    historyCounts: () => ({ messages: 0, parts: 0 }),
    historyView: () => ({ historyHash: "hh1:test", json: "[]" }),
    historyCompactionView: () => ({ historyHash: "hh1:test", json: "[]", hasRemoteCompaction: false }),
    historyDrop: () => {
      dropped += 1
      return true
    },
  }
  return { driver, warmed: () => warmed, dropped: () => dropped }
}

function testMessage(sessionID: SessionID, padding = ""): MessageV2.Info {
  return {
    id: MessageID.ascending(),
    sessionID,
    role: "user",
    time: { created: Date.now() },
    agent: "user",
    model: { providerID: "test", modelID: "test" },
    tools: {},
    ...(padding ? { padding } : {}),
  } as unknown as MessageV2.Info
}

afterEach(async () => {
  SessionDataPlane.setWriterDriverForTests(undefined)
  SessionDataPlane.setHistoryDriverForTests(undefined)
  SessionDataPlane.resetNativeHistoriesForTests()
  setInstanceMemoryRssProbe(undefined)
  resetInstanceMemoryPressureBackoff()
  await disposeAllInstances()
})

describe("SessionDataPlane memory reclaim", () => {
  test("reclaimColdHistories drops coldest handles to the cap and reclaim is monotone", async () => {
    const fixture = historyFixture()
    SessionDataPlane.setHistoryDriverForTests(fixture.driver)
    const dbPath = "/tmp/memory-reclaim-a.db"
    for (const id of ["s1", "s2", "s3", "s4", "s5"]) await SessionDataPlane.warmNativeHistory(dbPath, id)
    expect(SessionDataPlane.reclaimColdHistories(2)).toBe(3)
    expect(fixture.dropped()).toBe(3)
    // The reclaimable pool only shrinks: a second pass at the same cap drops nothing.
    expect(SessionDataPlane.reclaimColdHistories(2)).toBe(0)
    expect(fixture.dropped()).toBe(3)
  })

  test("an in-flight rebuild is never dropped by reclaim or by the directory reverse lookup", async () => {
    const fixture = historyFixture(new Set(["s3"]))
    SessionDataPlane.setHistoryDriverForTests(fixture.driver)
    const dbPath = "/tmp/memory-reclaim-b.db"
    for (const id of ["s1", "s2", "s4", "s5"]) await SessionDataPlane.warmNativeHistory(dbPath, id)
    // s3's rebuild never settles: its entry stays in the rebuilding state.
    void SessionDataPlane.warmNativeHistory(dbPath, "s3")
    expect(SessionDataPlane.reclaimColdHistories(0)).toBe(4)
    expect(SessionDataPlane.dropHistoriesForSessions(dbPath, ["s3"])).toBe(0)
    expect(fixture.dropped()).toBe(4)
  })

  test("dropHistoriesForSessions drops only the listed sessions' handles", async () => {
    const fixture = historyFixture()
    SessionDataPlane.setHistoryDriverForTests(fixture.driver)
    const dbA = "/tmp/memory-reclaim-c-a.db"
    const dbB = "/tmp/memory-reclaim-c-b.db"
    await SessionDataPlane.warmNativeHistory(dbA, "a1")
    await SessionDataPlane.warmNativeHistory(dbA, "a2")
    await SessionDataPlane.warmNativeHistory(dbB, "b1")
    expect(SessionDataPlane.dropHistoriesForSessions(dbA, ["a1", "a2", "missing"])).toBe(2)
    expect(fixture.dropped()).toBe(2)
    // b1 (the other directory's session) is still resident.
    expect(SessionDataPlane.reclaimColdHistories(0)).toBe(1)
    expect(fixture.dropped()).toBe(3)
  })
})

describe("Session instance-dispose plane cleanup", () => {
  it.live("directory dispose drops its sessions' writers and histories, leaving other directories intact", () =>
    Effect.gen(function* () {
      const restore = withEnv({
        CHIMERA_SESSION_WRITER_CAP: "32",
        CHIMERA_SESSION_DATA_WRITER: "1",
        CHIMERA_SESSION_DATA_READER: "1",
      })
      const previousEvent = Flag.OPENCODE_EXPERIMENTAL_EVENT_SYSTEM
      const previousWorkspaces = Flag.OPENCODE_EXPERIMENTAL_WORKSPACES
      Flag.OPENCODE_EXPERIMENTAL_EVENT_SYSTEM = false
      Flag.OPENCODE_EXPERIMENTAL_WORKSPACES = false
      const writers = writerFixture()
      const histories = historyFixture()
      SessionDataPlane.setWriterDriverForTests(writers.driver)
      SessionDataPlane.setHistoryDriverForTests(histories.driver)
      try {
        const dirA = yield* tmpdirScoped({ git: true })
        const dirB = yield* tmpdirScoped({ git: true })
        const svc = yield* SessionNs.Service
        const a1 = yield* provideInstance(dirA)(svc.create({}))
        const a2 = yield* provideInstance(dirA)(svc.create({}))
        const b1 = yield* provideInstance(dirB)(svc.create({}))
        // The native writer double "commits" without writing SQLite rows; the real
        // addon persists session rows itself. Mirror that commit so the directory
        // reverse lookup has rows to find.
        yield* Effect.sync(() =>
          Database.use((d) => {
            for (const info of [a1, a2, b1]) d.insert(SessionTable).values(SessionNs.toRow(info)).run()
          }),
        )
        // Message writes warm the replica handles through the native recording path.
        yield* provideInstance(dirA)(svc.updateMessage(testMessage(a1.id)))
        yield* provideInstance(dirA)(svc.updateMessage(testMessage(a2.id)))
        yield* provideInstance(dirB)(svc.updateMessage(testMessage(b1.id)))
        expect(writers.opened()).toBe(3)
        expect(histories.warmed()).toBe(3)

        yield* Effect.promise(() => disposeInstance(dirA))
        // The process-wide maps are keyed by dbPath+sessionID: the directory's
        // session list is reverse-looked-up and only its handles are dropped.
        expect(writers.dropped()).toBe(2)
        expect(histories.dropped()).toBe(2)

        // dirB's writer is intact: the next write reuses the handle, no rebuild.
        yield* provideInstance(dirB)(svc.updateMessage(testMessage(b1.id)))
        expect(writers.opened()).toBe(3)
      } finally {
        restore()
        Flag.OPENCODE_EXPERIMENTAL_EVENT_SYSTEM = previousEvent
        Flag.OPENCODE_EXPERIMENTAL_WORKSPACES = previousWorkspaces
      }
    }),
  )
})

describe("Session pressure-sweep integration", () => {
  test("a pressure sweep runs the registered trim pass on idle writers before any disposal", async () => {
    const restore = withEnv({
      ...deterministicStoreEnv,
      CHIMERA_INSTANCE_MEMORY_BUDGET_MB: "1",
      CHIMERA_SESSION_WRITER_CAP: "32",
      CHIMERA_SESSION_WRITER_PRESSURE_CAP: "1",
      CHIMERA_SESSION_DATA_WRITER: "1",
      CHIMERA_SESSION_DATA_READER: "0",
    })
    const previousEvent = Flag.OPENCODE_EXPERIMENTAL_EVENT_SYSTEM
    const previousWorkspaces = Flag.OPENCODE_EXPERIMENTAL_WORKSPACES
    Flag.OPENCODE_EXPERIMENTAL_EVENT_SYSTEM = false
    Flag.OPENCODE_EXPERIMENTAL_WORKSPACES = false
    const fixture = writerFixture()
    SessionDataPlane.setWriterDriverForTests(fixture.driver)
    setInstanceMemoryRssProbe(() => 512 * MB)
    resetInstanceMemoryPressureBackoff()
    try {
      await using dir = await tmpdir({ git: true })
      await runComposed(
        Effect.gen(function* () {
          const store = yield* InstanceStore.Service
          const svc = yield* SessionNs.Service
          const ctx = yield* store.load({ directory: dir.path })
          // Pin the instance so the sweep's disposal pass has no victim: the
          // writer trim must still run (trim is process-wide, not per-instance).
          const pin = yield* store.pin(ctx)
          yield* provideInstance(dir.path)(
            Effect.gen(function* () {
              yield* svc.create({})
              yield* svc.create({})
              yield* svc.create({})
            }),
          )
          expect(fixture.opened()).toBe(3)
          yield* store.sweepMemoryPressureNow()
          // Idle writers trimmed to the pressure cap (1): two handles dropped,
          // each native drop returning memory to the OS.
          expect(fixture.dropped()).toBe(2)
          yield* pin.release
        }),
      )
    } finally {
      restore()
      Flag.OPENCODE_EXPERIMENTAL_EVENT_SYSTEM = previousEvent
      Flag.OPENCODE_EXPERIMENTAL_WORKSPACES = previousWorkspaces
    }
  })

  test("the footprint probe aggregates real session bytes per directory for victim ordering", async () => {
    const restore = withEnv({
      ...deterministicStoreEnv,
      CHIMERA_INSTANCE_PRESSURE_DISPOSE: "1",
      CHIMERA_INSTANCE_MEMORY_BUDGET_MB: "100",
      // TS reference arm: messages land in the DB so the byte proxy has rows.
      CHIMERA_SESSION_DATA_WRITER: "0",
      CHIMERA_SESSION_DATA_READER: "0",
    })
    let rss = 110 * MB
    setInstanceMemoryRssProbe(() => rss)
    resetInstanceMemoryPressureBackoff()
    const disposed: string[] = []
    const off = registerDisposer(async (directory) => {
      disposed.push(directory)
      rss = 70 * MB
    }, "test-footprint-integration-disposer")
    try {
      await using small = await tmpdir({ git: true })
      await using big = await tmpdir({ git: true })
      await runComposed(
        Effect.gen(function* () {
          const store = yield* InstanceStore.Service
          const svc = yield* SessionNs.Service
          yield* store.load({ directory: small.path })
          yield* store.load({ directory: big.path })
          const smallSession = yield* provideInstance(small.path)(svc.create({}))
          yield* provideInstance(small.path)(svc.updateMessage(testMessage(smallSession.id)))
          yield* Effect.sleep("10 millis")
          const bigSession = yield* provideInstance(big.path)(svc.create({}))
          yield* provideInstance(big.path)(svc.updateMessage(testMessage(bigSession.id, "x".repeat(100_000))))
          yield* Effect.sleep("10 millis")
          // big is warmer but holds ~100KB of reclaimable message bytes vs ~1KB:
          // the registered probe's bytes x coldness ranking must dispose big first.
          yield* store.sweepMemoryPressureNow()
          expect(disposed).toEqual([big.path])
        }),
      )
    } finally {
      off()
      restore()
    }
  })

  test("SessionStatus.isBusyAnywhere tracks active sessions across directories and clears on dispose", async () => {
    const withStatus = Layer.provideMerge(sessionWithStore, SessionStatus.defaultLayer)
    await using dir = await tmpdir({ git: true })
    await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* InstanceStore.Service
        const sessions = yield* SessionNs.Service
        const status = yield* SessionStatus.Service
        yield* store.load({ directory: dir.path })
        const created = yield* provideInstance(dir.path)(sessions.create({}))

        expect(yield* status.isBusyAnywhere!(created.id)).toBe(false)
        yield* provideInstance(dir.path)(status.set(created.id, { type: "busy" }))
        // Readable outside any InstanceRef (the sweep-fiber context).
        expect(yield* status.isBusyAnywhere!(created.id)).toBe(true)

        yield* provideInstance(dir.path)(status.set(created.id, { type: "idle" }))
        expect(yield* status.isBusyAnywhere!(created.id)).toBe(false)

        yield* provideInstance(dir.path)(status.set(created.id, { type: "busy" }))
        expect(yield* status.isBusyAnywhere!(created.id)).toBe(true)
        yield* Effect.promise(() => disposeInstance(dir.path))
        expect(yield* status.isBusyAnywhere!(created.id)).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(withStatus)),
    )
  })
})