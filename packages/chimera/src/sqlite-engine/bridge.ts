/**
 * Shared synchronous SQLite bridge client over `chimera-session-data.node`.
 *
 * Pure leaf over `./addon` and `./packed-decode` so both `@/storage/*` and
 * `@/graph/db/sqlite-adapter` consume the identical bundled SQLite connection
 * implementation without crossing module layering boundaries.
 */
import { loadSqliteEngineAddon, sqliteEngineEpoch, sqliteEngineMode } from "./addon"
import { decodePackedAll, decodePackedValues, iteratePackedAll } from "./packed-decode"

export const SQLITE_BRIDGE_ABI_VERSION = 1

export type SqliteBridgeHandle = object

export interface SqliteBridgeRunResult {
  changes: number
  lastInsertRowid: number | bigint
}

export interface SqliteBridgeContractInfo {
  abiVersion: number
  bridgeVersion: string
  capabilities: string[]
}

export interface BridgeOpenOptions {
  readonly?: boolean
  create?: boolean
}

export interface SqliteBridgeModule {
  sqliteBridgeContractInfo(): SqliteBridgeContractInfo
  sqliteBridgeOpen(path: string): SqliteBridgeHandle
  sqliteBridgeOpenWithFlags?(path: string, readOnly: boolean, create: boolean): SqliteBridgeHandle
  sqliteBridgePrepareCheck?(handle: SqliteBridgeHandle, sql: string): void
  sqliteBridgeExec(handle: SqliteBridgeHandle, sql: string): void
  sqliteBridgeRun(handle: SqliteBridgeHandle, sql: string, params: unknown[]): SqliteBridgeRunResult
  sqliteBridgeGet(handle: SqliteBridgeHandle, sql: string, params: unknown[]): Record<string, unknown> | null
  sqliteBridgeGetBigint?(handle: SqliteBridgeHandle, sql: string, params: unknown[]): Record<string, unknown> | null
  sqliteBridgeAll(handle: SqliteBridgeHandle, sql: string, params: unknown[]): Record<string, unknown>[]
  sqliteBridgeAllBigint?(handle: SqliteBridgeHandle, sql: string, params: unknown[]): Record<string, unknown>[]
  sqliteBridgeValues(handle: SqliteBridgeHandle, sql: string, params: unknown[]): unknown[][]
  sqliteBridgeValuesBigint?(handle: SqliteBridgeHandle, sql: string, params: unknown[]): unknown[][]
  sqliteBridgeTransactionBegin(handle: SqliteBridgeHandle, behavior: string): void
  sqliteBridgeTransactionCommit(handle: SqliteBridgeHandle): void
  sqliteBridgeTransactionRollback(handle: SqliteBridgeHandle): void
  sqliteBridgeInTransaction(handle: SqliteBridgeHandle): boolean
  sqliteBridgePragma(
    handle: SqliteBridgeHandle,
    pragma: string,
  ): Record<string, unknown> | null | undefined
  sqliteBridgeClose(handle: SqliteBridgeHandle): void
  sqliteBridgeAcquireEpochLock?(dbPath: string): void
  sqliteBridgeAllPacked?(handle: SqliteBridgeHandle, sql: string, params: unknown[]): Uint8Array
  sqliteBridgeValuesPacked?(handle: SqliteBridgeHandle, sql: string, params: unknown[]): Uint8Array
}

export const BRIDGE_REQUIRED_CAPABILITIES: readonly string[] = [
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
]

const bridgeDebugEnabled = () => process.env.CHIMERA_SQLITE_BRIDGE_DEBUG === "1"
export function bridgeDebug(msg: string): void {
  if (bridgeDebugEnabled()) process.stderr.write(`[sqlite-bridge] ${msg}\n`)
}

let cached: SqliteBridgeModule | null | undefined
let cachedEpoch = -1
let testModule: SqliteBridgeModule | null | undefined

export function verifyBridgeContract(info: SqliteBridgeContractInfo): boolean {
  if (info.abiVersion !== SQLITE_BRIDGE_ABI_VERSION) {
    bridgeDebug(`bridge ABI ${info.abiVersion} != expected ${SQLITE_BRIDGE_ABI_VERSION} — ignoring bridge module`)
    return false
  }
  const missing = BRIDGE_REQUIRED_CAPABILITIES.filter((capability) => !info.capabilities.includes(capability))
  if (missing.length > 0) {
    bridgeDebug(`bridge capabilities missing routed ops: '${missing.join("', '")}' — ignoring bridge module`)
    return false
  }
  return true
}

export function getBridgeModule(): SqliteBridgeModule | null {
  if (testModule !== undefined) return testModule
  const epoch = sqliteEngineEpoch()
  if (cachedEpoch !== epoch) {
    cached = undefined
    cachedEpoch = epoch
  }
  if (cached !== undefined) return cached
  cached = null
  const loaded = loadSqliteEngineAddon()
  if (!loaded) return cached
  const mod = loaded as Partial<SqliteBridgeModule>
  if (
    typeof mod.sqliteBridgeContractInfo !== "function" ||
    typeof mod.sqliteBridgeOpen !== "function" ||
    typeof mod.sqliteBridgeRun !== "function" ||
    typeof mod.sqliteBridgeGet !== "function" ||
    typeof mod.sqliteBridgeAll !== "function" ||
    typeof mod.sqliteBridgeValues !== "function" ||
    typeof mod.sqliteBridgeExec !== "function" ||
    typeof mod.sqliteBridgeTransactionBegin !== "function" ||
    typeof mod.sqliteBridgeTransactionCommit !== "function" ||
    typeof mod.sqliteBridgeTransactionRollback !== "function" ||
    typeof mod.sqliteBridgeClose !== "function"
  ) {
    bridgeDebug("session-data addon missing sqlite_bridge exports (pre-bridge binary?) — ignoring")
    return cached
  }
  const info = mod.sqliteBridgeContractInfo()
  if (!verifyBridgeContract(info)) {
    bridgeDebug(`${info.bridgeVersion ? `bridge ${info.bridgeVersion} @ ` : ""}session-data: contract mismatch`)
    return cached
  }
  bridgeDebug(`using shared session-data addon (bridge ${info.bridgeVersion}, abi ${info.abiVersion})`)
  cached = mod as SqliteBridgeModule
  return cached
}

export function sqliteBridgeEnabled(): boolean {
  return sqliteEngineMode() === "native" && getBridgeModule() !== null
}

export function resetBridgeForTests(): void {
  cached = undefined
  cachedEpoch = -1
  testModule = undefined
}

export function setBridgeModuleForTests(mod: SqliteBridgeModule | null): void {
  testModule = mod
}

export interface BridgeStatement {
  run(...params: unknown[]): SqliteBridgeRunResult
  get(...params: unknown[]): Record<string, unknown> | null
  all(...params: unknown[]): Record<string, unknown>[]
  values(...params: unknown[]): unknown[][]
  iterate(...params: unknown[]): IterableIterator<Record<string, unknown>>
  safeIntegers?(enabled?: boolean): void
}

export type BridgeTransactionBehavior = "deferred" | "immediate" | "exclusive"

export interface BridgeTransactionWrapper<T extends (...args: any[]) => any> {
  (...args: Parameters<T>): ReturnType<T>
  deferred(...args: Parameters<T>): ReturnType<T>
  immediate(...args: Parameters<T>): ReturnType<T>
  exclusive(...args: Parameters<T>): ReturnType<T>
}

export interface BridgeClient {
  prepare(sql: string): BridgeStatement
  query(sql: string): BridgeStatement
  exec(sql: string): void
  run(sql: string, ...params: unknown[]): SqliteBridgeRunResult
  transaction<T extends (...args: any[]) => any>(fn: T): BridgeTransactionWrapper<T>
  pragma(str: string, options?: { simple?: boolean }): unknown
  close(): void
  readonly open: boolean
  readonly inTransaction: boolean
}

type NamedParameterMap = Record<string, unknown>

function isPlainParameterMap(value: unknown): value is NamedParameterMap {
  return Object.prototype.toString.call(value) === "[object Object]"
}

export function expandNamedParameters(value: unknown): unknown {
  if (!isPlainParameterMap(value)) return value

  const expanded: NamedParameterMap = { ...value }
  for (const [rawKey, paramValue] of Object.entries(value)) {
    const key = rawKey.match(/^[@$:](.+)$/)?.[1] ?? rawKey
    if (!Object.prototype.hasOwnProperty.call(expanded, key)) {
      expanded[key] = paramValue
    }
    if (!Object.prototype.hasOwnProperty.call(expanded, `@${key}`)) {
      expanded[`@${key}`] = paramValue
    }
    if (!Object.prototype.hasOwnProperty.call(expanded, `$${key}`)) {
      expanded[`$${key}`] = paramValue
    }
    if (!Object.prototype.hasOwnProperty.call(expanded, `:${key}`)) {
      expanded[`:${key}`] = paramValue
    }
  }

  return expanded
}

function normalizeParams(params: unknown[]): unknown[] {
  const flat = params.length === 1 && Array.isArray(params[0]) ? params[0] : params
  return flat.map(expandNamedParameters)
}

function packedReadEnabled(packed: unknown): boolean {
  return typeof packed === "function" && process.env.CHIMERA_SQLITE_BRIDGE_PACKED !== "0"
}

export function openBridgeHandle(
  mod: SqliteBridgeModule,
  dbPath: string,
  options: BridgeOpenOptions = {},
): SqliteBridgeHandle {
  const readOnly = Boolean(options.readonly)
  const create = readOnly ? false : (options.create ?? true)
  if ((readOnly || !create) && typeof mod.sqliteBridgeOpenWithFlags === "function") {
    return mod.sqliteBridgeOpenWithFlags(dbPath, readOnly, create)
  }
  return mod.sqliteBridgeOpen(dbPath)
}

export function bridgeClient(mod: SqliteBridgeModule, handle: SqliteBridgeHandle): BridgeClient {
  let closed = false

  const statement = (sql: string): BridgeStatement => {
    mod.sqliteBridgePrepareCheck?.(handle, sql)
    let readBigInts = false
    return {
      run: (...params: unknown[]) => mod.sqliteBridgeRun(handle, sql, normalizeParams(params)),
      get: (...params: unknown[]) => {
        const normalized = normalizeParams(params)
        if (readBigInts && mod.sqliteBridgeGetBigint) {
          return mod.sqliteBridgeGetBigint(handle, sql, normalized)
        }
        return mod.sqliteBridgeGet(handle, sql, normalized)
      },
      all: (...params: unknown[]) => {
        const normalized = normalizeParams(params)
        if (readBigInts && mod.sqliteBridgeAllBigint) {
          return mod.sqliteBridgeAllBigint(handle, sql, normalized)
        }
        return packedReadEnabled(mod.sqliteBridgeAllPacked)
          ? decodePackedAll(mod.sqliteBridgeAllPacked!(handle, sql, normalized))
          : mod.sqliteBridgeAll(handle, sql, normalized)
      },
      values: (...params: unknown[]) => {
        const normalized = normalizeParams(params)
        if (readBigInts && mod.sqliteBridgeValuesBigint) {
          return mod.sqliteBridgeValuesBigint(handle, sql, normalized)
        }
        return packedReadEnabled(mod.sqliteBridgeValuesPacked)
          ? decodePackedValues(mod.sqliteBridgeValuesPacked!(handle, sql, normalized))
          : mod.sqliteBridgeValues(handle, sql, normalized)
      },
      iterate: (...params: unknown[]) => {
        const normalized = normalizeParams(params)
        if (!readBigInts && packedReadEnabled(mod.sqliteBridgeAllPacked)) {
          return iteratePackedAll(mod.sqliteBridgeAllPacked!(handle, sql, normalized))
        }
        const rows =
          readBigInts && mod.sqliteBridgeAllBigint
            ? mod.sqliteBridgeAllBigint(handle, sql, normalized)
            : mod.sqliteBridgeAll(handle, sql, normalized)
        return rows.values()
      },
      safeIntegers: (enabled = true) => {
        readBigInts = enabled
      },
    }
  }

  const runTransaction =
    <T extends (...args: any[]) => any>(fn: T, behavior: BridgeTransactionBehavior) =>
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
          // A JOINed inner failure already rolled back the outer unit.
        }
        throw error
      }
    }

  return {
    prepare: (sql: string) => statement(sql),
    query: (sql: string) => statement(sql),
    exec: (sql: string) => mod.sqliteBridgeExec(handle, sql),
    run: (sql: string, ...params: unknown[]) => mod.sqliteBridgeRun(handle, sql, normalizeParams(params)),
    transaction<T extends (...args: any[]) => any>(fn: T): BridgeTransactionWrapper<T> {
      const wrapper = ((...args: Parameters<T>) => runTransaction(fn, "deferred")(...args)) as BridgeTransactionWrapper<T>
      wrapper.deferred = (...args: Parameters<T>) => runTransaction(fn, "deferred")(...args)
      wrapper.immediate = (...args: Parameters<T>) => runTransaction(fn, "immediate")(...args)
      wrapper.exclusive = (...args: Parameters<T>) => runTransaction(fn, "exclusive")(...args)
      return wrapper
    },
    pragma(str: string, options?: { simple?: boolean }): unknown {
      const out = mod.sqliteBridgePragma(handle, str.trim())
      if (options?.simple) {
        return out && typeof out === "object" ? Object.values(out)[0] : out
      }
      return out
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

export function createBridgeClient(dbPath: string, options: BridgeOpenOptions = {}): BridgeClient | null {
  if (!sqliteBridgeEnabled()) return null
  const mod = getBridgeModule()
  if (!mod) return null
  try {
    return bridgeClient(mod, openBridgeHandle(mod, dbPath, options))
  } catch (error) {
    bridgeDebug(`open failed for ${dbPath} — bridge client unavailable: ${error instanceof Error ? error.message : String(error)}`)
    return null
  }
}

export interface NodeBridgeStatement {
  run(...params: unknown[]): SqliteBridgeRunResult
  all(...params: unknown[]): Record<string, unknown>[] | unknown[][]
  get(...params: unknown[]): Record<string, unknown> | unknown[] | undefined
  setReturnArrays(enabled: boolean): void
  setReadBigInts(enabled: boolean): void
}

export interface NodeBridgeClient {
  prepare(sql: string): NodeBridgeStatement
  exec(sql: string): void
  close(): void
  readonly open: boolean
  location(): string | null
}

const TOP_LEVEL_ROLLBACK_RE = /^\s*rollback(?:\s*;?\s*|\s+transaction\s*;?\s*)$/i

function shouldSkipTopLevelRollback(mod: SqliteBridgeModule, handle: SqliteBridgeHandle, sql: string): boolean {
  return TOP_LEVEL_ROLLBACK_RE.test(sql) && !mod.sqliteBridgeInTransaction(handle)
}

export function bridgeClientNode(
  mod: SqliteBridgeModule,
  handle: SqliteBridgeHandle,
  dbPath = ":memory:",
): NodeBridgeClient {
  let closed = false

  const statement = (sql: string): NodeBridgeStatement => {
    mod.sqliteBridgePrepareCheck?.(handle, sql)
    let returnArrays = false
    let readBigInts = false
    return {
      run: (...params: unknown[]) => {
        if (shouldSkipTopLevelRollback(mod, handle, sql)) {
          return { changes: 0, lastInsertRowid: 0 }
        }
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
    prepare: (sql: string) => statement(sql),
    exec: (sql: string) => {
      if (shouldSkipTopLevelRollback(mod, handle, sql)) return
      mod.sqliteBridgeExec(handle, sql)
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
      return dbPath === ":memory:" ? null : dbPath
    },
  }
}

export function createBridgeClientNode(dbPath: string, options: BridgeOpenOptions = {}): NodeBridgeClient | null {
  if (!sqliteBridgeEnabled()) return null
  const mod = getBridgeModule()
  if (!mod) return null
  try {
    return bridgeClientNode(mod, openBridgeHandle(mod, dbPath, options), dbPath)
  } catch (error) {
    bridgeDebug(
      `open failed for ${dbPath} — node bridge client unavailable: ${error instanceof Error ? error.message : String(error)}`,
    )
    return null
  }
}
