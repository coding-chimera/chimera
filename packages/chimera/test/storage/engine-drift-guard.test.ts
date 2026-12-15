// Single-engine drift guard (verification/single-engine/DESIGN.md §1.3/§1.5,
// CONTRACT-engine.md §2/§4).
//
// These tests pin the invariants that make the native data plane single-engine
// rather than a per-call opt-in:
//
//   1. singleton  — the bridge module and the session writer/reader plane are
//      the SAME addon object (one dlopen, one bundled SQLite library). A second
//      module instance would reintroduce the dual-engine hazard (DESIGN T1).
//   2. engineMode — boot arbitration is native only for an addon that
//      advertises engine.sql.v1 at bridge ABI 1; either force-ts switch or a
//      missing addon selects ts.
//   3. ABI/capability — the staged binary really speaks the contract the TS
//      side gates on (bridge ABI 1 + engine.sql.v1 + routed capabilities,
//      crate abiMajor 1).
//   4. fail-closed — in native mode a bridge open failure throws from db.bun /
//      db.node init; it never silently constructs a second SQLite library.
//
// A freshly built target/release (fallback target/debug) binary is copied to a
// temp dir as chimera-session-data.node and pointed at via
// CHIMERA_SESSION_DATA_PLANE_PATH — the shared-loader override in
// src/storage/session-addon.ts (the same staging pattern as
// test/session/data-plane.test.ts). With no build the real-binary suites skip;
// the pure-arbitration arms still run.

import { afterAll, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { sql } from "drizzle-orm"
import { DatabaseConnection } from "@/graph/db"
import { getCtxModule, getResolveModule, getStoreModule, resetStoreForTests } from "@/graph/store/loader"
import { getHistoryDriver, getReaderDriver, getSpoolDriver, getWriterDriver, SessionDataPlane } from "@/session/data-plane"
import { SessionAddon, engineMode, resetSessionAddonForTests } from "@/storage/session-addon"
import {
  loadCoreSqliteEngineAddon,
  resetCoreSqliteEngineForTests,
} from "../../../core/src/database/engine-addon"
import {
  BRIDGE_REQUIRED_CAPABILITIES,
  SQLITE_BRIDGE_ABI_VERSION,
  getBridgeModule,
  resetBridgeForTests,
  setBridgeModuleForTests,
  sqliteBridgeEnabled,
  type SqliteBridgeModule,
} from "@/storage/db-bridge"
import { init as initBun } from "@/storage/db.bun"
import { init as initNode } from "@/storage/db.node"

const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..", "..")

const savedEnv: Record<string, string | undefined> = {}

function setEnv(name: string, value: string | undefined) {
  if (!(name in savedEnv)) savedEnv[name] = process.env[name]
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}

// Stage at MODULE scope: test.skipIf conditions are evaluated while the
// describe bodies register, before any beforeAll could run.
let tempDir: string | undefined
const bridgeNodePath: string | undefined = (() => {
  const library = process.platform === "darwin" ? "dylib" : process.platform === "win32" ? "dll" : "so"
  const built = [
    path.join(repoRoot, "chimera-session-data", "target", "release", `libchimera_session_data.${library}`),
    path.join(repoRoot, "chimera-session-data", "target", "debug", `libchimera_session_data.${library}`),
    path.join(repoRoot, "chimera-session-data", "prebuilds", `${process.platform}-${process.arch}`, "chimera-session-data.node"),
  ].find((candidate) => fs.existsSync(candidate))
  if (!built) return undefined
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "chimera-engine-drift-"))
  const staged = path.join(tempDir, "chimera-session-data.node")
  fs.copyFileSync(built, staged)
  setEnv("CHIMERA_SESSION_DATA_PLANE_PATH", staged)
  delete process.env.CHIMERA_SESSION_DATA_PLANE
  delete process.env.CHIMERA_SQLITE_BRIDGE
  resetSessionAddonForTests()
  return staged
})()
const hasBinary = bridgeNodePath !== undefined

/** Forget every engine/module/driver cache so the next getter re-resolves. */
function resetEngine() {
  resetBridgeForTests()
  resetSessionAddonForTests()
  resetCoreSqliteEngineForTests()
  resetStoreForTests()
  // data-plane caches each driver separately; a driver resolved before staging
  // (or before an env flip) would otherwise mask the arbitration under test.
  SessionDataPlane.setSpoolDriverForTests(undefined)
  SessionDataPlane.setReaderDriverForTests(undefined)
  SessionDataPlane.setHistoryDriverForTests(undefined)
  SessionDataPlane.setWriterDriverForTests(undefined)
}

/** Run fn with the native engine selected (staged binary, no force-ts switch). */
function withNativeEngine(fn: () => void) {
  const previousPlane = process.env.CHIMERA_SESSION_DATA_PLANE
  const previousBridge = process.env.CHIMERA_SQLITE_BRIDGE
  delete process.env.CHIMERA_SESSION_DATA_PLANE
  delete process.env.CHIMERA_SQLITE_BRIDGE
  resetEngine()
  try {
    fn()
  } finally {
    if (previousPlane === undefined) delete process.env.CHIMERA_SESSION_DATA_PLANE
    else process.env.CHIMERA_SESSION_DATA_PLANE = previousPlane
    if (previousBridge === undefined) delete process.env.CHIMERA_SQLITE_BRIDGE
    else process.env.CHIMERA_SQLITE_BRIDGE = previousBridge
    resetEngine()
  }
}

/** Run fn with the given env overrides, then restore and reset the caches. */
function withEnv(vars: Record<string, string | undefined>, fn: () => void) {
  const previous = Object.fromEntries(Object.keys(vars).map((name) => [name, process.env[name]]))
  for (const [name, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  resetEngine()
  try {
    fn()
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    resetEngine()
  }
}

function tmpDbPath(tag: string) {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), `chimera-engine-drift-db-${tag}-`)), "test.db")
}

afterAll(() => {
  resetEngine()
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  resetEngine()
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// 1. singleton: bridge + writer/reader resolve the SAME addon module
// ---------------------------------------------------------------------------

describe("single-engine singleton", () => {
  test.skipIf(!hasBinary)("bridge, writer, history and reader share one addon instance", () => {
    withNativeEngine(() => {
      const addon = SessionAddon.loadSessionAddon()
      expect(addon).not.toBeNull()

      const bridge = getBridgeModule()
      expect(bridge).not.toBeNull()
      // Identity, not deep equality: a second dlopen would be a different
      // module object with its own Rust statics and bundled SQLite.
      expect(bridge).toBe(addon as never)
      expect(getWriterDriver()).toBe(addon as never)
      expect(getHistoryDriver()).toBe(addon as never)
      expect(getReaderDriver()).toBe(addon as never)
      expect(getSpoolDriver()).toBe(addon as never)
      expect(getStoreModule()).toBe(addon as never)
      expect(getCtxModule()).toBe(addon as never)
      expect(getResolveModule()).toBe(addon as never)
      expect(loadCoreSqliteEngineAddon()).toBe(addon as never)

      // Re-resolution stays cached on the same object (no per-call re-dlopen).
      expect(getBridgeModule()).toBe(bridge)
      expect(SessionAddon.loadSessionAddon()).toBe(addon)
      expect(sqliteBridgeEnabled()).toBe(true)

      const graphDbPath = tmpDbPath("graph")
      try {
        const conn = DatabaseConnection.initialize(graphDbPath)
        expect(conn.getBackend()).toBe("rust-sqlite")
        conn.close()
      } finally {
        fs.rmSync(path.dirname(graphDbPath), { recursive: true, force: true })
      }
    })
  })
})

// ---------------------------------------------------------------------------
// 2. engineMode arbitration (boot-frozen, one decision per process)
// ---------------------------------------------------------------------------

describe("engineMode arbitration", () => {
  test.skipIf(!hasBinary)("staged bridge binary advertising engine.sql.v1 selects native", () => {
    withNativeEngine(() => {
      expect(engineMode()).toBe("native")
      expect(sqliteBridgeEnabled()).toBe(true)
    })
  })

  test("CHIMERA_SQLITE_BRIDGE=0 forces ts", () => {
    withEnv({ CHIMERA_SQLITE_BRIDGE: "0" }, () => {
      expect(engineMode()).toBe("ts")
      // getBridgeModule() itself is engine-agnostic (the kill switch lives in
      // engineMode/sqliteBridgeEnabled); the routed gate must be off.
      expect(sqliteBridgeEnabled()).toBe(false)
    })
  })

  test("CHIMERA_SESSION_DATA_PLANE=0 forces ts", () => {
    withEnv({ CHIMERA_SESSION_DATA_PLANE: "0" }, () => {
      expect(engineMode()).toBe("ts")
      expect(sqliteBridgeEnabled()).toBe(false)
      expect(SessionAddon.loadSessionAddon()).toBeNull()
      expect(getStoreModule()).toBeNull()
      expect(getCtxModule()).toBeNull()
      expect(getResolveModule()).toBeNull()
    })
  })

  test("a missing addon path selects ts", () => {
    withEnv(
      {
        CHIMERA_SESSION_DATA_PLANE: undefined,
        CHIMERA_SQLITE_BRIDGE: undefined,
        CHIMERA_SESSION_DATA_PLANE_PATH: path.join(os.tmpdir(), "missing-chimera-session-data.node"),
      },
      () => {
        expect(engineMode()).toBe("ts")
        expect(SessionAddon.loadSessionAddon()).toBeNull()
        expect(sqliteBridgeEnabled()).toBe(false)
      },
    )
  })
})

// ---------------------------------------------------------------------------
// 3. ABI / capability drift guard
// ---------------------------------------------------------------------------

describe("ABI and capability drift guard", () => {
  test.skipIf(!hasBinary)("staged binary speaks bridge ABI 1 with engine.sql.v1 and every routed capability", () => {
    withNativeEngine(() => {
      const bridge = getBridgeModule()
      expect(bridge).not.toBeNull()
      const info = bridge!.sqliteBridgeContractInfo()
      expect(info.abiVersion).toBe(SQLITE_BRIDGE_ABI_VERSION)
      expect(info.abiVersion).toBe(1)
      // The single-engine marker is what engineMode() arbitrates on.
      expect(info.capabilities).toContain("engine.sql.v1")
      for (const capability of BRIDGE_REQUIRED_CAPABILITIES) expect(info.capabilities).toContain(capability)
    })
  })

  test.skipIf(!hasBinary)("crate contract keeps abiMajor 1", () => {
    withNativeEngine(() => {
      const addon = SessionAddon.loadSessionAddon() as { contractInfo(): { abiMajor: number; abiMinor: number } }
      expect(addon).not.toBeNull()
      expect(addon.contractInfo().abiMajor).toBe(1)
    })
  })
})

// ---------------------------------------------------------------------------
// 4. fail-closed: a selected native engine never falls back to a second library
// ---------------------------------------------------------------------------

/** Fake module whose open always throws (native engine selected). */
function failingModule(): SqliteBridgeModule {
  return {
    sqliteBridgeContractInfo: () => ({
      abiVersion: SQLITE_BRIDGE_ABI_VERSION,
      bridgeVersion: "fake",
      capabilities: [...BRIDGE_REQUIRED_CAPABILITIES],
    }),
    sqliteBridgeOpen: () => {
      throw new Error("open boom")
    },
    sqliteBridgeExec: () => {},
    sqliteBridgeRun: () => ({ changes: 0, lastInsertRowid: 0 }),
    sqliteBridgeGet: () => null,
    sqliteBridgeAll: () => [],
    sqliteBridgeValues: () => [],
    sqliteBridgeTransactionBegin: () => {},
    sqliteBridgeTransactionCommit: () => {},
    sqliteBridgeTransactionRollback: () => {},
    sqliteBridgeInTransaction: () => false,
    sqliteBridgePragma: () => null,
    sqliteBridgeClose: () => {},
  } as unknown as SqliteBridgeModule
}

/** Fake module that records every bridge call (proves init took the bridge path). */
function recordingModule(): { mod: SqliteBridgeModule; calls: string[] } {
  const calls: string[] = []
  const handle = { fake: true }
  const mod = {
    sqliteBridgeContractInfo: () => ({
      abiVersion: SQLITE_BRIDGE_ABI_VERSION,
      bridgeVersion: "fake",
      capabilities: [...BRIDGE_REQUIRED_CAPABILITIES],
    }),
    sqliteBridgeOpen: (dbPath: string) => {
      calls.push(`open:${dbPath}`)
      return handle
    },
    sqliteBridgeExec: () => calls.push("exec"),
    sqliteBridgeRun: (opened: unknown) => {
      expect(opened).toBe(handle)
      calls.push("run")
      return { changes: 1, lastInsertRowid: 1 }
    },
    sqliteBridgeGet: () => {
      calls.push("get")
      return null
    },
    sqliteBridgeAll: () => {
      calls.push("all")
      return []
    },
    sqliteBridgeValues: () => {
      calls.push("values")
      return []
    },
    sqliteBridgeTransactionBegin: () => calls.push("begin"),
    sqliteBridgeTransactionCommit: () => calls.push("commit"),
    sqliteBridgeTransactionRollback: () => calls.push("rollback"),
    sqliteBridgeInTransaction: () => false,
    sqliteBridgePragma: () => null,
    sqliteBridgeClose: () => calls.push("close"),
  } as unknown as SqliteBridgeModule
  return { mod, calls }
}

describe("fail-closed native engine", () => {
  test.skipIf(!hasBinary)("db.bun init throws when the native bridge cannot open", () => {
    const dbPath = tmpDbPath("bun-fail")
    try {
      withNativeEngine(() => {
        setBridgeModuleForTests(failingModule())
        try {
          expect(engineMode()).toBe("native")
          expect(() => initBun(dbPath)).toThrow("refusing dual-engine fallback")
        } finally {
          setBridgeModuleForTests(null)
        }
      })
    } finally {
      fs.rmSync(path.dirname(dbPath), { recursive: true, force: true })
    }
  })

  test.skipIf(!hasBinary)("db.node init throws when the native bridge cannot open", () => {
    const dbPath = tmpDbPath("node-fail")
    try {
      withNativeEngine(() => {
        setBridgeModuleForTests(failingModule())
        try {
          expect(engineMode()).toBe("native")
          expect(() => initNode(dbPath)).toThrow("refusing dual-engine fallback")
        } finally {
          setBridgeModuleForTests(null)
        }
      })
    } finally {
      fs.rmSync(path.dirname(dbPath), { recursive: true, force: true })
    }
  })

  test.skipIf(!hasBinary)("db.bun init routes the main connection through the bridge (never bun:sqlite)", () => {
    const dbPath = tmpDbPath("bun-route")
    const { mod, calls } = recordingModule()
    try {
      withNativeEngine(() => {
        setBridgeModuleForTests(mod)
        try {
          const db = initBun(dbPath)
          db.run(sql`CREATE TABLE probe (x INTEGER)`)
          expect(calls[0]).toBe(`open:${dbPath}`)
          expect(calls).toContain("run")
          db.$client.close()
          expect(calls).toContain("close")
        } finally {
          setBridgeModuleForTests(null)
        }
      })
    } finally {
      fs.rmSync(path.dirname(dbPath), { recursive: true, force: true })
    }
  })

  test.skipIf(!hasBinary)("db.node init routes the main connection through the node bridge facade", () => {
    const dbPath = tmpDbPath("node-route")
    const { mod, calls } = recordingModule()
    try {
      withNativeEngine(() => {
        setBridgeModuleForTests(mod)
        try {
          const db = initNode(dbPath)
          db.run(sql`CREATE TABLE probe (x INTEGER)`)
          expect(calls[0]).toBe(`open:${dbPath}`)
          expect(calls).toContain("run")
          db.$client.close()
          expect(calls).toContain("close")
        } finally {
          setBridgeModuleForTests(null)
        }
      })
    } finally {
      fs.rmSync(path.dirname(dbPath), { recursive: true, force: true })
    }
  })
})

function collectTsFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...collectTsFiles(full))
    else if (entry.isFile() && /\.(ts|tsx|mts|cts)$/.test(entry.name)) out.push(full)
  }
  return out
}

describe("static single-engine drift guards", () => {
  test("codegraph-kernel/Cargo.toml carries zero rusqlite/libsqlite3-sys dependencies", () => {
    const cargoToml = fs.readFileSync(path.join(repoRoot, "codegraph-kernel", "Cargo.toml"), "utf8")
    expect(cargoToml).not.toMatch(/rusqlite|libsqlite3-sys/)
  })

  test("bun:sqlite and node:sqlite imports are confined to the 5 TS-fallback adapters", () => {
    const allowlist = new Set([
      "packages/chimera/src/storage/db.bun.ts",
      "packages/chimera/src/storage/db.node.ts",
      "packages/chimera/src/graph/db/sqlite-adapter.ts",
      "packages/core/src/database/sqlite.bun.ts",
      "packages/core/src/database/sqlite.node.ts",
    ])
    const scanRoots = [
      path.join(repoRoot, "packages", "chimera", "src"),
      path.join(repoRoot, "packages", "core", "src"),
    ]
    const matches: string[] = []
    const importRe = /(?:from\s+["'](?:bun|node):sqlite["']|require\(["'](?:bun|node):sqlite["']\))/
    for (const root of scanRoots) {
      for (const file of collectTsFiles(root)) {
        const content = fs.readFileSync(file, "utf8")
        if (importRe.test(content)) {
          matches.push(path.relative(repoRoot, file).replace(/\\/g, "/"))
        }
      }
    }
    expect(matches.sort()).toEqual([...allowlist].sort())
  })
})