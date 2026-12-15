import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"
import { DatabaseConnection, getDatabasePath, type FrozenRelation, type FrozenSemanticObject } from "@/graph"
import {
  appendProvenanceRecord,
  auditDatabasePath,
  CHIMERA_STORAGE_EXTENSION,
  closeStoreConnections,
  compactCommittedChangeEvidence,
  databaseStorePath,
  provenanceRecordCountReadOnly,
  readChangeFacts,
  readCommitChangeSummaries,
  readPersistentObligationStore,
  readPersistentObligationStoreReadOnly,
  recordAuditRun,
  recordOracleResult,
  recordPredesignRun,
  registerEditIntentClaims,
  registerProcess,
  sweepExpiredStoreRows,
  writeChangeFacts,
  writePersistentObligationStore,
} from "../../src/chimera/store"
import type { ChangeFact } from "../../src/chimera/change-classifier"
import type { ToolMutationRecord } from "../../src/chimera/provenance"
import { tmpdir } from "../fixture/fixture"

async function git(cwd: string, args: string[]) {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr || stdout}`)
  return stdout.trim()
}

function nodeObj(id: string, name: string): FrozenSemanticObject {
  return {
    schemaVersion: 1,
    objectType: "node",
    source: {
      system: "codegraph",
      codegraphVersion: "test",
      graphRevision: "rev1",
      schemaVersion: 1,
      codegraphId: id,
    },
    payload: {
      kind: "function",
      name,
      qualifiedName: name,
      filePath: "sample.ts",
      language: "typescript",
      range: { startLine: 1, endLine: 2, startColumn: 0, endColumn: 1 },
    },
  }
}

function relationObj(focal: FrozenSemanticObject, other: FrozenSemanticObject): FrozenRelation {
  const toNode = (input: FrozenSemanticObject) => ({
    codegraphId: input.source.codegraphId,
    graphRevision: input.source.graphRevision,
    nodeKey: `${input.payload.filePath}:${input.payload.kind}:${input.payload.qualifiedName}`,
    filePath: input.payload.filePath,
    kind: input.payload.kind,
    name: input.payload.name,
    qualifiedName: input.payload.qualifiedName,
    range: input.payload.range,
  })
  return {
    schemaVersion: 1,
    objectType: "relation",
    source: {
      system: "codegraph",
      codegraphVersion: "test",
      graphRevision: "rev1",
      schemaVersion: 1,
    },
    payload: {
      relation: "CalledBy",
      direction: "incoming",
      edgeKind: "calls",
      focalNode: toNode(focal),
      otherNode: toNode(other),
      sourceNode: toNode(other),
      targetNode: toNode(focal),
      quality: "exact",
    },
  }
}

function sampleMutation(projectRoot: string, id: string, finishedAt: string): ToolMutationRecord {
  return {
    schemaVersion: 1,
    id,
    origin: "tool",
    provenanceStrength: "strong",
    tool: {
      id: "write",
      messageID: "msg",
      sessionID: "ses_test",
      callID: "call",
      agent: "test",
    },
    project: {
      root: projectRoot,
      worktree: projectRoot,
      directory: projectRoot,
    },
    status: "success",
    startedAt: finishedAt,
    finishedAt,
    graph: {
      before: { schemaVersion: 1, codegraphVersion: "test", revision: "rev0", indexedAt: 1, fileCount: 1, nodeCount: 1, edgeCount: 0, dbSizeBytes: 0 },
      after: { schemaVersion: 1, codegraphVersion: "test", revision: "rev1", indexedAt: 2, fileCount: 1, nodeCount: 1, edgeCount: 0, dbSizeBytes: 0 },
      sync: {
        filesChecked: 1,
        filesAdded: 0,
        filesModified: 1,
        filesRemoved: 0,
        nodesUpdated: 1,
        durationMs: 1,
        changedFiles: [{ path: "sample.ts", status: "modified" }],
      },
    },
    files: [{ absolutePath: path.join(projectRoot, "sample.ts"), graphPath: "sample.ts", insideGraph: true }],
  }
}

function sampleFact(id: string, eventID: string, createdAt: string): ChangeFact {
  const focal = nodeObj("focal", "target")
  const caller = nodeObj("caller", "caller")
  const rel = relationObj(focal, caller)
  return {
    schemaVersion: 1,
    id,
    eventID,
    filePath: "sample.ts",
    nodeID: focal.source.codegraphId,
    nodeKey: "sample.ts:function:target",
    changeKind: "modify",
    subjectKind: "signature",
    confidence: 0.9,
    createdAt,
    evidence: {
      version: 1,
      source: "tool_diff",
      rule: "range.node.modified",
      confidenceReason: "test",
      graph: { beforeRevision: "rev0", afterRevision: "rev1" },
      file: { path: "sample.ts", status: "modified" },
      beforeNode: focal,
      relationDelta: {
        schemaVersion: 1,
        source: { system: "codegraph", beforeRevision: "rev0", afterRevision: "rev1" },
        beforeRelations: [rel],
        afterRelations: [],
        addedRelations: [],
        removedRelations: [rel],
      },
      signals: ["before_node"],
    },
  }
}

afterEach(() => {
  closeStoreConnections()
})

describe("audit_1.db separation & multi-tier pruning", () => {
  test("read-only calls on uninitialized directory create 0 files", async () => {
    await using tmp = await tmpdir()
    const obligations = await readPersistentObligationStoreReadOnly(tmp.path, path.join(tmp.path, "obligations.json"), {
      schemaVersion: 1,
      obligations: [],
    })
    expect(obligations.obligations).toEqual([])
    expect(await provenanceRecordCountReadOnly(tmp.path, path.join(tmp.path, "prov.jsonl"))).toBe(0)
    expect(await readCommitChangeSummaries(tmp.path)).toEqual([])
    expect(fs.existsSync(path.join(tmp.path, ".chimera"))).toBe(false)
    expect(fs.existsSync(auditDatabasePath(tmp.path))).toBe(false)
  })

  test("splits audit_1.db with auto_vacuum = INCREMENTAL from codegraph.db", async () => {
    await using tmp = await tmpdir()
    DatabaseConnection.initialize(getDatabasePath(tmp.path)).close()

    await writePersistentObligationStore(tmp.path, path.join(tmp.path, "obligations.json"), {
      schemaVersion: 1,
      obligations: [
        {
          id: "obl_split_1",
          fingerprint: "fp_split_1",
          status: "pending",
          target: "sample.ts",
          risk: "behavior",
          classification: "source",
          reason: "test",
          evidence: "evt_split_1",
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-01T00:00:00.000Z",
        },
      ],
    })

    const auditPath = auditDatabasePath(tmp.path)
    const graphPath = getDatabasePath(tmp.path)
    expect(fs.existsSync(auditPath)).toBe(true)
    expect(databaseStorePath(tmp.path)).toBe(auditPath)

    const auditConn = DatabaseConnection.open(auditPath, { readOnly: true })
    const graphConn = DatabaseConnection.open(graphPath, { readOnly: true })
    try {
      const av = auditConn.getDb().pragma("auto_vacuum") as Array<{ auto_vacuum: number }> | { auto_vacuum: number }
      const mode = Array.isArray(av) ? av[0]?.auto_vacuum : av.auto_vacuum
      expect(mode).toBe(2)

      const graphTables = (graphConn.getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(
        (r) => r.name,
      )
      expect(graphTables).toContain("nodes")
      expect(graphTables.some((name) => name.startsWith("chimera_"))).toBe(false)
    } finally {
      auditConn.close()
      graphConn.close()
    }
  })

  test("Copy-Live migrates legacy combined codegraph.db on first write, keeps obligations + recent evidence, and drops zombies", async () => {
    await using tmp = await tmpdir()
    const graphPath = getDatabasePath(tmp.path)
    const legacyConn = DatabaseConnection.initialize(graphPath, { storageExtensions: [CHIMERA_STORAGE_EXTENSION] })
    const recentIso = new Date().toISOString()
    const staleIso = new Date(Date.now() - 60 * 86_400_000).toISOString()
    try {
      const db = legacyConn.getDb()
      db.prepare(
        "INSERT INTO chimera_audit_obligation (id, run_id, fingerprint, status, target, risk, classification, reason, evidence, payload_json, created_at, updated_at) VALUES (?, NULL, ?, 'pending', 'a.ts', 'behavior', 'source', 'active', ?, ?, ?, ?)",
      ).run(
        "obl_active",
        "fp_active",
        "evt_old_protected",
        JSON.stringify({
          id: "obl_active",
          fingerprint: "fp_active",
          status: "pending",
          target: "a.ts",
          risk: "behavior",
          reason: "active",
          evidence: "evt_old_protected",
          createdAt: staleIso,
          updatedAt: staleIso,
        }),
        staleIso,
        staleIso,
      )

      const insertEvent = db.prepare(
        "INSERT INTO chimera_change_event (id, origin, provenance_strength, tool_id, status, project_root, worktree, directory, started_at, finished_at, before_revision, after_revision, payload_json, created_at) VALUES (?, 'tool', 'strong', 'write', 'success', ?, ?, ?, ?, ?, 'r0', 'r1', ?, ?)",
      )
      insertEvent.run("evt_recent", tmp.path, tmp.path, tmp.path, recentIso, recentIso, "{}", Date.now())
      insertEvent.run("evt_old_protected", tmp.path, tmp.path, tmp.path, staleIso, staleIso, "{}", Date.now())
      insertEvent.run("evt_old_unreferenced", tmp.path, tmp.path, tmp.path, staleIso, staleIso, "{}", Date.now())

      const insertProc = db.prepare(
        "INSERT INTO chimera_process_registry (id, session_id, host_boot_id, pid, pgid, command, cwd, status, exit_code, started_at, exited_at, expires_at) VALUES (?, 'ses', 'boot', ?, NULL, 'cmd', NULL, ?, ?, ?, ?, ?)",
      )
      insertProc.run("proc_running", process.pid, "running", null, recentIso, null, recentIso)
      insertProc.run("proc_exited_1", 999991, "exited", 0, staleIso, staleIso, staleIso)
      insertProc.run("proc_exited_2", 999992, "exited", 0, staleIso, staleIso, staleIso)

      const insertClaim = db.prepare(
        "INSERT INTO chimera_edit_intent_claim (id, session_id, agent, file_path, intent, status, release_reason, created_at, released_at, expires_at) VALUES (?, 'ses', 'build', ?, 'intent', ?, ?, ?, ?, ?)",
      )
      insertClaim.run("claim_active", "active.ts", "active", null, recentIso, null, new Date(Date.now() + 60_000).toISOString())
      insertClaim.run("claim_released", "old.ts", "released", "session_idle", staleIso, staleIso, staleIso)
    } finally {
      legacyConn.close()
    }

    // Read-only read hits legacy codegraph.db without creating audit_1.db.
    type TestObligation = {
      id: string
      fingerprint: string
      status: string
      target: string
      risk: string
      classification?: string
      reason: string
      evidence: string
      createdAt: string
      updatedAt: string
    }
    const ro = await readPersistentObligationStoreReadOnly<TestObligation>(tmp.path, path.join(tmp.path, "obligations.json"), {
      schemaVersion: 1,
      obligations: [],
    })
    expect(ro.obligations.map((item) => item.id)).toEqual(["obl_active"])
    expect(fs.existsSync(auditDatabasePath(tmp.path))).toBe(false)

    // First writable operation triggers atomic Copy-Live to audit_1.db.
    const obls = await readPersistentObligationStore<TestObligation>(tmp.path, path.join(tmp.path, "obligations.json"), {
      schemaVersion: 1,
      obligations: [],
    })
    expect(obls.obligations.map((item) => item.id)).toEqual(["obl_active"])
    expect(fs.existsSync(auditDatabasePath(tmp.path))).toBe(true)

    const auditConn = DatabaseConnection.open(auditDatabasePath(tmp.path), { readOnly: true })
    try {
      const db = auditConn.getDb()
      const events = (db.prepare("SELECT id FROM chimera_change_event ORDER BY id").all() as Array<{ id: string }>).map((r) => r.id)
      expect(events).toEqual(["evt_old_protected", "evt_recent"])
      const procs = (db.prepare("SELECT id FROM chimera_process_registry ORDER BY id").all() as Array<{ id: string }>).map((r) => r.id)
      expect(procs).toEqual(["proc_running"])
      const claims = (db.prepare("SELECT id FROM chimera_edit_intent_claim ORDER BY id").all() as Array<{ id: string }>).map((r) => r.id)
      expect(claims).toEqual(["claim_active"])
    } finally {
      auditConn.close()
    }
  })

  test("L0 sweep physically deletes aged terminal coordination rows & L3 pruning strips legacy chimera_* tables", async () => {
    await using tmp = await tmpdir()
    await fsp.writeFile(path.join(tmp.path, "sample.ts"), "export const x = 1\n")
    await git(tmp.path, ["init"])
    await git(tmp.path, ["config", "user.email", "chimera-test@example.com"])
    await git(tmp.path, ["config", "user.name", "Chimera Test"])
    await git(tmp.path, ["add", "sample.ts"])
    await git(tmp.path, ["commit", "-m", "initial"])

    // Pre-seed legacy combined DB with graph nodes + chimera overlay table to verify legacy cleanup.
    const graphInit = DatabaseConnection.initialize(getDatabasePath(tmp.path), { storageExtensions: [CHIMERA_STORAGE_EXTENSION] })
    graphInit.close()

    const nowMs = Date.now()
    const nowIso = new Date(nowMs).toISOString()
    const staleIso = new Date(nowMs - 45 * 86_400_000).toISOString()

    // Register & release claim + register dead process -> L0 sweep with terminalRetentionMs: 0 deletes them.
    await registerEditIntentClaims(tmp.path, { id: "pred_claim", sessionID: "ses_1", agent: "build", files: ["sample.ts"], intent: "work" })
    const proc = await registerProcess(tmp.path, { sessionID: "ses_1", pid: 999998, command: "dead" })
    expect(proc).toBeDefined()
    await sweepExpiredStoreRows(tmp.path, { now: new Date(nowMs + 7_200_000).toISOString(), terminalRetentionMs: 0 })

    // Record old (45d) unreferenced events/oracles/predesign/audit, plus 1 old event protected by active obligation.
    const oldMutation = sampleMutation(tmp.path, "evt_old_unprotected", staleIso)
    const protectedMutation = sampleMutation(tmp.path, "evt_old_obligated", staleIso)
    await appendProvenanceRecord(tmp.path, path.join(tmp.path, "prov.jsonl"), oldMutation)
    await appendProvenanceRecord(tmp.path, path.join(tmp.path, "prov.jsonl"), protectedMutation)
    await writeChangeFacts(tmp.path, [
      sampleFact("fact_old_unprotected", "evt_old_unprotected", staleIso),
      sampleFact("fact_old_obligated", "evt_old_obligated", staleIso),
    ])
    await recordOracleResult(tmp.path, path.join(tmp.path, "oracle.jsonl"), {
      kind: "shell",
      status: "pass",
      tool: { id: "bash", messageID: "m", sessionID: "ses_old", callID: "c", agent: "build" },
      project: { root: tmp.path, worktree: tmp.path, directory: tmp.path },
      finishedAt: staleIso,
      linkWindow: { source: "same_session_preceding_mutations", sessionID: "ses_old", projectRoot: tmp.path, finishedBefore: staleIso, maxChanges: 5 },
      linkedChanges: [{ id: "evt_old_unprotected", toolID: "write", status: "success", finishedAt: staleIso, beforeRevision: "r0", afterRevision: "r1", files: ["sample.ts"] }],
      payload: { shell: { command: "bun test", exitCode: 0 } },
    })
    await recordPredesignRun(tmp.path, path.join(tmp.path, "predesign.jsonl"), {
      sessionID: "ses_old",
      messageID: "m",
      agent: "build",
      intent: "old",
      files: ["sample.ts"],
      seedNodes: [],
      impactedNodes: [],
      fileDependents: [],
      evidence: [],
      snapshotRevision: "r0",
      payload: {},
    })
    await recordAuditRun(tmp.path, {
      source: "test",
      changedFiles: ["sample.ts"],
      snapshotRevision: "r1",
      seedNodes: [],
      obligations: [],
      payload: {},
    })
    // Backdate created_at on predesign & audit_run to 45d ago directly.
    const auditDirect = DatabaseConnection.open(auditDatabasePath(tmp.path))
    try {
      auditDirect.getDb().prepare("UPDATE chimera_predesign_run SET created_at = ?").run(staleIso)
      auditDirect.getDb().prepare("UPDATE chimera_audit_run SET created_at = ?").run(staleIso)
    } finally {
      auditDirect.close()
    }
    await writePersistentObligationStore(tmp.path, path.join(tmp.path, "obligations.json"), {
      schemaVersion: 1,
      obligations: [
        {
          id: "obl_keep",
          fingerprint: "fp_keep",
          status: "pending",
          target: "sample.ts",
          risk: "behavior",
          classification: "source",
          reason: "needs check",
          evidence: "fact_old_obligated",
          createdAt: staleIso,
          updatedAt: staleIso,
        },
      ],
    })

    const compacted = await compactCommittedChangeEvidence(tmp.path, {
      dryRun: false,
      vacuum: true,
      retentionDays: 30,
      now: nowIso,
    })
    expect((compacted.deletedOracles ?? 0)).toBeGreaterThanOrEqual(1)
    expect((compacted.deletedPredesignRuns ?? 0)).toBeGreaterThanOrEqual(1)
    expect((compacted.deletedAuditRuns ?? 0)).toBeGreaterThanOrEqual(1)
    expect((compacted.deletedEvents ?? 0)).toBeGreaterThanOrEqual(1)
    expect((compacted.droppedLegacyOverlayTables ?? 0)).toBeGreaterThanOrEqual(1)

    // Protected event & fact survive, while unprotected 45d event/fact were pruned.
    const survivingFacts = await readChangeFacts(tmp.path)
    expect(survivingFacts.map((f) => f.eventID)).toEqual(["evt_old_obligated"])

    // Dead process row was physically removed by L0 sweep.
    const auditVerify = DatabaseConnection.open(auditDatabasePath(tmp.path), { readOnly: true })
    try {
      const procCount = (auditVerify.getDb().prepare("SELECT COUNT(*) AS count FROM chimera_process_registry").get() as { count: number }).count
      expect(procCount).toBe(0)
    } finally {
      auditVerify.close()
    }

    // Legacy codegraph.db stripped of chimera_* overlay tables while retaining core graph tables.
    closeStoreConnections()
    const graphVerify = DatabaseConnection.open(getDatabasePath(tmp.path), { readOnly: true })
    try {
      const tables = (graphVerify.getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(
        (r) => r.name,
      )
      expect(tables).toContain("nodes")
      expect(tables.some((name) => name.startsWith("chimera_"))).toBe(false)
    } finally {
      graphVerify.close()
    }
  })
})
