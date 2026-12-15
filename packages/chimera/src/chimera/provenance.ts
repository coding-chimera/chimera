import path from "path"
import fs from "fs"
import { Effect, Exit, Option, Schema } from "effect"
import { ulid } from "ulid"
import * as Log from "@opencode-ai/core/util/log"
import type { Interface as BusInterface } from "@/bus"
import { BusEvent } from "@/bus/bus-event"
import { InstanceState } from "@/effect/instance-state"
import { registerDisposer } from "@/effect/instance-registry"
import type { Tool } from "@/tool/tool"
import { classifyChangeRecord, classifyFileBoundary, collectIncidentRelations, mutationHunks, projectionNodeKey, projectNodeSelection, selectProjectionNodes, type SourceHunk } from "./change-classifier"
import { ProjectionMemo } from "./projection-memo"
import { CodeGraphAdapter } from "./codegraph-adapter"
import { findNearestCodeGraphRoot, getCodeGraphDir, getDatabasePath, isInitialized, type CodeGraphSnapshot, type IndexProgress as CodeGraphIndexProgress, type Node as CodeGraphNode, type SyncResult as CodeGraphSyncResult } from "@/graph"
import { validateProjectPath } from "@/graph/utils"
import { ModelTelemetry } from "@/agent/model-telemetry"
import { Session } from "@/session/session"
import { Config } from "@/config/config"
import { Agent } from "@/agent/agent"
import { Permission } from "@/permission"
import { appendProvenanceRecord, closeStoreConnectionsForRoot, databaseStorePath, readPredesignRuns, readProvenanceRecords, readRecentProvenanceRecords, reapIdleStoreConnections, recordAuditRun, recordOracleResult, writeChangeFacts, type OracleLinkedChange, type OracleStatus, type OracleVerificationKind } from "./store"
import { TOOL_MUTATION_PREDESIGN_REQUIRED } from "./guidance"
import { EditIntentClaims } from "./edit-intent"
import { ReadOnlyPool, type ReadOnlyLease } from "./read-only-pool"
import { busyGraphWriter, closeGraphWriter, drainGraphWriter } from "@/graph/worker"
import { HostFileWatch } from "@/util/host-file-watch"

type ShadowOracleRecorder = (input: {
  projectID: string
  sessionID: string
  oracleID: string
  verificationKind: "test" | "typecheck" | "lint" | "build" | "lsp" | "explicit" | "unknown"
  status: OracleStatus
  trusted: boolean
  occurredAt?: number
  attribution?: ModelTelemetry.ShadowOracleAttribution
}) => Promise<void>

const recordShadowOracle = (ModelTelemetry as typeof ModelTelemetry & { recordShadowOracle?: ShadowOracleRecorder }).recordShadowOracle

const ARTIFACT_SUBDIR = "chimera"
const TOOL_PROVENANCE_FILE = "tool-provenance.jsonl"
const ORACLE_RESULT_FILE = "oracle-results.jsonl"
const TOOL_DEDUPE_WINDOW_MS = 15_000
const EMPTY_GRAPH_RETRY_MS = 2_000
const MISSING_RECONCILE_INTERVAL_MS = 10 * 60 * 1000
// Retry throttle for a FAILED one-shot stale-index rebuild: writer refreshes run
// on every syncing tool open, so a persistently failing indexAll (e.g. the MCP
// daemon holding the cross-process file lock) must not relaunch per tool call.
const STALE_REBUILD_RETRY_MS = 30_000
const GRAPH_DB_GONE_PATTERN = /SQLITE_IOERR|disk I\/O error|unable to open database/i
const graphLog = Log.create({ service: "chimera.provenance" })

function isGraphDataGoneError(error: unknown): boolean {
  return error instanceof Error && GRAPH_DB_GONE_PATTERN.test(error.message)
}

export const ToolMutationRecorded = BusEvent.define(
  "chimera.tool.mutation.recorded",
  Schema.Struct({
    id: Schema.String,
    sessionID: Schema.String,
    messageID: Schema.String,
    callID: Schema.optional(Schema.String),
    toolID: Schema.String,
    projectRoot: Schema.String,
    files: Schema.Array(Schema.String),
    status: Schema.Union([Schema.Literal("success"), Schema.Literal("failure")]),
    beforeRevision: Schema.String,
    afterRevision: Schema.String,
    artifact: Schema.String,
  }),
)

export const GraphReady = BusEvent.define(
  "chimera.graph.ready",
  Schema.Struct({
    projectRoot: Schema.String,
    revision: Schema.String,
    indexedAt: Schema.Number,
    fileCount: Schema.Number,
    nodeCount: Schema.Number,
    edgeCount: Schema.Number,
    source: Schema.String,
    sessionID: Schema.optional(Schema.String),
  }),
)

export interface ToolMutationInput {
  toolID: string
  ctx: Tool.Context
  files: string[]
  bus?: BusInterface
  metadata?: Record<string, unknown> | (() => Record<string, unknown> | undefined)
}

export interface InitProjectGraphInput {
  bus?: BusInterface
  source?: string
  sessionID?: string
  watch?: boolean
  onProgress?: (progress: CodeGraphIndexProgress) => void
}

export interface OpenProjectGraphInput {
  sync?: boolean
  watch?: boolean
  onProgress?: (progress: CodeGraphIndexProgress) => void
  init?: boolean
  readOnly?: boolean
  /** Optional path to another project with an initialized Chimera graph. Cross-project opens are forced read-only (no init, sync, watch, or provenance writes). */
  projectPath?: string
}

export interface MutationPredesignInput {
  toolID: string
  ctx: Tool.Context
  files: string[]
  destructive?: boolean
  multiFile?: boolean
  rename?: boolean
  /** Full tool input of the blocked call, stashed so a later replay can reuse it unchanged. */
  params?: unknown
}

export interface ToolOracleInput {
  kind: "shell" | "lsp"
  toolID: string
  ctx: Tool.Context
  status: OracleStatus
  startedAt?: string
  finishedAt?: string
  verificationKind?: OracleVerificationKind
  trusted?: boolean
  payload: unknown
  maxChanges?: number
}

type MutationPredesignRisk = {
  target: string
  classification: ReturnType<typeof classifyFileBoundary>["classification"]
  highRisk: boolean
}

type MutationPredesignDecision =
  | {
      required: boolean
      allowed: true
      files: ProvenanceFile[]
      risks: MutationPredesignRisk[]
      predesign?: Awaited<ReturnType<typeof readPredesignRuns>>[number]
    }
  | {
      required: boolean
      allowed: false
      /** Which gate held the mutation back: the predesign evidence gate or the advisory edit-intent claim gate. */
      blockedBy: "predesign" | "edit-intent-claim"
      files: ProvenanceFile[]
      risks: MutationPredesignRisk[]
      result: Tool.ExecuteResult
    }

export interface ProvenanceFile {
  absolutePath: string
  graphPath?: string
  insideGraph: boolean
}

export interface ToolMutationRecord {
  schemaVersion: 1
  id: string
  origin?: "tool" | "filesystem" | "git"
  provenanceStrength?: "strong" | "weak"
  actor?: {
    sessionID: string
    messageID: string
    callID?: string
    agent: string
  }
  observer?: {
    id: string
    sessionID?: string
    agent: string
  }
  tool: {
    id: string
    callID?: string
    messageID: string
    sessionID: string
    agent: string
  }
  project: {
    root: string
    worktree: string
    directory: string
  }
  status: "success" | "failure"
  startedAt: string
  finishedAt: string
  graph: {
    before: CodeGraphSnapshot
    after: CodeGraphSnapshot
    sync: CodeGraphSyncResult
  }
  files: ProvenanceFile[]
  metadata?: Record<string, unknown>
}

export interface ProjectGraphState {
  graph: CodeGraphAdapter
  projectRoot: string
  artifact: string
  storePath: string
  /** True when the graph belongs to a different project than the current session. Cross-project states are read-only. */
  crossProject?: boolean
  lastRefreshAttemptAt?: number
  /** Last time the git-tracked missing-file reconcile ran (throttled by MISSING_RECONCILE_INTERVAL_MS). */
  lastMissingReconcileAt?: number
  refreshPromise?: Promise<void>
  /** In-flight one-shot background rebuild of a stale-stamped index (writer opens only). */
  staleRebuildInFlight?: boolean
  /** When the last stale-rebuild attempt was triggered; throttles retries after a failure. */
  staleRebuildLastAttemptAt?: number
  /** Last stale-rebuild attempt; settles (never rejects) once the background indexAll finishes. */
  staleRebuildPromise?: Promise<void>
}

const graphStates = new Map<string, Promise<ProjectGraphState>>()
// (R1 A4) graphStates had no capacity bound: one live connection+watcher per
// project root opened in non-readOnly mode, released only when every directory
// mapped to the root was disposed. Long-lived servers that cycle through many
// projects accumulated handles. The cache is LRU-capped; only roots idle
// beyond GRAPH_STATE_IDLE_EVICT_MS are eviction candidates, so an actively used
// root is never closed underneath its callers. The non-readOnly release path
// keeps its shrink() semantics — this bounds the resident count, not the
// per-use lifecycle.
//
// (B1) The cap alone did not reclaim a handful of long-lived projects: a
// `chimera web` server holding 3 projects stayed under the cap forever, and
// WebUI presence heartbeats keep the owning instances alive, so the instance
// disposer never fires either. The idle sweep now also closes any cached root
// whose graph has been quiet for GRAPH_STATE_IDLE_TTL_MS (default 10 min,
// aligned with InstanceStore's DEFAULT_IDLE_TTL_MS), below the cap. Reopening
// is transparent: the next openProjectGraph call reopens the connection and
// re-arms its watcher, and the sync path reconciles changes missed while idle.
const GRAPH_STATE_CACHE_MAX = 32
const GRAPH_STATE_IDLE_EVICT_MS = 30 * 60 * 1000
const DEFAULT_GRAPH_STATE_IDLE_TTL_MS = 10 * 60 * 1000
const DEFAULT_GRAPH_STATE_IDLE_SWEEP_MS = 60 * 1000
const graphStateLastUsed = new Map<string, number>()
/** In-flight withProjectGraph holds per root; a root in use is never evicted. */
const graphStateInUse = new Map<string, number>()
/**
 * Pooled read-only leases keyed by the state object handed to the caller.
 * Registered by openGraphState's pooled read-only branch and re-registered
 * for openProjectGraph's crossProject copy (a spread of the pooled state).
 */
const readOnlyLeases = new WeakMap<ProjectGraphState, ReadOnlyLease>()

/**
 * Return a read-only state's pooled lease: `ok` (from the Effect exit status)
 * decides return-to-pool vs destroy. A state without a registered lease is
 * closed directly (pre-pooling read-only behavior); writer states must never
 * be passed here — their lifecycle belongs to graphStates.
 */
export function releaseReadOnlyGraph(state: ProjectGraphState, ok: boolean) {
  const lease = readOnlyLeases.get(state)
  if (lease) {
    readOnlyLeases.delete(state)
    lease.release(ok)
    return Promise.resolve()
  }
  return state.graph.close().catch(() => undefined)
}

/** Test seam: the pooled read-only lease registered for a state, if any. */
export function readOnlyLeaseForTest(state: ProjectGraphState) {
  return readOnlyLeases.get(state)
}

function envNumber(names: string[], fallback: number) {
  const raw = names.map((name) => process.env[name]).find((value) => value)
  const parsed = raw ? Number(raw) : fallback
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback
}

/** (B1) Idle-reclaim settings; read per sweep so tests can retune without a reload. */
function graphStateIdleSettings() {
  return {
    idleTtlMs: envNumber(["CHIMERA_GRAPH_STATE_IDLE_TTL_MS"], DEFAULT_GRAPH_STATE_IDLE_TTL_MS),
    sweepMs: envNumber(["CHIMERA_GRAPH_STATE_IDLE_SWEEP_MS"], DEFAULT_GRAPH_STATE_IDLE_SWEEP_MS),
  }
}

function touchGraphState(root: string) {
  graphStateLastUsed.set(root, Date.now())
}

function acquireGraphStateUse(root: string) {
  graphStateInUse.set(root, (graphStateInUse.get(root) ?? 0) + 1)
}

function releaseGraphStateUse(root: string) {
  const next = (graphStateInUse.get(root) ?? 1) - 1
  if (next > 0) graphStateInUse.set(root, next)
  else graphStateInUse.delete(root)
  // The idle clock starts when the operation ends, so a long sync cannot be
  // evicted by a sweep that runs while it is still in flight.
  touchGraphState(root)
}

/**
 * (B1) Whether a resolved state may occupy an idle-reclaim slot. Read-only and
 * cross-project opens are never cached (openGraphState returns them untracked)
 * and must not keep a slot warm, so tracking them would be a no-op at best and
 * would wrongly spare an unrelated writable root at worst.
 */
export function isTrackedGraphState(state: ProjectGraphState, readOnly: boolean) {
  return !readOnly && state.crossProject !== true
}

/** (B1) Mark a tracked state in use for the caller's operation; no-op otherwise. */
export function trackGraphStateUse(state: ProjectGraphState, readOnly: boolean) {
  if (isTrackedGraphState(state, readOnly)) acquireGraphStateUse(state.projectRoot)
}

/** (B1) Release a tracked state's use and restart its idle clock; no-op otherwise. */
export function untrackGraphStateUse(state: ProjectGraphState, readOnly: boolean) {
  if (isTrackedGraphState(state, readOnly)) releaseGraphStateUse(state.projectRoot)
}

async function evictGraphStates(): Promise<number> {
  const now = Date.now()
  const evictions: Promise<void>[] = []
  const { idleTtlMs } = graphStateIdleSettings()
  // Read-only pool idle/maxLifetime reap rides this sweep (no second interval).
  ReadOnlyPool.reapReadOnlyPool(now)
  reapIdleStoreConnections(now)
  // (B1) Idle reclaim below the cap: close roots whose graph has been quiet for
  // the TTL. 0 disables idle reclaim and leaves only the cap ceiling.
  if (idleTtlMs > 0) {
    const idle = [...graphStateLastUsed.entries()]
      .filter(([root, at]) => graphStates.has(root) && (graphStateInUse.get(root) ?? 0) === 0 && now - at >= idleTtlMs)
      .sort((a, b) => a[1] - b[1])
    for (const [root] of idle) {
      graphLog.info("evicting idle graph state", { root, cacheSize: graphStates.size, idleTtlMs })
      evictions.push(closeGraphRoot(root))
    }
  }
  if (graphStates.size <= GRAPH_STATE_CACHE_MAX) {
    await Promise.all(evictions)
    return evictions.length
  }
  const candidates = [...graphStateLastUsed.entries()]
    .filter(([root, at]) => graphStates.has(root) && (graphStateInUse.get(root) ?? 0) === 0 && now - at > GRAPH_STATE_IDLE_EVICT_MS)
    .sort((a, b) => a[1] - b[1])
  if (candidates.length === 0) {
    graphLog.warn("graph state cache over capacity with no idle eviction candidates", {
      cacheSize: graphStates.size,
      capacity: GRAPH_STATE_CACHE_MAX,
    })
    await Promise.all(evictions)
    return evictions.length
  }
  for (const [root] of candidates) {
    // closeGraphRoot removes the entry from graphStates synchronously, so the
    // live size already reflects every eviction pushed so far.
    if (graphStates.size <= GRAPH_STATE_CACHE_MAX) break
    graphLog.warn("evicting idle graph state (cache cap)", { root, cacheSize: graphStates.size })
    evictions.push(closeGraphRoot(root))
  }
  await Promise.all(evictions)
  return evictions.length
}

let graphStateSweepTimer: ReturnType<typeof setInterval> | undefined

/** (B1) Arm the periodic idle sweep once; no-op when already armed or sweepMs is 0. */
function armGraphStateIdleSweep() {
  if (graphStateSweepTimer) return
  const { sweepMs } = graphStateIdleSettings()
  if (sweepMs <= 0) return
  graphStateSweepTimer = setInterval(() => {
    void evictGraphStates().catch(() => undefined)
  }, sweepMs)
  // Housekeeping only: never keep the process alive just for the sweep.
  graphStateSweepTimer.unref?.()
}

/** Test seam (R1 A4): current graph-state cache size. */
export function graphStateCount() {
  return graphStates.size
}

/** Test seam (B1): current in-flight use count for a root (0 when untracked). */
export function graphStateInUseForTest(root: string) {
  return graphStateInUse.get(root) ?? 0
}

/** Test seam (R1 A4): inject a fake state with a backdated last-used time. */
export function injectGraphStateForTest(root: string, state: ProjectGraphState, lastUsedAt: number) {
  graphStates.set(root, Promise.resolve(state))
  graphStateLastUsed.set(root, lastUsedAt)
}

/** Test seam (R1 A4): run one eviction pass and report how many roots were evicted. */
export function evictGraphStatesForTest() {
  return evictGraphStates()
}

/** Test seam: the cached graph-state promise for a root, if present. */
export function graphStateForTest(root: string) {
  return graphStates.get(root)
}

/** Test seam: close and evict one cached graph root (releases handles/watchers). */
export function closeGraphRootForTest(root: string) {
  return closeGraphRoot(root)
}

/** Test seam (B1): run one idle-reclaim pass (the periodic sweep body). */
export function sweepIdleGraphStatesForTest() {
  return evictGraphStates()
}

/** Test seam (B1): arm/disarm the periodic idle sweep. */
export function armGraphStateIdleSweepForTest() {
  armGraphStateIdleSweep()
}

export function disarmGraphStateIdleSweepForTest() {
  if (!graphStateSweepTimer) return
  clearInterval(graphStateSweepTimer)
  graphStateSweepTimer = undefined
}
const graphRootsByDirectory = new Map<string, string>()
const directoriesByGraphRoot = new Map<string, Set<string>>()
const recentToolFiles = new Map<string, number>()
const PREDESIGN_FRESH_WINDOW_MS = 2 * 60 * 60 * 1000

function projectRoot(input: { directory: string; worktree: string }) {
  return input.worktree === "/" ? input.directory : input.worktree
}

/**
 * Resolve an optional cross-project `projectPath` to a graph root.
 *
 * Walks up from the given path to the nearest initialized Chimera graph root
 * (current `.chimera/` or compatible legacy `.codegraph/` data), mirroring the
 * MCP surface. Cross-project access is strictly read-only: callers must not
 * init, sync, watch, sync filePath seeds, or write provenance for it. A path
 * that resolves to the current project root is not treated as cross-project.
 * When no initialized root is found, the resolved path itself is returned so
 * callers can report the uninitialized state for the requested target.
 */
export function resolveProjectGraphTarget(
  projectPath: string | undefined,
  currentRoot: string,
): { root: string; crossProject: boolean } {
  if (!projectPath?.trim()) return { root: currentRoot, crossProject: false }
  const resolved = path.resolve(currentRoot, projectPath.trim())
  if (fs.existsSync(resolved)) {
    const pathError = validateProjectPath(resolved)
    if (pathError) throw new Error(pathError)
  }
  const root = findNearestCodeGraphRoot(resolved) ?? resolved
  if (path.resolve(root) === path.resolve(currentRoot)) return { root: currentRoot, crossProject: false }
  return { root, crossProject: true }
}

function normalizeAbsolute(filePath: string, base: string) {
  return path.resolve(base, filePath)
}

function toProvenanceFile(root: string, filePath: string): ProvenanceFile {
  const absolutePath = path.resolve(filePath)
  const relative = path.relative(root, absolutePath).replaceAll("\\", "/")
  const insideGraph = relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
  return {
    absolutePath,
    graphPath: insideGraph ? relative : undefined,
    insideGraph,
  }
}

function artifactDir(root: string) {
  return path.join(getCodeGraphDir(root), ARTIFACT_SUBDIR)
}

function predesignArtifact(root: string) {
  return path.join(artifactDir(root), "predesign-runs.jsonl")
}

export function toolProvenanceArtifact(root: string) {
  return path.join(artifactDir(root), TOOL_PROVENANCE_FILE)
}

function oracleArtifact(root: string) {
  return path.join(artifactDir(root), ORACLE_RESULT_FILE)
}

function predesignRisk(file: ProvenanceFile) {
  const target = file.graphPath ?? file.absolutePath
  const classification = classifyFileBoundary(target).classification
  const normalizedTarget = target.startsWith("/") ? target : `/${target}`
  const codeSurface = [
    "/src/tool/",
    "/src/session/prompt",
    "/src/session/system",
    "/src/provider/",
    "/src/config/",
    "/src/chimera/",
  ].some((needle) => normalizedTarget.includes(needle))
  const highRisk = ["source", "api_route", "config", "dependency", "generated"].includes(classification) || codeSurface
  return { target, classification, highRisk }
}

function canonicalMutationPath(filePath: string) {
  if (!path.isAbsolute(filePath)) return filePath
  try {
    return fs.realpathSync(filePath).replaceAll("\\", "/")
  } catch {
    return filePath.replaceAll("\\", "/")
  }
}

function freshPredesign(input: { records: Awaited<ReturnType<typeof readPredesignRuns>>; sessionID: string; files: ProvenanceFile[] }) {
  const now = Date.now()
  const targetFiles = new Set(input.files.map((file) => canonicalMutationPath(file.graphPath ?? file.absolutePath)))
  return input.records.find((record) => {
    if (record.sessionID !== input.sessionID) return false
    const createdAt = Date.parse(record.createdAt)
    if (!Number.isFinite(createdAt) || now - createdAt > PREDESIGN_FRESH_WINDOW_MS) return false
    if (record.files.length === 0) return true
    return record.files.some((file) => targetFiles.has(canonicalMutationPath(file)))
  })
}

function stableFiles(root: string, files: string[]) {
  const seen = new Set<string>()
  const result: ProvenanceFile[] = []
  for (const file of files) {
    const item = toProvenanceFile(root, file)
    if (seen.has(item.absolutePath)) continue
    seen.add(item.absolutePath)
    result.push(item)
  }
  return result
}

function safeMetadata(input: ToolMutationInput["metadata"]) {
  const metadata = typeof input === "function" ? input() : input
  if (!metadata) return undefined
  try {
    return JSON.parse(JSON.stringify(metadata)) as Record<string, unknown>
  } catch {
    return { unserializable: true }
  }
}

function metadataString(record: ToolMutationRecord, key: string) {
  const value = record.metadata?.[key]
  return typeof value === "string" ? value : undefined
}

function mutationSessionID(record: ToolMutationRecord) {
  return record.actor?.sessionID ?? record.tool.sessionID
}

function mutationBefore(record: ToolMutationRecord, finishedAt: string) {
  const mutationFinishedAt = Date.parse(record.finishedAt)
  const oracleFinishedAt = Date.parse(finishedAt)
  if (Number.isFinite(mutationFinishedAt) && Number.isFinite(oracleFinishedAt)) return mutationFinishedAt <= oracleFinishedAt
  return record.finishedAt <= finishedAt
}

function oracleLinkedChange(record: ToolMutationRecord): OracleLinkedChange {
  return {
    id: record.id,
    toolID: record.tool.id,
    status: record.status,
    finishedAt: record.finishedAt,
    beforeRevision: record.graph.before.revision,
    afterRevision: record.graph.after.revision,
    files: record.files.map((file) => file.graphPath ?? file.absolutePath),
    changeID: metadataString(record, "changeID"),
  }
}

function linkedOracleChanges(input: { records: ToolMutationRecord[]; root: string; sessionID: string; finishedAt: string; maxChanges: number }) {
  return input.records
    .filter((record) => record.project.root === input.root)
    .filter((record) => mutationSessionID(record) === input.sessionID)
    .filter((record) => mutationBefore(record, input.finishedAt))
    .toSorted((a, b) => a.finishedAt.localeCompare(b.finishedAt) || a.id.localeCompare(b.id))
    .slice(-input.maxChanges)
    .map(oracleLinkedChange)
}

export function countOracleDiagnostics(diagnostics: Record<string, readonly unknown[]>) {
  return Object.values(diagnostics).reduce((sum, items) => sum + items.length, 0)
}

function recentToolKey(root: string, graphPath: string) {
  return `${root}\0${graphPath}`
}

function rememberGraphRoot(directory: string, root: string) {
  const previous = graphRootsByDirectory.get(directory)
  if (previous === root) return
  if (previous) {
    const directories = directoriesByGraphRoot.get(previous)
    directories?.delete(directory)
    if (directories?.size === 0) directoriesByGraphRoot.delete(previous)
  }
  graphRootsByDirectory.set(directory, root)
  const directories = directoriesByGraphRoot.get(root) ?? new Set<string>()
  directories.add(directory)
  directoriesByGraphRoot.set(root, directories)
}

async function closeGraphRoot(root: string) {
  const promise = graphStates.get(root)
  graphStates.delete(root)
  graphStateLastUsed.delete(root)
  for (const key of recentToolFiles.keys()) {
    if (key.startsWith(`${root}\0`)) recentToolFiles.delete(key)
  }
  // The writer worker owns the only read-write handle for this root. Drain
  // its in-flight/queued writes and shut it down BEFORE closing the main
  // (read-only, offload) handle: closing that handle mid-write would pull
  // the database out from under the worker.
  if (busyGraphWriter(root)) await drainGraphWriter(root)
  await closeGraphWriter(root)
  closeStoreConnectionsForRoot(root)
  if (!promise) return
  try {
    const state = await promise
    await state.graph.close()
  } catch {
    // Failed opens have no live watcher/db to close.
  }
}

registerDisposer(async (directory) => {
  const root = graphRootsByDirectory.get(directory)
  if (!root) return
  graphRootsByDirectory.delete(directory)
  const directories = directoriesByGraphRoot.get(root)
  directories?.delete(directory)
  if (directories && directories.size > 0) return
  directoriesByGraphRoot.delete(root)
  await closeGraphRoot(root)
}, "chimera-provenance-graph")

function rememberToolFiles(root: string, files: ProvenanceFile[], now = Date.now()) {
  for (const file of files) {
    if (!file.graphPath) continue
    recentToolFiles.set(recentToolKey(root, file.graphPath), now)
  }
  for (const [key, at] of recentToolFiles) {
    if (now - at > TOOL_DEDUPE_WINDOW_MS) recentToolFiles.delete(key)
  }
}

async function hasRecentToolProvenance(artifact: string, root: string, files: string[], batchStartedAtMs: number) {
  const fileSet = new Set(files)
  const memoryHit = files.some((file) => {
    const at = recentToolFiles.get(recentToolKey(root, file))
    return at !== undefined && batchStartedAtMs - at <= TOOL_DEDUPE_WINDOW_MS
  })
  if (memoryHit) return true

  const records = await readRecentProvenanceRecords(root, artifact, { limit: 20 })
  return records
    .slice(-20)
    .some((record) => {
      if ((record.origin ?? "tool") !== "tool") return false
      if (record.status !== "success") return false
      const finishedAt = Date.parse(record.finishedAt)
      if (!Number.isFinite(finishedAt) || batchStartedAtMs - finishedAt > TOOL_DEDUPE_WINDOW_MS) return false
      return record.files.some((file) => file.graphPath && fileSet.has(file.graphPath))
    })
}

function weakObserver() {
  return {
    id: "codegraph.watch",
    agent: "chimera",
  }
}

function hasIndexedFiles(stats: { fileCount: number }) {
  return stats.fileCount > 0
}

function hasGitMetadata(root: string) {
  return fs.existsSync(path.join(root, ".git"))
}

function uniqueAbsolute(root: string, files: string[]) {
  return [...new Set(files.map((file) => path.join(root, file)))]
}

/**
 * Writer-open stale-extraction catch-up — the runtime-side counterpart of the
 * MCP daemon's `rebuildStaleThenSync` (6d7dd50a5, upstream v1.6.1 #2034 port):
 * when the open database was stamped by an older extractor, trigger a one-shot
 * background `indexAll()` that re-extracts everything and re-stamps the
 * database, so later opens go quiet and the rebuild can never loop.
 *
 * Never blocks the open itself and never rejects: a failed attempt (exception
 * or cross-process file-lock contention, e.g. the MCP daemon rebuilding the
 * same root concurrently) logs, keeps serving the stale content, and a later
 * writer refresh retries after STALE_REBUILD_RETRY_MS. Read-only and
 * cross-project opens never reach this function — the read side stays
 * report-only. Syncing opens queue behind the rebuild through the engine's
 * index mutex (the same net effect as the daemon's catch-up gate) while
 * read-only queries keep serving the existing content. No onProgress is
 * attached, so the background rebuild cannot double-stream progress next to a
 * caller's own refresh progress; both surfaces log exactly one trigger line
 * and one outcome line per attempt through their own channels.
 */
function maybeRebuildStaleIndex(state: ProjectGraphState) {
  if (state.staleRebuildInFlight) return
  const now = Date.now()
  if (state.staleRebuildLastAttemptAt && now - state.staleRebuildLastAttemptAt < STALE_REBUILD_RETRY_MS) return
  const semantics = readExtractionSemantics(state)
  if (!semantics?.needsReindex) return
  state.staleRebuildInFlight = true
  state.staleRebuildLastAttemptAt = now
  graphLog.info("stale extraction stamp on writer open — rebuilding index in the background", {
    root: state.projectRoot,
    storedVersion: semantics.storedVersion,
    currentVersion: semantics.currentVersion,
  })
  state.staleRebuildPromise = state.graph
    .indexAll()
    .then((result) => {
      if (result.success) {
        graphLog.info("rebuilt stale index; extraction semantics stamp is now current", {
          root: state.projectRoot,
          filesIndexed: result.filesIndexed,
          currentVersion: semantics.currentVersion,
        })
        return
      }
      graphLog.warn("stale-index rebuild failed; serving stale content, will retry on a later writer refresh", {
        root: state.projectRoot,
        error: result.errors.find((error) => error.severity === "error")?.message ?? "unknown error",
      })
    })
    .catch((error: unknown) => {
      graphLog.warn("stale-index rebuild failed; serving stale content, will retry on a later writer refresh", {
        root: state.projectRoot,
        error: error instanceof Error ? error.message : String(error),
      })
    })
    .finally(() => {
      state.staleRebuildInFlight = false
    })
}

function readExtractionSemantics(state: ProjectGraphState) {
  try {
    return state.graph.extractionSemanticsStatus()
  } catch (error) {
    graphLog.warn("extraction-semantics stamp check failed; skipping stale-rebuild trigger", {
      root: state.projectRoot,
      error: error instanceof Error ? error.message : String(error),
    })
    return undefined
  }
}

async function refreshProjectGraph(state: ProjectGraphState, onProgress?: (progress: CodeGraphIndexProgress) => void) {
  if (state.refreshPromise) return state.refreshPromise
  // Follow an externally rebuilt database before reading pending/changed
  // files or stats, so a refresh after `rm -rf .chimera && graph init`
  // sees the new file instead of the dead inode.
  try {
    state.graph.reopenIfReplaced()
  } catch {
    // Mid-rebuild: the offloaded write below reports contention and retries.
  }
  // Writer refresh doubles as the retry point for a failed stale-extraction
  // rebuild (the trigger is one-shot per state while in flight).
  maybeRebuildStaleIndex(state)

  const now = Date.now()
  const empty = !hasIndexedFiles(state.graph.stats())
  if (empty && state.lastRefreshAttemptAt && now - state.lastRefreshAttemptAt < EMPTY_GRAPH_RETRY_MS) return

  state.refreshPromise = (async () => {
    try {
      if (empty) {
        state.lastRefreshAttemptAt = now
        await state.graph.sync({ onProgress })
        return
      }

      const pendingFiles = uniqueAbsolute(state.projectRoot, state.graph.pendingFiles().map((file) => file.path))
      if (pendingFiles.length > 0) {
        await state.graph.syncFiles(pendingFiles, { onProgress })
        return
      }

      const gitChangedFiles = hasGitMetadata(state.projectRoot) ? state.graph.changedFiles() : undefined
      const changedFiles = gitChangedFiles
        ? uniqueAbsolute(state.projectRoot, [
            ...gitChangedFiles.added,
            ...gitChangedFiles.modified,
            ...gitChangedFiles.removed,
          ])
        : []
      if (changedFiles.length > 0) {
        await state.graph.syncFiles(changedFiles, { onProgress })
      }

      // Git-tracked files the fast path cannot see: committed with a clean working
      // tree and never indexed, so `git status` reports nothing. Reconcile against
      // git ls-files on a module-level throttle — the fast path above stays cheap
      // while missed files still self-repair within the interval.
      if (!state.lastMissingReconcileAt || now - state.lastMissingReconcileAt >= MISSING_RECONCILE_INTERVAL_MS) {
        state.lastMissingReconcileAt = now
        const missingFiles = state.graph.missingTrackedFiles()
        if (missingFiles.length > 0) {
          await state.graph.syncFiles(uniqueAbsolute(state.projectRoot, missingFiles), { onProgress })
        }
      }
    } catch (error) {
      if (isGraphDataGoneError(error)) {
        graphStates.delete(state.projectRoot)
        graphLog.error("graph refresh failed: graph database is missing or unreadable", {
          root: state.projectRoot,
          error: error instanceof Error ? error.message : String(error),
        })
        throw new Error(
          `Chimera graph data for ${state.projectRoot} is missing or unreadable (${error instanceof Error ? error.message : String(error)}); ` +
          "it was likely removed externally \u2014 re-initialize the graph or run a full re-index before retrying.",
        )
      }
      throw error
    }
  })().finally(() => {
    delete state.refreshPromise
  })

  return state.refreshPromise
}

function syntheticTool(origin: "filesystem" | "git", batchID: string) {
  return {
    id: origin === "git" ? "git_checkout" : "filewatcher",
    messageID: batchID,
    sessionID: "observer",
    agent: "chimera",
  }
}

function startFilesystemWatcher(state: ProjectGraphState) {
  if (state.graph.isWatching()) return

  state.graph.watch({
    autoSync: false,
    includeNonSource: true,
    watchGitHead: true,
    externalFeed: (emit, onFeedClosed) =>
      HostFileWatch.subscribe(state.projectRoot, (evt) => emit(evt.event, evt.file), {
        onRootClosed: onFeedClosed,
      }),
    onBatch: async (batch, api) => {
      if (batch.files.length === 0) return api.sync()

      const hasGitEvent = batch.events.some((event) => event.source === "git")
      if (hasGitEvent) {
        const before = api.snapshot()
        const sync = await api.sync()
        const after = api.snapshot()
        const record: ToolMutationRecord = {
          schemaVersion: 1,
          id: `git:${batch.id}`,
          origin: "git",
          provenanceStrength: "weak",
          observer: weakObserver(),
          tool: syntheticTool("git", batch.id),
          project: {
            root: state.projectRoot,
            worktree: state.projectRoot,
            directory: state.projectRoot,
          },
          status: "success",
          startedAt: new Date(batch.startedAtMs).toISOString(),
          finishedAt: new Date().toISOString(),
          graph: {
            before,
            after,
            sync,
          },
          files: stableFiles(
            state.projectRoot,
            (sync.changedFiles ?? []).map((file) => path.join(state.projectRoot, file.path)),
          ),
          metadata: {
            origin: "git",
            provenance_strength: "weak",
            batchID: batch.id,
            batchSource: batch.source,
            events: batch.events,
          },
        }

        await appendProvenanceRecord(state.projectRoot, state.artifact, record)
        return sync
      }

      const syncFiles = batch.files.map((file) => path.join(state.projectRoot, file))
      const freshnessOnly = await hasRecentToolProvenance(state.artifact, state.projectRoot, batch.files, batch.startedAtMs)
      if (freshnessOnly) return api.syncFiles(syncFiles)

      const before = api.snapshot()
      const sync = await api.syncFiles(syncFiles)
      const after = api.snapshot()
      const finishedAt = new Date().toISOString()
      const record: ToolMutationRecord = {
        schemaVersion: 1,
        id: `filesystem:${batch.id}`,
        origin: "filesystem",
        provenanceStrength: "weak",
        observer: weakObserver(),
        tool: syntheticTool("filesystem", batch.id),
        project: {
          root: state.projectRoot,
          worktree: state.projectRoot,
          directory: state.projectRoot,
        },
        status: "success",
        startedAt: new Date(batch.startedAtMs).toISOString(),
        finishedAt,
        graph: {
          before,
          after,
          sync,
        },
        files: stableFiles(
          state.projectRoot,
          batch.files.map((file) => path.join(state.projectRoot, file)),
        ),
        metadata: {
          origin: "filesystem",
          provenance_strength: "weak",
          batchID: batch.id,
          batchSource: batch.source,
          events: batch.events,
        },
      }

      await appendProvenanceRecord(state.projectRoot, state.artifact, record)
      return sync
    },
  })
}

function openGraphState(
  root: string,
  options: { init?: boolean; readOnly?: boolean; watch?: boolean; onProgress?: (progress: CodeGraphIndexProgress) => void } = {},
): Promise<ProjectGraphState> {
  // Read-only opens go through the pool (tarn/sqlx-shaped, see
  // read-only-pool.ts): one warm connection per root instead of a fresh
  // SQLite connection per graph HTTP request or read-only tool open. The
  // lease is stashed keyed by the returned state; withProjectGraph's release
  // callback returns it keyed by exit status. Boundary: a caller that
  // bypasses withProjectGraph must release via releaseReadOnlyGraph itself,
  // or the pooled entry stays pinned in-use — openProjectGraphForTool does,
  // and the MCP/CLI read-only opens inside src/graph/ stay unpooled.
  if (options.readOnly) {
    return ReadOnlyPool.acquire(root, () =>
      CodeGraphAdapter.open(root, {
        init: false,
        index: false,
        sync: false,
        readOnly: true,
        cacheSizeMB: ReadOnlyPool.readOnlyCacheSizeMB(),
        onProgress: options.onProgress,
      }).then((graph) => ({
        graph,
        projectRoot: root,
        artifact: toolProvenanceArtifact(root),
        storePath: databaseStorePath(root),
      })),
    ).then((lease) => {
      readOnlyLeases.set(lease.state, lease)
      return lease.state
    })
  }
  const cached = graphStates.get(root)
  if (cached) {
    // A cached handle keeps working against an unlinked sqlite file, so requests
    // against externally-removed graph data (e.g. rm -rf .chimera) surface
    // SQLITE_IOERR with a handle that never refreshes. Convert that into a cache
    // eviction and rebuild through the normal open path.
    if (!fs.existsSync(getDatabasePath(root))) {
      graphStates.delete(root)
      graphStateLastUsed.delete(root)
      graphLog.error("evicting cached graph state: graph database is missing", {
        root,
        databasePath: getDatabasePath(root),
      })
    } else {
      if (options.watch) cached.then(startFilesystemWatcher).catch(() => undefined)
      touchGraphState(root)
      return cached
    }
  }

  const init = options.init ?? false
  const promise = CodeGraphAdapter.open(root, {
    init,
    index: init,
    sync: false,
    readOnly: options.readOnly,
    // Current-project writer open: the worker performs migrations/repair/WAL
    // heal, and this main handle stays read-only with writes offloaded.
    offload: true,
    onProgress: options.onProgress,
  }).then((graph) => {
    const state: ProjectGraphState = {
      graph,
      projectRoot: root,
      artifact: toolProvenanceArtifact(root),
      storePath: databaseStorePath(root),
    }
    if (!options.readOnly) {
      // Writer open is the runtime's stale-extraction rebuild point (daemon
      // counterpart: MCPEngine.catchUpSync). Read-only opens stay report-only.
      maybeRebuildStaleIndex(state)
    }
    if (options.watch && !options.readOnly) startFilesystemWatcher(state)
    return state
  })
  if (options.readOnly) return promise
  const tracked = promise.catch((error) => {
    graphStates.delete(root)
    graphStateLastUsed.delete(root)
    if (isGraphDataGoneError(error)) {
      graphLog.error("graph open failed: graph database is missing or unreadable", {
        root,
        error: error instanceof Error ? error.message : String(error),
      })
      throw new Error(
        `Chimera graph database for ${root} is missing or unreadable (${error instanceof Error ? error.message : String(error)}); ` +
        "if the graph data was deleted externally, re-initialize it or run a full re-index before retrying.",
      )
    }
    throw error
  })
  graphStates.set(root, tracked)
  touchGraphState(root)
  void evictGraphStates().catch(() => undefined)
  armGraphStateIdleSweep()
  return tracked
}

export const recordToolOracle = Effect.fn("Chimera.recordToolOracle")(function* (input: ToolOracleInput) {
  const instance = yield* InstanceState.context
  const root = projectRoot(instance)
  const finishedAt = input.finishedAt ?? new Date().toISOString()
  const maxChanges = Math.max(1, Math.min(100, Math.floor(input.maxChanges ?? 20)))
  const records = yield* Effect.promise(() => readRecentProvenanceRecords(root, toolProvenanceArtifact(root), { sessionID: input.ctx.sessionID, finishedBefore: finishedAt, limit: maxChanges }))
  const linkedChanges = linkedOracleChanges({ records, root, sessionID: input.ctx.sessionID, finishedAt, maxChanges })
  const record = yield* Effect.promise(() =>
    recordOracleResult(root, oracleArtifact(root), {
      kind: input.kind,
      status: input.status,
      tool: {
        id: input.toolID,
        callID: input.ctx.callID,
        messageID: input.ctx.messageID,
        sessionID: input.ctx.sessionID,
        agent: input.ctx.agent,
      },
      project: {
        root,
        worktree: instance.worktree,
        directory: instance.directory,
      },
      startedAt: input.startedAt,
      finishedAt,
      linkWindow: {
        source: "same_session_preceding_mutations",
        sessionID: input.ctx.sessionID,
        projectRoot: root,
        finishedBefore: finishedAt,
        maxChanges,
      },
      linkedChanges,
      verificationKind: input.verificationKind,
      trusted: input.trusted,
      payload: input.payload,
    }),
  )

  if (!recordShadowOracle) return record
  const session = Option.getOrUndefined(yield* Effect.serviceOption(Session.Service))
  if (!session) return record
  const projectID = yield* session.get(input.ctx.sessionID).pipe(
    Effect.map((info) => info.projectID),
    Effect.orElseSucceed(() => undefined),
  )
  if (!projectID || projectID !== instance.project.id) return record

  const verificationKind = record.verificationKind === "unclassified_shell" ? "unknown" : (record.verificationKind ?? "unknown")
  const occurredAt = Date.parse(record.finishedAt)
  const attribution = (() => {
    try {
      return ModelTelemetry.getShadowOracleAttribution({ projectID, sessionID: input.ctx.sessionID })
    } catch {
      return undefined
    }
  })()
  if (!attribution) return record
  void recordShadowOracle({
    projectID,
    sessionID: input.ctx.sessionID,
    oracleID: record.id,
    attribution,
    verificationKind,
    status: record.status,
    trusted: record.trusted ?? false,
    ...(Number.isFinite(occurredAt) ? { occurredAt } : {}),
  }).catch(() => undefined)
  return record
})

function readFileNodes(graph: Pick<CodeGraphAdapter, "nodesInFile">, files: ProvenanceFile[]) {
  return new Map(files.flatMap((file) =>
    file.graphPath ? [[file.graphPath, graph.nodesInFile(file.graphPath)] as const] : [],
  ))
}

/** One node per file is enough to warm the revision-scoped projection cache. */
function warmProjectionNodes(nodesByFile: ReadonlyMap<string, readonly CodeGraphNode[]>) {
  return [...nodesByFile.values()].flatMap((nodes) => {
    const container = nodes.find((node) => node.kind === "file" || node.kind === "module")
    return container ? [container] : nodes.slice(0, 1)
  })
}

type ProjectionPhase = "old" | "new"

/** Changed-line ranges for the requested sides of a file's hunks. */
function projectionRanges(hunks: readonly SourceHunk[] | undefined, phases: readonly ProjectionPhase[]) {
  if (!hunks) return undefined
  return hunks.flatMap((hunk) =>
    phases.flatMap((phase) => {
      const range = phase === "old" ? hunk.oldRange : hunk.newRange
      return range ? [range] : []
    }),
  )
}

function projectionSelection(
  nodesByFile: ReadonlyMap<string, readonly CodeGraphNode[]>,
  files: ProvenanceFile[],
  hunksByFile: ReadonlyMap<string, readonly SourceHunk[]>,
  phases: readonly ProjectionPhase[],
  counterpartKeys?: ReadonlySet<string>,
): CodeGraphNode[] {
  return files.flatMap((file) => {
    if (!file.graphPath) return []
    return selectProjectionNodes(nodesByFile.get(file.graphPath) ?? [], {
      ranges: projectionRanges(hunksByFile.get(file.graphPath), phases),
      counterpartKeys,
    })
  })
}

export function trackToolMutation<A, E, R>(
  input: ToolMutationInput,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return Effect.gen(function* () {
    const instance = yield* InstanceState.context
    const root = projectRoot(instance)
    if (!isInitialized(root)) return yield* effect
    const s = yield* Effect.promise(() => openGraphState(root, { init: false, watch: false })).pipe(Effect.orDie)
    const startedAt = new Date().toISOString()
    const files = stableFiles(
      s.projectRoot,
      input.files.map((file) => normalizeAbsolute(file, instance.directory)),
    )
    rememberToolFiles(s.projectRoot, files)
    const syncFiles = files.filter((file) => file.insideGraph).map((file) => file.absolutePath)
    const before = s.graph.snapshot()
    // One memo per tool-call, keyed by graph revision inside projectNodeWithMemo:
    // before/after phases never reuse a frozen object across a sync.
    const memo = new ProjectionMemo()
    // Read pre-edit node rows and warm the revision-scoped projection cache
    // with one node per file: the effect rewrites source on disk, so the
    // before projection must serve cached pre-edit text, file rows, and
    // override sets instead of re-reading after the effect.
    const beforeNodesByFile = readFileNodes(s.graph, files)
    // Pin the pre-edit source of every changed file for the before revision.
    // The effect rewrites source on disk and the before projection runs after
    // it, so the retention budget must not drop these entries: a dropped entry
    // would be re-read post-edit and silently corrupt the before evidence.
    // The pin lives only for this before phase (Effect.ensuring releases it
    // even on interruption/failure); revision eviction is the fallback.
    const pinnedPaths = files.flatMap((file) => (file.graphPath ? [file.graphPath] : []))
    s.graph.pinProjectionSources(before.revision, pinnedPaths)
    const { exit, metadata, hunksByFile, beforeKeys, beforeNodes, beforeRelations } = yield* Effect.gen(function* () {
      projectNodeSelection(s.graph, warmProjectionNodes(beforeNodesByFile), before, memo)
      const exit = yield* effect.pipe(Effect.exit)
      // Tool metadata may be a thunk computed inside the effect (edit builds
      // its diff there); evaluate it once after the effect and reuse it below.
      const metadata = safeMetadata(input.metadata)
      const hunksByFile = mutationHunks({ metadata, projectRoot: s.projectRoot, files })
      // Only hunk-hit nodes are projected. Before nodes are selected by both the
      // old and new sides: a pure insertion has no old range, and every after-side
      // counterpart needs its before projection (and relations) captured before
      // the sync. File/module containers keep file-level facts intact.
      const beforeInitial = projectionSelection(beforeNodesByFile, files, hunksByFile, ["old", "new"])
      const beforeKeys = new Set(beforeInitial.map(projectionNodeKey))
      const beforeNodes = projectNodeSelection(s.graph, beforeInitial, before, memo)
      const beforeRelations = collectIncidentRelations(s.graph, beforeNodes, before)
      return { exit, metadata, hunksByFile, beforeKeys, beforeNodes, beforeRelations }
    }).pipe(Effect.ensuring(Effect.sync(() => s.graph.unpinProjectionSources(before.revision, pinnedPaths))))
    const sync = yield* Effect.promise(() => s.graph.syncFiles(syncFiles)).pipe(Effect.orDie)
    const after = s.graph.snapshot()
    const afterNodesByFile = readFileNodes(s.graph, files)
    const afterNodes = projectNodeSelection(
      s.graph,
      projectionSelection(afterNodesByFile, files, hunksByFile, ["new"], beforeKeys),
      after,
      memo,
    )
    const afterRelations = collectIncidentRelations(s.graph, afterNodes, after)
    const finishedAt = new Date().toISOString()
    const record: ToolMutationRecord = {
      schemaVersion: 1,
      id: `${input.ctx.sessionID}:${input.ctx.messageID}:${input.ctx.callID ?? input.toolID}:${Date.now()}`,
      origin: "tool",
      provenanceStrength: "strong",
      actor: {
        sessionID: input.ctx.sessionID,
        messageID: input.ctx.messageID,
        callID: input.ctx.callID,
        agent: input.ctx.agent,
      },
      tool: {
        id: input.toolID,
        callID: input.ctx.callID,
        messageID: input.ctx.messageID,
        sessionID: input.ctx.sessionID,
        agent: input.ctx.agent,
      },
      project: {
        root: s.projectRoot,
        worktree: instance.worktree,
        directory: instance.directory,
      },
      status: Exit.isSuccess(exit) ? "success" : "failure",
      startedAt,
      finishedAt,
      graph: {
        before,
        after,
        sync,
      },
      files,
      metadata,
    }

    yield* Effect.promise(() => appendProvenanceRecord(s.projectRoot, s.artifact, record)).pipe(Effect.orDie)
    const facts = Exit.isSuccess(exit) ? classifyChangeRecord({ record, beforeNodes, afterNodes, beforeRelations, afterRelations }) : []
    if (Exit.isSuccess(exit)) {
      yield* Effect.promise(() => writeChangeFacts(s.projectRoot, facts)).pipe(Effect.orDie)
    }
    // Audit evidence is recorded here rather than by a model ritual call: the
    // classification inputs already exist, and the closeout gate keys on the
    // provenanceID. Bench evidence: 27/27 model-invoked audit_recent runs had
    // zero follow-up actions, so the call was tax, not verification.
    yield* Effect.promise(() =>
      recordAuditRun(s.projectRoot, {
        source: "track-tool-mutation",
        provenanceID: record.id,
        changedFiles: files.map((file) => file.graphPath ?? file.absolutePath),
        snapshotRevision: after.revision,
        seedNodes: [],
        obligations: [],
        payload: { auto: true, status: record.status, changeFacts: facts.length },
      }),
    ).pipe(Effect.orDie)
    rememberToolFiles(s.projectRoot, files)
    if (input.bus) {
      yield* input.bus.publish(ToolMutationRecorded, {
        id: record.id,
        sessionID: record.tool.sessionID,
        messageID: record.tool.messageID,
        callID: record.tool.callID,
        toolID: record.tool.id,
        projectRoot: record.project.root,
        files: record.files.map((file) => file.graphPath ?? file.absolutePath),
        status: record.status,
        beforeRevision: record.graph.before.revision,
        afterRevision: record.graph.after.revision,
        artifact: s.artifact,
      })
    }

    if (Exit.isSuccess(exit)) return exit.value
    return yield* Effect.failCause(exit.cause)
  })
}

const PREDESIGN_TOOL_ID = "chimera_predesign"

/**
 * Whether the acting agent can actually call chimera_predesign. Requiring a
 * predesign from an agent denied the tool deadlocks the session: every risky
 * edit is blocked with no way to satisfy the gate (bench-observed: a denied
 * arm accumulated 9 blocked edits and produced an empty diff). The
 * authoritative signal is the per-request visibility snapshot computed in
 * resolveTools (session/prompt.ts) and carried on ctx.extra — Config/Agent
 * services are not reliably visible in tool-execution fibers. Service lookups
 * remain as a fallback; total unavailability degrades to "available"
 * (current gating behavior).
 */
const predesignToolAvailable = Effect.fnUntraced(function* (ctx: Tool.Context) {
  if (ctx.extra?.["chimeraPredesignAvailable"] === false) return false
  const config = yield* Effect.serviceOption(Config.Service)
  if (Option.isSome(config)) {
    const info = yield* config.value.get().pipe(Effect.option)
    if (Option.isSome(info) && info.value.tools?.[PREDESIGN_TOOL_ID] === false) return false
  }
  const agents = yield* Effect.serviceOption(Agent.Service)
  if (Option.isSome(agents)) {
    const agent = yield* agents.value.get(ctx.agent).pipe(Effect.option)
    if (Option.isSome(agent) && Permission.disabled([PREDESIGN_TOOL_ID], agent.value.permission).has(PREDESIGN_TOOL_ID)) return false
  }
  return true
})

const BLOCKED_MUTATION_LIMIT = 100

type BlockedMutation = { toolID: string; params: unknown }

// Process-local stash of inputs blocked by the mutation gate, keyed by
// `${sessionID}:${replayKey}`. A later call with replay="<key>" reuses the
// stashed input instead of regenerating it. Bounded so a long session cannot
// grow it without limit; the oldest entry is evicted first.
const blockedMutations = new Map<string, BlockedMutation>()

export function stashBlockedMutation(input: { sessionID: string; toolID: string; params: unknown }): string {
  const replayKey = `rpl_${ulid()}`
  blockedMutations.set(`${input.sessionID}:${replayKey}`, { toolID: input.toolID, params: input.params })
  if (blockedMutations.size > BLOCKED_MUTATION_LIMIT) {
    const oldest = blockedMutations.keys().next().value
    if (oldest !== undefined) blockedMutations.delete(oldest)
  }
  return replayKey
}

// Single-use lookup: a hit removes the entry. A missing key, a different
// session, or a different toolID all resolve to undefined without consuming a
// mismatched entry (so the owning tool can still replay it).
export function resolveBlockedMutation(input: { sessionID: string; toolID: string; key: string }): unknown | undefined {
  const mapKey = `${input.sessionID}:${input.key}`
  const entry = blockedMutations.get(mapKey)
  if (!entry || entry.toolID !== input.toolID) return undefined
  blockedMutations.delete(mapKey)
  return entry.params
}

function replayStashNotice(key: string): string {
  return `Your blocked input was stashed (replay key: ${key}). After satisfying the gate (record chimera_predesign for a pre-design block, or wait for the edit-intent claim release), re-call this tool with replay: "${key}" to reuse the stashed input unchanged instead of regenerating it. If the evidence changes what you want to write, ignore replay and re-issue the full call.`
}

function withReplayStash(result: Tool.ExecuteResult, input: MutationPredesignInput): Tool.ExecuteResult {
  if (input.params === undefined) return result
  const replayKey = stashBlockedMutation({ sessionID: input.ctx.sessionID, toolID: input.toolID, params: input.params })
  return {
    ...result,
    output: `${result.output}\n\n${replayStashNotice(replayKey)}`,
    metadata: { ...result.metadata, replayKey },
  }
}

export const requirePredesignForMutation: (input: MutationPredesignInput) => Effect.Effect<MutationPredesignDecision> = Effect.fn(
  "Chimera.requirePredesignForMutation",
)(function* (input: MutationPredesignInput) {
  const instance = yield* InstanceState.context
  const root = projectRoot(instance)
  const files = stableFiles(
    root,
    input.files.map((file) => normalizeAbsolute(file, instance.directory)),
  )
  const risks = files.map(predesignRisk)
  const risky = risks.filter((risk) => risk.highRisk)
  const destructiveRisk = Boolean(input.destructive || input.rename || input.multiFile) && risky.length > 0
  const required = risky.length > 0 || destructiveRisk
  // Advisory edit-intent claims gate every declared file regardless of risk
  // classification, predesign availability, and graph initialization:
  // coordination state lives in the project store (lazily created by the
  // predesign flow) and is enforced even when the graph was never
  // initialized; a blocked session queues as a waiter so the holder's
  // release wakes it (L2 inject channel).
  const claimConflicts = yield* EditIntentClaims.checkMutation({
    projectRoot: root,
    sessionID: input.ctx.sessionID,
    toolID: input.toolID,
    files,
  })
  if (claimConflicts.length > 0) {
    return {
      required,
      allowed: false as const,
      blockedBy: "edit-intent-claim" as const,
      files,
      risks,
      result: withReplayStash(EditIntentClaims.blockedResult({ toolID: input.toolID, conflicts: claimConflicts }), input),
    }
  }
  // The predesign-evidence ceremony stays graph-gated: without an
  // initialized graph there is no impact evidence to demand and mutation
  // provenance tracking is inactive, so the risky-mutation requirement
  // degrades off (claims enforcement above is unaffected).
  if (!isInitialized(root)) return { required: false, allowed: true as const, files, risks }
  if (!required) return { required, allowed: true as const, files, risks }
  if (!(yield* predesignToolAvailable(input.ctx))) return { required: false, allowed: true as const, files, risks }

  const records = yield* Effect.promise(() =>
    readPredesignRuns(root, predesignArtifact(root), { sessionID: input.ctx.sessionID, limit: 20 }),
  ).pipe(Effect.orDie)
  const match = freshPredesign({ records, sessionID: input.ctx.sessionID, files })
  if (match) return { required, allowed: true as const, files, risks, predesign: match }

  const output = [
    TOOL_MUTATION_PREDESIGN_REQUIRED,
    "",
    "Risk surface:",
    ...risky.map((risk) => `- ${risk.target}: ${risk.classification}`),
  ].join("\n")
  return {
    required,
    allowed: false as const,
    blockedBy: "predesign" as const,
    files,
    risks,
    result: withReplayStash(
      {
        title: "Chimera pre-design required",
        output,
        metadata: {
          chimeraPredesignRequired: true,
          toolID: input.toolID,
          files: files.map((file) => file.graphPath ?? file.absolutePath),
          risks,
        },
      },
      input,
    ),
  }
})

export const initProjectGraph = Effect.fn("Chimera.initProjectGraph")(function* (input: InitProjectGraphInput = {}) {
  const s = yield* openProjectGraph({ init: true, sync: true, watch: input.watch ?? true, onProgress: input.onProgress })
  const snapshot = s.graph.snapshot()
  if (input.bus) {
    yield* input.bus.publish(GraphReady, {
      projectRoot: s.projectRoot,
      revision: snapshot.revision,
      indexedAt: snapshot.indexedAt,
      fileCount: snapshot.fileCount,
      nodeCount: snapshot.nodeCount,
      edgeCount: snapshot.edgeCount,
      source: input.source ?? "project.init",
      sessionID: input.sessionID,
    })
  }
  return snapshot
})

export const openProjectGraph = Effect.fn("Chimera.openProjectGraph")(function* (input: OpenProjectGraphInput = {}) {
  const instance = yield* InstanceState.context
  const currentRoot = projectRoot(instance)
  const target = resolveProjectGraphTarget(input.projectPath, currentRoot)
  if (target.crossProject && !isInitialized(target.root)) {
    throw new Error(
      `Chimera graph is not initialized in ${target.root}. ` +
        "Tell the user to run 'chimera graph init' and then 'chimera graph index' in that project " +
        "(indexing large repositories can take a long time); never initialize another project's graph from this session.",
    )
  }
  if (!target.crossProject) yield* Effect.sync(() => rememberGraphRoot(instance.directory, target.root))
  const readOnly = input.readOnly || target.crossProject
  // (B1) Acquire the in-use guard for the resolved root BEFORE opening. The
  // open — and the optional sync below — can exceed the idle TTL (a first
  // index of a large repo), and openProjectGraph returns before the caller's
  // own use begins. Callers that hold the state beyond this call
  // (withProjectGraph, openProjectGraphForTool) extend the protection with
  // their own track/untrack around their use; the brief handoff gap is covered
  // by the release's fresh idle clock. Read-only and cross-project opens are
  // untracked (readOnly already folds in crossProject).
  const tracked = !readOnly
  if (tracked) yield* Effect.sync(() => acquireGraphStateUse(target.root))
  return yield* Effect.gen(function* () {
    const s = yield* Effect.promise(() =>
      openGraphState(target.root, {
        init: target.crossProject ? false : input.init,
        readOnly,
        watch: target.crossProject ? false : (input.watch ?? !readOnly),
        onProgress: input.onProgress,
      }),
    ).pipe(Effect.orDie)
    if (input.sync && !readOnly) yield* Effect.promise(() => refreshProjectGraph(s, input.onProgress)).pipe(Effect.orDie)
    if (!target.crossProject) return s
    const crossState = { ...s, crossProject: true }
    // The spread copies a pooled read-only state; re-register the lease for
    // the caller-visible object so withProjectGraph's release finds it.
    const lease = readOnlyLeases.get(s)
    if (lease) readOnlyLeases.set(crossState, lease)
    return crossState
  }).pipe(
    Effect.ensuring(Effect.sync(() => {
      if (tracked) releaseGraphStateUse(target.root)
    })),
  )
})

export function withProjectGraph<A, E, R>(
  input: OpenProjectGraphInput,
  use: (state: ProjectGraphState) => Effect.Effect<A, E, R>,
) {
  const readOnly = input.readOnly === true
  return Effect.acquireUseRelease(
    openProjectGraph(input).pipe(
      Effect.tap((state) => Effect.sync(() => trackGraphStateUse(state, readOnly))),
    ),
    use,
    (state, exit) =>
      Effect.sync(() => untrackGraphStateUse(state, readOnly)).pipe(
        Effect.andThen(
          // Cross-project opens are forced read-only inside openProjectGraph; key the
          // release off the resolved state so those connections return to the
          // read-only pool on success and are destroyed on failure, not shrunk.
          readOnly || state.crossProject === true
            ? Effect.promise(() => releaseReadOnlyGraph(state, Exit.isSuccess(exit))).pipe(Effect.ignore)
            : Effect.sync(() => state.graph.shrink()),
        ),
      ),
  )
}

export * as Chimera from "./provenance"
