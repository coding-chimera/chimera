import { describe, expect } from "bun:test"
import { Effect, Fiber, Layer } from "effect"
import { Session as SessionNs } from "@/session/session"
import { SessionStatus } from "@/session/status"
import { Bus } from "../../src/bus"
import { SyncEvent } from "@/sync"
import { MessageV2 } from "@/session/message-v2"
import { MessageID, SessionID } from "@/contracts/session-ids"
import { SessionDataPlane } from "@/session/data-plane"
import { Flag } from "@opencode-ai/core/flag/flag"
import { testEffect } from "../lib/effect"

// Fresh Session layer per test => a fresh writers map, so cap assertions are
// isolated from other files' sessions. SessionStatus is deliberately NOT merged
// here: it must reach the runtime through Session.defaultLayer's own provide
// chain, exactly like production — a harness merge would mask a wiring gap.
const it = testEffect(Layer.mergeAll(SessionNs.defaultLayer, Bus.defaultLayer, SyncEvent.defaultLayer))

type EnvSnapshot = {
  writerCap: string | undefined
  writer: string | undefined
  reader: string | undefined
  event: boolean
  workspaces: boolean
}

function snapshotEnv(): EnvSnapshot {
  return {
    writerCap: process.env.CHIMERA_SESSION_WRITER_CAP,
    writer: process.env.CHIMERA_SESSION_DATA_WRITER,
    reader: process.env.CHIMERA_SESSION_DATA_READER,
    event: Flag.OPENCODE_EXPERIMENTAL_EVENT_SYSTEM,
    workspaces: Flag.OPENCODE_EXPERIMENTAL_WORKSPACES,
  }
}

function restoreEnv(previous: EnvSnapshot) {
  for (const [key, value] of [
    ["CHIMERA_SESSION_WRITER_CAP", previous.writerCap],
    ["CHIMERA_SESSION_DATA_WRITER", previous.writer],
    ["CHIMERA_SESSION_DATA_READER", previous.reader],
  ] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  Flag.OPENCODE_EXPERIMENTAL_EVENT_SYSTEM = previous.event
  Flag.OPENCODE_EXPERIMENTAL_WORKSPACES = previous.workspaces
}

function armCap(cap: number) {
  process.env.CHIMERA_SESSION_WRITER_CAP = String(cap)
  process.env.CHIMERA_SESSION_DATA_WRITER = "1"
  // History recording is orthogonal to writer capacity; keep it out of the way.
  process.env.CHIMERA_SESSION_DATA_READER = "0"
  Flag.OPENCODE_EXPERIMENTAL_EVENT_SYSTEM = false
  Flag.OPENCODE_EXPERIMENTAL_WORKSPACES = false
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

function testMessage(sessionID: SessionID): MessageV2.Info {
  return {
    id: MessageID.ascending(),
    sessionID,
    role: "user",
    time: { created: Date.now() },
    agent: "user",
    model: { providerID: "test", modelID: "test" },
    tools: {},
  } as unknown as MessageV2.Info
}

describe("Session writer LRU cap", () => {
  it.instance("evicts the least recently used idle writer and rebuilds on demand", () =>
    Effect.gen(function* () {
      const previous = snapshotEnv()
      armCap(2)
      const fixture = writerFixture()
      SessionDataPlane.setWriterDriverForTests(fixture.driver)
      try {
        const svc = yield* SessionNs.Service
        const a = yield* svc.create({})
        yield* svc.create({})
        yield* svc.create({})
        expect(fixture.opened()).toBe(3)
        expect(fixture.dropped()).toBe(1)
        // `a` was the oldest idle writer and got evicted; writing to it rebuilds
        // through writerNew instead of failing or disabling the session.
        yield* svc.updateMessage(testMessage(a.id))
        expect(fixture.opened()).toBe(4)
        // A live writer is reused: no additional native handle.
        yield* svc.updateMessage(testMessage(a.id))
        expect(fixture.opened()).toBe(4)
      } finally {
        restoreEnv(previous)
        SessionDataPlane.setWriterDriverForTests(undefined)
      }
    }),
  )

  it.instance("never evicts a writer whose session is busy", () =>
    Effect.gen(function* () {
      const previous = snapshotEnv()
      armCap(2)
      const fixture = writerFixture()
      SessionDataPlane.setWriterDriverForTests(fixture.driver)
      try {
        const svc = yield* SessionNs.Service
        const status = yield* SessionStatus.Service
        const a = yield* svc.create({})
        const b = yield* svc.create({})
        yield* status.set(a.id, { type: "busy" })
        // Over cap, but `a` is busy and must be skipped; `b` (idle) is evicted.
        yield* svc.create({})
        expect(fixture.opened()).toBe(3)
        expect(fixture.dropped()).toBe(1)
        yield* svc.updateMessage(testMessage(a.id))
        expect(fixture.opened()).toBe(3)
        yield* svc.updateMessage(testMessage(b.id))
        expect(fixture.opened()).toBe(4)
      } finally {
        restoreEnv(previous)
        SessionDataPlane.setWriterDriverForTests(undefined)
      }
    }),
  )

  it.instance("hitting an existing writer does not rescan the cap", () =>
    Effect.gen(function* () {
      const previous = snapshotEnv()
      armCap(2)
      const fixture = writerFixture()
      SessionDataPlane.setWriterDriverForTests(fixture.driver)
      try {
        const svc = yield* SessionNs.Service
        const status = yield* SessionStatus.Service
        const a = yield* svc.create({})
        const b = yield* svc.create({})
        yield* status.set(a.id, { type: "busy" })
        yield* status.set(b.id, { type: "busy" })
        // Over cap, but both existing writers are busy: nothing is evictable.
        yield* svc.create({})
        expect(fixture.opened()).toBe(3)
        expect(fixture.dropped()).toBe(0)
        // Hitting a live writer must not trigger a cap scan that evicts the
        // idle third writer.
        yield* svc.updateMessage(testMessage(a.id))
        expect(fixture.opened()).toBe(3)
        expect(fixture.dropped()).toBe(0)
      } finally {
        restoreEnv(previous)
        SessionDataPlane.setWriterDriverForTests(undefined)
      }
    }),
  )

  it.instance("a stale writer state never probes a dropped handle", () =>
    Effect.gen(function* () {
      const previous = snapshotEnv()
      armCap(1)
      let nextHandle = 0
      let markStarted!: () => void
      const started = new Promise<void>((resolve) => {
        markStarted = resolve
      })
      let unblock!: () => void
      const blocked = new Promise<void>((resolve) => {
        unblock = resolve
      })
      const dropped: number[] = []
      let probes = 0
      const committed: SessionDataPlane.WriterResult = { status: "committed", changed: true }
      const driver: SessionDataPlane.WriterDriver = {
        writerNew: () => ++nextHandle,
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
        writerCreateSession: async (id) => {
          if (id !== 1) return committed
          markStarted()
          await blocked
          throw new Error("write failed")
        },
        writerPatchSession: async () => committed,
        writerDeleteSession: async () => committed,
        writerProbeCreateSession: async () => {
          probes += 1
          return committed
        },
        writerProbePatchSession: async () => committed,
        writerProbeDeleteSession: async () => committed,
        writerDrop: (id) => {
          dropped.push(id)
          return true
        },
      }
      SessionDataPlane.setWriterDriverForTests(driver)
      try {
        const svc = yield* SessionNs.Service
        // Session A acquires handle 1 and parks inside its native write.
        const inflight = yield* svc.create({}).pipe(Effect.forkScoped)
        yield* Effect.promise(() => started)
        // A second fresh writer over the cap evicts A while its write is in flight.
        yield* svc.create({})
        expect(dropped).toEqual([1])
        unblock()
        yield* Fiber.join(inflight)
        // The failed write must not probe the already-dropped handle.
        expect(probes).toBe(0)
      } finally {
        restoreEnv(previous)
        SessionDataPlane.setWriterDriverForTests(undefined)
      }
    }),
  )
})