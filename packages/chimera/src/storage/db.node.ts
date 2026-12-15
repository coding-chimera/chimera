import { DatabaseSync } from "node:sqlite"
import { drizzle } from "drizzle-orm/node-sqlite"
import {
  createBridgeClient,
  createBridgeClientNode,
  expandNamedParameters,
  type BridgeClient,
  type BridgeOpenOptions,
  type BridgeStatement,
  type BridgeTransactionWrapper,
} from "./db-bridge"
import { SessionAddon } from "./session-addon"

export function init(path: string) {
  // Boot-frozen engine arbitration (session-addon.engineMode), same posture as
  // db.bun.ts: native means the main connection MUST be the shared addon's
  // bridge; ts means node:sqlite and no native face. There is deliberately no
  // runtime fallback between them — createBridgeClientNode() ?? new
  // DatabaseSync() is exactly the dual-engine entry point (two bundled SQLite
  // libraries over one WAL file) that DESIGN §1.3 removes.
  const sqlite =
    SessionAddon.engineMode() === "native" ? createBridgeClientNode(path) : new DatabaseSync(path)
  if (!sqlite) {
    // Fail closed: never substitute node:sqlite for a selected native engine.
    throw new Error("native engine selected but SQLite bridge failed to open — refusing dual-engine fallback")
  }
  const db = drizzle({ client: sqlite as unknown as DatabaseSync })
  return db
}

export function openRaw(path: string, options: BridgeOpenOptions = {}): BridgeClient {
  if (SessionAddon.engineMode() === "native") {
    const client = createBridgeClient(path, options)
    if (!client) {
      throw new Error("native engine selected but SQLite bridge failed to open — refusing dual-engine fallback")
    }
    return client
  }
  const db = new DatabaseSync(path, { readOnly: options.readonly })
  let txnDepth = 0
  const wrapStmt = (sql: string): BridgeStatement => {
    const stmt = db.prepare(sql)
    const normalize = (params: unknown[]) =>
      (params.length === 1 && Array.isArray(params[0]) ? params[0] : params).map(expandNamedParameters)
    return {
      run: (...params: unknown[]) => {
        const res = stmt.run(...(normalize(params) as never[]))
        return { changes: Number(res.changes), lastInsertRowid: res.lastInsertRowid }
      },
      get: (...params: unknown[]) => (stmt.get(...(normalize(params) as never[])) as Record<string, unknown>) ?? null,
      all: (...params: unknown[]) => stmt.all(...(normalize(params) as never[])) as Record<string, unknown>[],
      values: (...params: unknown[]) => {
        stmt.setReturnArrays(true)
        try {
          return stmt.all(...(normalize(params) as never[])) as unknown as unknown[][]
        } finally {
          stmt.setReturnArrays(false)
        }
      },
      iterate: (...params: unknown[]) => stmt.iterate(...(normalize(params) as never[])) as IterableIterator<Record<string, unknown>>,
    }
  }
  const runTxn = <T extends (...args: any[]) => any>(fn: T, behavior: string) =>
    (...args: Parameters<T>): ReturnType<T> => {
      if (txnDepth > 0) {
        txnDepth++
        try {
          return fn(...args)
        } finally {
          txnDepth--
        }
      }
      db.exec(`BEGIN ${behavior.toUpperCase()}`)
      txnDepth++
      try {
        const result = fn(...args)
        db.exec("COMMIT")
        return result
      } catch (err) {
        db.exec("ROLLBACK")
        throw err
      } finally {
        txnDepth--
      }
    }
  return {
    prepare: wrapStmt,
    query: wrapStmt,
    exec: (sql: string) => db.exec(sql),
    run: (sql: string, ...params: unknown[]) => wrapStmt(sql).run(...params),
    transaction<T extends (...args: any[]) => any>(fn: T): BridgeTransactionWrapper<T> {
      const wrapper = ((...args: Parameters<T>) => runTxn(fn, "deferred")(...args)) as BridgeTransactionWrapper<T>
      wrapper.deferred = (...args: Parameters<T>) => runTxn(fn, "deferred")(...args)
      wrapper.immediate = (...args: Parameters<T>) => runTxn(fn, "immediate")(...args)
      wrapper.exclusive = (...args: Parameters<T>) => runTxn(fn, "exclusive")(...args)
      return wrapper
    },
    pragma(str: string, opts?: { simple?: boolean }): unknown {
      const trimmed = str.trim()
      if (trimmed.includes("=")) {
        db.exec(`PRAGMA ${trimmed}`)
        return undefined
      }
      const row = wrapStmt(`PRAGMA ${trimmed}`).get()
      return opts?.simple && row && typeof row === "object" ? Object.values(row)[0] : row
    },
    close: () => {
      if (db.isOpen) db.close()
    },
    get open() {
      return db.isOpen
    },
    get inTransaction() {
      return db.isTransaction
    },
  }
}
