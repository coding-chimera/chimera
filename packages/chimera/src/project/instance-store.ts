import os from "node:os"
import { GlobalBus } from "@/bus/global"
import { WorkspaceContext } from "@/control-plane/workspace-context"
import { InstanceRef } from "@/effect/instance-ref"
import { disposeInstance as runDisposers } from "@/effect/instance-registry"
import { AppFileSystem } from "@opencode-ai/core/filesystem"
import { Context, Deferred, Duration, Effect, Exit, Layer, Schedule, Scope, Semaphore } from "effect"
import { type InstanceContext } from "./instance-context"
import { InstanceBootstrap } from "./bootstrap-service"
import * as Project from "./project"

export interface LoadInput {
  directory: string
  worktree?: string
  project?: Project.Info
}

export interface Lease {
  readonly ctx: InstanceContext
  readonly release: Effect.Effect<void>
}

export interface Interface {
  readonly load: (input: LoadInput) => Effect.Effect<InstanceContext>
  readonly lease: (input: LoadInput) => Effect.Effect<Lease>
  readonly pin: (ctx: InstanceContext) => Effect.Effect<Lease>
  /**
   * Per-directory mutex shared with the eviction critical section: runs the
   * effect serialized against `disposeEntry` for the same directory. `pin`
   * takes no lock internally, so callers pin inside this lock; the wrapped
   * effect must not wait on a dispose that itself needs the lock.
   */
  readonly withEvictionLock: <A, E, R>(directory: string, effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  readonly reload: (input: LoadInput) => Effect.Effect<InstanceContext>
  readonly dispose: (ctx: InstanceContext) => Effect.Effect<void>
  readonly disposeAll: () => Effect.Effect<void>
  readonly provide: <A, E, R>(input: LoadInput, effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  /** Refreshes WebUI presence pins (TTL-bounded `pinnedUntil`) for already-loaded directories. */
  readonly presence: (directories: readonly string[]) => Effect.Effect<void>
  /** Registers the session-side authority used by sweeps to reconcile dangling pins. */
  readonly registerPinReconciler: (reconciler: PinReconciler) => Effect.Effect<void>
  /** Registers the process-wide trim pass (L2) run before any pressure disposal; see {@link MemoryReclaimer}. */
  readonly registerMemoryReclaimer: (reclaimer: MemoryReclaimer) => Effect.Effect<void>
  /** Registers per-directory reclaimable-byte attribution (L1) for pressure victim ordering; see {@link FootprintProbe}. */
  readonly registerFootprintProbe: (probe: FootprintProbe) => Effect.Effect<void>
  /** Runs one memory-pressure sweep immediately (test/ops seam); the periodic sweeper uses the same path. */
  readonly sweepMemoryPressureNow: () => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/InstanceStore") {}

/** Session-side truth about pin holders for one directory, returned by a registered {@link PinReconciler}. */
export interface PinReconciliation {
  /** How many session pins should currently be held for the directory (busy session runners). */
  readonly expectedPins: number
  /** Non-idle sessions in session status storage; diagnostic context for mismatch warnings. */
  readonly busyStatuses: number
  /** Running background jobs in this instance. A live job is a consumer even when its owner's
   * runner is idle, so non-force disposal skips the instance while this is > 0 (S1/C1/T4).
   * Independent of the pin-mismatch correction: it never participates in two-strike logic. */
  readonly liveJobs: number
}

/**
 * Queried during sweeps with the target instance's {@link InstanceRef} provided as fiber context.
 * Returning `undefined` means "unknown" and skips correction for that directory.
 */
export type PinReconciler = () => Effect.Effect<PinReconciliation | undefined>

/**
 * One process-wide trim pass (L2): drops cold replica handles, idle writers, and other
 * reclaimable process-level caches WITHOUT disposing instances. Returns the number of
 * handles dropped (0 = nothing reclaimable). Registered by the session side; the store
 * runs it before any pressure disposal and re-measures RSS afterwards. A trim that
 * brings RSS back under the exit watermark cancels the disposal pass entirely.
 */
export type MemoryReclaimer = () => Effect.Effect<number, unknown>

/**
 * Per-directory reclaimable-byte attribution (L1) used to order pressure victims
 * (reclaimable bytes × coldness, largest-reclaimable first). Batch over the candidate
 * directories; the implementer caches/rate-limits the underlying query. Directories
 * missing from the result read as 0 bytes. A failed probe degrades to coldest-first.
 */
export type FootprintProbe = (directories: readonly string[]) => Effect.Effect<Readonly<Record<string, number>>, unknown>

interface Entry {
  readonly deferred: Deferred.Deferred<InstanceContext>
  ctx?: InstanceContext
  disposed: Deferred.Deferred<void>
  bootedAt: number
  lastUsedAt: number
  active: number
  /** Subset of `active` acquired through {@link Interface.pin} (session-run pins); reconciled during sweeps. */
  pins: number
  disposing: boolean
}

type ReadyEntry = Entry & { ctx: InstanceContext }

const DEFAULT_IDLE_TTL_MS = 10 * 60 * 1000
const DEFAULT_IDLE_SWEEP_MS = 60 * 1000
/** Retired count cap: 0 = disabled. An explicit env/config value still acts as a safety valve. */
const DEFAULT_MAX_ACTIVE_INSTANCES = 0
const DEFAULT_BOOT_GRACE_MS = 60 * 1000
const DEFAULT_SWEEP_DEBOUNCE_MS = 5 * 1000
const DEFAULT_OSCILLATION_WINDOW_MS = 30 * 1000
const DEFAULT_OSCILLATION_PIN_MS = 2 * 60 * 1000
const DEFAULT_PRESENCE_TTL_MS = 90 * 1000
/**
 * Machine-aware default RSS budget: 50% of physical RAM, clamped to [2048, 8192]MB.
 * A fixed 1024MB sat far below the real multi-session working set (runtime + graph +
 * live session history), which kept pressure permanently armed and drove destructive
 * eviction of a working set that eviction cannot reclaim.
 */
const DEFAULT_MEMORY_BUDGET_MB = Math.min(8192, Math.max(2048, Math.round((os.totalmem() / 1024 / 1024) * 0.5)))
/** Estimated idle footprint per loaded instance; the effective budget never sits below non-evictable instances × this. */
const DEFAULT_INSTANCE_PER_INSTANCE_FLOOR_MB = 128
/**
 * Above this is still warned about, but the 2026-09-17 ceiling of 2048MB is superseded:
 * the non-violent kernel (trim-first + non-convergence stand-down) makes a higher trigger
 * threshold safe because eviction only runs when it can actually reclaim. Explicit config
 * only — the machine-aware default never exceeds 8192.
 */
const MAX_RECOMMENDED_MEMORY_BUDGET_MB = 8192
/** Dual-watermark hysteresis (L3): pressure arms above enter×budget with a rising trend (or above the hard ceiling). */
const MEMORY_PRESSURE_ENTER_FRACTION = 0.85
/** Pressure actions stand down only below exit×budget; the band between holds state without disposing. */
const MEMORY_PRESSURE_EXIT_FRACTION = 0.75
/** RSS trend ring capacity: one sample per memory-pressure sweep. */
const RSS_RING_CAPACITY = 16
/** Minimum spacing between trim passes; a post-reboot drain forces a fresh trim regardless. */
const DEFAULT_TRIM_COOLDOWN_MS = 15 * 1000
/** L2 non-convergence stand-down: after this many consecutive no-progress sweeps, pause destructive eviction. */
const STAND_DOWN_AFTER_MISSES = 3
/** Base cooldown for the stand-down; doubles per extra miss up to {@link STAND_DOWN_MAX_EXP}. */
const STAND_DOWN_BASE_MS = 60_000
/** Exponent cap for the stand-down backoff (2^8 × 60s ≈ 4.3h). */
const STAND_DOWN_MAX_EXP = 8
/** Exponent cap for the escalating oscillation pin (2^4 × base ≈ 32min). */
const OSCILLATION_PIN_MAX_EXP = 4
/** Defensive cap on one presence heartbeat payload so a huge array cannot block the event loop. */
const MAX_PRESENCE_DIRECTORIES = 512

/** Disposed reasons emitted for LRU-driven sweeps; clients use these to tell eviction apart from reloads. */
export const LRU_DISPOSE_REASONS = ["idle-sweep", "post-load-lru", "post-request-lru", "memory-pressure"] as const


function envPositiveNumber(names: string[], fallback: number) {
  const raw = names.map((name) => process.env[name]).find((value) => value)
  const parsed = raw ? Number(raw) : fallback
  // 0 is a valid explicit value (disables grace/debounce-style knobs); only negative/NaN falls back.
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback
}

let configDefaults: { maxActiveInstances?: number; memoryBudgetMb?: number } = {}

/** Applies `server.*` config-file values as defaults. Explicit env vars still win over config. */
export function applyServerInstanceDefaults(input: { maxActiveInstances?: number; memoryBudgetMb?: number }) {
  configDefaults = { ...configDefaults, ...input }
}

let memoryRssBytes: () => number = () => process.memoryUsage().rss

/** Test seam: overrides the RSS probe used by memory-pressure eviction. `undefined` restores the real probe. */
export function setInstanceMemoryRssProbe(probe: (() => number) | undefined) {
  memoryRssBytes = probe ?? (() => process.memoryUsage().rss)
}

/**
 * Convergence-aware backoff state for the memory-pressure warning. `misses` counts consecutive
 * pressure sweeps that ended above the watermark without a successful RSS drop; `sweeps` counts
 * pressure sweeps since the last emitted warning. Process-wide because the RSS signal is.
 */
let memoryPressureMisses = 0
let memoryPressureSweeps = 0

/**
 * Dual-watermark hysteresis state (L3) over the process-wide RSS trend. The ring holds
 * the last {@link RSS_RING_CAPACITY} sweep samples; `pressureState` persists across sweeps
 * so a transient spike above the enter watermark cannot escalate to disposals while RSS
 * stays under the hard ceiling, and recovery must cross the lower exit watermark before
 * pressure actions arm again. Process-wide because the RSS signal is.
 */
let rssRing: { t: number; rss: number }[] = []
let pressureState: "normal" | "pressured" = "normal"
let lastTrimAt = 0
/** Set when a disposed instance re-boots inside the oscillation window: the next drain must re-trim first (⑤). */
let lastRebootAt = 0
/**
 * L2 stand-down deadline: while `Date.now() < pressureStandDownUntil`, memory-pressure
 * sweeps still run the non-destructive trim pass but skip the destructive disposal pass.
 * Armed when eviction cannot reduce RSS because the resident working set is not reclaimable.
 */
let pressureStandDownUntil = 0

/** Least-squares RSS trend over the ring, bytes per millisecond; 0 with <2 samples or a zero time span. */
function rssSlopeBytesPerMs(samples: readonly { t: number; rss: number }[]) {
  if (samples.length < 2) return 0
  const meanT = samples.reduce((sum, sample) => sum + sample.t, 0) / samples.length
  const meanRss = samples.reduce((sum, sample) => sum + sample.rss, 0) / samples.length
  const denominator = samples.reduce((sum, sample) => sum + (sample.t - meanT) ** 2, 0)
  if (denominator === 0) return 0
  return samples.reduce((sum, sample) => sum + (sample.t - meanT) * (sample.rss - meanRss), 0) / denominator
}

/** Test seam: resets the memory-pressure convergence backoff, RSS trend ring, and hysteresis state. */
export function resetInstanceMemoryPressureBackoff() {
  memoryPressureMisses = 0
  memoryPressureSweeps = 0
  rssRing = []
  pressureState = "normal"
  lastTrimAt = 0
  lastRebootAt = 0
  pressureStandDownUntil = 0
}

function settings() {
  return {
    idleTtlMs: envPositiveNumber(["CHIMERA_INSTANCE_IDLE_TTL_MS", "OPENCODE_INSTANCE_IDLE_TTL_MS"], DEFAULT_IDLE_TTL_MS),
    sweepMs: envPositiveNumber(["CHIMERA_INSTANCE_IDLE_SWEEP_MS", "OPENCODE_INSTANCE_IDLE_SWEEP_MS"], DEFAULT_IDLE_SWEEP_MS),
    bootGraceMs: envPositiveNumber(["CHIMERA_INSTANCE_BOOT_GRACE_MS"], DEFAULT_BOOT_GRACE_MS),
    sweepDebounceMs: envPositiveNumber(["CHIMERA_INSTANCE_SWEEP_DEBOUNCE_MS"], DEFAULT_SWEEP_DEBOUNCE_MS),
    oscillationWindowMs: envPositiveNumber(["CHIMERA_INSTANCE_OSCILLATION_WINDOW_MS"], DEFAULT_OSCILLATION_WINDOW_MS),
    oscillationPinMs: envPositiveNumber(["CHIMERA_INSTANCE_OSCILLATION_PIN_MS"], DEFAULT_OSCILLATION_PIN_MS),
    presenceTtlMs: envPositiveNumber(["CHIMERA_INSTANCE_PRESENCE_TTL_MS"], DEFAULT_PRESENCE_TTL_MS),
    memoryBudgetMb: envPositiveNumber(["CHIMERA_INSTANCE_MEMORY_BUDGET_MB"], configDefaults.memoryBudgetMb ?? DEFAULT_MEMORY_BUDGET_MB),
    // Retired default: trim-only. A positive value re-enables destructive RSS-budget
    // disposal of live instances (the legacy pressure path) as an explicit opt-in.
    pressureDisposal: envPositiveNumber(["CHIMERA_INSTANCE_PRESSURE_DISPOSE"], 0) > 0,
    perInstanceFloorMb: envPositiveNumber(
      ["CHIMERA_INSTANCE_PER_INSTANCE_FLOOR_MB"],
      DEFAULT_INSTANCE_PER_INSTANCE_FLOOR_MB,
    ),
    trimCooldownMs: envPositiveNumber(["CHIMERA_INSTANCE_TRIM_COOLDOWN_MS"], DEFAULT_TRIM_COOLDOWN_MS),
    // Retired knob (W1): default 0 = no count cap. An explicit positive value keeps the legacy
    // overflow-eviction semantics as an opt-in safety valve.
    maxActiveInstances: Math.max(
      0,
      Math.floor(
        envPositiveNumber(
          ["CHIMERA_INSTANCE_MAX_ACTIVE_INSTANCES", "OPENCODE_INSTANCE_MAX_ACTIVE_INSTANCES"],
          configDefaults.maxActiveInstances ?? DEFAULT_MAX_ACTIVE_INSTANCES,
        ),
      ),
    ),
  }
}

function makeEntry(now = Date.now()): Entry {
  return {
    deferred: Deferred.makeUnsafe<InstanceContext>(),
    disposed: Deferred.makeUnsafe<void>(),
    bootedAt: now,
    lastUsedAt: now,
    active: 0,
    pins: 0,
    disposing: false,
  }
}

export const layer: Layer.Layer<Service, never, Project.Service | InstanceBootstrap.Service> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const project = yield* Project.Service
    const bootstrap = yield* InstanceBootstrap.Service
    const scope = yield* Scope.Scope
    const cache = new Map<string, Entry>()
    // Per-directory eviction mutex (TsConcurrency NEW): turn-start pins and
    // disposeEntry's critical section serialize here, so a dispose cannot swap
    // the cached ctx inside pin's await window. Queued takes are interruptible
    // and withPermits returns the permit on failure/interrupt, so a cancelled
    // turn start or dispose can never strand the lock.
    const evictionLocks = new Map<string, { lock: Semaphore.Semaphore; waiters: number }>()
    const withEvictionLock = <A, E, R>(directory: string, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => {
      const key = AppFileSystem.resolve(directory)
      return Effect.acquireUseRelease(
        Effect.sync(() => {
          const existing = evictionLocks.get(key)
          if (existing) {
            existing.waiters++
            return existing
          }
          const created = { lock: Semaphore.makeUnsafe(1), waiters: 1 }
          evictionLocks.set(key, created)
          return created
        }),
        (entry) => entry.lock.withPermits(1)(effect),
        (entry) =>
          Effect.sync(() => {
            entry.waiters--
            if (entry.waiters === 0 && evictionLocks.get(key) === entry) {
              evictionLocks.delete(key)
            }
          }),
      )
    }
    const options = settings()
    // Last effective budget the per-instance floor forced above the configured value; used to log the raise once per change.
    let floorRaisedBudgetMb: number | undefined
    const lastDisposedAt = new Map<string, number>()
    const oscillationCount = new Map<string, number>()
    const pinnedUntil = new Map<string, number>()
    let pinReconciler: PinReconciler | undefined
    let memoryReclaimer: MemoryReclaimer | undefined
    let footprintProbe: FootprintProbe | undefined
    // Two-strike confirmation for pin reconciliation: a mismatch must be observed by two
    // consecutive sweeps before correction, because a pin acquired mid-transition (onBusy
    // between the store-side counter bump and the session-side bookkeeping) is a false positive.
    const suspectedPinMismatch = new Map<string, string>()

    const boot = (input: LoadInput & { directory: string }) =>
      Effect.gen(function* () {
        const ctx: InstanceContext =
          input.project && input.worktree
            ? {
                directory: input.directory,
                worktree: input.worktree,
                project: input.project,
              }
            : yield* project.fromDirectory(input.directory).pipe(
                Effect.map((result) => ({
                  directory: input.directory,
                  worktree: result.sandbox,
                  project: result.project,
                })),
              )
        yield* bootstrap.run.pipe(Effect.provideService(InstanceRef, ctx))
        return ctx
      }).pipe(Effect.withSpan("InstanceStore.boot"))

    const removeEntry = (directory: string, entry: Entry) =>
      Effect.sync(() => {
        if (cache.get(directory) !== entry) return false
        cache.delete(directory)
        return true
      })

    const emitDisposed = (input: { directory: string; project?: string; reason?: string }) =>
      Effect.sync(() =>
        GlobalBus.emit("event", {
          directory: input.directory,
          project: input.project,
          workspace: WorkspaceContext.workspaceID,
          payload: {
            type: "server.instance.disposed",
            properties: {
              directory: input.directory,
              reason: input.reason,
            },
          },
        }),
      )

    const runInstanceDisposers = Effect.fnUntraced(function* (directory: string) {
      const results = yield* Effect.promise(() => runDisposers(directory))
      for (const result of results) {
        if (result.status === "fulfilled") continue
        yield* Effect.logWarning("instance disposer did not complete").pipe(
          Effect.annotateLogs({
            directory,
            disposer: result.name,
            disposerID: result.id,
            status: result.status,
            elapsed: result.elapsed,
            error: result.error,
          }),
        )
      }
      return results
    })

    const disposeContext = Effect.fn("InstanceStore.disposeContext")(function* (
      ctx: InstanceContext,
      reason?: string,
    ) {
      yield* Effect.logInfo("disposing instance").pipe(Effect.annotateLogs({ directory: ctx.directory, reason }))
      yield* runInstanceDisposers(ctx.directory)
      yield* emitDisposed({ directory: ctx.directory, project: ctx.project.id, reason })
    })

    const disposeEntry = Effect.fnUntraced(function* (
      directory: string,
      entry: ReadyEntry,
      reason: string,
      options: { force?: boolean } = {},
    ) {
      // The whole critical section runs under the eviction mutex, serialized
      // with turn-start pinning (TsConcurrency NEW). Force still bypasses the
      // active-consumer guard, but never the lock.
      return yield* withEvictionLock(
        directory,
        Effect.gen(function* () {
          if (cache.get(directory) !== entry) return false
          if (entry.disposing) {
            yield* Deferred.await(entry.disposed).pipe(Effect.ignore)
            return false
          }
          if (!options.force && entry.active > 0) {
            // (R1 B1) This return used to be completely silent: a directory that can never
            // be evicted (leaked lease/pin) was invisible until RSS tripped the budget.
            // Log it so sweeps leave a trace; return-value semantics are unchanged.
            yield* Effect.logWarning("instance dispose skipped: entry still has active consumers").pipe(
              Effect.annotateLogs({ directory, reason, active: entry.active, pins: entry.pins }),
            )
            return false
          }
          if (!options.force && pinReconciler) {
            // (S1/C1) Fresh in-lock consult: a running background job is a live consumer
            // even when its parent runner is idle, so an idle-parent instance must not be
            // swept out from under an in-flight background/orchestrate dispatch. Failure
            // or undefined (state unknown) degrades to skipping this guard; force paths
            // (explicit dispose / disposeAll / reload) bypass it entirely.
            const exit = yield* pinReconciler().pipe(Effect.provideService(InstanceRef, entry.ctx), Effect.exit)
            if (Exit.isSuccess(exit) && exit.value !== undefined && exit.value.liveJobs > 0) {
              yield* Effect.logWarning("instance dispose skipped: instance still has live background jobs").pipe(
                Effect.annotateLogs({ directory, reason, liveJobs: exit.value.liveJobs }),
              )
              return false
            }
          }
          entry.disposing = true
          yield* Effect.gen(function* () {
            yield* disposeContext(entry.ctx, reason)
            lastDisposedAt.set(directory, Date.now())
            if (cache.get(directory) === entry) cache.delete(directory)
          }).pipe(Effect.ensuring(Deferred.succeed(entry.disposed, undefined).pipe(Effect.ignore)))
          return true
        }),
      )
    })

    const readyEntries = () =>
      [...cache.entries()].flatMap(([directory, entry]) =>
        entry.ctx ? [{ directory, entry: entry as ReadyEntry }] : [],
      )

    const isPinned = (directory: string, now: number) => (pinnedUntil.get(directory) ?? 0) > now

    /**
     * Zero-consumer guard shared by every eviction path: no request lease, no session pin,
     * no presence/oscillation pin, and the boot grace has elapsed. Consumer signals are the
     * unit of protection (W1); the retired count cap only trims instances passing this guard.
     */
    const isEvictable = (item: { directory: string; entry: ReadyEntry }, now: number) =>
      !item.entry.disposing &&
      item.entry.active === 0 &&
      !isPinned(item.directory, now) &&
      now - item.entry.bootedAt >= options.bootGraceMs

    const collectIdleCandidates = (now: number) => {
      const ready = readyEntries()
      // Steady-state reclamation: zero consumers (leases, session pins, presence pins)
      // and idle beyond the TTL. Presence heartbeats keep `pinnedUntil` fresh, so a
      // directory the WebUI still reports is never idle-evicted.
      const idle = ready.filter(
        (item) =>
          !item.entry.disposing &&
          item.entry.active === 0 &&
          !isPinned(item.directory, now) &&
          now - item.entry.lastUsedAt >= options.idleTtlMs,
      )
      const idleDirectories = new Set(idle.map((item) => item.directory))
      // Retired count cap: only enforced when explicitly configured (>0) as a safety valve.
      const overflow =
        options.maxActiveInstances > 0
          ? ready
              .filter((item) => !idleDirectories.has(item.directory) && isEvictable(item, now))
              .toSorted((a, b) => a.entry.lastUsedAt - b.entry.lastUsedAt)
              .slice(0, Math.max(0, ready.length - options.maxActiveInstances - idle.length))
          : []
      return [...idle, ...overflow]
    }

    // L1 victim ordering: footprint-attributed reclaimable bytes × coldness,
    // largest-reclaimable first; pure coldest-first is the fallback when no probe
    // is registered or the probe fails. The `isEvictable` guards are unchanged.
    const collectPressureCandidates = Effect.fnUntraced(function* (now: number) {
      const evictable = readyEntries().filter((item) => isEvictable(item, now))
      const coldestFirst = () => evictable.toSorted((a, b) => a.entry.lastUsedAt - b.entry.lastUsedAt)
      if (!footprintProbe || evictable.length === 0) return coldestFirst()
      const exit = yield* footprintProbe(evictable.map((item) => item.directory)).pipe(Effect.exit)
      if (Exit.isFailure(exit)) {
        yield* Effect.logWarning("footprint probe failed; falling back to coldest-first pressure ordering").pipe(
          Effect.annotateLogs({ cause: exit.cause }),
        )
        return coldestFirst()
      }
      const bytes = exit.value
      const score = (item: { directory: string; entry: ReadyEntry }) =>
        (bytes[item.directory] ?? 0) * (now - item.entry.lastUsedAt)
      return evictable.toSorted((a, b) => score(b) - score(a) || a.entry.lastUsedAt - b.entry.lastUsedAt)
    })

    // Exact complement of the pressure candidate set (`isEvictable`): live consumers, pins,
    // unexpired boot grace, and in-flight disposals all keep an instance resident right now;
    // the budget must stay above their estimated floor or it is unreachable by design.
    const nonEvictableInstances = (now: number) => readyEntries().filter((item) => !isEvictable(item, now)).length

    // Pin-leak backstop (W1 design point 4): reconcile store-side pin counters against the
    // session-side authority (busy runners + session status storage) and correct dangling
    // pins with a warning, so a leaked pin cannot make an instance permanently unevictable.
    const reconcilePins = Effect.fnUntraced(function* () {
      const reconciler = pinReconciler
      if (!reconciler) return
      for (const { directory, entry } of readyEntries()) {
        if (entry.pins === 0 || entry.disposing) {
          suspectedPinMismatch.delete(directory)
          continue
        }
        const exit = yield* reconciler().pipe(Effect.provideService(InstanceRef, entry.ctx), Effect.exit)
        if (Exit.isFailure(exit)) {
          yield* Effect.logWarning("pin reconciliation failed").pipe(Effect.annotateLogs({ directory, cause: exit.cause }))
          continue
        }
        const reconciliation = exit.value
        if (reconciliation === undefined || entry.pins <= reconciliation.expectedPins) {
          suspectedPinMismatch.delete(directory)
          continue
        }
        const observed = `${entry.pins}:${reconciliation.expectedPins}`
        if (suspectedPinMismatch.get(directory) !== observed) {
          suspectedPinMismatch.set(directory, observed)
          continue
        }
        suspectedPinMismatch.delete(directory)
        const dangling = entry.pins - reconciliation.expectedPins
        yield* Effect.logWarning("correcting dangling instance pins").pipe(
          Effect.annotateLogs({
            directory,
            pins: entry.pins,
            expectedPins: reconciliation.expectedPins,
            busyStatuses: reconciliation.busyStatuses,
            dangling,
          }),
        )
        entry.pins = reconciliation.expectedPins
        entry.active = Math.max(0, entry.active - dangling)
      }
    })

    // Pressure reclamation (EvictionRedesign L1/L2/L3): a dual-watermark hysteresis
    // over the sampled RSS trend decides WHEN to act, a trim pass runs BEFORE any
    // instance disposal (① trimInsufficient), and footprint-attributed ordering
    // decides WHICH instance to dispose. Presence-pinned and freshly booted
    // instances are protected by `isEvictable`.
    //
    // Non-convergence stand-down (L2): eviction cannot shrink resident memory that no
    // evictable instance holds (e.g. a JSC heap ratchet or the live multi-session working
    // set). After STAND_DOWN_AFTER_MISSES consecutive no-progress sweeps (or immediately
    // when nothing is evictable), destructive disposal pauses for an exponentially growing
    // cooldown (STAND_DOWN_BASE_MS × 2^min(misses-3, 8), ≈4.3h cap); the non-destructive
    // trim pass still runs each sweep. Any natural convergence resets the stand-down. The
    // WARN is additionally throttled to one per 2^min(misses-2, 8) sweeps while pressured.
    const sweepMemoryPressure = Effect.fnUntraced(function* () {
      if (options.memoryBudgetMb <= 0) return
      const now = Date.now()
      const nonEvictable = nonEvictableInstances(now)
      const effectiveBudgetMb = Math.max(options.memoryBudgetMb, nonEvictable * options.perInstanceFloorMb)
      if (effectiveBudgetMb > options.memoryBudgetMb) {
        if (floorRaisedBudgetMb !== effectiveBudgetMb) {
          floorRaisedBudgetMb = effectiveBudgetMb
          yield* Effect.logInfo("instance memory budget raised by non-evictable instance floor").pipe(
            Effect.annotateLogs({
              configuredBudgetMB: options.memoryBudgetMb,
              effectiveBudgetMB: effectiveBudgetMb,
              nonEvictableInstances: nonEvictable,
              perInstanceFloorMB: options.perInstanceFloorMb,
            }),
          )
        }
      } else if (floorRaisedBudgetMb !== undefined) {
        floorRaisedBudgetMb = undefined
      }
      const budgetBytes = effectiveBudgetMb * 1024 * 1024
      const enterBytes = Math.floor(budgetBytes * MEMORY_PRESSURE_ENTER_FRACTION)
      const exitBytes = Math.floor(budgetBytes * MEMORY_PRESSURE_EXIT_FRACTION)
      const toMB = (bytes: number) => Math.round(bytes / 1024 / 1024)
      const initialRss = memoryRssBytes()
      rssRing.push({ t: now, rss: initialRss })
      if (rssRing.length > RSS_RING_CAPACITY) rssRing.shift()
      const slope = rssSlopeBytesPerMs(rssRing)
      // L3 hysteresis: enter only above the enter watermark with a rising trend
      // (or above the hard ceiling regardless of trend); exit only below the exit
      // watermark. The band between holds the state without disposing.
      if (pressureState === "normal") {
        if (!(initialRss > enterBytes && (slope > 0 || initialRss > budgetBytes))) {
          memoryPressureMisses = 0
          memoryPressureSweeps = 0
          return
        }
        pressureState = "pressured"
      }
      if (initialRss < exitBytes) {
        pressureState = "normal"
        memoryPressureMisses = 0
        memoryPressureSweeps = 0
        pressureStandDownUntil = 0
        return
      }
      // L2 trim-first: reclaim cold process-level handles before considering any
      // instance disposal. Rate-limited by the trim cooldown; a reboot inside the
      // oscillation window forces a fresh trim before the next drain (⑤).
      const priorMisses = memoryPressureMisses
      let reclaimed = 0
      if (lastTrimAt <= lastRebootAt || now - lastTrimAt >= options.trimCooldownMs) {
        if (memoryReclaimer) {
          const exit = yield* memoryReclaimer().pipe(Effect.exit)
          if (Exit.isSuccess(exit)) reclaimed = exit.value
          else
            yield* Effect.logWarning("memory reclaim pass failed").pipe(Effect.annotateLogs({ cause: exit.cause }))
        }
        lastTrimAt = Date.now()
        if (memoryRssBytes() <= exitBytes) {
          pressureState = "normal"
          memoryPressureMisses = 0
          memoryPressureSweeps = 0
          pressureStandDownUntil = 0
          if (reclaimed > 0)
            yield* Effect.logInfo("memory trim converged without instance disposal").pipe(
              Effect.annotateLogs({ reclaimed, rssMB: toMB(memoryRssBytes()), budgetMB: effectiveBudgetMb }),
            )
          return
        }
      }
      const trimmedRss = memoryRssBytes()
      if (trimmedRss <= budgetBytes) {
        // Hysteresis band: stay pressured, hold disposals, and reset the WARN
        // backoff exactly like the legacy below-budget path.
        memoryPressureMisses = 0
        memoryPressureSweeps = 0
        pressureStandDownUntil = 0
        return
      }
      // Trim-only default: never dispose live instances to meet an RSS budget.
      // The resident working set (active sessions + graph + runtime) is not
      // reclaimable by eviction; disposing it only thrashes dispose->reboot.
      // Cold caches were reclaimed by the trim pass above; accept the rest.
      // Genuinely abandoned instances are reclaimed by the idle-TTL sweep.
      if (!options.pressureDisposal) {
        memoryPressureMisses += 1
        memoryPressureSweeps += 1
        if (memoryPressureSweeps >= 2 ** Math.min(Math.max(memoryPressureMisses - 1, 0), 8)) {
          memoryPressureSweeps = 0
          yield* Effect.logWarning(
            "instance memory budget exceeded; trim-only mode retains the resident working set (pressure disposal disabled)",
          ).pipe(Effect.annotateLogs({ rssMB: toMB(trimmedRss), budgetMB: effectiveBudgetMb, reclaimed, consecutiveMisses: memoryPressureMisses }))
        }
        return
      }
      // L2 non-convergence stand-down: the resident working set is not reclaimable by
      // eviction, so pause destructive disposal and back off. Trim (non-destructive) has
      // already run above; freeze misses and hold pressureState until the cooldown expires.
      if (now < pressureStandDownUntil) return
      // Hard ceiling exceeded and trim was insufficient (①): dispose footprint-
      // ordered consumer-free instances until RSS is back at the exit watermark.
      const candidates = yield* collectPressureCandidates(now)
      const emptyCandidates = candidates.length === 0
      let evicted = 0
      for (const item of candidates) {
        if (memoryRssBytes() <= exitBytes) break
        if (yield* disposeEntry(item.directory, item.entry, "memory-pressure")) evicted++
      }
      const finalRss = memoryRssBytes()
      const converged = finalRss <= exitBytes
      // A successful eviction (or trim) that actually lowered RSS counts as progress
      // even while the process is still above the watermark; only no-progress sweeps
      // feed the backoff.
      const relieved = (evicted > 0 || reclaimed > 0) && finalRss < initialRss
      const misses = converged || relieved ? 0 : priorMisses + 1
      if (converged || relieved) {
        pressureStandDownUntil = 0
      } else if (emptyCandidates || misses >= STAND_DOWN_AFTER_MISSES) {
        const exp = Math.min(Math.max(misses - STAND_DOWN_AFTER_MISSES, 0), STAND_DOWN_MAX_EXP)
        const cooldownMs = STAND_DOWN_BASE_MS * 2 ** exp
        pressureStandDownUntil = now + cooldownMs
        yield* Effect.logInfo(
          "memory-pressure eviction standing down; resident memory is not reclaimable by eviction",
        ).pipe(
          Effect.annotateLogs({
            rssMB: toMB(finalRss),
            budgetMB: effectiveBudgetMb,
            cooldownMs,
            consecutiveMisses: misses,
          }),
        )
      }
      const backingOff = !converged && !relieved && priorMisses >= 3
      memoryPressureSweeps += 1
      if (memoryPressureSweeps >= (backingOff ? 2 ** Math.min(priorMisses - 2, 8) : 1)) {
        memoryPressureSweeps = 0
        yield* Effect.logWarning(
          emptyCandidates && !converged
            ? "instance memory budget exceeded; no evictable consumer-free instances (all loaded instances are pinned, active, within boot grace, or disposing)"
            : !converged && !relieved
              ? "instance memory budget exceeded; evicting coldest consumer-free instances; eviction not converging; resident memory is not held by evictable instances"
              : "instance memory budget exceeded; evicting coldest consumer-free instances",
        ).pipe(
          Effect.annotateLogs({
            rssMB: toMB(finalRss),
            budgetMB: effectiveBudgetMb,
            configuredBudgetMB: options.memoryBudgetMb,
            watermarkMB: toMB(exitBytes),
            evicted,
            consecutiveMisses: misses,
          }),
        )
      }
      if (converged || relieved) {
        memoryPressureMisses = 0
        memoryPressureSweeps = 0
      } else {
        memoryPressureMisses = misses
      }
      if (converged) pressureState = "normal"
      if (evicted > 0)
        yield* Effect.logInfo("memory-pressure eviction finished").pipe(
          Effect.annotateLogs({
            evicted,
            rssMB: toMB(finalRss),
            budgetMB: effectiveBudgetMb,
          }),
        )
    })

    const sweepIdle = Effect.fn("InstanceStore.sweepIdle")(function* (reason: string) {
      const now = Date.now()
      for (const [directory, until] of pinnedUntil) if (until <= now) pinnedUntil.delete(directory)
      for (const [directory, at] of lastDisposedAt)
        if (now - at > options.oscillationWindowMs) {
          lastDisposedAt.delete(directory)
          oscillationCount.delete(directory)
        }
      yield* reconcilePins()
      const candidates = collectIdleCandidates(Date.now())
      if (candidates.length > 0) {
        yield* Effect.logInfo("disposing idle instances").pipe(
          Effect.annotateLogs({
            reason,
            count: candidates.length,
            maxActiveInstances: options.maxActiveInstances,
            idleTtlMs: options.idleTtlMs,
          }),
        )
        yield* Effect.forEach(
          candidates,
          (item) => disposeEntry(item.directory, item.entry, reason),
          { discard: true },
        )
      }
      yield* sweepMemoryPressure()
    })

    // Debounced LRU sweep: every boot/release used to sweep immediately, which let a
    // dispose -> client resync -> re-boot cycle amplify into a dispose storm.
    // Trailing semantics: requests arriving while a sweep is scheduled mark the
    // state dirty and get their own sweep pass, so no eviction check is dropped.
    let sweepScheduled = false
    let sweepDirty = false
    const requestSweep = (reason: string) => {
      if (sweepScheduled) {
        sweepDirty = true
        return Effect.void
      }
      sweepScheduled = true
      return Effect.gen(function* () {
        while (true) {
          yield* Effect.sleep(`${options.sweepDebounceMs} millis`)
          sweepDirty = false
          yield* sweepIdle(reason)
          if (!sweepDirty) break
        }
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            sweepScheduled = false
            sweepDirty = false
          }),
        ),
        Effect.ignore,
        Effect.forkIn(scope, { startImmediately: true }),
        Effect.asVoid,
      )
    }

    const completeLoad = (directory: string, input: LoadInput, entry: Entry) =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(boot({ ...input, directory }))
        if (Exit.isFailure(exit)) {
          yield* removeEntry(directory, entry)
          yield* Deferred.succeed(entry.disposed, undefined).pipe(Effect.ignore)
        } else {
          entry.ctx = exit.value
          const now = Date.now()
          entry.bootedAt = now
          entry.lastUsedAt = now
          const lastDispose = lastDisposedAt.get(directory)
          if (lastDispose !== undefined && now - lastDispose <= options.oscillationWindowMs) {
            const count = (oscillationCount.get(directory) ?? 0) + 1
            oscillationCount.set(directory, count)
            const pinMs = options.oscillationPinMs * 2 ** Math.min(count - 1, OSCILLATION_PIN_MAX_EXP)
            pinnedUntil.set(directory, now + pinMs)
            // ⑤: the next pressure drain must be preceded by a fresh trim pass.
            lastRebootAt = now
            yield* Effect.logWarning("instance re-booted shortly after LRU dispose; pinning to break oscillation").pipe(
              Effect.annotateLogs({ directory, oscillationPinMs: pinMs, oscillationCount: count }),
            )
          }
        }
        yield* Deferred.done(entry.deferred, exit).pipe(Effect.asVoid)
        if (Exit.isSuccess(exit)) yield* requestSweep("post-load-lru")
      })

    const loadEntry = (input: LoadInput): Effect.Effect<{ directory: string; entry: ReadyEntry }> => {
      const directory = AppFileSystem.resolve(input.directory)
      return Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const existing = cache.get(directory)
          if (existing) {
            existing.lastUsedAt = Date.now()
            if (existing.disposing) {
              yield* restore(Deferred.await(existing.disposed))
              return yield* restore(loadEntry(input))
            }
            yield* restore(Deferred.await(existing.deferred))
            existing.lastUsedAt = Date.now()
            return { directory, entry: existing as ReadyEntry }
          }

          const entry = makeEntry()
          cache.set(directory, entry)
          yield* Effect.gen(function* () {
            yield* Effect.logInfo("creating instance").pipe(Effect.annotateLogs({ directory }))
            yield* completeLoad(directory, input, entry)
          }).pipe(Effect.forkIn(scope, { startImmediately: true }))
          yield* restore(Deferred.await(entry.deferred))
          entry.lastUsedAt = Date.now()
          return { directory, entry: entry as ReadyEntry }
        }),
      ).pipe(Effect.withSpan("InstanceStore.load"))
    }

    const acquireEntry = (loaded: { directory: string; entry: ReadyEntry }, kind: "lease" | "pin" = "lease"): Lease => {
      loaded.entry.active++
      if (kind === "pin") loaded.entry.pins++
      loaded.entry.lastUsedAt = Date.now()
      let released = false
      return {
        ctx: loaded.entry.ctx,
        release: Effect.gen(function* () {
          if (released) return
          released = true
          yield* Effect.sync(() => {
            if (cache.get(loaded.directory) !== loaded.entry) return
            loaded.entry.active = Math.max(0, loaded.entry.active - 1)
            if (kind === "pin") loaded.entry.pins = Math.max(0, loaded.entry.pins - 1)
            loaded.entry.lastUsedAt = Date.now()
          })
          yield* requestSweep("post-request-lru")
        }),
      }
    }

    const lease = (input: LoadInput): Effect.Effect<Lease> => loadEntry(input).pipe(Effect.map(acquireEntry))

    const pin = (ctx: InstanceContext): Effect.Effect<Lease> =>
      Effect.gen(function* () {
        const directory = AppFileSystem.resolve(ctx.directory)
        const entry = cache.get(directory)
        if (!entry || entry.disposing) return yield* Effect.die(new Error("Cannot pin inactive instance"))
        const exit = yield* Deferred.await(entry.deferred).pipe(Effect.exit)
        if (Exit.isFailure(exit) || exit.value !== ctx || cache.get(directory) !== entry) {
          return yield* Effect.die(new Error("Cannot pin stale instance"))
        }
        return acquireEntry({ directory, entry: entry as ReadyEntry }, "pin")
      })

    // WebUI presence heartbeat (W1): each report extends `pinnedUntil` for already-loaded
    // directories, protecting them from idle-TTL and pressure eviction while the UI is open.
    // Directories without a live entry are ignored — presence must never boot an instance.
    const presence = Effect.fn("InstanceStore.presence")(function* (directories: readonly string[]) {
      const until = Date.now() + options.presenceTtlMs
      yield* Effect.sync(() => {
        for (const directory of directories.slice(0, MAX_PRESENCE_DIRECTORIES)) {
          if (!directory) continue
          const resolved = AppFileSystem.resolve(directory)
          const entry = cache.get(resolved)
          if (!entry || entry.disposing) continue
          pinnedUntil.set(resolved, Math.max(pinnedUntil.get(resolved) ?? 0, until))
        }
      })
    })

    const registerPinReconciler = Effect.fn("InstanceStore.registerPinReconciler")(function* (reconciler: PinReconciler) {
      yield* Effect.sync(() => {
        pinReconciler = reconciler
      })
    })

    const registerMemoryReclaimer = Effect.fn("InstanceStore.registerMemoryReclaimer")(function* (reclaimer: MemoryReclaimer) {
      yield* Effect.sync(() => {
        memoryReclaimer = reclaimer
      })
    })

    const registerFootprintProbe = Effect.fn("InstanceStore.registerFootprintProbe")(function* (probe: FootprintProbe) {
      yield* Effect.sync(() => {
        footprintProbe = probe
      })
    })

    const load = (input: LoadInput): Effect.Effect<InstanceContext> =>
      loadEntry(input).pipe(Effect.map((loaded) => loaded.entry.ctx))

    const reload = (input: LoadInput): Effect.Effect<InstanceContext> => {
      const directory = AppFileSystem.resolve(input.directory)
      return Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const previous = cache.get(directory)
          const entry = makeEntry()
          cache.set(directory, entry)
          yield* Effect.gen(function* () {
            yield* Effect.logInfo("reloading instance").pipe(Effect.annotateLogs({ directory }))
            if (previous) {
              previous.disposing = true
              yield* Deferred.await(previous.deferred).pipe(Effect.ignore)
              yield* runInstanceDisposers(directory)
              yield* emitDisposed({ directory, project: input.project?.id ?? previous.ctx?.project.id, reason: "reload" })
              yield* Deferred.succeed(previous.disposed, undefined).pipe(Effect.ignore)
            }
            yield* completeLoad(directory, input, entry)
          }).pipe(Effect.forkIn(scope, { startImmediately: true }))
          yield* restore(Deferred.await(entry.deferred))
          entry.lastUsedAt = Date.now()
          return entry.ctx!
        }),
      ).pipe(Effect.withSpan("InstanceStore.reload"))
    }

    const dispose = Effect.fn("InstanceStore.dispose")(function* (ctx: InstanceContext) {
      const entry = cache.get(ctx.directory)
      if (!entry) return yield* disposeContext(ctx, "explicit")

      const exit = yield* Deferred.await(entry.deferred).pipe(Effect.exit)
      if (Exit.isFailure(exit)) return yield* removeEntry(ctx.directory, entry).pipe(Effect.asVoid)
      if (exit.value !== ctx) return
      yield* disposeEntry(ctx.directory, entry as ReadyEntry, "explicit", { force: true }).pipe(Effect.asVoid)
    })

    const disposeAllOnce = Effect.fnUntraced(function* () {
      yield* Effect.logInfo("disposing all instances")
      yield* Effect.forEach(
        [...cache.entries()],
        (item) =>
          Effect.gen(function* () {
            const exit = yield* Deferred.await(item[1].deferred).pipe(Effect.exit)
            if (Exit.isFailure(exit)) {
              yield* Effect.logWarning("instance dispose failed").pipe(Effect.annotateLogs({ key: item[0], cause: exit.cause }))
              yield* removeEntry(item[0], item[1])
              yield* Deferred.succeed(item[1].disposed, undefined).pipe(Effect.ignore)
              return
            }
            yield* disposeEntry(item[0], item[1] as ReadyEntry, "dispose-all", { force: true })
          }),
        { discard: true },
      )
    })

    const cachedDisposeAll = yield* Effect.cachedWithTTL(disposeAllOnce(), Duration.zero)
    const disposeAll = Effect.fn("InstanceStore.disposeAll")(function* () {
      return yield* cachedDisposeAll
    })

    const provide = <A, E, R>(input: LoadInput, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      Effect.acquireUseRelease(
        lease(input),
        (acquired) => effect.pipe(Effect.provideService(InstanceRef, acquired.ctx)),
        (acquired) => acquired.release,
      )

    if (options.memoryBudgetMb > MAX_RECOMMENDED_MEMORY_BUDGET_MB)
      yield* Effect.logWarning("instance memory budget is above the recommended maximum").pipe(
        Effect.annotateLogs({
          memoryBudgetMb: options.memoryBudgetMb,
          recommendedMaxMb: MAX_RECOMMENDED_MEMORY_BUDGET_MB,
        }),
      )

    yield* sweepIdle("idle-sweep").pipe(
      Effect.repeat(Schedule.spaced(`${options.sweepMs} millis`)),
      Effect.delay(`${options.sweepMs} millis`),
      Effect.forkIn(scope, { startImmediately: true }),
      Effect.ignore,
    )
    yield* Effect.addFinalizer(() => disposeAll().pipe(Effect.ignore))

    return Service.of({
      load,
      lease,
      pin,
      withEvictionLock,
      reload,
      dispose,
      disposeAll,
      provide,
      presence,
      registerPinReconciler,
      registerMemoryReclaimer,
      registerFootprintProbe,
      sweepMemoryPressureNow: sweepMemoryPressure,
    })
  }),
)

export const defaultLayer = layer.pipe(Layer.provide(Project.defaultLayer))

export * as InstanceStore from "./instance-store"
