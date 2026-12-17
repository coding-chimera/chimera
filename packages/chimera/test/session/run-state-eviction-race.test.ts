// (TsConcurrency NEW) Eviction-race matrix for the session turn-start critical
// section. The per-directory eviction mutex serializes onBusy's pin against
// disposeEntry (TS2 permit mutual exclusion), and the acquireUseRelease
// rollback guarantees a failed or interrupted turn start leaves no zombie turn
// lease (TS3) and no leaked renewal fiber (TS5).
//
// Old-behavior contrast: onBusy acquired the turn lease, forked the renewal
// loop, and only then pinned — with no rollback. A dispose/reload that swapped
// the cached ctx inside pin's await window died the turn start AFTER the claim,
// leaving a lease row that renewAll kept immortal (boot-level renewal), so
// foreign processes saw RemoteBusyError forever and the renewal fiber leaked.
// Each test below reproduces one interleaving and asserts the clean rollback.
//
// Determinism: TestClock drives every sleep (renewal tick, sweep debounce), so
// the renewal fiber is observable through a canary lease row + clock adjust,
// and sweeps never fire unless the test advances the clock. Controlled
// Promise.withResolvers gates orchestrate the dispose/reload interleavings.
import { afterAll, afterEach, describe, expect } from "bun:test"
import { Cause, Deferred, Effect, Exit, Fiber, Layer } from "effect"
import * as TestClock from "effect/testing/TestClock"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { BackgroundJob } from "../../src/agent/background-job"
import { SessionID } from "../../src/contracts/session-ids"
import { InstanceRef } from "../../src/effect/instance-ref"
import { registerDisposer } from "../../src/effect/instance-registry"
import { InstanceBootstrap } from "../../src/project/bootstrap-service"
import { InstanceStore } from "../../src/project/instance-store"
import type { MessageV2 } from "../../src/session/message-v2"
import { SessionPartReconcile } from "../../src/session/part-reconcile"
import { SessionRunState } from "../../src/session/run-state"
import { SessionTurnLease } from "../../src/session/turn-lease"
import { disposeAllInstances, tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const dummy = {} as MessageV2.WithParts

let bootstrapRun: Effect.Effect<void> = Effect.void
const noopBootstrap = Layer.succeed(
  InstanceBootstrap.Service,
  InstanceBootstrap.Service.of({ run: Effect.suspend(() => bootstrapRun) }),
)

// One store shared by the run-state layer (root provideMerge — the production
// wiring shape that makes the construction-time serviceOption Some) and the
// test body, so pin/dispose/reload race on the same cache.
const it = testEffect(
  Layer.mergeAll(SessionRunState.defaultLayer, BackgroundJob.defaultLayer, CrossSpawnSpawner.defaultLayer).pipe(
    Layer.provideMerge(InstanceStore.defaultLayer.pipe(Layer.provide(noopBootstrap))),
  ),
)

// Sweeps fire only when the test advances TestClock past the 50ms debounce;
// the periodic sweep (100min) and memory pressure stay out of every test.
const envOverrides = {
  CHIMERA_INSTANCE_IDLE_TTL_MS: "0",
  CHIMERA_INSTANCE_IDLE_SWEEP_MS: "6000000",
  CHIMERA_INSTANCE_BOOT_GRACE_MS: "0",
  CHIMERA_INSTANCE_SWEEP_DEBOUNCE_MS: "50",
  CHIMERA_INSTANCE_MEMORY_BUDGET_MB: "0",
  CHIMERA_INSTANCE_OSCILLATION_WINDOW_MS: "0",
}
const previousEnv = new Map(Object.keys(envOverrides).map((key) => [key, process.env[key]]))
Object.entries(envOverrides).forEach(([key, value]) => {
  process.env[key] = value
})
afterAll(() => {
  previousEnv.forEach((value, key) => {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  })
})

afterEach(async () => {
  bootstrapRun = Effect.void
  await disposeAllInstances()
})

const waitForLease = (sessionID: SessionID) =>
  Effect.gen(function* () {
    for (let tick = 0; tick < 1000; tick++) {
      const holder = yield* Effect.sync(() => SessionTurnLease.read(sessionID))
      if (holder) return holder
      yield* Effect.yieldNow
    }
    throw new Error("turn lease never appeared")
  })

const waitForNoLease = (sessionID: SessionID) =>
  Effect.gen(function* () {
    for (let tick = 0; tick < 1000; tick++) {
      if (!(yield* Effect.sync(() => SessionTurnLease.read(sessionID)))) return
      yield* Effect.yieldNow
    }
    throw new Error("turn lease was never released")
  })

// Let fibers resumed by a TestClock adjust run their synchronous continuations.
const settle = Effect.gen(function* () {
  for (let tick = 0; tick < 20; tick++) yield* Effect.yieldNow
})

// TS5 probe: a canary lease owned by this boot. A leaked renewal fiber would
// push its expiry one TTL forward on the next renewal tick; an interrupted one
// leaves it untouched. Also re-checks the failed session's row stayed deleted.
const assertNoRenewalFiber = (failedSessionID: SessionID) =>
  Effect.gen(function* () {
    const canary = SessionID.descending()
    try {
      expect(SessionTurnLease.acquire(canary).acquired).toBe(true)
      const expiry = SessionTurnLease.read(canary)?.expiresAt
      yield* TestClock.adjust(SessionTurnLease.RENEW_INTERVAL_MS + 1000)
      yield* settle
      expect(SessionTurnLease.read(canary)?.expiresAt).toBe(expiry)
      expect(SessionTurnLease.read(failedSessionID)).toBeUndefined()
    } finally {
      SessionTurnLease.release(canary)
    }
  })

describe("SessionRunState eviction race (TsConcurrency NEW)", () => {
  it.effect("dispose holding the eviction lock blocks turn start; the queued pin dies inactive and rolls back", () =>
    Effect.gen(function* () {
      const store = yield* InstanceStore.Service
      const run = yield* SessionRunState.Service
      const dir = yield* tmpdirScoped()
      const sessionID = SessionID.descending()
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const disposed: string[] = []
      const off = registerDisposer(async (directory) => {
        disposed.push(directory)
        entered.resolve()
        await release.promise
      }, "test-eviction-race-disposer")
      try {
        const ctx = yield* store.load({ directory: dir })
        // Force dispose parks inside disposeContext while HOLDING the eviction lock.
        const disposeFiber = yield* store.dispose(ctx).pipe(Effect.forkChild)
        yield* Effect.promise(() => entered.promise)

        const gate = yield* Deferred.make<void>()
        const turnFiber = yield* run
          .ensureRunning(sessionID, Effect.succeed(dummy), Deferred.await(gate).pipe(Effect.as(dummy)))
          .pipe(Effect.provideService(InstanceRef, ctx), Effect.forkChild)
        // The claim lands (acquire is outside the lock) but the locked critical
        // section queues behind dispose: markBusy has not run.
        yield* waitForLease(sessionID)
        expect(SessionPartReconcile.isBusy(sessionID)).toBe(false)

        // Dispose finishes: entry removed, lock released, the queued pin dies.
        release.resolve()
        yield* Fiber.await(disposeFiber)
        const exit = yield* Fiber.await(turnFiber)
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
          expect((Cause.squash(exit.cause) as Error).message).toContain("Cannot pin inactive instance")
        }
        // Rollback: no zombie lease, busy registry cleared, instance disposed.
        expect(SessionTurnLease.read(sessionID)).toBeUndefined()
        expect(SessionPartReconcile.isBusy(sessionID)).toBe(false)
        expect(disposed).toContain(dir)
        yield* assertNoRenewalFiber(sessionID)
      } finally {
        release.resolve()
        off()
        SessionTurnLease.release(sessionID)
      }
    }),
  )

  it.effect("a reload swapping the ctx inside pin's await window dies stale and rolls back (old behavior left a zombie)", () =>
    Effect.gen(function* () {
      const store = yield* InstanceStore.Service
      const run = yield* SessionRunState.Service
      const dir = yield* tmpdirScoped()
      const sessionID = SessionID.descending()
      const bootStarted = Promise.withResolvers<void>()
      const bootGate = Promise.withResolvers<void>()
      try {
        const stale = yield* store.load({ directory: dir })
        bootstrapRun = Effect.promise(async () => {
          bootStarted.resolve()
          await bootGate.promise
        })
        const reloadFiber = yield* store.reload({ directory: dir }).pipe(Effect.forkChild)
        yield* Effect.promise(() => bootStarted.promise)

        const gate = yield* Deferred.make<void>()
        const turnFiber = yield* run
          .ensureRunning(sessionID, Effect.succeed(dummy), Deferred.await(gate).pipe(Effect.as(dummy)))
          .pipe(Effect.provideService(InstanceRef, stale), Effect.forkChild)
        yield* waitForLease(sessionID)
        // markBusy ran; pin now parks on the replacement's pending boot
        // deferred while holding the eviction lock.
        expect(SessionPartReconcile.isBusy(sessionID)).toBe(true)

        bootGate.resolve()
        const replacement = yield* Fiber.join(reloadFiber)
        const exit = yield* Fiber.await(turnFiber)
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
          expect((Cause.squash(exit.cause) as Error).message).toContain("Cannot pin stale instance")
        }
        expect(SessionTurnLease.read(sessionID)).toBeUndefined()
        expect(SessionPartReconcile.isBusy(sessionID)).toBe(false)
        // The failed pin neither destroyed nor rolled back the replacement.
        expect(yield* store.load({ directory: dir })).toBe(replacement)
        yield* assertNoRenewalFiber(sessionID)
      } finally {
        bootGate.resolve()
        bootstrapRun = Effect.void
        SessionTurnLease.release(sessionID)
      }
    }),
  )

  it.effect("a pinned in-flight instance survives non-force eviction sweeps", () =>
    Effect.gen(function* () {
      const store = yield* InstanceStore.Service
      const run = yield* SessionRunState.Service
      const dir = yield* tmpdirScoped()
      const sessionID = SessionID.descending()
      const gate = yield* Deferred.make<void>()
      try {
        const ctx = yield* store.load({ directory: dir })
        const turnFiber = yield* run
          .ensureRunning(sessionID, Effect.succeed(dummy), Deferred.await(gate).pipe(Effect.as(dummy)))
          .pipe(Effect.provideService(InstanceRef, ctx), Effect.forkChild)
        yield* waitForLease(sessionID)
        expect(SessionPartReconcile.isBusy(sessionID)).toBe(true)

        // Fire the debounced post-load sweep: the pin keeps active>0, so the
        // in-flight instance is never a non-force eviction candidate.
        yield* TestClock.adjust(60)
        yield* settle
        expect(yield* store.load({ directory: dir })).toBe(ctx)

        yield* Deferred.succeed(gate, undefined)
        expect(Exit.isSuccess(yield* Fiber.await(turnFiber))).toBe(true)
        yield* waitForNoLease(sessionID)
        expect(SessionPartReconcile.isBusy(sessionID)).toBe(false)
        expect(yield* store.load({ directory: dir })).toBe(ctx)
      } finally {
        yield* Deferred.succeed(gate, undefined).pipe(Effect.ignore)
        SessionTurnLease.release(sessionID)
      }
    }),
  )

  // (S1/C1/T4) A running background job is a consumer even when its parent
  // runner is idle: the non-force sweep guard must skip the instance, while
  // force dispose still kills the job (dispose matrix unchanged).
  it.effect("a running background job keeps an idle-parent instance alive through non-force sweeps; force dispose still kills it", () =>
    Effect.gen(function* () {
      const store = yield* InstanceStore.Service
      const run = yield* SessionRunState.Service
      const jobs = yield* BackgroundJob.Service
      const dir = yield* tmpdirScoped()
      const sessionID = SessionID.descending()
      const gate = yield* Deferred.make<void>()
      let interrupted = 0
      try {
        const ctx = yield* store.load({ directory: dir })
        // One completed turn creates the run-state instance state (the
        // reconciler authority) and leaves the parent idle: active === 0.
        yield* run
          .ensureRunning(sessionID, Effect.succeed(dummy), Effect.succeed(dummy))
          .pipe(Effect.provideService(InstanceRef, ctx))
        yield* jobs
          .start({
            id: "ses_evict_guard_job",
            ownerSessionId: sessionID,
            onInterrupt: Effect.sync(() => {
              interrupted++
            }),
            run: Deferred.await(gate).pipe(Effect.as("out")),
          })
          .pipe(Effect.provideService(InstanceRef, ctx))

        // Fire the debounced post-load/post-request sweeps: the liveJobs guard
        // skips the dispose even though the instance has zero active consumers.
        yield* TestClock.adjust(60)
        yield* settle
        expect(yield* store.load({ directory: dir })).toBe(ctx)
        expect(interrupted).toBe(0)
        expect(
          (yield* jobs.get("ses_evict_guard_job").pipe(Effect.provideService(InstanceRef, ctx)))?.status,
        ).toBe("running")

        // Force dispose bypasses the guard: the job is still torn down.
        yield* store.dispose(ctx)
        expect(interrupted).toBe(1)
      } finally {
        yield* Deferred.succeed(gate, undefined).pipe(Effect.ignore)
        SessionTurnLease.release(sessionID)
      }
    }),
  )

  it.effect("a settled background job with delivery still pending keeps an idle-parent instance alive through non-force sweeps (BUG-6a)", () =>
    Effect.gen(function* () {
      const store = yield* InstanceStore.Service
      const run = yield* SessionRunState.Service
      const jobs = yield* BackgroundJob.Service
      const dir = yield* tmpdirScoped()
      const sessionID = SessionID.descending()
      try {
        const ctx = yield* store.load({ directory: dir })
        yield* run
          .ensureRunning(sessionID, Effect.succeed(dummy), Effect.succeed(dummy))
          .pipe(Effect.provideService(InstanceRef, ctx))
        const info = yield* jobs
          .start({
            id: "ses_evict_guard_pending",
            ownerSessionId: sessionID,
            run: Effect.succeed("settled-pending-out"),
          })
          .pipe(Effect.provideService(InstanceRef, ctx))
        yield* jobs.wait({ id: info.id }).pipe(Effect.provideService(InstanceRef, ctx))

        // Settled but delivery === "pending": non-force sweeps must STILL preserve this instance.
        yield* TestClock.adjust(60)
        yield* settle
        expect(yield* store.load({ directory: dir })).toBe(ctx)
        expect(
          (yield* jobs.get("ses_evict_guard_pending").pipe(Effect.provideService(InstanceRef, ctx)))?.delivery,
        ).toBe("pending")

        yield* jobs.markDelivered(info.id, info.generation).pipe(Effect.provideService(InstanceRef, ctx))
      } finally {
        SessionTurnLease.release(sessionID)
      }
    }),
  )
})
