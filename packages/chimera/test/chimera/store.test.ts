import { describe, expect, test } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { DatabaseConnection, diffNodeSemantics, diffRelations, getDatabasePath, type FrozenRelation, type FrozenSemanticObject } from "@/graph"
import { appendProvenanceRecord, auditDatabasePath, CHIMERA_STORAGE_EXTENSION, closeStoreConnections, closeStoreConnectionsForRoot, compactCommittedChangeEvidence, currentHostBootID, databaseStorePath, readActiveProcesses, readAuditRunReadonly, readChangeFacts, readCommitChangeSummaries, readEditIntentWaiters, readPersistentObligationStore, readPersistentObligationStoreReadOnly, readProvenanceRecords, reapIdleStoreConnections, recordAuditRun, recordOracleResult, registerEditIntentWaiter, storeConnectionCount, writeChangeFacts } from "../../src/chimera/store"
import type { ChangeFact } from "../../src/chimera/change-classifier"
import type { ToolMutationRecord } from "../../src/chimera/provenance"
import { tmpdir } from "../fixture/fixture"

function snapshot(revision: string) {
  return {
    schemaVersion: 1,
    codegraphVersion: "test",
    revision,
    indexedAt: 1,
    fileCount: 1,
    nodeCount: 1,
    edgeCount: 0,
    dbSizeBytes: 0,
  }
}

function record(projectRoot: string): ToolMutationRecord {
  return {
    schemaVersion: 1,
    id: "event:store-test",
    origin: "tool",
    provenanceStrength: "strong",
    tool: {
      id: "write",
      messageID: "msg",
      sessionID: "session",
      callID: "call",
      agent: "test",
    },
    project: {
      root: projectRoot,
      worktree: projectRoot,
      directory: projectRoot,
    },
    status: "success",
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:00:01.000Z",
    graph: {
      before: snapshot("before"),
      after: snapshot("after"),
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
    metadata: {
      exists: true,
      filePath: path.join(projectRoot, "sample.ts"),
      diff: "--- sample.ts\n+++ sample.ts\n@@ -1 +1 @@\n-old\n+new\n",
    },
  }
}

function node(id: string, name: string): FrozenSemanticObject {
  return {
    schemaVersion: 1,
    objectType: "node",
    source: {
      system: "codegraph",
      codegraphVersion: "test",
      graphRevision: "before",
      schemaVersion: 1,
      codegraphId: id,
    },
    payload: {
      kind: "function",
      name,
      qualifiedName: name,
      filePath: "sample.ts",
      language: "typescript",
      range: { startLine: 1, endLine: 3, startColumn: 0, endColumn: 1 },
    },
  }
}

function relation(focal: FrozenSemanticObject, other: FrozenSemanticObject): FrozenRelation {
  const frozenNode = (input: FrozenSemanticObject) => ({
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
      graphRevision: "before",
      schemaVersion: 1,
    },
    payload: {
      relation: "CalledBy",
      direction: "incoming",
      edgeKind: "calls",
      focalNode: frozenNode(focal),
      otherNode: frozenNode(other),
      sourceNode: frozenNode(other),
      targetNode: frozenNode(focal),
      quality: "exact",
    },
  }
}

// Re-stamp a frozen object/relation with a different graph revision. Only the
// volatile revision fields change; the logical content is identical.
function atRevision(input: FrozenSemanticObject, revision: string): FrozenSemanticObject
function atRevision(input: FrozenRelation, revision: string): FrozenRelation
function atRevision(input: FrozenSemanticObject | FrozenRelation, revision: string) {
  return { ...input, source: { ...input.source, graphRevision: revision } }
}

function fact(input: { eventID: string; beforeNode: FrozenSemanticObject; relation: FrozenRelation }): ChangeFact {
  return {
    schemaVersion: 1,
    id: "fact_store_test",
    eventID: input.eventID,
    filePath: "sample.ts",
    nodeID: input.beforeNode.source.codegraphId,
    nodeKey: `${input.beforeNode.payload.filePath}:${input.beforeNode.payload.kind}:${input.beforeNode.payload.qualifiedName}`,
    changeKind: "delete",
    subjectKind: "signature",
    confidence: 0.9,
    createdAt: "2026-01-01T00:00:01.000Z",
    evidence: {
      version: 1,
      source: "tool_diff",
      rule: "range.node.deleted",
      confidenceReason: "test relation delta",
      graph: {
        beforeRevision: "before",
        afterRevision: "after",
      },
      file: {
        path: "sample.ts",
        status: "modified",
      },
      beforeNode: input.beforeNode,
      relationDelta: {
        schemaVersion: 1,
        source: {
          system: "codegraph",
          beforeRevision: "before",
          afterRevision: "after",
        },
        beforeRelations: [input.relation],
        afterRelations: [],
        addedRelations: [],
        removedRelations: [input.relation],
      },
      signals: ["before_node"],
    },
  }
}

async function git(cwd: string, args: string[]) {
  const process = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ])
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr || stdout}`)
  return stdout.trim()
}

describe("Chimera store", () => {
  test("creates audit, semantic snapshot, and oracle tables through CodeGraph storage extension", async () => {
    await using tmp = await tmpdir()
    DatabaseConnection.initialize(getDatabasePath(tmp.path)).close()

    await appendProvenanceRecord(
      tmp.path,
      path.join(tmp.path, ".codegraph", "chimera", "tool-provenance.jsonl"),
      record(tmp.path),
    )

    const db = DatabaseConnection.open(databaseStorePath(tmp.path))
    try {
      const tables = (db.getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name)
      expect(db.getStorageExtensionVersion("chimera")).toBe(8)
      expect(tables).toContain("chimera_change_event")
      expect(tables).toContain("chimera_semantic_snapshot")
      expect(tables).toContain("chimera_semantic_object")
      expect(tables).toContain("chimera_semantic_snapshot_ref")
      expect(tables).toContain("chimera_oracle_result")
      expect(tables).toContain("chimera_commit_change_summary")
      expect(tables).toContain("chimera_edit_intent_claim")
      expect(tables).toContain("chimera_edit_intent_waiter")
      expect(tables).toContain("chimera_process_registry")
    } finally {
      db.close()
    }
  })

  test("upgrades a v5-era database additively: host columns appear, existing waiter rows survive, reopen is idempotent", async () => {
    await using tmp = await tmpdir()
    const dbPath = auditDatabasePath(tmp.path)
    DatabaseConnection.initializeStoreOnly(dbPath).close()

    // Build a v5-era lineage: apply the chimera extension truncated to <= v5
    // under the same extension id, then write a waiter row with the v5 shape.
    // Already-applied migrations are never edited; v6 must arrive as its own
    // additive step.
    const legacy = DatabaseConnection.open(dbPath, {
      storageExtensions: [{ id: "chimera", namespace: "chimera_", migrations: CHIMERA_STORAGE_EXTENSION.migrations.filter((migration) => migration.version <= 5) }],
    })
    try {
      expect(legacy.getStorageExtensionVersion("chimera")).toBe(5)
      legacy
        .getDb()
        .prepare(
          "INSERT INTO chimera_edit_intent_waiter (session_id, file_path, blocker_session_id, status, created_at, updated_at) VALUES ('ses_legacy', 'f.ts', 'ses_blocker', 'waiting', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
        )
        .run()
    } finally {
      legacy.close()
    }

    // The first writable store open applies v6+v7+v8 (ALTER TABLE ADD COLUMN and
    // CREATE TABLE IF NOT EXISTS steps only).
    await registerEditIntentWaiter(tmp.path, { sessionID: "ses_new", filePath: "f.ts", blockerSessionID: "ses_blocker" })

    const db = DatabaseConnection.open(dbPath, { storageExtensions: [CHIMERA_STORAGE_EXTENSION] })
    try {
      expect(db.getStorageExtensionVersion("chimera")).toBe(8)
      const columns = (db.getDb().prepare("PRAGMA table_info(chimera_edit_intent_waiter)").all() as Array<{ name: string }>).map((row) => row.name)
      expect(columns).toContain("host_pid")
      expect(columns).toContain("host_boot_id")
      expect(columns).toContain("woken_at")
    } finally {
      db.close()
    }

    // Data preservation: the pre-v6 row survives with absent host identity
    // and absent wake stamp (NULL woken_at never enters the G1 priority window);
    // the new row is stamped with this process's identity at registration.
    const waiters = await readEditIntentWaiters(tmp.path, { status: "waiting" })
    expect(waiters).toHaveLength(2)
    const legacyRow = waiters.find((waiter) => waiter.sessionID === "ses_legacy")!
    expect(legacyRow.hostPID).toBeUndefined()
    expect(legacyRow.hostBootID).toBeUndefined()
    expect(legacyRow.wokenAt).toBeUndefined()
    const newRow = waiters.find((waiter) => waiter.sessionID === "ses_new")!
    expect(newRow.hostPID).toBe(process.pid)
    expect(newRow.hostBootID).toBe(currentHostBootID())

    // Idempotent: reopening and re-writing never re-runs v6/v7/v8 (no duplicate-column error).
    await registerEditIntentWaiter(tmp.path, { sessionID: "ses_again", filePath: "f.ts", blockerSessionID: "ses_blocker" })
    const reopen = DatabaseConnection.open(dbPath, { storageExtensions: [CHIMERA_STORAGE_EXTENSION] })
    try {
      expect(reopen.getStorageExtensionVersion("chimera")).toBe(8)
    } finally {
      reopen.close()
    }
    expect(await readEditIntentWaiters(tmp.path, { status: "waiting" })).toHaveLength(3)
  })

  test("stores compact change evidence and hydrates reconstructible fields from semantic snapshots", async () => {
    await using tmp = await tmpdir()
    DatabaseConnection.initialize(getDatabasePath(tmp.path)).close()
    await appendProvenanceRecord(
      tmp.path,
      path.join(tmp.path, ".codegraph", "chimera", "tool-provenance.jsonl"),
      record(tmp.path),
    )

    const focal = node("focal", "target")
    const caller = node("caller", "caller")
    await writeChangeFacts(tmp.path, [fact({ eventID: "event:store-test", beforeNode: focal, relation: relation(focal, caller) })])

    const db = DatabaseConnection.open(databaseStorePath(tmp.path))
    try {
      const row = db.getDb().prepare("SELECT payload_json, evidence_json FROM chimera_change_fact WHERE id = ?").get("fact_store_test") as { payload_json: string; evidence_json: string }
      const payload = JSON.parse(row.payload_json) as ChangeFact
      const evidence = JSON.parse(row.evidence_json) as ChangeFact["evidence"]
      expect(payload.evidence.beforeNode).toBeUndefined()
      expect(payload.evidence.relationDelta).toBeUndefined()
      expect(payload.evidence.semanticSnapshots?.beforeRelationHashes).toHaveLength(1)
      expect(evidence.beforeNode).toBeUndefined()
      expect(evidence.relationDelta).toBeUndefined()
      expect(evidence.semanticDiff).toBeUndefined()
      expect(evidence.semanticSnapshots?.beforeRelationHashes).toHaveLength(1)
    } finally {
      db.close()
    }

    const [stored] = await readChangeFacts(tmp.path, ["event:store-test"])
    expect(stored?.evidence.beforeNode?.payload.name).toBe("target")
    expect(stored?.evidence.relationDelta?.removedRelations).toHaveLength(1)
  })

  test("hydrates relation delta from semantic snapshot refs when compact evidence is absent", async () => {
    await using tmp = await tmpdir()
    DatabaseConnection.initialize(getDatabasePath(tmp.path)).close()
    await appendProvenanceRecord(
      tmp.path,
      path.join(tmp.path, ".codegraph", "chimera", "tool-provenance.jsonl"),
      record(tmp.path),
    )

    const focal = node("focal", "target")
    const caller = node("caller", "caller")
    await writeChangeFacts(tmp.path, [fact({ eventID: "event:store-test", beforeNode: focal, relation: relation(focal, caller) })])

    const db = DatabaseConnection.open(databaseStorePath(tmp.path))
    try {
      const row = db.getDb().prepare("SELECT payload_json FROM chimera_change_fact WHERE id = ?").get("fact_store_test") as { payload_json: string }
      const payload = JSON.parse(row.payload_json) as ChangeFact
      expect(payload.evidence.semanticSnapshots?.beforeSnapshotID).toBeTruthy()
      expect(payload.evidence.semanticSnapshots?.beforeRelationHashes).toHaveLength(1)
      delete payload.evidence.relationDelta
      db.getDb().prepare("UPDATE chimera_change_fact SET payload_json = ?, evidence_json = ? WHERE id = ?").run(
        JSON.stringify(payload),
        JSON.stringify(payload.evidence),
        payload.id,
      )
    } finally {
      db.close()
    }

    const [stored] = await readChangeFacts(tmp.path, ["event:store-test"])
    expect(stored?.evidence.signals).toContain("semantic_snapshot_refs")
    expect(stored?.evidence.relationDelta?.removedRelations).toHaveLength(1)
    expect(stored?.evidence.relationDelta?.removedRelations[0]?.payload.otherNode.name).toBe("caller")
    expect(stored?.evidence.beforeNode?.payload.name).toBe("target")
    expect(stored?.evidence.replayLifecycle?.status).toBe("replayable")
    expect(stored?.evidence.replayLifecycle?.expectedRefs).toBe(1)
    expect(stored?.evidence.replayLifecycle?.foundRefs).toBe(1)
    expect(stored?.evidence.signals).toContain("replay_lifecycle:replayable")
  })

  test("keeps legacy compact relation evidence when semantic snapshot refs are absent", async () => {
    await using tmp = await tmpdir()
    DatabaseConnection.initialize(getDatabasePath(tmp.path)).close()
    await appendProvenanceRecord(
      tmp.path,
      path.join(tmp.path, ".codegraph", "chimera", "tool-provenance.jsonl"),
      record(tmp.path),
    )

    const focal = node("focal", "target")
    const caller = node("caller", "caller")
    await writeChangeFacts(tmp.path, [fact({ eventID: "event:store-test", beforeNode: focal, relation: relation(focal, caller) })])

    const db = DatabaseConnection.open(databaseStorePath(tmp.path))
    try {
      const row = db.getDb().prepare("SELECT payload_json, evidence_json FROM chimera_change_fact WHERE id = ?").get("fact_store_test") as { payload_json: string; evidence_json: string }
      const payload = JSON.parse(row.payload_json) as ChangeFact
      const evidence = JSON.parse(row.evidence_json) as ChangeFact["evidence"]
      // Rebuild a legacy "fat" row: embedded relation evidence, no snapshot refs.
      evidence.beforeNode = focal
      evidence.relationDelta = diffRelations([relation(focal, caller)], [])
      delete evidence.semanticSnapshots
      evidence.signals = evidence.signals.filter((signal) => signal !== "semantic_snapshot_refs")
      db.getDb().prepare("UPDATE chimera_change_fact SET payload_json = ?, evidence_json = ? WHERE id = ?").run(
        JSON.stringify(payload),
        JSON.stringify(evidence),
        payload.id,
      )
    } finally {
      db.close()
    }

    const [stored] = await readChangeFacts(tmp.path, ["event:store-test"])
    expect(stored?.evidence.signals).not.toContain("semantic_snapshot_refs")
    expect(stored?.evidence.relationDelta?.removedRelations).toHaveLength(1)
    expect(stored?.evidence.relationDelta?.removedRelations[0]?.payload.otherNode.name).toBe("caller")
    expect(stored?.evidence.replayLifecycle?.status).toBe("replayable")
    expect(stored?.evidence.replayLifecycle?.reason).toContain("legacy embedded relation evidence")
    expect(stored?.evidence.signals).toContain("replay_lifecycle:replayable")
  })

  test("marks semantic snapshot refs missing when compact objects are absent", async () => {
    await using tmp = await tmpdir()
    DatabaseConnection.initialize(getDatabasePath(tmp.path)).close()
    await appendProvenanceRecord(
      tmp.path,
      path.join(tmp.path, ".codegraph", "chimera", "tool-provenance.jsonl"),
      record(tmp.path),
    )

    const focal = node("focal", "target")
    const caller = node("caller", "caller")
    await writeChangeFacts(tmp.path, [fact({ eventID: "event:store-test", beforeNode: focal, relation: relation(focal, caller) })])

    const db = DatabaseConnection.open(databaseStorePath(tmp.path))
    try {
      const row = db.getDb().prepare("SELECT payload_json FROM chimera_change_fact WHERE id = ?").get("fact_store_test") as { payload_json: string }
      const payload = JSON.parse(row.payload_json) as ChangeFact
      delete payload.evidence.relationDelta
      db.getDb().prepare("UPDATE chimera_change_fact SET payload_json = ?, evidence_json = ? WHERE id = ?").run(
        JSON.stringify(payload),
        JSON.stringify(payload.evidence),
        payload.id,
      )
      db.getDb().prepare("DELETE FROM chimera_semantic_object WHERE kind = 'relation'").run()
    } finally {
      db.close()
    }

    const [stored] = await readChangeFacts(tmp.path, ["event:store-test"])
    expect(stored?.evidence.relationDelta).toBeUndefined()
    expect(stored?.evidence.replayLifecycle?.status).toBe("missing_snapshot_refs")
    expect(stored?.evidence.replayLifecycle?.expectedRefs).toBe(1)
    expect(stored?.evidence.replayLifecycle?.foundRefs).toBe(0)
    expect(stored?.evidence.signals).toContain("replay_lifecycle:missing_snapshot_refs")
  })

  test("hydrated relation delta matches a legacy fat row for the same fact", async () => {
    await using tmp = await tmpdir()
    DatabaseConnection.initialize(getDatabasePath(tmp.path)).close()
    await appendProvenanceRecord(
      tmp.path,
      path.join(tmp.path, ".codegraph", "chimera", "tool-provenance.jsonl"),
      record(tmp.path),
    )

    const focal = node("focal", "target")
    const caller = node("caller", "caller")
    const expectedDelta = diffRelations([relation(focal, caller)], [])
    await writeChangeFacts(tmp.path, [fact({ eventID: "event:store-test", beforeNode: focal, relation: relation(focal, caller) })])

    const db = DatabaseConnection.open(databaseStorePath(tmp.path))
    try {
      const row = db.getDb().prepare("SELECT evidence_json FROM chimera_change_fact WHERE id = ?").get("fact_store_test") as { evidence_json: string }
      const fat = JSON.parse(row.evidence_json) as ChangeFact["evidence"]
      fat.beforeNode = focal
      fat.relationDelta = expectedDelta
      delete fat.semanticSnapshots
      db.getDb().prepare("UPDATE chimera_change_fact SET evidence_json = ? WHERE id = ?").run(JSON.stringify(fat), "fact_store_test")
    } finally {
      db.close()
    }
    const [fatStored] = await readChangeFacts(tmp.path, ["event:store-test"])
    expect(fatStored?.evidence.relationDelta).toEqual(expectedDelta)

    await writeChangeFacts(tmp.path, [fact({ eventID: "event:store-test", beforeNode: focal, relation: relation(focal, caller) })])
    const [slimStored] = await readChangeFacts(tmp.path, ["event:store-test"])
    expect(slimStored?.evidence.relationDelta).toEqual(fatStored?.evidence.relationDelta)
    expect(slimStored?.evidence.beforeNode?.payload.name).toBe(fatStored?.evidence.beforeNode?.payload.name)
  })

  test("dedupes semantic objects across graph revisions with a content-only hash", async () => {
    await using tmp = await tmpdir()
    DatabaseConnection.initialize(getDatabasePath(tmp.path)).close()
    const provenance = path.join(tmp.path, ".codegraph", "chimera", "tool-provenance.jsonl")
    await appendProvenanceRecord(tmp.path, provenance, { ...record(tmp.path), id: "event:rev1" })
    await appendProvenanceRecord(tmp.path, provenance, { ...record(tmp.path), id: "event:rev2" })

    const focal = node("focal", "target")
    const caller = node("caller", "caller")
    await writeChangeFacts(tmp.path, [fact({ eventID: "event:rev1", beforeNode: focal, relation: relation(focal, caller) })])

    // The same logical node/relation is re-extracted under a new revision: only
    // the graphRevision stamps differ, so the content-only hash must reuse the
    // single stored row instead of minting a fresh one per revision.
    const focalRev2 = atRevision(focal, "rev2")
    const callerRev2 = atRevision(caller, "rev2")
    const relationRev2 = atRevision(relation(focalRev2, callerRev2), "rev2")
    const factRev2 = fact({ eventID: "event:rev2", beforeNode: focalRev2, relation: relationRev2 })
    factRev2.id = "fact_store_test_rev2"
    await writeChangeFacts(tmp.path, [factRev2])

    const db = DatabaseConnection.open(databaseStorePath(tmp.path))
    try {
      const relations = db.getDb().prepare("SELECT COUNT(*) AS count FROM chimera_semantic_object WHERE kind = 'relation'").get() as { count: number }
      const nodes = db.getDb().prepare("SELECT COUNT(*) AS count FROM chimera_semantic_object WHERE kind = 'node'").get() as { count: number }
      expect(relations.count).toBe(1)
      expect(nodes.count).toBe(1)
    } finally {
      db.close()
    }

    const [storedRev1] = await readChangeFacts(tmp.path, ["event:rev1"])
    const [storedRev2] = await readChangeFacts(tmp.path, ["event:rev2"])
    expect(storedRev1?.evidence.replayLifecycle?.status).toBe("replayable")
    expect(storedRev2?.evidence.replayLifecycle?.status).toBe("replayable")

    // Both facts hydrate the relation delta from the single shared row, so the
    // deltas are identical.
    expect(storedRev2?.evidence.relationDelta).toEqual(storedRev1?.evidence.relationDelta)

    // The hydrated relation content matches a direct diff of the rev2 relations;
    // only the revision stamp in `source` reflects the first write.
    const relationIdentity = (delta: ChangeFact["evidence"]["relationDelta"]) =>
      delta?.removedRelations.map((entry) => ({
        relation: entry.payload.relation,
        direction: entry.payload.direction,
        edgeKind: entry.payload.edgeKind,
        focal: entry.payload.focalNode.nodeKey,
        other: entry.payload.otherNode.nodeKey,
      }))
    expect(relationIdentity(storedRev2?.evidence.relationDelta)).toEqual(relationIdentity(diffRelations([relationRev2], [])))
    expect(storedRev2?.evidence.beforeNode?.payload.name).toBe("target")
  })

  test("omits relation-delta bytes from evidence_json for a relation-heavy fact", async () => {
    await using tmp = await tmpdir()
    DatabaseConnection.initialize(getDatabasePath(tmp.path)).close()
    await appendProvenanceRecord(
      tmp.path,
      path.join(tmp.path, ".codegraph", "chimera", "tool-provenance.jsonl"),
      record(tmp.path),
    )

    const focal = node("focal", "target")
    const relations = Array.from({ length: 200 }, (_, index) => relation(focal, node(`caller_${index}`, `caller${index}`)))
    const fat = fact({ eventID: "event:store-test", beforeNode: focal, relation: relations[0]! })
    fat.evidence.relationDelta = {
      schemaVersion: 1,
      source: { system: "codegraph", beforeRevision: "before", afterRevision: "after" },
      beforeRelations: relations,
      afterRelations: [],
      addedRelations: [],
      removedRelations: relations,
    }
    fat.evidence.semanticDiff = diffNodeSemantics(focal, node("focal_after", "target"))
    const fatBytes = JSON.stringify(fat.evidence).length

    await writeChangeFacts(tmp.path, [fat])

    const db = DatabaseConnection.open(databaseStorePath(tmp.path))
    try {
      const row = db.getDb().prepare("SELECT evidence_json FROM chimera_change_fact WHERE id = ?").get("fact_store_test") as { evidence_json: string }
      const evidence = JSON.parse(row.evidence_json) as ChangeFact["evidence"]
      expect(evidence.relationDelta).toBeUndefined()
      expect(evidence.beforeNode).toBeUndefined()
      expect(evidence.semanticDiff).toBeUndefined()
      // The remaining bytes are the load-bearing hash arrays in semanticSnapshots.
      expect(row.evidence_json.length).toBeLessThan(fatBytes / 10)
    } finally {
      db.close()
    }
  })

  test("compacts trusted oracle-passed committed evidence into commit summaries", async () => {
    await using tmp = await tmpdir()
    DatabaseConnection.initialize(getDatabasePath(tmp.path)).close()
    await fs.writeFile(path.join(tmp.path, "sample.ts"), "new\n")
    await git(tmp.path, ["init"])
    await git(tmp.path, ["config", "user.email", "chimera-test@example.com"])
    await git(tmp.path, ["config", "user.name", "Chimera Test"])
    await git(tmp.path, ["add", "sample.ts"])
    await git(tmp.path, ["commit", "-m", "commit sample"])

    const mutation = record(tmp.path)
    await appendProvenanceRecord(
      tmp.path,
      path.join(tmp.path, ".codegraph", "chimera", "tool-provenance.jsonl"),
      mutation,
    )

    const focal = node("focal", "target")
    const caller = node("caller", "caller")
    await writeChangeFacts(tmp.path, [fact({ eventID: mutation.id, beforeNode: focal, relation: relation(focal, caller) })])
    await recordOracleResult(tmp.path, path.join(tmp.path, ".codegraph", "chimera", "oracle-results.jsonl"), {
      kind: "lsp",
      status: "pass",
      tool: {
        id: "edit",
        messageID: "oracle-msg",
        sessionID: "session",
        callID: "oracle-call",
        agent: "test",
      },
      project: {
        root: tmp.path,
        worktree: tmp.path,
        directory: tmp.path,
      },
      finishedAt: "2026-01-01T00:00:02.000Z",
      linkWindow: {
        source: "same_session_preceding_mutations",
        sessionID: "session",
        projectRoot: tmp.path,
        finishedBefore: "2026-01-01T00:00:02.000Z",
        maxChanges: 20,
      },
      linkedChanges: [{
        id: mutation.id,
        toolID: "write",
        status: "success",
        finishedAt: mutation.finishedAt,
        beforeRevision: mutation.graph.before.revision,
        afterRevision: mutation.graph.after.revision,
        files: ["sample.ts"],
        changeID: "chg_store_test",
      }],
      payload: {
        lsp: {
          diagnostics: {},
          files: [path.join(tmp.path, "sample.ts")],
          diagnosticCount: 0,
        },
      },
    })

    // Default is a dry run: candidates are reported but nothing is deleted.
    const dryRun = await compactCommittedChangeEvidence(tmp.path, { now: "2026-01-01T00:00:03.000Z", retentionDays: 0 })
    expect(dryRun.dryRun).toBe(true)
    expect(dryRun.candidateEvents).toBe(1)
    expect(dryRun.compactedEvents).toBe(1)
    expect(dryRun.deletedFacts).toBe(0)
    expect(dryRun.deletedSemanticSnapshots).toBe(0)
    expect(dryRun.summariesWritten).toBe(0)
    expect(await readChangeFacts(tmp.path, [mutation.id])).toHaveLength(1)
    expect(await readCommitChangeSummaries(tmp.path)).toHaveLength(0)

    // An active session still protects its evidence even on an explicit apply.
    const protectedRun = await compactCommittedChangeEvidence(tmp.path, {
      dryRun: false,
      activeSessionID: "session",
      now: "2026-01-01T00:00:03.000Z",
      retentionDays: 0,
    })
    expect(protectedRun.candidateEvents).toBe(0)
    expect(protectedRun.compactedEvents).toBe(0)
    expect(await readChangeFacts(tmp.path, [mutation.id])).toHaveLength(1)

    // Only an explicit apply deletes.
    const result = await compactCommittedChangeEvidence(tmp.path, { dryRun: false, now: "2026-01-01T00:00:03.000Z", retentionDays: 0 })
    expect(result.candidateEvents).toBe(1)
    expect(result.compactedEvents).toBe(1)
    expect(result.deletedFacts).toBe(1)
    expect(result.deletedSemanticSnapshots).toBe(1)
    expect(result.summariesWritten).toBe(1)

    expect(await readChangeFacts(tmp.path, [mutation.id])).toHaveLength(0)
    const [summary] = await readCommitChangeSummaries(tmp.path)
    expect(summary?.commit).toBe(await git(tmp.path, ["rev-parse", "HEAD"]))
    expect(summary?.mutationIDs).toContain(mutation.id)
    expect(summary?.oracleIDs).toHaveLength(1)
    expect(summary?.changeIDs).toContain("chg_store_test")
    expect(summary?.files).toContain("sample.ts")
    expect(summary?.subjectCounts.signature).toBe(1)

    const db = DatabaseConnection.open(databaseStorePath(tmp.path))
    try {
      const facts = db.getDb().prepare("SELECT COUNT(*) AS count FROM chimera_change_fact").get() as { count: number }
      const objects = db.getDb().prepare("SELECT COUNT(*) AS count FROM chimera_semantic_object").get() as { count: number }
      const events = db.getDb().prepare("SELECT COUNT(*) AS count FROM chimera_change_event").get() as { count: number }
      expect(facts.count).toBe(0)
      expect(objects.count).toBe(0)
      expect(events.count).toBe(1)
    } finally {
      db.close()
    }
  })

  test("reads legacy persistent obligations without importing them into the database store", async () => {
    await using tmp = await tmpdir()
    DatabaseConnection.initialize(getDatabasePath(tmp.path)).close()
    const artifact = path.join(tmp.path, ".codegraph", "chimera", "obligations.json")
    const obligation = {
      id: "obl_legacy",
      fingerprint: "legacy:fingerprint",
      status: "pending",
      target: "legacy.ts",
      risk: "behavior",
      classification: "source",
      reason: "legacy obligation artifact",
      evidence: "legacy:evidence",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    }

    await fs.mkdir(path.dirname(artifact), { recursive: true })
    await Bun.write(artifact, `${JSON.stringify({ schemaVersion: 1, obligations: [obligation] })}\n`)

    const store = await readPersistentObligationStore<typeof obligation>(tmp.path, artifact, { schemaVersion: 1, obligations: [] })
    expect(store.obligations).toHaveLength(0)

    const db = DatabaseConnection.open(databaseStorePath(tmp.path))
    try {
      const row = db.getDb().prepare("SELECT COUNT(*) as count FROM chimera_audit_obligation WHERE id = ?").get(obligation.id) as { count: number }
      expect(row.count).toBe(0)
    } finally {
      db.close()
    }
  })

  test("reads legacy provenance without importing it into the store", async () => {
    await using tmp = await tmpdir()
    DatabaseConnection.initialize(getDatabasePath(tmp.path)).close()
    const artifact = path.join(tmp.path, ".codegraph", "chimera", "tool-provenance.jsonl")
    await fs.mkdir(path.dirname(artifact), { recursive: true })
    await Bun.write(artifact, `${JSON.stringify(record(tmp.path))}\n`)

    expect(await readProvenanceRecords(tmp.path, artifact)).toHaveLength(0)

    const db = DatabaseConnection.open(databaseStorePath(tmp.path))
    try {
      const row = db.getDb().prepare("SELECT COUNT(*) as count FROM chimera_change_event").get() as { count: number }
      expect(row.count).toBe(0)
    } finally {
      db.close()
    }
  })

  test("stores only a stat when an audit payload diff exceeds 64KB", async () => {
    await using tmp = await tmpdir()
    DatabaseConnection.initialize(getDatabasePath(tmp.path)).close()
    const diff = [
      "diff --git a/a.ts b/a.ts",
      "--- a/a.ts",
      "+++ b/a.ts",
      "-removed",
      ...Array.from({ length: 9000 }, (_, index) => `+line ${index} padding padding`),
    ].join("\n")
    expect(diff.length).toBeGreaterThan(64 * 1024)

    const auditID = await recordAuditRun(tmp.path, {
      source: "git_diff",
      changedFiles: ["a.ts"],
      snapshotRevision: "rev",
      seedNodes: [],
      obligations: [],
      payload: { git_diff: diff },
    })
    const stored = await readAuditRunReadonly(tmp.path, auditID)
    const stat = (stored?.payload as { git_diff: { omitted?: boolean; files?: number; insertions?: number; deletions?: number } }).git_diff
    expect(stat.omitted).toBe(true)
    expect(stat.files).toBe(1)
    expect(stat.insertions).toBe(9000)
    expect(stat.deletions).toBe(1)
  })
})

describe("Chimera store connection pool (T0-2)", () => {
  test("withDb/withReadOnlyDb reuse pooled connections instead of open/close per call", async () => {
    await using tmp = await tmpdir()
    DatabaseConnection.initialize(getDatabasePath(tmp.path)).close()
    closeStoreConnections()
    try {
      // Writable path: repeated calls must not grow the pool.
      await readCommitChangeSummaries(tmp.path)
      expect(storeConnectionCount()).toBe(1)
      await readCommitChangeSummaries(tmp.path)
      await appendProvenanceRecord(
        tmp.path,
        path.join(tmp.path, ".codegraph", "chimera", "tool-provenance.jsonl"),
        record(tmp.path),
      )
      await readCommitChangeSummaries(tmp.path)
      expect(storeConnectionCount()).toBe(1)

      // Read-only cross-project path keeps its own entry and never shares
      // the writable one.
      await readPersistentObligationStoreReadOnly(tmp.path, path.join(tmp.path, "obligations.json"), {
        schemaVersion: 1,
        obligations: [],
      })
      expect(storeConnectionCount()).toBe(2)
      await readPersistentObligationStoreReadOnly(tmp.path, path.join(tmp.path, "obligations.json"), {
        schemaVersion: 1,
        obligations: [],
      })
      expect(storeConnectionCount()).toBe(2)

      // The pooled writable connection still reads data written through it.
      const summaries = await readCommitChangeSummaries(tmp.path)
      expect(Array.isArray(summaries)).toBe(true)
    } finally {
      closeStoreConnections()
    }
    expect(storeConnectionCount()).toBe(0)
  })

  test("missing database file keeps returning undefined without pooling a connection", async () => {
    await using tmp = await tmpdir()
    closeStoreConnections()
    try {
      const summaries = await readCommitChangeSummaries(tmp.path)
      expect(summaries).toEqual([])
      expect(storeConnectionCount()).toBe(0)
    } finally {
      closeStoreConnections()
    }
  })

  test("reapIdleStoreConnections and closeStoreConnectionsForRoot close only matching pooled connections", async () => {
    await using rootA = await tmpdir()
    await using rootB = await tmpdir()
    DatabaseConnection.initialize(getDatabasePath(rootA.path)).close()
    DatabaseConnection.initialize(getDatabasePath(rootB.path)).close()
    closeStoreConnections()
    try {
      await readCommitChangeSummaries(rootA.path)
      await readCommitChangeSummaries(rootB.path)
      expect(storeConnectionCount()).toBe(2)

      // Closing rootA drops only rootA's connection and leaves rootB pooled.
      expect(closeStoreConnectionsForRoot(rootA.path)).toBe(1)
      expect(storeConnectionCount()).toBe(1)

      // Future now past TTL reaps the idle rootB connection.
      expect(reapIdleStoreConnections(Date.now() + 60_000, 1_000)).toBe(1)
      expect(storeConnectionCount()).toBe(0)
    } finally {
      closeStoreConnections()
    }
  })
})
