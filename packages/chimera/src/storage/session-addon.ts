/**
 * Compatibility facade delegating to the process-wide SQLite engine loader
 * (`@/sqlite-engine/addon`). Retained so `storage/` and `session/` call sites
 * continue importing `SessionAddon` cleanly.
 */
import {
  loadSqliteEngineAddon,
  resetSqliteEngineForTests,
  sqliteAddonCandidates,
  sqliteEngineMode,
  type SqliteEngineMode,
} from "@/sqlite-engine/addon"

export type EngineMode = SqliteEngineMode

export const sessionAddonCandidates = sqliteAddonCandidates
export const loadSessionAddon = loadSqliteEngineAddon
export const engineMode = sqliteEngineMode
export const resetSessionAddonForTests = resetSqliteEngineForTests

export * as SessionAddon from "./session-addon"
