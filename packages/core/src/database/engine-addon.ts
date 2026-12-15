/**
 * Shared single-engine SQLite bridge adapter for `@opencode-ai/core`.
 *
 * Shares the process-wide `chimera.sqlite.engine.v1` singleton slot with
 * `packages/chimera/src/sqlite-engine/addon.ts` so `chimera-v2.db` executes
 * inside the exact same bundled rusqlite instance (`chimera-session-data.node`)
 * as `chimera.db`, `.chimera/codegraph.db`, and `.chimera/audit_1.db`.
 */
import fs from "fs"
import { createRequire } from "module"
import path from "path"

export type CoreSqliteEngineMode = "native" | "ts"

interface EngineState {
  addon: unknown | undefined
  addonPath: string | undefined
  mode: CoreSqliteEngineMode | undefined
  epoch: number
}

interface SqliteBridgeHandle {}

interface CoreBridgeAddon {
  contractInfo?: () => { abiMajor?: number }
  sqliteBridgeContractInfo?: () => { abiVersion?: number; capabilities?: string[] }
  sqliteBridgeOpen?: (path: string) => SqliteBridgeHandle
  sqliteBridgeOpenWithFlags?: (path: string, readOnly: boolean, create: boolean) => SqliteBridgeHandle
  sqliteBridgePrepareCheck?: (handle: SqliteBridgeHandle, sql: string) => void
  sqliteBridgeExec?: (handle: SqliteBridgeHandle, sql: string) => void
  sqliteBridgeRun?: (
    handle: SqliteBridgeHandle,
    sql: string,
    params: unknown[],
  ) => { changes: number; lastInsertRowid: number | bigint }
  sqliteBridgeGet?: (handle: SqliteBridgeHandle, sql: string, params: unknown[]) => Record<string, unknown> | null
  sqliteBridgeGetBigint?: (handle: SqliteBridgeHandle, sql: string, params: unknown[]) => Record<string, unknown> | null
  sqliteBridgeAll?: (handle: SqliteBridgeHandle, sql: string, params: unknown[]) => Record<string, unknown>[]
  sqliteBridgeAllBigint?: (handle: SqliteBridgeHandle, sql: string, params: unknown[]) => Record<string, unknown>[]
  sqliteBridgeValues?: (handle: SqliteBridgeHandle, sql: string, params: unknown[]) => unknown[][]
  sqliteBridgeValuesBigint?: (handle: SqliteBridgeHandle, sql: string, params: unknown[]) => unknown[][]
  sqliteBridgeTransactionBegin?: (handle: SqliteBridgeHandle, behavior: string) => void
  sqliteBridgeTransactionCommit?: (handle: SqliteBridgeHandle) => void
  sqliteBridgeTransactionRollback?: (handle: SqliteBridgeHandle) => void
  sqliteBridgeInTransaction?: (handle: SqliteBridgeHandle) => boolean
  sqliteBridgePragma?: (handle: SqliteBridgeHandle, pragma: string) => Record<string, unknown> | null | undefined
  sqliteBridgeClose?: (handle: SqliteBridgeHandle) => void
  sqliteBridgeAcquireEpochLock?: (dbPath: string) => void
}

const LINUX_OVERLAYFS_MAGIC = 0x794c7630
const LINUX_NETWORK_FS_MAGICS = new Set<number>([
  0x6969, 0x517b, 0xfe534d42, 0xff534d42, 0x65735546, 0x65735543, 0x01021997,
  0x00c36400, 0x0bd00bd0, 0x47504653, 0x19830326, 0x564c, 0x73736866,
  0x786f4256, 0x61756673,
])

export function classifyCoreSqliteFilesystem(
  dbPath: string,
  options?: { platform?: NodeJS.Platform; statfs?: (dir: string) => { type?: number | bigint } },
): { journalMode: "WAL" | "TRUNCATE"; allowMmap: boolean } {
  if (!dbPath || dbPath === ":memory:" || dbPath.startsWith("file::memory:")) {
    return { journalMode: "WAL", allowMmap: true }
  }
  if (process.env.CHIMERA_SQLITE_FS_POLICY?.toLowerCase() === "default") {
    return { journalMode: "WAL", allowMmap: true }
  }
  const platform = options?.platform ?? process.platform
  if (platform !== "linux") return { journalMode: "WAL", allowMmap: true }
  let dir: string | null = path.dirname(path.resolve(dbPath))
  while (dir && !options?.statfs && !fs.existsSync(dir)) {
    const parent = path.dirname(dir)
    if (parent === dir) {
      dir = null
      break
    }
    dir = parent
  }
  if (!dir) return { journalMode: "WAL", allowMmap: true }
  try {
    const stat = (options?.statfs ?? ((target: string) => fs.statfsSync(target)))(dir)
    if (stat.type === undefined) return { journalMode: "WAL", allowMmap: true }
    const unsigned = Number(BigInt(stat.type) & 0xffffffffn) >>> 0
    if (unsigned === LINUX_OVERLAYFS_MAGIC) return { journalMode: "WAL", allowMmap: false }
    if (LINUX_NETWORK_FS_MAGICS.has(unsigned)) return { journalMode: "TRUNCATE", allowMmap: false }
  } catch {
    return { journalMode: "WAL", allowMmap: true }
  }
  return { journalMode: "WAL", allowMmap: true }
}

const TOP_LEVEL_ROLLBACK_RE = /^\s*rollback(?:\s*;?\s*|\s+transaction\s*;?\s*)$/i

const ENGINE_SLOT = Symbol.for("chimera.sqlite.engine.v1")

function getState(): EngineState {
  const host = globalThis as Record<symbol, EngineState | undefined>
  const existing = host[ENGINE_SLOT]
  if (existing) return existing
  const created: EngineState = { addon: undefined, addonPath: undefined, mode: undefined, epoch: 0 }
  host[ENGINE_SLOT] = created
  return created
}

function artifacts(directory: string): string[] {
  const library = process.platform === "darwin" ? "dylib" : process.platform === "win32" ? "dll" : "so"
  return [
    path.join(directory, "prebuilds", `${process.platform}-${process.arch}`, "chimera-session-data.node"),
    path.join(directory, "target", "debug", `libchimera_session_data.${library}`),
    path.join(directory, "target", "release", `libchimera_session_data.${library}`),
  ]
}

function candidatePaths(): string[] {
  const repoFromModule = path.resolve(import.meta.dirname, "../../../..")
  return [
    path.join(path.dirname(process.execPath), "session-data", "chimera-session-data.node"),
    ...artifacts(path.join(process.cwd(), "chimera-session-data")),
    ...artifacts(path.join(process.cwd(), "..", "..", "chimera-session-data")),
    ...artifacts(path.join(repoFromModule, "chimera-session-data")),
  ]
}

export function loadCoreSqliteEngineAddon(): unknown | null {
  if (process.env.CHIMERA_SESSION_DATA_PLANE === "0") return null
  const state = getState()
  if (state.addon !== undefined) return state.addon

  const req = createRequire(import.meta.url)
  const explicit = process.env.CHIMERA_SESSION_DATA_PLANE_PATH
  const rawCandidates = explicit ? [explicit] : candidatePaths()
  const seen = new Set<string>()

  for (const raw of rawCandidates) {
    if (!fs.existsSync(raw)) continue
    const resolved = fs.realpathSync(raw)
    if (seen.has(resolved)) continue
    seen.add(resolved)
    try {
      const loaded = req(resolved) as CoreBridgeAddon
      if (loaded.contractInfo?.().abiMajor !== 1) continue
      state.addon = loaded
      state.addonPath = resolved
      return state.addon
    } catch {
      // Optional native acceleration: skip invalid candidates cleanly.
    }
  }
  return null
}

function decideEngineMode(): CoreSqliteEngineMode {
  if (process.env.CHIMERA_SESSION_DATA_PLANE === "0") return "ts"
  if (process.env.CHIMERA_SQLITE_BRIDGE === "0") return "ts"
  const loaded = loadCoreSqliteEngineAddon() as CoreBridgeAddon | null
  if (!loaded || typeof loaded.sqliteBridgeContractInfo !== "function") return "ts"
  try {
    const info = loaded.sqliteBridgeContractInfo()
    if (info.abiVersion === 1 && info.capabilities?.includes("engine.sql.v1")) return "native"
  } catch {
    return "ts"
  }
  return "ts"
}

export function coreSqliteEngineMode(): CoreSqliteEngineMode {
  const state = getState()
  if (state.mode === undefined) state.mode = decideEngineMode()
  return state.mode
}

export function resetCoreSqliteEngineForTests(): void {
  const state = getState()
  state.addon = undefined
  state.addonPath = undefined
  state.mode = undefined
  state.epoch += 1
}

function isPlainParameterMap(value: unknown): value is Record<string, unknown> {
  return Object.prototype.toString.call(value) === "[object Object]"
}

function expandNamedParameters(value: unknown): unknown {
  if (!isPlainParameterMap(value)) return value
  const expanded: Record<string, unknown> = { ...value }
  for (const [rawKey, paramValue] of Object.entries(value)) {
    const key = rawKey.match(/^[@$:](.+)$/)?.[1] ?? rawKey
    if (!Object.prototype.hasOwnProperty.call(expanded, key)) expanded[key] = paramValue
    if (!Object.prototype.hasOwnProperty.call(expanded, `@${key}`)) expanded[`@${key}`] = paramValue
    if (!Object.prototype.hasOwnProperty.call(expanded, `$${key}`)) expanded[`$${key}`] = paramValue
    if (!Object.prototype.hasOwnProperty.call(expanded, `:${key}`)) expanded[`:${key}`] = paramValue
  }
  return expanded
}

function normalizeParams(params: unknown[]): unknown[] {
  const flat = params.length === 1 && Array.isArray(params[0]) ? params[0] : params
  return flat.map(expandNamedParameters)
}

const REQUIRED_BRIDGE_CAPABILITIES = [
  "open",
  "exec",
  "run",
  "get",
  "all",
  "values",
  "transaction",
  "pragma",
  "close",
  "engine.sql.v1",
] as const

function requireVerifiedBridge(): Required<
  Pick<
    CoreBridgeAddon,
    | "sqliteBridgeOpen"
    | "sqliteBridgeExec"
    | "sqliteBridgeRun"
    | "sqliteBridgeGet"
    | "sqliteBridgeAll"
    | "sqliteBridgeValues"
    | "sqliteBridgeTransactionBegin"
    | "sqliteBridgeTransactionCommit"
    | "sqliteBridgeTransactionRollback"
    | "sqliteBridgeInTransaction"
    | "sqliteBridgePragma"
    | "sqliteBridgeClose"
  >
> &
  CoreBridgeAddon {
  const addon = loadCoreSqliteEngineAddon() as CoreBridgeAddon | null
  if (
    !addon ||
    typeof addon.sqliteBridgeContractInfo !== "function" ||
    typeof addon.sqliteBridgeOpen !== "function" ||
    typeof addon.sqliteBridgeExec !== "function" ||
    typeof addon.sqliteBridgeRun !== "function" ||
    typeof addon.sqliteBridgeGet !== "function" ||
    typeof addon.sqliteBridgeAll !== "function" ||
    typeof addon.sqliteBridgeValues !== "function" ||
    typeof addon.sqliteBridgeTransactionBegin !== "function" ||
    typeof addon.sqliteBridgeTransactionCommit !== "function" ||
    typeof addon.sqliteBridgeTransactionRollback !== "function" ||
    typeof addon.sqliteBridgeInTransaction !== "function" ||
    typeof addon.sqliteBridgePragma !== "function" ||
    typeof addon.sqliteBridgeClose !== "function"
  ) {
    throw new Error("native engine selected but core SQLite bridge exports are unavailable — refusing dual-engine fallback")
  }
  const info = addon.sqliteBridgeContractInfo()
  if (info.abiVersion !== 1 || !REQUIRED_BRIDGE_CAPABILITIES.every((c) => info.capabilities?.includes(c))) {
    throw new Error("native engine selected but core SQLite bridge contract failed — refusing dual-engine fallback")
  }
  return addon as ReturnType<typeof requireVerifiedBridge>
}

function openHandle(mod: ReturnType<typeof requireVerifiedBridge>, filename: string, readonly?: boolean, create?: boolean) {
  const isReadOnly = Boolean(readonly)
  const shouldCreate = isReadOnly ? false : (create ?? true)
  if ((isReadOnly || !shouldCreate) && typeof mod.sqliteBridgeOpenWithFlags === "function") {
    return mod.sqliteBridgeOpenWithFlags(filename, isReadOnly, shouldCreate)
  }
  return mod.sqliteBridgeOpen(filename)
}

export interface CoreBridgeBunConfig {
  readonly filename: string
  readonly readonly?: boolean
  readonly create?: boolean
}

export interface CoreBridgeNodeConfig {
  readonly filename: string
  readonly readonly?: boolean
  readonly create?: boolean
  readonly timeout?: number
}

export function openCoreBridgeBun(config: CoreBridgeBunConfig) {
  const mod = requireVerifiedBridge()
  const handle = openHandle(mod, config.filename, config.readonly, config.create)
  let closed = false

  const statement = (sql: string) => {
    mod.sqliteBridgePrepareCheck?.(handle, sql)
    let readBigInts = false
    return {
      run: (...params: unknown[]) => mod.sqliteBridgeRun(handle, sql, normalizeParams(params)),
      get: (...params: unknown[]) => {
        const normalized = normalizeParams(params)
        if (readBigInts && mod.sqliteBridgeGetBigint) return mod.sqliteBridgeGetBigint(handle, sql, normalized)
        return mod.sqliteBridgeGet(handle, sql, normalized)
      },
      all: (...params: unknown[]) => {
        const normalized = normalizeParams(params)
        if (readBigInts && mod.sqliteBridgeAllBigint) return mod.sqliteBridgeAllBigint(handle, sql, normalized)
        return mod.sqliteBridgeAll(handle, sql, normalized)
      },
      values: (...params: unknown[]) => {
        const normalized = normalizeParams(params)
        if (readBigInts && mod.sqliteBridgeValuesBigint) return mod.sqliteBridgeValuesBigint(handle, sql, normalized)
        return mod.sqliteBridgeValues(handle, sql, normalized)
      },
      safeIntegers: (enabled = true) => {
        readBigInts = enabled
      },
    }
  }

  const runTxn =
    <T extends (...args: any[]) => any>(fn: T, behavior: "deferred" | "immediate" | "exclusive") =>
    (...args: Parameters<T>): ReturnType<T> => {
      mod.sqliteBridgeTransactionBegin(handle, behavior)
      try {
        const result = fn(...args)
        mod.sqliteBridgeTransactionCommit(handle)
        return result
      } catch (error) {
        try {
          mod.sqliteBridgeTransactionRollback(handle)
        } catch {
          // Outer rollback after an inner ROLLBACK already wound back the unit.
        }
        throw error
      }
    }

  return {
    prepare: statement,
    query: statement,
    exec: (sql: string) => mod.sqliteBridgeExec(handle, sql),
    run: (sql: string, ...params: unknown[]) => mod.sqliteBridgeRun(handle, sql, normalizeParams(params)),
    transaction<T extends (...args: any[]) => any>(fn: T) {
      const wrapper = ((...args: Parameters<T>) => runTxn(fn, "deferred")(...args)) as ((
        ...args: Parameters<T>
      ) => ReturnType<T>) & {
        deferred: (...args: Parameters<T>) => ReturnType<T>
        immediate: (...args: Parameters<T>) => ReturnType<T>
        exclusive: (...args: Parameters<T>) => ReturnType<T>
      }
      wrapper.deferred = (...args: Parameters<T>) => runTxn(fn, "deferred")(...args)
      wrapper.immediate = (...args: Parameters<T>) => runTxn(fn, "immediate")(...args)
      wrapper.exclusive = (...args: Parameters<T>) => runTxn(fn, "exclusive")(...args)
      return wrapper
    },
    serialize(): Uint8Array {
      throw new Error("SQLite serialize is not supported on the native bundled engine")
    },
    loadExtension(): void {
      throw new Error("SQLite loadExtension is not supported on the native bundled engine")
    },
    close() {
      if (closed) return
      closed = true
      mod.sqliteBridgeClose(handle)
    },
    get open() {
      return !closed
    },
    get inTransaction() {
      return mod.sqliteBridgeInTransaction(handle)
    },
  }
}

export function openCoreBridgeNode(config: CoreBridgeNodeConfig) {
  const mod = requireVerifiedBridge()
  const handle = openHandle(mod, config.filename, config.readonly, config.create)
  let closed = false

  mod.sqliteBridgeExec(handle, "PRAGMA foreign_keys = ON;")
  if (typeof config.timeout === "number" && Number.isFinite(config.timeout) && config.timeout > 0) {
    mod.sqliteBridgeExec(handle, `PRAGMA busy_timeout = ${Math.floor(config.timeout)};`)
  }

  const shouldSkipRollback = (sql: string) =>
    TOP_LEVEL_ROLLBACK_RE.test(sql) && !mod.sqliteBridgeInTransaction(handle)

  const statement = (sql: string) => {
    mod.sqliteBridgePrepareCheck?.(handle, sql)
    let returnArrays = false
    let readBigInts = false
    return {
      run: (...params: unknown[]) => {
        if (shouldSkipRollback(sql)) return { changes: 0, lastInsertRowid: 0 }
        return mod.sqliteBridgeRun(handle, sql, normalizeParams(params))
      },
      all: (...params: unknown[]) => {
        const normalized = normalizeParams(params)
        if (returnArrays) {
          return readBigInts && mod.sqliteBridgeValuesBigint
            ? mod.sqliteBridgeValuesBigint(handle, sql, normalized)
            : mod.sqliteBridgeValues(handle, sql, normalized)
        }
        return readBigInts && mod.sqliteBridgeAllBigint
          ? mod.sqliteBridgeAllBigint(handle, sql, normalized)
          : mod.sqliteBridgeAll(handle, sql, normalized)
      },
      get: (...params: unknown[]) => {
        const normalized = normalizeParams(params)
        if (!returnArrays) {
          if (readBigInts && mod.sqliteBridgeGetBigint) {
            return mod.sqliteBridgeGetBigint(handle, sql, normalized) ?? undefined
          }
          return mod.sqliteBridgeGet(handle, sql, normalized) ?? undefined
        }
        const rows =
          readBigInts && mod.sqliteBridgeValuesBigint
            ? mod.sqliteBridgeValuesBigint(handle, sql, normalized)
            : mod.sqliteBridgeValues(handle, sql, normalized)
        return rows[0]
      },
      setReturnArrays(enabled: boolean) {
        returnArrays = enabled
      },
      setReadBigInts(enabled: boolean) {
        readBigInts = enabled
      },
    }
  }

  return {
    prepare: statement,
    exec: (sql: string) => {
      if (shouldSkipRollback(sql)) return
      mod.sqliteBridgeExec(handle, sql)
    },
    loadExtension(): void {
      throw new Error("SQLite loadExtension is not supported on the native bundled engine")
    },
    close() {
      if (closed) return
      closed = true
      mod.sqliteBridgeClose(handle)
    },
    get open() {
      return !closed
    },
    location() {
      return config.filename === ":memory:" ? null : config.filename
    },
  }
}
