export * as SubagentModelSchedulingRuntime from "./subagent-model-scheduling-runtime"

import { Auth } from "@/auth"
import { Config } from "@/config/config"
import { ConfigSubagentRouting } from "@/config/subagent-routing"
import { Permission } from "@/permission"
import { ProjectID } from "@/project/schema"
import { Provider } from "@/provider/provider"
import { ModelID, ProviderID } from "@/provider/schema"
import * as Log from "@opencode-ai/core/util/log"
import { Cause, Clock, Deferred, Effect, Exit } from "effect"
import { ModelTelemetry } from "./model-telemetry"
import { scheduleDriverEpoch, scheduleViewNative } from "./schedule-native"
import { SubagentModelCatalog } from "./subagent-model-catalog"
import { buildSchedulingView, resolveArchetypes, selectionForWorkload, validateWorkload, type SchedulingView } from "./subagent-model-scheduling"
import { SubagentSpeedEvidence, type RouteSpeedEvidence } from "./subagent-speed-evidence"

const log = Log.create({ service: "subagent-model-scheduling-runtime" })

// Speed evidence has no revision counter of its own (it is re-read from the
// telemetry store each build). A coarse 5-minute bucket bounds how stale a
// cached scheduling disclosure can be without reintroducing the old fixed 30s
// rebuild. Provider state and routing revision drive invalidation directly.
const SPEED_EVIDENCE_REVISION_TTL_MS = 5 * 60_000
const SNAPSHOT_CACHE_MAX = 32

export interface SchedulingRevision {
  readonly providers: Record<ProviderID, Provider.Info>
  readonly routingRevision: number
  readonly speedBucket: number
}

export interface CurrentViewInput {
  ruleset: Permission.Ruleset
  projectID: ProjectID
  limit?: number
}

type SnapshotResult = {
  catalog: SubagentModelCatalog.Snapshot
  view: SchedulingView | undefined
  archetypes: ReturnType<typeof resolveArchetypes>
}

type CachedSnapshotSlot = {
  providers: Record<ProviderID, Provider.Info>
  cfg: Config.Info
  routingRevision: number
  telemetryRevision: number
  speedBucket: number
  authFingerprint: string
  nativeKey: string
  deferred: Deferred.Deferred<SnapshotResult, never>
}

export const make = Effect.gen(function* () {
  const provider = yield* Provider.Service
  const config = yield* Config.Service
  const auth = yield* Auth.Service
  const routing = yield* ConfigSubagentRouting.Service
  const snapshotCache = new Map<string, CachedSnapshotSlot>()

  // A transient routing state read failure must not collapse the revision to 0:
  // that would invalidate every cached disclosure for the error window and force
  // a rebuild on recovery. Hold the last successfully read revision instead.
  let lastRoutingRevision = 0
  const readRoutingRevision = Effect.fnUntraced(function* () {
    return yield* routing.get().pipe(
      Effect.map((state) => {
        lastRoutingRevision = state.revision
        return state.revision
      }),
      Effect.catchTag("SubagentRoutingStateFileError", () => Effect.succeed(lastRoutingRevision)),
    )
  })

  const buildSnapshotUncached = Effect.fnUntraced(function* (
    input: CurrentViewInput,
    cfg: Config.Info,
    providers: Record<ProviderID, Provider.Info>,
    auths: Record<string, Auth.Info>,
  ) {
    const catalog = yield* SubagentModelCatalog.withPreferences(
      SubagentModelCatalog.visible(
        SubagentModelCatalog.buildSnapshot({
          providers,
          configuredProviders: cfg.provider,
        }),
        input.ruleset,
      ),
      input.projectID,
      routing,
    )
    const archetypes = resolveArchetypes(cfg.delegation?.scheduling)
    if (cfg.delegation?.scheduling?.enabled === false) return { catalog, view: undefined, archetypes }
    const speedEvidence = yield* SubagentSpeedEvidence.recentSpeedEvidence({ projectID: input.projectID }).pipe(
      Effect.catchCause((cause) => {
        log.warn("speed evidence unavailable; falling back to static speed norms", { cause: Cause.pretty(cause) })
        return Effect.succeed(new Map<string, RouteSpeedEvidence>())
      }),
    )
    const viewInput = {
      routes: catalog.routes,
      config: cfg.delegation?.scheduling,
      authTypes: Object.fromEntries(Object.entries(auths).map(([providerID, info]) => [providerID, info.type])),
      pricing: Object.fromEntries(
        catalog.routes.flatMap((route) => {
          const cost = providers[ProviderID.make(route.providerID)]?.models[ModelID.make(route.modelID)]?.cost
          return cost ? [[route.model, cost]] : []
        }),
      ),
      speedEvidence: Object.fromEntries(speedEvidence),
      topTierDisabledMinSizeClass: cfg.delegation?.scheduling?.topTierDisabledMinSizeClass,
      limit: input.limit,
    }
    // scheduling.view.v1 (reverse mirror: crates/chimera-schedule-core/src/napi.rs).
    // The native arm replaces ONLY this pure compute over the already-resolved
    // plain inputs; the revision cache + Deferred single-flight dedup upstream
    // (tool/registry.ts) stay untouched. Any native miss falls back to the
    // in-tree TS reference arm (CONTRACT.md rules 4/5).
    const native = yield* Effect.promise(() =>
      scheduleViewNative(JSON.stringify({ kind: "buildSchedulingView", input: viewInput })),
    )
    const view = native === null ? buildSchedulingView(viewInput) : (JSON.parse(native) as SchedulingView)
    return { catalog, view, archetypes: view.archetypes }
  })

  const currentSnapshot = Effect.fn("SubagentModelSchedulingRuntime.currentSnapshot")(function* (input: CurrentViewInput) {
    const cfg = yield* config.get()
    const providers = yield* provider.list()
    const routingRevision = yield* readRoutingRevision()
    const speedBucket = Math.floor((yield* Clock.currentTimeMillis) / SPEED_EVIDENCE_REVISION_TTL_MS)
    const telemetryRevision = ModelTelemetry.revision()
    const auths = yield* auth.all().pipe(Effect.catchTag("AuthError", () => Effect.succeed({} as Record<string, Auth.Info>)))
    const authFingerprint = Object.entries(auths)
      .toSorted(([a], [b]) => a.localeCompare(b))
      .map(([providerID, info]) => `${providerID}:${info.type}`)
      .join(",")
    const nativeKey = `${process.env.CHIMERA_SCHEDULING_VIEW_NATIVE ?? ""}:${scheduleDriverEpoch()}`
    const cacheKey = `${input.projectID}\0${input.limit ?? ""}\0${JSON.stringify(input.ruleset)}`

    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const claim = yield* Effect.sync((): { deferred: Deferred.Deferred<SnapshotResult, never>; owner: boolean } => {
          const cached = snapshotCache.get(cacheKey)
          if (
            cached &&
            cached.providers === providers &&
            cached.cfg === cfg &&
            cached.routingRevision === routingRevision &&
            cached.telemetryRevision === telemetryRevision &&
            cached.speedBucket === speedBucket &&
            cached.authFingerprint === authFingerprint &&
            cached.nativeKey === nativeKey
          ) {
            snapshotCache.delete(cacheKey)
            snapshotCache.set(cacheKey, cached)
            return { deferred: cached.deferred, owner: false }
          }
          const deferred = Deferred.makeUnsafe<SnapshotResult, never>()
          const slot: CachedSnapshotSlot = {
            providers,
            cfg,
            routingRevision,
            telemetryRevision,
            speedBucket,
            authFingerprint,
            nativeKey,
            deferred,
          }
          snapshotCache.delete(cacheKey)
          snapshotCache.set(cacheKey, slot)
          while (snapshotCache.size > SNAPSHOT_CACHE_MAX) {
            const oldest = snapshotCache.keys().next()
            if (oldest.done) break
            snapshotCache.delete(oldest.value)
          }
          return { deferred, owner: true }
        })
        if (!claim.owner) return yield* restore(Deferred.await(claim.deferred))
        return yield* buildSnapshotUncached(input, cfg, providers, auths).pipe(
          Effect.onExit((exit) =>
            Effect.sync(() => {
              if (exit._tag === "Failure") {
                const slot = snapshotCache.get(cacheKey)
                if (slot?.deferred === claim.deferred) snapshotCache.delete(cacheKey)
              }
            }).pipe(Effect.flatMap(() => Deferred.done(claim.deferred, exit as Exit.Exit<SnapshotResult, never>))),
          ),
        )
      }),
    )
  })

  const currentRevision = Effect.fn("SubagentModelSchedulingRuntime.currentRevision")(function* () {
    const providers = yield* provider.list()
    const routingRevision = yield* readRoutingRevision()
    const speedBucket = Math.floor((yield* Clock.currentTimeMillis) / SPEED_EVIDENCE_REVISION_TTL_MS)
    return { providers, routingRevision, speedBucket }
  })
  const currentView = Effect.fn("SubagentModelSchedulingRuntime.currentView")(function* (input: CurrentViewInput) {
    return (yield* currentSnapshot(input)).view
  })

  const resolveWorkload = Effect.fn("SubagentModelSchedulingRuntime.resolveWorkload")(function* (
    input: CurrentViewInput & { workload: string; select: boolean },
  ) {
    const snapshot = yield* currentSnapshot(input)
    const view = snapshot.view
    if (!view) {
      if (input.select) return yield* Effect.fail(new Error("Subagent workload scheduling is disabled"))
      const error = validateWorkload(input.workload, snapshot.archetypes)
      if (error) return yield* Effect.fail(error)
      return { view, workload: input.workload, selection: undefined }
    }
    const error = validateWorkload(input.workload, view.archetypes)
    if (error) return yield* Effect.fail(error)
    if (!input.select) return { view, workload: input.workload, selection: undefined }
    const selection = selectionForWorkload(view, input.workload)
    if (selection.error) return yield* Effect.fail(selection.error)
    return { view, workload: input.workload, selection }
  })

  const selectWorkload = Effect.fn("SubagentModelSchedulingRuntime.selectWorkload")(function* (
    input: CurrentViewInput & { workload: string },
  ) {
    const resolved = yield* resolveWorkload({ ...input, select: true })
    return { view: resolved.view, ...resolved.selection! }
  })

  return { currentSnapshot, currentView, currentRevision, resolveWorkload, selectWorkload }
})
