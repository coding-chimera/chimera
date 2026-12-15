/**
 * SQLite Adapter
 *
 * Thin wrappers over the host runtime's built-in SQLite implementation,
 * exposed through a small better-sqlite3-shaped interface so the rest of the
 * codebase is storage-agnostic.
 *
 * CodeGraph ships with a bundled Node runtime, so `node:sqlite` (real SQLite,
 * with WAL + FTS5) is normally available — there is no native build step and no
 * wasm fallback. Coding Chimera also runs CodeGraph inside opencode's Bun
 * runtime, where `node:sqlite` is not available but `bun:sqlite` is.
 */

import { sqliteEngineMode } from '../../sqlite-engine/addon';
import { bridgeClient, getBridgeModule, openBridgeHandle, type BridgeClient } from '../../sqlite-engine/bridge';
import { toWslSharedIndexError } from './wsl-shared-index';

export interface SqliteStatement {
  run(...params: any[]): { changes: number; lastInsertRowid: number | bigint };
  get(...params: any[]): any;
  all(...params: any[]): any[];
  iterate(...params: any[]): IterableIterator<any>;
  /**
   * (R1 A10) Optional deterministic release of the native statement handle.
   * bun:sqlite exposes Statement.finalize(); node:sqlite's StatementSync has
   * no public finalizer (handles are reclaimed by GC / db close), so the node
   * adapter leaves this undefined.
   */
  finalize?(): void;
}

export interface SqliteDatabase {
  prepare(sql: string): SqliteStatement;
  exec(sql: string): void;
  pragma(str: string, options?: { simple?: boolean }): any;
  transaction<T>(fn: (...args: any[]) => T): (...args: any[]) => T;
  close(): void;
  readonly open: boolean;
  /** Undefined on a runtime without `isTransaction`; callers must then not memoize. */
  readonly inTransaction?: boolean;
}

/**
 * The active SQLite backend. Kept as a named type so `chimera status` and the
 * per-instance reporting have a stable shape across embedded runtimes.
 */
export type SqliteBackend = 'rust-sqlite' | 'node-sqlite' | 'bun-sqlite';

export interface CreateDatabaseOptions {
  readOnly?: boolean;
}

type NamedParameterMap = Record<string, unknown>;

function isPlainParameterMap(value: unknown): value is NamedParameterMap {
  return Object.prototype.toString.call(value) === '[object Object]';
}

function expandNamedParameters(value: unknown): unknown {
  if (!isPlainParameterMap(value)) return value;

  const expanded: NamedParameterMap = { ...value };
  for (const [rawKey, paramValue] of Object.entries(value)) {
    const key = rawKey.match(/^[@$:](.+)$/)?.[1] ?? rawKey;
    if (!Object.prototype.hasOwnProperty.call(expanded, key)) {
      expanded[key] = paramValue;
    }
    if (!Object.prototype.hasOwnProperty.call(expanded, `@${key}`)) {
      expanded[`@${key}`] = paramValue;
    }
    if (!Object.prototype.hasOwnProperty.call(expanded, `$${key}`)) {
      expanded[`$${key}`] = paramValue;
    }
    if (!Object.prototype.hasOwnProperty.call(expanded, `:${key}`)) {
      expanded[`:${key}`] = paramValue;
    }
  }

  return expanded;
}

function normalizeStatementParams(params: any[]): any[] {
  return params.map(expandNamedParameters);
}

function simplePragmaValue(row: unknown): unknown {
  return row && typeof row === 'object' ? Object.values(row)[0] : row;
}

/**
 * What a failed adapter call throws: the error itself, or — for a "disk I/O
 * error" on a WSL index that Windows Chimera shares — the actionable rewrite
 * (upstream #995). Every open runs its PRAGMAs and first reads through the
 * adapter methods, and so does every later query. `iterate()` is left raw: a
 * row-by-row wrapper would tax the unbounded scans it exists for, and a
 * session reads through `get`/`all` long before it reaches one.
 */
function adapterFailure(dbPath: string, err: unknown): unknown {
  return toWslSharedIndexError(err, dbPath) ?? err;
}

/**
 * Wraps Node's built-in `node:sqlite` (`DatabaseSync`) to match the
 * better-sqlite3 interface the rest of the code expects.
 *
 * node:sqlite is real SQLite compiled into Node, so it supports WAL, FTS5,
 * mmap, and `@named` params natively — the only shims needed are the
 * better-sqlite3 conveniences node:sqlite omits: a `.pragma()` helper, a
 * `.transaction()` helper, and `open` (node:sqlite exposes `isOpen`).
 */
class NodeSqliteAdapter implements SqliteDatabase {
  private _db: any;
  private readonly _dbPath: string;
  /** Active transaction depth — nested transaction() calls JOIN the outer unit. */
  private txnDepth = 0;

  constructor(dbPath: string, options: CreateDatabaseOptions = {}) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { DatabaseSync } = require('node:sqlite');
    this._dbPath = dbPath;
    this._db = options.readOnly ? new DatabaseSync(dbPath, { readOnly: true }) : new DatabaseSync(dbPath);
  }

  get open(): boolean {
    return this._db.isOpen;
  }

  get inTransaction(): boolean | undefined {
    return this._db.isTransaction;
  }

  private failure(err: unknown): unknown {
    return adapterFailure(this._dbPath, err);
  }

  prepare(sql: string): SqliteStatement {
    // node:sqlite matches better-sqlite3's calling convention (variadic
    // positional args, or a single object for @named params), so params forward
    // through unchanged.
    let stmt: any;
    try {
      stmt = this._db.prepare(sql);
    } catch (err) {
      throw this.failure(err);
    }
    const failure = (err: unknown): unknown => this.failure(err);
    return {
      run(...params: any[]) {
        let r: any;
        try {
          r = stmt.run(...params);
        } catch (err) {
          throw failure(err);
        }
        return {
          changes: Number(r?.changes ?? 0),
          lastInsertRowid: r?.lastInsertRowid ?? 0,
        };
      },
      get(...params: any[]) {
        try {
          return stmt.get(...params);
        } catch (err) {
          throw failure(err);
        }
      },
      all(...params: any[]) {
        try {
          return stmt.all(...params);
        } catch (err) {
          throw failure(err);
        }
      },
      iterate(...params: any[]) {
        // node:sqlite StatementSync.iterate returns a live cursor — O(1)
        // memory streaming for whole-kind scans (upstream #610).
        return stmt.iterate(...params);
      },
    };
  }

  exec(sql: string): void {
    try {
      this._db.exec(sql);
    } catch (err) {
      throw this.failure(err);
    }
  }

  pragma(str: string, options?: { simple?: boolean }): any {
    const trimmed = str.trim();
    // Write pragma ("key = value"): node:sqlite is real SQLite, so every pragma
    // (WAL, mmap, synchronous, …) applies as-is.
    if (trimmed.includes('=')) {
      this.exec(`PRAGMA ${trimmed}`);
      return;
    }
    // Read pragma. Default: the row object (e.g. { journal_mode: 'wal' }).
    // `{ simple: true }` returns just the single column value, like better-sqlite3.
    const row = this.prepare(`PRAGMA ${trimmed}`).get();
    if (options?.simple) {
      return simplePragmaValue(row);
    }
    return row;
  }

  transaction<T>(fn: (...args: any[]) => T): (...args: any[]) => T {
    return (...args: any[]) => {
      // Nested transactions JOIN the outer one: SQLite has no nested BEGIN,
      // and composed query-layer helpers (insertNodes/insertEdges/deleteFile
      // …) must stay atomic as ONE unit when a caller wraps them — the fork
      // adaptation of upstream 58c07e874's replace-in-one-transaction rule.
      // Standalone use is unchanged.
      if (this.txnDepth > 0) {
        this.txnDepth++;
        try {
          return fn(...args);
        } finally {
          this.txnDepth--;
        }
      }
      this._db.exec('BEGIN');
      this.txnDepth++;
      try {
        const result = fn(...args);
        this._db.exec('COMMIT');
        return result;
      } catch (error) {
        this._db.exec('ROLLBACK');
        throw error;
      } finally {
        this.txnDepth--;
      }
    };
  }

  close(): void {
    // node:sqlite's DatabaseSync.close() throws if already closed; make it
    // idempotent to match better-sqlite3 (callers may close more than once).
    if (this._db.isOpen) this._db.close();
  }
}

/**
 * Wraps Bun's built-in `bun:sqlite` to match the same better-sqlite3-shaped
 * surface as NodeSqliteAdapter.
 *
 * Bun's named parameter binding is stricter than node:sqlite/better-sqlite3:
 * SQL parameters like `@id` require object keys named `@id`, while CodeGraph's
 * query layer passes `{ id: value }`. The statement wrapper expands named
 * parameter objects so the query layer remains backend-agnostic.
 */
class BunSqliteAdapter implements SqliteDatabase {
private _db: any;
  private readonly _dbPath: string;
  private _open = true;
  /** Active transaction depth — nested transaction() calls JOIN the outer unit. */
  private txnDepth = 0;

  constructor(dbPath: string, options: CreateDatabaseOptions = {}) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { Database } = require('bun:sqlite');
    this._dbPath = dbPath;
    this._db = new Database(dbPath, options.readOnly ? { readonly: true } : undefined);
  }

  get open(): boolean {
    return this._open;
  }

  get inTransaction(): boolean | undefined {
    // bun:sqlite spells the getter `inTransaction`; node:sqlite uses
    // `isTransaction` (see NodeSqliteAdapter above).
    return this._db.inTransaction;
  }

  private failure(err: unknown): unknown {
    return adapterFailure(this._dbPath, err);
  }

  prepare(sql: string): SqliteStatement {
    let stmt: any;
    try {
      stmt = this._db.prepare(sql);
    } catch (err) {
      throw this.failure(err);
    }
    const failure = (err: unknown): unknown => this.failure(err);
    return {
      run(...params: any[]) {
        let r: any;
        try {
          r = stmt.run(...normalizeStatementParams(params));
        } catch (err) {
          throw failure(err);
        }
        return {
          changes: Number(r?.changes ?? 0),
          lastInsertRowid: r?.lastInsertRowid ?? 0,
        };
      },
      get(...params: any[]) {
        try {
          return stmt.get(...normalizeStatementParams(params));
        } catch (err) {
          throw failure(err);
        }
      },
      all(...params: any[]) {
        try {
          return stmt.all(...normalizeStatementParams(params));
        } catch (err) {
          throw failure(err);
        }
      },
      iterate(...params: any[]) {
        // bun:sqlite Statement.iterate returns a live cursor — O(1) memory
        // streaming for whole-kind scans.
        return stmt.iterate(...normalizeStatementParams(params));
      },
      finalize() {
        // (R1 A10) Deterministic native handle release for QueryBuilder.dispose().
        stmt.finalize?.();
      },
    };
  }

  exec(sql: string): void {
    try {
      this._db.exec(sql);
    } catch (err) {
      throw this.failure(err);
    }
  }

  pragma(str: string, options?: { simple?: boolean }): any {
    const trimmed = str.trim();
    if (trimmed.includes('=')) {
      this.exec(`PRAGMA ${trimmed}`);
      return;
    }

    const row = this.prepare(`PRAGMA ${trimmed}`).get();
    if (options?.simple) {
      return simplePragmaValue(row);
    }
    return row;
  }

  transaction<T>(fn: (...args: any[]) => T): (...args: any[]) => T {
    return (...args: any[]) => {
      // Nested transactions JOIN the outer one — see NodeSqliteAdapter.
      if (this.txnDepth > 0) {
        this.txnDepth++;
        try {
          return fn(...args);
        } finally {
          this.txnDepth--;
        }
      }
      this._db.exec('BEGIN');
      this.txnDepth++;
      try {
        const result = fn(...args);
        this._db.exec('COMMIT');
        return result;
      } catch (error) {
        this._db.exec('ROLLBACK');
        throw error;
      } finally {
        this.txnDepth--;
      }
    };
  }

  close(): void {
    if (!this._open) return;
    this._db.close();
    this._open = false;
  }
}

class RustSqliteAdapter implements SqliteDatabase {
  private readonly _client: BridgeClient;
  private readonly _dbPath: string;

  constructor(dbPath: string, options: CreateDatabaseOptions = {}) {
    this._dbPath = dbPath;
    const mod = getBridgeModule();
    if (!mod) {
      throw new Error('native SQLite engine selected but chimera-session-data bridge is unavailable');
    }
    this._client = bridgeClient(
      mod,
      openBridgeHandle(mod, dbPath, { readonly: options.readOnly, create: !options.readOnly })
    );
  }

  get open(): boolean {
    return this._client.open;
  }

  get inTransaction(): boolean | undefined {
    try {
      return this._client.inTransaction;
    } catch (err) {
      throw this.failure(err);
    }
  }

  private failure(err: unknown): unknown {
    return adapterFailure(this._dbPath, err);
  }

  prepare(sql: string): SqliteStatement {
    let stmt: ReturnType<BridgeClient['prepare']>;
    try {
      stmt = this._client.prepare(sql);
    } catch (err) {
      throw this.failure(err);
    }
    const failure = (err: unknown): unknown => this.failure(err);
    return {
      run(...params: any[]) {
        try {
          return stmt.run(...params);
        } catch (err) {
          throw failure(err);
        }
      },
      get(...params: any[]) {
        try {
          return stmt.get(...params) ?? undefined;
        } catch (err) {
          throw failure(err);
        }
      },
      all(...params: any[]) {
        try {
          return stmt.all(...params);
        } catch (err) {
          throw failure(err);
        }
      },
      iterate(...params: any[]) {
        return stmt.iterate(...params);
      },
    };
  }

  exec(sql: string): void {
    try {
      this._client.exec(sql);
    } catch (err) {
      throw this.failure(err);
    }
  }

  pragma(str: string, options?: { simple?: boolean }): any {
    try {
      return this._client.pragma(str, options);
    } catch (err) {
      throw this.failure(err);
    }
  }

  transaction<T>(fn: (...args: any[]) => T): (...args: any[]) => T {
    return this._client.transaction(fn);
  }

  close(): void {
    try {
      this._client.close();
    } catch (err) {
      throw this.failure(err);
    }
  }
}

function isBunRuntime(): boolean {
  return typeof (process.versions as Record<string, string | undefined>).bun === 'string';
}

/**
 * Create a database connection backed by the current runtime's built-in SQLite.
 *
 * Returns the active backend alongside the db so each `DatabaseConnection` can
 * report it per-instance — MCP can open multiple project DBs in one process, so
 * a process-global would race.
 */
export function createDatabase(
  dbPath: string,
  options: CreateDatabaseOptions = {}
): { db: SqliteDatabase; backend: SqliteBackend } {
  if (sqliteEngineMode() === 'native') {
    try {
      return { db: new RustSqliteAdapter(dbPath, options), backend: 'rust-sqlite' };
    } catch (error) {
      const shared = toWslSharedIndexError(error, dbPath);
      if (shared) throw shared;
      throw error;
    }
  }

  const attempts: Array<{
    backend: SqliteBackend;
    open: () => SqliteDatabase;
  }> = isBunRuntime()
    ? [
      { backend: 'bun-sqlite', open: () => new BunSqliteAdapter(dbPath, options) },
      { backend: 'node-sqlite', open: () => new NodeSqliteAdapter(dbPath, options) },
    ]
    : [
      { backend: 'node-sqlite', open: () => new NodeSqliteAdapter(dbPath, options) },
      { backend: 'bun-sqlite', open: () => new BunSqliteAdapter(dbPath, options) },
    ];

  const errors: string[] = [];
  for (const attempt of attempts) {
    try {
      return { db: attempt.open(), backend: attempt.backend };
    } catch (error) {
      // A "disk I/O error" on a WSL index that Windows Chimera shares is an
      // explained condition, not a missing-backend case — surface the
      // actionable rewrite instead of falling through to the next backend
      // (which would fail the same way) and the generic wrap below (#995).
      const shared = toWslSharedIndexError(error, dbPath);
      if (shared) throw shared;
      const msg = error instanceof Error ? error.message : String(error);
      errors.push(`${attempt.backend}: ${msg}`);
    }
  }

  throw new Error(
    'Failed to open SQLite via a built-in runtime backend.\n' +
    'CodeGraph requires node:sqlite (Node.js 22.5+) or bun:sqlite when embedded in Bun.\n' +
    `Underlying errors:\n${errors.map((msg) => `- ${msg}`).join('\n')}`
  );
}
