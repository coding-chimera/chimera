import { type SQLiteBunDatabase } from "drizzle-orm/bun-sqlite"
import { migrate } from "drizzle-orm/bun-sqlite/migrator"
import { type SQLiteTransaction } from "drizzle-orm/sqlite-core"
export * from "drizzle-orm"
import { LocalContext } from "@/util/local-context"
import { lazy } from "../util/lazy"
import { Global } from "@opencode-ai/core/global"
import * as Log from "@opencode-ai/core/util/log"
import { NamedError } from "@opencode-ai/core/util/error"
import { zod } from "@/util/effect-zod"
import type z from "zod"
import { Schema } from "effect"
import path from "path"
import { readFileSync, readdirSync, existsSync } from "fs"
import { Flag } from "@opencode-ai/core/flag/flag"
import { InstallationChannel } from "@opencode-ai/core/installation/version"
import { InstanceState } from "@/effect/instance-state"
import { iife } from "@/util/iife"
import { init, openRaw } from "#db"
import { getBridgeModule } from "@/sqlite-engine/bridge"
import { classifySqliteFilesystem } from "@/sqlite-engine/fs-policy"
import { SessionAddon } from "./session-addon"

declare const OPENCODE_MIGRATIONS: { sql: string; timestamp: number; name: string }[] | undefined

export const NotFoundErrorPayloadSchema = Schema.Struct({
  message: Schema.String,
})
export const NotFoundErrorPayload = zod(NotFoundErrorPayloadSchema) as z.ZodObject<{ message: z.ZodString }>
export const NotFoundError = NamedError.create("NotFoundError", NotFoundErrorPayload)

const log = Log.create({ service: "db" })

export function getChannelPath() {
  if (["latest", "beta", "prod"].includes(InstallationChannel) || Flag.OPENCODE_DISABLE_CHANNEL_DB)
    return path.join(Global.Path.data, "chimera.db")
  const safe = InstallationChannel.replace(/[^a-zA-Z0-9._-]/g, "-")
  return path.join(Global.Path.data, `chimera-${safe}.db`)
}

export const Path = iife(() => {
  if (Flag.OPENCODE_DB) {
    if (Flag.OPENCODE_DB === ":memory:" || path.isAbsolute(Flag.OPENCODE_DB)) return Flag.OPENCODE_DB
    return path.join(Global.Path.data, Flag.OPENCODE_DB)
  }
  return getChannelPath()
})

export type Transaction = SQLiteTransaction<"sync", void>

type Client = SQLiteBunDatabase

type Journal = { sql: string; timestamp: number; name: string }[]

// Drizzle's migrate overloads trigger expensive variance checks here; narrow to the journal overload we actually use.
const migrateFromJournal = migrate as unknown as (db: SQLiteBunDatabase, entries: Journal) => void

// 20260901000000_add_session_share_url repairs databases whose
// familiar_lady_ursula migration ran before share_url was folded into its
// recreated session table; databases on the folded lineage already have
// the column, so the plain ADD COLUMN would fail as a duplicate. The
// column only exists after the earlier migrations ran, so the repair is
// applied in a second pass once the table state is known.
export function applyMigrations(db: SQLiteBunDatabase, entries: Journal) {
  const isRepair = (item: Journal[number]) => item.name === "20260901000000_add_session_share_url"
  const main = entries.filter((item) => !isRepair(item))
  if (main.length > 0) migrateFromJournal(db, main)
  const repair = entries.filter(isRepair)
  if (repair.length > 0 && needsColumn(db as unknown as ReturnType<typeof init>, "session", "share_url"))
    migrateFromJournal(db, repair)
}

function time(tag: string) {
  const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(tag)
  if (!match) return 0
  return Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]),
  )
}

function migrations(dir: string): Journal {
  const dirs = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)

  const sql = dirs
    .map((name) => {
      const file = path.join(dir, name, "migration.sql")
      if (!existsSync(file)) return
      return {
        sql: readFileSync(file, "utf-8"),
        timestamp: time(name),
        name,
      }
    })
    .filter(Boolean) as Journal

  return sql.sort((a, b) => a.timestamp - b.timestamp)
}

function needsColumn(db: ReturnType<typeof init>, table: string, column: string) {
  const tables = db.$client.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").all(table)
  if (tables.length === 0) return false
  return db.$client.prepare("SELECT name FROM pragma_table_info(?) WHERE name = ?").all(table, column).length === 0
}

// (T0-2) Main-db WAL governance, aligned with the graph db precedent
// (src/graph/db/index.ts journal_size_limit + healOversizedWal): without
// journal_size_limit the -wal file never shrinks below its high-water mark
// while the singleton connection lives — PASSIVE checkpoints fold frames
// but keep the file at full size, and a long-lived server never takes the
// clean-last-connection-close path that would delete it. With the limit
// set, any checkpoint that resets the WAL truncates the file back down.
const WAL_JOURNAL_SIZE_LIMIT_BYTES = 64 * 1024 * 1024
// Periodic PASSIVE checkpoint safety net: SQLite's own wal_autocheckpoint
// can repeatedly no-op while readers pin the WAL, so a long-lived process
// needs a gentle tick of its own to fold frames back. The timer is unref'd
// (it must never hold a short-lived CLI process open) and strictly paired
// with the Client lifecycle — armed once per Client init, cleared in
// close() — so no unbounded timer outlives the database (R1 pairing
// discipline).
const WAL_CHECKPOINT_INTERVAL_MS = 5 * 60 * 1000
let walCheckpointTimer: ReturnType<typeof setInterval> | undefined

function startWalCheckpointTimer() {
  if (walCheckpointTimer) return
  walCheckpointTimer = setInterval(() => {
    if (!Client.loaded()) return
    try {
      Client().run("PRAGMA wal_checkpoint(PASSIVE)")
      Client().run("PRAGMA shrink_memory")
    } catch (error) {
      log.warn("periodic wal_checkpoint(PASSIVE) failed", {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }, WAL_CHECKPOINT_INTERVAL_MS)
  walCheckpointTimer.unref()
}

/** Test seam (T0-2): whether the periodic WAL checkpoint timer is armed. */
export function walCheckpointTimerRunning() {
  return walCheckpointTimer !== undefined
}

// Main-db memory tuning: mmap keeps hot pages resident while letting the OS
// evict cold ones, and cache_size is the per-connection page cache. Both are
// env-overridable in MB — CHIMERA_SQLITE_MMAP_MB (default 256; 0 disables
// mmap) and CHIMERA_SQLITE_CACHE_MB (unset keeps the historical -16000 KiB
// ≈ 15.6 MB budget). Exported for the pragma tests.
const DEFAULT_MMAP_MB = 256
const DEFAULT_CACHE_KIB = 16000

export function mainCacheSizeKiB() {
  const raw = process.env.CHIMERA_SQLITE_CACHE_MB
  if (raw === undefined || raw === "") return DEFAULT_CACHE_KIB
  const mb = Number(raw)
  return Number.isFinite(mb) && mb > 0 ? Math.floor(mb) * 1024 : DEFAULT_CACHE_KIB
}

export function mainMmapSizeBytes() {
  const raw = process.env.CHIMERA_SQLITE_MMAP_MB
  const mb = raw === undefined || raw === "" ? DEFAULT_MMAP_MB : Number(raw)
  return (Number.isFinite(mb) && mb >= 0 ? Math.floor(mb) : DEFAULT_MMAP_MB) * 1024 * 1024
}

/** Main-connection PRAGMA sequence (exported for the pragma tests). */
export function applyConnectionPragmas(db: SQLiteBunDatabase, dbPath = Path) {
  const policy = classifySqliteFilesystem(dbPath)
  db.run(`PRAGMA journal_mode = ${policy.journalMode}`)
  db.run("PRAGMA synchronous = NORMAL")
  db.run("PRAGMA busy_timeout = 5000")
  db.run(`PRAGMA cache_size = -${mainCacheSizeKiB()}`)
  db.run(`PRAGMA mmap_size = ${policy.allowMmap ? mainMmapSizeBytes() : 0}`)
  db.run("PRAGMA foreign_keys = ON")
  db.run(`PRAGMA journal_size_limit = ${WAL_JOURNAL_SIZE_LIMIT_BYTES}`)
  if (policy.journalMode === "WAL") {
    db.run("PRAGMA wal_checkpoint(PASSIVE)")
  }
}

/** Reclaim SQLite page-cache memory back to the OS allocator if the client is loaded. */
export function shrinkMemory() {
  if (!Client.loaded()) return
  try {
    Client().run("PRAGMA shrink_memory")
  } catch (error) {
    log.warn("PRAGMA shrink_memory failed", {
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

export const Client = lazy(() => {
  log.info("opening database", { path: Path })

  if (SessionAddon.engineMode() === "native") {
    getBridgeModule()?.sqliteBridgeAcquireEpochLock?.(Path)
  }

  const db = init(Path)

  applyConnectionPragmas(db, Path)
  startWalCheckpointTimer()

  // Apply schema migrations
  const entries =
    typeof OPENCODE_MIGRATIONS !== "undefined"
      ? OPENCODE_MIGRATIONS
      : migrations(path.join(import.meta.dirname, "../../migration"))
  if (entries.length > 0) {
    log.info("applying migrations", {
      count: entries.length,
      mode: typeof OPENCODE_MIGRATIONS !== "undefined" ? "bundled" : "dev",
    })
    if (Flag.OPENCODE_SKIP_MIGRATIONS) {
      for (const item of entries) {
        item.sql = "select 1;"
      }
    }
    applyMigrations(db, entries)
  }

  return db
})

export { openRaw }

export function close() {
  if (walCheckpointTimer) {
    clearInterval(walCheckpointTimer)
    walCheckpointTimer = undefined
  }
  if (!Client.loaded()) return
  Client().$client.close()
  Client.reset()
}

export type TxOrDb = Transaction | Client

const ctx = LocalContext.create<{
  tx: TxOrDb
  effects: (() => void | Promise<void>)[]
}>("database")

// (P0) Bounded synchronous retry for transient write-lock contention on the
// main db. With 64 concurrent processes racing the single WAL writer lock, a
// writer can outlast the connection's `busy_timeout = 5000`; deferred
// transactions that read then write can also fail with
// SQLITE_BUSY_SNAPSHOT when their read snapshot is stale. Both are transient:
// retrying the WHOLE top-level transaction starts a fresh deferred BEGIN, takes
// a fresh snapshot, and re-attempts the upgrade. drizzle rolls the failed unit
// back before the error surfaces, so a replay can never double-apply a
// partially committed write. Anything that is not BUSY/LOCKED keeps the old
// fail-fast behavior exactly — schema/constraint/logic errors are real bugs and
// must not be masked by retries.
const DEFAULT_BUSY_RETRY_DELAYS_MS = [50, 150, 400] as const

/** Transient SQLITE_BUSY / SQLITE_LOCKED (including extended codes) detector. */
export function isTransientBusyError(error: unknown): boolean {
  const record = error && typeof error === "object" ? (error as { code?: unknown; errno?: unknown; message?: unknown }) : undefined
  if (typeof record?.code === "string" && /SQLITE_(BUSY|LOCKED)/.test(record.code)) return true
  // SQLITE_BUSY = 5, SQLITE_LOCKED = 6; extended codes share the low byte, so
  // SQLITE_BUSY_SNAPSHOT = 517 (517 & 0xff = 5) also matches.
  if (typeof record?.errno === "number" && [5, 6].includes(record.errno & 0xff)) return true
  const message = error instanceof Error ? error.message : typeof record?.message === "string" ? record.message : ""
  return /SQLITE_(BUSY|LOCKED)|database (table )?is locked/i.test(message)
}

/**
 * Backoff schedule (ms) for transient retries. Overridable for tests/operators:
 * `CHIMERA_SQLITE_BUSY_RETRY_DELAYS` is a comma-separated list (retry count =
 * its length), and `CHIMERA_SQLITE_BUSY_RETRIES` sets only the count against
 * the default schedule.
 */
export function busyRetryDelays(): number[] {
  const rawDelays = process.env.CHIMERA_SQLITE_BUSY_RETRY_DELAYS
  if (rawDelays !== undefined && rawDelays !== "") {
    const parsed = rawDelays
      .split(",")
      .map((value) => Number(value))
      .filter((value) => Number.isFinite(value) && value >= 0)
    if (parsed.length > 0) return parsed
  }
  const rawRetries = process.env.CHIMERA_SQLITE_BUSY_RETRIES
  if (rawRetries !== undefined && rawRetries !== "") {
    const count = Number(rawRetries)
    if (Number.isFinite(count) && count >= 0)
      return Array.from({ length: Math.floor(count) }, (_, index) =>
        DEFAULT_BUSY_RETRY_DELAYS_MS[Math.min(index, DEFAULT_BUSY_RETRY_DELAYS_MS.length - 1)],
      )
  }
  return [...DEFAULT_BUSY_RETRY_DELAYS_MS]
}

function sleepSync(ms: number) {
  if (ms <= 0) return
  // Bun supports Atomics.wait on the main thread, so this blocks the thread
  // without spinning. If a runtime ever rejected it we fall through to an
  // immediate retry — the connection's busy_timeout still absorbs the wait.
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    // best-effort backoff only
  }
}

/**
 * Run `fn` synchronously, retrying only transient BUSY/LOCKED failures with a
 * bounded backoff. `delays` is injectable so tests can run with zero waits.
 * A non-transient error, or an exhausted retry budget, rethrows the last error.
 */
export function retryOnBusy<T>(fn: () => T, options?: { delays?: readonly number[] }): T {
  const delays = options?.delays ?? busyRetryDelays()
  let attempt = 0
  while (true) {
    try {
      return fn()
    } catch (error) {
      if (!isTransientBusyError(error) || attempt >= delays.length) throw error
      sleepSync(delays[attempt])
      attempt++
    }
  }
}

export function use<T>(callback: (trx: TxOrDb) => T): T {
  try {
    return callback(ctx.use().tx)
  } catch (err) {
    if (err instanceof LocalContext.NotFound) {
      const effects: (() => void | Promise<void>)[] = []
      const result = ctx.provide({ effects, tx: Client() }, () => callback(Client()))
      for (const effect of effects) effect()
      return result
    }
    throw err
  }
}

export function effect(fn: () => any | Promise<any>) {
  const bound = InstanceState.bind(fn)
  try {
    ctx.use().effects.push(bound)
  } catch {
    bound()
  }
}

type NotPromise<T> = T extends Promise<any> ? never : T

export function transaction<T>(
  callback: (tx: TxOrDb) => NotPromise<T>,
  options?: {
    behavior?: "deferred" | "immediate" | "exclusive"
  },
): NotPromise<T> {
  try {
    return callback(ctx.use().tx)
  } catch (err) {
    if (err instanceof LocalContext.NotFound) {
      // Retry only the top-level unit. Each attempt gets a fresh `effects` array
      // and a fresh txCallback closure; a failed attempt's deferred effects are
      // discarded with it and never run. Effects run once, after the commit.
      const { result, effects } = retryOnBusy(() => {
        const effects: (() => void | Promise<void>)[] = []
        const txCallback = InstanceState.bind((tx: TxOrDb) => ctx.provide({ tx, effects }, () => callback(tx)))
        return { result: Client().transaction(txCallback, { behavior: options?.behavior }) as NotPromise<T>, effects }
      })
      for (const effect of effects) effect()
      return result
    }
    throw err
  }
}

export * as Database from "./db"
