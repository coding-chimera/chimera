/**
 * Single process-wide `chimera-session-data.node` resolver and boot-frozen
 * engine arbitration (`"native" | "ts"`).
 *
 * Pure Node stdlib leaf so `storage/`, `session/`, `graph/`, `chimera/`, `cli/`,
 * and sibling workspace packages share ONE resolved `.node` instance and ONE
 * arbitration decision without importing across layering boundaries.
 */
import fs from "fs"
import { createRequire } from "module"
import path from "path"

export type SqliteEngineMode = "native" | "ts"

interface EngineState {
  addon: unknown | undefined
  addonPath: string | undefined
  mode: SqliteEngineMode | undefined
  epoch: number
}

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

export function sqliteAddonCandidates(): string[] {
  const repoFromModule = path.resolve(import.meta.dirname, "../../../..")
  return [
    path.join(path.dirname(process.execPath), "session-data", "chimera-session-data.node"),
    ...artifacts(path.join(process.cwd(), "chimera-session-data")),
    ...artifacts(path.join(process.cwd(), "..", "..", "chimera-session-data")),
    ...artifacts(path.join(repoFromModule, "chimera-session-data")),
  ]
}

function canonicalCandidate(candidate: string): string | null {
  if (!fs.existsSync(candidate)) return null
  return fs.realpathSync(candidate)
}

export function loadSqliteEngineAddon(): unknown | null {
  if (process.env.CHIMERA_SESSION_DATA_PLANE === "0") return null
  const state = getState()
  if (state.addon !== undefined) return state.addon

  const req = createRequire(import.meta.url)
  const explicit = process.env.CHIMERA_SESSION_DATA_PLANE_PATH
  const rawCandidates = explicit ? [explicit] : sqliteAddonCandidates()
  const seen = new Set<string>()

  for (const raw of rawCandidates) {
    const resolved = canonicalCandidate(raw)
    if (!resolved || seen.has(resolved)) continue
    seen.add(resolved)
    try {
      const loaded = req(resolved) as { contractInfo?: () => { abiMajor?: number } }
      if (typeof loaded.contractInfo !== "function") continue
      if (loaded.contractInfo().abiMajor !== 1) continue
      state.addon = loaded
      state.addonPath = resolved
      return state.addon
    } catch {
      // Native acceleration is optional; invalid or foreign binaries are skipped.
    }
  }
  return null
}

export function loadedSqliteEnginePath(): string | null {
  return getState().addonPath ?? null
}

export function sqliteEngineEpoch(): number {
  return getState().epoch
}

function decideEngineMode(): SqliteEngineMode {
  if (process.env.CHIMERA_SESSION_DATA_PLANE === "0") return "ts"
  if (process.env.CHIMERA_SQLITE_BRIDGE === "0") return "ts"
  const loaded = loadSqliteEngineAddon() as {
    sqliteBridgeContractInfo?: () => { abiVersion?: number; capabilities?: string[] }
  } | null
  if (!loaded || typeof loaded.sqliteBridgeContractInfo !== "function") return "ts"
  try {
    const info = loaded.sqliteBridgeContractInfo()
    if (info.abiVersion === 1 && info.capabilities?.includes("engine.sql.v1")) return "native"
  } catch {
    return "ts"
  }
  return "ts"
}

export function sqliteEngineMode(): SqliteEngineMode {
  const state = getState()
  if (state.mode === undefined) state.mode = decideEngineMode()
  return state.mode
}

export function resetSqliteEngineForTests(): void {
  const state = getState()
  state.addon = undefined
  state.addonPath = undefined
  state.mode = undefined
  state.epoch += 1
}
