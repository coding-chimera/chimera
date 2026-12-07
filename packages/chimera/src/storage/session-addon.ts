/**
 * Shared chimera-session-data addon resolver — the ONE place the native
 * session-data addon is located and dlopen'd.
 *
 * Phase 2 single-engine (verification/single-engine/DESIGN.md §1.2,
 * CONTRACT-engine.md §4): the SQLite bridge (storage/db-bridge.ts) and the
 * session writer/reader plane (session/data-plane.ts) must resolve the SAME
 * absolute .node path so Node's require cache hands both callers the SAME
 * module instance — one addon, one bundled rusqlite, one SQLite library
 * instance. A second path or a second loader is the double-dlopen hazard the
 * contract forbids, so every consumer goes through loadSessionAddon().
 */
import { createRequire } from "module"
import path from "path"

function artifacts(directory: string): string[] {
  const library = process.platform === "darwin" ? "dylib" : process.platform === "win32" ? "dll" : "so"
  return [
    path.join(directory, "prebuilds", `${process.platform}-${process.arch}`, "chimera-session-data.node"),
    path.join(directory, "target", "debug", `libchimera_session_data.${library}`),
    path.join(directory, "target", "release", `libchimera_session_data.${library}`),
  ]
}

/**
 * Candidate absolute addon paths: the release bundle next to the executable
 * first, then repo-local builds (cwd may be the package dir or the repo root).
 */
export function sessionAddonCandidates(): string[] {
  return [
    path.join(path.dirname(process.execPath), "session-data", "chimera-session-data.node"),
    ...artifacts(path.join(process.cwd(), "chimera-session-data")),
    ...artifacts(path.join(process.cwd(), "..", "..", "chimera-session-data")),
  ]
}

/** undefined = not attempted yet; only a successful load is cached. */
let cached: unknown | undefined

/**
 * Load (once per process) and return the session-data addon, or null when it
 * is unavailable. This is the single load point: the first successful require
 * is cached and returned to every caller (bridge + writer/reader), so Node's
 * require cache and this module-level cache agree on one module instance.
 *
 * Kill switch CHIMERA_SESSION_DATA_PLANE=0 disables the addon for both faces.
 * CHIMERA_SESSION_DATA_PLANE_PATH is the single explicit-path override used by
 * tests and embedders; there is deliberately no alternate-path fallback.
 * ABI gate: contractInfo().abiMajor must equal 1 (CONTRACT-engine.md §1.1).
 */
export function loadSessionAddon(): unknown | null {
  if (process.env.CHIMERA_SESSION_DATA_PLANE === "0") return null
  if (cached !== undefined) return cached
  const require = createRequire(import.meta.url)
  const explicit = process.env.CHIMERA_SESSION_DATA_PLANE_PATH
  for (const candidate of explicit ? [explicit] : sessionAddonCandidates()) {
    try {
      const loaded = require(candidate) as { contractInfo?: () => { abiMajor?: number } }
      if (typeof loaded.contractInfo !== "function") continue
      if (loaded.contractInfo().abiMajor !== 1) continue
      cached = loaded
      return cached
    } catch {
      // Native acceleration is optional. Never build or write during discovery.
    }
  }
  return null
}

export type EngineMode = "native" | "ts"

/** undefined = engine not arbitrated yet; decided once per process (boot-frozen). */
let cachedMode: EngineMode | undefined

/**
 * Process-wide engine arbitration (DESIGN.md §1.3, CONTRACT-engine.md §4):
 * exactly one of two engines serves the main database for the whole process.
 *
 * - "native": the main connection is the shared addon's sqlite bridge AND the
 *   per-session writers/readers come from the same addon instance — one
 *   bundled SQLite library, one engine.
 * - "ts": the main connection is bun:sqlite and every native face stays off.
 *
 * The decision is frozen on first call (module-level cache): a mode that could
 * flip mid-process would let the main connection and native writers diverge
 * into the dual-engine hazard (DESIGN T1).
 */
export function engineMode(): EngineMode {
  if (cachedMode === undefined) cachedMode = decideEngineMode()
  return cachedMode
}

function decideEngineMode(): EngineMode {
  // Force-ts kill switches: either face's opt-out disables the whole engine.
  if (process.env.CHIMERA_SESSION_DATA_PLANE === "0") return "ts"
  if (process.env.CHIMERA_SQLITE_BRIDGE === "0") return "ts"
  const loaded = loadSessionAddon() as {
    sqliteBridgeContractInfo?: () => { abiVersion?: number; capabilities?: string[] }
  } | null
  if (!loaded || typeof loaded.sqliteBridgeContractInfo !== "function") return "ts"
  // Inline contract probe: importing db-bridge here would create a cycle
  // (db-bridge already imports this module). The full export/capability gate
  // still lives in db-bridge.getBridgeModule(); this only decides which engine
  // owns the main connection. A stale binary without the migrated bridge — or
  // one whose ABI/capability does not advertise engine.sql.v1 — is ts.
  try {
    const info = loaded.sqliteBridgeContractInfo()
    if (info.abiVersion === 1 && info.capabilities?.includes("engine.sql.v1")) return "native"
  } catch {
    // A throwing contract probe is a failed negotiation — never native.
  }
  return "ts"
}

/** Test hook: forget the cached addon + frozen engine mode so env changes re-resolve. */
export function resetSessionAddonForTests(): void {
  cached = undefined
  cachedMode = undefined
}

export * as SessionAddon from "./session-addon"