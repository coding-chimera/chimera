/**
 * Database Layer
 *
 * Handles SQLite database initialization and connection management.
 */

import { createDatabase, type SqliteDatabase, type SqliteBackend } from './sqlite-adapter';
import { classifySqliteFilesystem } from '../../sqlite-engine/fs-policy';
import * as fs from 'fs';
import * as path from 'path';
import { SchemaVersion } from '../types';
import { GraphSchemaMigrationRequiredError, defaultLogger } from '../errors';
import { runMigrations, getCurrentVersion, CURRENT_SCHEMA_VERSION } from './migrations';
import {
  checkExtractionSemantics,
  type ExtractionSemanticsStatus,
} from './extraction-version';
import {
  StorageExtension,
  StorageExtensionMigrationRecord,
  applyStorageExtension,
  getStorageExtensionHistory,
  getStorageExtensionVersion,
} from './extensions';
import { DATABASE_FILENAME, getGraphDataRootInfo } from '../directory';
// Boundary invariant: never import @opencode-ai/core modules from src/graph/.
// The lazy require('../index') sites in mcp/{engine,tools}.ts must not transitively
// reach a top-level await (core/util/log -> core/global), or bun compile fails.
// Use ../errors defaultLogger ([CodeGraph] console diagnostics) instead.

export type { SqliteDatabase, SqliteBackend } from './sqlite-adapter';
export type {
  StorageExtension,
  StorageExtensionMigration,
  StorageExtensionMigrationRecord,
} from './extensions';
export { getPendingStorageExtensionMigrations } from './extensions';
export {
  EXTRACTION_SEMANTICS_METADATA_KEY,
  EXTRACTION_SEMANTICS_VERSION,
  checkExtractionSemantics,
  encodeExtractionSemanticsStamp,
  type ExtractionSemanticsStamp,
  type ExtractionSemanticsStatus,
} from './extraction-version';

declare const CHIMERA_DB_SCHEMA: string | undefined;

export interface DatabaseOpenOptions {
  readOnly?: boolean;
  storageExtensions?: readonly StorageExtension[];
  /**
   * Per-connection page-cache override in MB. Defaults to the
   * CHIMERA_SQLITE_CACHE_MB env (16MB). Pooled read-only opens pass a
   * smaller budget (see src/chimera/read-only-pool.ts); writer opens and
   * direct opens never set it, so their behavior is unchanged.
   */
  cacheSizeMB?: number;
}

const sqlitePragmaMB = (name: string, fallback: number) => {
  const raw = process.env[name];
  const value = raw === undefined ? fallback : Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
};

// Hot/cold OS-level tuning: mmap keeps hot pages resident and lets the OS evict
// cold pages back to disk; cache_size is the per-connection page cache. A resident
// process can hold several project connections at once (e.g. the web server), so
// these defaults favor the long-lived query case over raw index-build throughput:
// a short-lived index/sync run can raise them via CHIMERA_SQLITE_CACHE_MB /
// CHIMERA_SQLITE_MMAP_MB (see docs/configuration.md). Both are env-overridable.
const sqliteCacheKiB = () => Math.max(1024, sqlitePragmaMB('CHIMERA_SQLITE_CACHE_MB', 16) * 1024);
const sqliteMmapBytes = () => sqlitePragmaMB('CHIMERA_SQLITE_MMAP_MB', 32) * 1024 * 1024;
// Per-open cache override (pooled read-only opens); falls back to the env default.
const sqliteCacheKiBFor = (options: DatabaseOpenOptions) =>
  options.cacheSizeMB !== undefined && Number.isFinite(options.cacheSizeMB) && options.cacheSizeMB >= 0
    ? Math.max(1024, Math.floor(options.cacheSizeMB) * 1024)
    : sqliteCacheKiB();
// temp_store stays FILE by default: chimera runs inside an agent runtime where
// large sorts/joins spilling to disk are safer than unbounded memory. Set
// CHIMERA_SQLITE_TEMP_STORE=MEMORY to mirror upstream codegraph's default.
const sqliteTempStore = () => process.env.CHIMERA_SQLITE_TEMP_STORE?.toUpperCase() === 'MEMORY' ? 'MEMORY' : 'FILE';

/**
 * WAL size past which `healOversizedWal` (run at every writable `open`)
 * checkpoints and truncates the file, and to which `journal_size_limit` clips
 * the WAL after any resetting checkpoint. A SIGKILL'd process (OOM, a crash,
 * a watchdog) can leave an arbitrarily large WAL behind — a whole
 * deferred-sync run's worth — and nothing in a later session ever shrank it:
 * PASSIVE checkpoints fold frames but keep the file at its high-water mark,
 * and the one shrinking path (a clean last-connection close) is exactly what
 * a killed-process world never takes. The file just grew, killed session
 * after killed session, until the disk filled (25.6 GB observed upstream,
 * 02c0e2c #1431/#1490). 64 MB is far above anything a healthy open ever sees
 * (a clean close deletes the WAL) yet small enough to cap the leak.
 * Override with `CODEGRAPH_WAL_HEAL_MB` (also feeds `journal_size_limit`).
 */
export const WAL_HEAL_THRESHOLD_BYTES = resolveWalHealBytes(process.env.CODEGRAPH_WAL_HEAL_MB);

/** Resolve the heal threshold from the env override (MB); invalid ⇒ 64 MB. */
export function resolveWalHealBytes(envVal: string | undefined): number {
  if (envVal !== undefined && envVal !== '') {
    const n = Number(envVal);
    if (Number.isFinite(n) && n > 0) return Math.floor(n * 1024 * 1024);
  }
  return 64 * 1024 * 1024;
}

function configureConnection(db: SqliteDatabase, options: DatabaseOpenOptions = {}, dbPath?: string): void {
  const policy = dbPath ? classifySqliteFilesystem(dbPath) : undefined;
  const mmapBytes = policy && !policy.allowMmap ? 0 : sqliteMmapBytes();
  db.pragma('busy_timeout = 5000');
  db.pragma('foreign_keys = ON');
  db.pragma(`cache_size = -${sqliteCacheKiBFor(options)}`);
  db.pragma(`mmap_size = ${mmapBytes}`);
  if (options.readOnly) {
    db.pragma('query_only = ON');
    return;
  }
  db.pragma(`journal_mode = ${policy?.journalMode ?? 'WAL'}`);
  db.pragma('synchronous = NORMAL');
  db.pragma(`temp_store = ${sqliteTempStore()}`);
  // Without a journal_size_limit the -wal file never shrinks below its
  // high-water mark while a connection lives: checkpoints fold frames back
  // but leave the file at full size, so one giant deferred-index WAL stays
  // giant forever. With the limit set, any checkpoint that resets the WAL
  // truncates the file back down. Killed-process leftovers are handled
  // separately by healOversizedWal() at open (upstream 02c0e2c, #1431).
  db.pragma(`journal_size_limit = ${WAL_HEAL_THRESHOLD_BYTES}`);
}

function loadInitialSchema(): string {
  if (typeof CHIMERA_DB_SCHEMA === 'string') return CHIMERA_DB_SCHEMA;
  return fs.readFileSync(path.join(import.meta.dirname, 'schema.sql'), 'utf-8');
}

/**
 * Database connection wrapper with lifecycle management
 */
export class DatabaseConnection {
  private db: SqliteDatabase;
  private dbPath: string;
  private backend: SqliteBackend;
  private readOnly: boolean;
  /**
   * Lazily-opened connection dedicated to `wal_checkpoint` PRAGMAs. One
   * connection is reused across all passes of all backfills: the old
   * per-pass create+close churned fds and lock acquisition on every
   * checkpoint attempt, which turned a pinned-WAL retry storm into pure
   * main-thread spinning.
   */
  private checkpointConn: SqliteDatabase | null = null;

  private constructor(db: SqliteDatabase, dbPath: string, backend: SqliteBackend, readOnly = false) {
    this.db = db;
    this.dbPath = dbPath;
    this.backend = backend;
    this.readOnly = readOnly;
  }

  /**
   * Initialize a new database at the given path
   */
  static initialize(dbPath: string, options: Pick<DatabaseOpenOptions, 'storageExtensions'> = {}): DatabaseConnection {
    // Ensure parent directory exists
    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    // Create and configure database
    const { db, backend } = createDatabase(dbPath);
    const conn = new DatabaseConnection(db, dbPath, backend);

    try {
      configureConnection(db, {}, dbPath);

      // Run schema initialization
      db.exec(loadInitialSchema());

      // Record current schema version so migrations aren't re-applied on open
      const currentVersion = getCurrentVersion(db);
      if (currentVersion < CURRENT_SCHEMA_VERSION) {
        db.prepare(
          'INSERT OR IGNORE INTO schema_versions (version, applied_at, description) VALUES (?, ?, ?)'
        ).run(CURRENT_SCHEMA_VERSION, Date.now(), 'Initial schema includes all migrations');
      }

      for (const extension of options.storageExtensions ?? []) {
        conn.applyStorageExtension(extension);
      }
      return conn;
    } catch (error) {
      try { conn.close(); } catch { }
      throw error;
    }
  }

  /**
   * Create a store-only database: a valid SQLite file carrying the schema-
   * version stamp and the given storage-extension tables, but NONE of the
   * graph schema tables. Consumers use this to persist coordination state
   * (Chimera edit-intent claims) in a project whose graph is not initialized.
   *
   * The schema_versions row is stamped at CURRENT_SCHEMA_VERSION so later
   * {@link DatabaseConnection.open} calls skip graph migrations, and the graph
   * stays uninitialized as seen by `isInitialized()` (its probe wants the
   * `nodes` table, which is absent here). A later explicit `chimera graph
   * init` applies the idempotent schema.sql in place over this file, so the
   * coordination tables survive unchanged when the graph arrives.
   *
   * This is an explicit write flow: like {@link initialize}, it creates the
   * directory and the database file. Read-only surfaces must not call it.
   */
  static initializeStoreOnly(dbPath: string, options: Pick<DatabaseOpenOptions, 'storageExtensions'> = {}): DatabaseConnection {
    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const { db, backend } = createDatabase(dbPath);
    const conn = new DatabaseConnection(db, dbPath, backend);

    try {
      configureConnection(db, {}, dbPath);
      // DDL mirrors schema.sql's schema_versions so a later graph migration
      // pass sees the identical table (CREATE IF NOT EXISTS is a no-op).
      db.exec(
        'CREATE TABLE IF NOT EXISTS schema_versions (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL, description TEXT)',
      );
      db.prepare(
        'INSERT OR IGNORE INTO schema_versions (version, applied_at, description) VALUES (?, ?, ?)',
      ).run(CURRENT_SCHEMA_VERSION, Date.now(), 'Store-only database: extension tables only, graph schema not installed');

      for (const extension of options.storageExtensions ?? []) {
        conn.applyStorageExtension(extension);
      }
      return conn;
    } catch (error) {
      try { conn.close(); } catch { }
      throw error;
    }
  }

  /**
   * Open an existing database
   */
  static open(dbPath: string, options: DatabaseOpenOptions = {}): DatabaseConnection {
    if (!fs.existsSync(dbPath)) {
      throw new Error(`Database not found: ${dbPath}`);
    }

    const { db, backend } = createDatabase(dbPath, { readOnly: options.readOnly });
    const conn = new DatabaseConnection(db, dbPath, backend, options.readOnly ?? false);

    try {
      configureConnection(db, options, dbPath);

      // Check and run migrations if needed
      const currentVersion = getCurrentVersion(db);
      if (currentVersion < CURRENT_SCHEMA_VERSION) {
        if (options.readOnly) {
          throw new GraphSchemaMigrationRequiredError(currentVersion, CURRENT_SCHEMA_VERSION);
        }
        runMigrations(db, currentVersion);
      }

      for (const extension of options.storageExtensions ?? []) {
        conn.applyStorageExtension(extension);
      }

      // Self-heal a killed session's leftover oversized WAL (upstream
      // 02c0e2c, #1431) — one statSync when healthy, sidecar-connection
      // checkpoint+truncate when not. Read-only opens must never mutate the
      // database, so they skip the heal.
      if (!options.readOnly) void conn.healOversizedWal();

      return conn;
    } catch (error) {
      try { conn.close(); } catch { }
      defaultLogger.error('graph database open failed', {
        path: dbPath,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  /**
   * Get the underlying database instance
   */
  getDb(): SqliteDatabase {
    return this.db;
  }

  /**
   * Get the SQLite backend serving this connection. Per-instance so
   * MCP cross-project queries report the right backend even when
   * multiple project DBs are open in the same process.
   */
  getBackend(): SqliteBackend {
    return this.backend;
  }

  /**
   * Whether this connection was opened in read-only mode.
   */
  isReadOnly(): boolean {
    return this.readOnly;
  }

  /**
   * Get database file path
   */
  getPath(): string {
    return this.dbPath;
  }

  /**
   * The journal mode actually in effect (e.g. 'wal', 'delete').
   *
   * SQLite silently keeps the prior mode if WAL can't be enabled — e.g. on
   * filesystems without shared-memory support (some network/virtualized mounts,
   * WSL2 /mnt), and always on the wasm backend. So the effective mode can differ
   * from what `configureConnection` requested. Surfaced in `chimera status` so
   * a "database is locked" report is triageable: 'wal' ⇒ readers never block on a
   * writer; anything else ⇒ they can. See issue #238.
   */
  getJournalMode(): string {
    const raw = this.db.pragma('journal_mode');
    const row = Array.isArray(raw) ? raw[0] : raw;
    const mode = row && typeof row === 'object'
      ? (row as Record<string, unknown>).journal_mode
      : row;
    return String(mode ?? '').toLowerCase();
  }

  /**
   * Get current schema version
   */
  getSchemaVersion(): SchemaVersion | null {
    const row = this.db
      .prepare('SELECT version, applied_at, description FROM schema_versions ORDER BY version DESC LIMIT 1')
      .get() as { version: number; applied_at: number; description: string | null } | undefined;

    if (!row) return null;

    return {
      version: row.version,
      appliedAt: row.applied_at,
      description: row.description ?? undefined,
    };
  }

  /**
   * Compare this database's extraction-semantics stamp against the current
   * extractor. Pure SELECT: safe on a read-only connection, and it never
   * stamps, creates, or migrates anything (see db/extraction-version.ts for
   * the lenient unstamped policy).
   */
  extractionSemanticsStatus(): ExtractionSemanticsStatus {
    return checkExtractionSemantics(this.db);
  }

  /**
   * Apply a namespaced storage extension to this database.
   */
  applyStorageExtension(extension: StorageExtension): void {
    applyStorageExtension(this.db, extension, { readOnly: this.readOnly });
  }

  /**
   * Get the currently applied version for a storage extension.
   */
  getStorageExtensionVersion(extensionID: string): number {
    return getStorageExtensionVersion(this.db, extensionID);
  }

  /**
   * Get the applied migration history for a storage extension.
   */
  getStorageExtensionHistory(extensionID: string): StorageExtensionMigrationRecord[] {
    return getStorageExtensionHistory(this.db, extensionID);
  }

  /**
   * Execute a function within a transaction
   */
  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  /**
   * Get database file size in bytes
   */
  getSize(): number {
    const stats = fs.statSync(this.dbPath);
    return stats.size;
  }

  /**
   * Optimize database (vacuum and analyze)
   */
  optimize(): void {
    this.db.exec('VACUUM');
    this.db.exec('ANALYZE');
  }

  /**
   * Lightweight, non-blocking maintenance to run after bulk writes
   * (indexAll, sync). Two operations:
   *
   *   - `PRAGMA optimize` — incremental ANALYZE; SQLite only re-analyzes
   *     tables whose row counts changed materially since the last
   *     ANALYZE. Without it, the query planner has no statistics on the
   *     freshly-bulk-loaded tables and can pick suboptimal indexes.
   *
   *   - `PRAGMA wal_checkpoint(PASSIVE)` — fold pending WAL pages back
   *     into the main database file so the WAL file doesn't grow
   *     unboundedly between automatic checkpoints (auto-fires at 1000
   *     pages by default; large indexAll runs blow past that).
   *
   * Both operations are silently swallowed on failure — they're a
   * best-effort optimization, never load-bearing for correctness.
   */
  runMaintenance(): void {
    try {
      this.db.exec('PRAGMA optimize');
    } catch {
      // ignore
    }
    try {
      this.db.exec('PRAGMA wal_checkpoint(PASSIVE)');
    } catch {
      // ignore (e.g., not in WAL mode)
    }
  }

  /**
   * Current WAL sidecar file size in bytes (0 when absent). Used by the
   * WalCheckpointValve to bound growth while auto-checkpointing is deferred.
   */
  getWalSizeBytes(): number {
    try {
      const walPath = `${this.dbPath}-wal`;
      return fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;
    } catch {
      return 0;
    }
  }

  /**
   * Current wal_autocheckpoint page count (default 1000).
   */
  getWalAutocheckpoint(): number {
    const row = this.db.pragma('wal_autocheckpoint', { simple: true }) as number | undefined;
    return typeof row === 'number' ? row : 1000;
  }

  /**
   * Database page size in bytes. A WAL frame is page_size + 24B of frame
   * header; callers that only need a conservative byte estimate (the valve's
   * partial-progress credit) can use this and under-credit the header.
   * Defensive against a closed connection (the valve may still be draining a
   * backfill when the DB shuts down): falls back to SQLite's common default.
   */
  getPageSizeBytes(): number {
    try {
      const row = this.db.pragma('page_size', { simple: true }) as number | undefined;
      return typeof row === 'number' && row > 0 ? row : 4096;
    } catch {
      return 4096;
    }
  }

  /**
   * Override wal_autocheckpoint (0 = fully defer automatic checkpoints).
   */
  setWalAutocheckpoint(pages: number): void {
    this.db.pragma(`wal_autocheckpoint = ${pages}`);
  }

  /**
   * Fold pending WAL frames into the main DB with PRAGMA wal_checkpoint(PASSIVE)
   * on a SEPARATE, reused connection, so the writer connection is never
   * blocked. PASSIVE never blocks writers; the off-connection checkpoint is
   * what the WalCheckpointValve uses to keep a deferred WAL bounded. Runs on
   * the main thread (worker off-loading is a later refinement). Returns the
   * checkpoint row, or null when the checkpoint is unavailable (e.g. non-WAL
   * mode).
   *
   * The checkpoint connection must be WRITABLE: SQLite folds WAL frames by
   * writing them back into the main DB file, so a read-only connection raises
   * SQLITE_READONLY and no frames move (a regression that let the deferred
   * WAL grow unbounded during bulk indexing).
   */
  async checkpointWalPassive(): Promise<{ busy: number; log: number; checkpointed: number } | null> {
    return this.checkpointWal('PASSIVE');
  }

  /**
   * Like {@link checkpointWalPassive} but with PRAGMA wal_checkpoint(TRUNCATE):
   * after folding every frame, TRUNCATE also shrinks the WAL file back to zero
   * bytes, reclaiming the file's high-water size. Use at phase/run boundaries
   * when no readers are pinned; PASSIVE never reclaims file size.
   */
  async checkpointWalTruncate(): Promise<{ busy: number; log: number; checkpointed: number } | null> {
    return this.checkpointWal('TRUNCATE');
  }

  /**
   * Shrink a leftover oversized WAL (upstream 02c0e2c, #1431). A SIGKILL'd
   * session — OOM, a crash, a watchdog — leaves its WAL on disk, the next
   * session appends to the same file, and nothing ever truncates it: PASSIVE
   * checkpoints fold frames but keep the file at its high-water mark, and the
   * one shrinking path (a clean last-connection close) is exactly what the
   * killed world never takes. Unbounded growth until the disk fills.
   *
   * Called fire-and-forget from every writable `open()`: cost is one statSync
   * when the WAL is small (the overwhelmingly common case). Past the threshold
   * it runs PASSIVE fold then TRUNCATE on the sidecar checkpoint connection,
   * whose busy_timeout degrades a racing writer/reader to a no-op that the
   * next open retries rather than a stall. `thresholdBytes` is injectable for
   * tests; production always uses WAL_HEAL_THRESHOLD_BYTES.
   */
  async healOversizedWal(thresholdBytes: number = WAL_HEAL_THRESHOLD_BYTES): Promise<{ healed: boolean; beforeBytes: number; afterBytes: number }> {
    const beforeBytes = this.getWalSizeBytes();
    if (beforeBytes <= thresholdBytes) {
      return { healed: false, beforeBytes, afterBytes: beforeBytes };
    }
    // Single-flight: open() fires this fire-and-forget and callers may also
    // invoke it explicitly. Two concurrent passes DEFEAT each other — each
    // checkpoint sees the other as a busy reader and no-ops — so share one
    // in-flight pass instead of racing.
    this.walHeal ??= this.runWalHeal(beforeBytes, thresholdBytes).finally(() => { this.walHeal = null; });
    return this.walHeal;
  }

  private walHeal: Promise<{ healed: boolean; beforeBytes: number; afterBytes: number }> | null = null;

  private async runWalHeal(beforeBytes: number, thresholdBytes: number): Promise<{ healed: boolean; beforeBytes: number; afterBytes: number }> {
    // A racing reader/writer (another session healing the same file, a query
    // warming up) degrades a checkpoint pass to a busy no-op — retry a few
    // times before leaving the rest to the next open.
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 300));
      await this.checkpointWalPassive();
      await this.checkpointWalTruncate();
      if (this.getWalSizeBytes() <= thresholdBytes) break;
    }
    const afterBytes = this.getWalSizeBytes();
    if (process.env.CODEGRAPH_WAL_VALVE_DEBUG) {
      console.error(`[wal-heal] oversized WAL at open: ${Math.round(beforeBytes / (1024 * 1024))}MB -> ${Math.round(afterBytes / (1024 * 1024))}MB`);
    }
    return { healed: afterBytes < beforeBytes, beforeBytes, afterBytes };
  }

  private async checkpointWal(mode: 'PASSIVE' | 'TRUNCATE'): Promise<{ busy: number; log: number; checkpointed: number } | null> {
    try {
      const db = this.getCheckpointConnection();
      const row = db.prepare(`PRAGMA wal_checkpoint(${mode})`).get() as
        { busy?: number; log?: number; checkpointed?: number } | undefined;
      if (!row) return null;
      return {
        busy: Number(row.busy ?? 0),
        log: Number(row.log ?? 0),
        checkpointed: Number(row.checkpointed ?? 0),
      };
    } catch (error) {
      // A writable checkpoint can fail transiently (busy writer, read-only
      // filesystem). Return null — the valve treats null as "machinery
      // unavailable" and retries next tick — but surface the reason instead of
      // swallowing it silently. Drop the cached handle so a poisoned
      // connection never sticks: the next call opens a fresh one.
      this.closeCheckpointConnection();
      console.warn(`wal_checkpoint(${mode}) failed:`, error instanceof Error ? error.message : String(error));
      return null;
    }
  }

  /** Open-on-demand checkpoint connection. Deliberately bypasses
   * configureConnection: it must stay writable and must not flip journal_mode,
   * but it does need the writer's busy timeout so lock contention waits
   * instead of failing instantly. */
  private getCheckpointConnection(): SqliteDatabase {
    if (this.checkpointConn) return this.checkpointConn;
    const { db } = createDatabase(this.dbPath);
    db.pragma('busy_timeout = 5000');
    if (!classifySqliteFilesystem(this.dbPath).allowMmap) {
      db.pragma('mmap_size = 0');
    }
    this.checkpointConn = db;
    return db;
  }

  private closeCheckpointConnection(): void {
    if (!this.checkpointConn) return;
    try {
      this.checkpointConn.close();
    } catch {
      // already gone — clearing the reference is what matters
    }
    this.checkpointConn = null;
  }

  /**
   * Close the database connection (and the sidecar checkpoint connection).
   */
  close(): void {
    this.closeCheckpointConnection();
    this.db.close();
  }

  /**
   * Release SQLite memory caches without closing the connection (PRAGMA shrink_memory).
   * Useful for freeing heap after a tool call while keeping the connection open for reuse.
   */
  shrinkMemory(): void {
    this.db.pragma("shrink_memory");
  }


  /**
   * Check if the database connection is open
   */
  isOpen(): boolean {
    return this.db.open;
  }
}

export { DATABASE_FILENAME } from '../directory';

export function getDatabasePath(projectRoot: string): string {
  return getGraphDataRootInfo(projectRoot).databasePath;
}
