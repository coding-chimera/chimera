export * as HarnessMMLedger from "./ledger"

import { and, desc, eq, inArray, sql } from "drizzle-orm"
import { Database } from "@/storage/db"
import {
  BankTable,
  BriefEvidenceTable,
  CallbackTable,
  CertificateTable,
  NodeTable,
  PrefixTable,
  RequestTable,
  UsageTable,
} from "./harnessmm.sql"
import type { AuthenticatedReceipt, CompiledBank, InvalidateReason, NodeState, WorkBriefAnchor } from "./contracts"
import { canonicalJson, hashJson, sha256 } from "./contracts"

export type RequestCategory = "main" | "title" | "compaction" | "structured" | "agent" | "memory"

export function requestCategory(input: {
  small?: boolean
  agent?: string
  structured?: boolean
  parentSessionID?: string
}): RequestCategory {
  if (input.small) return input.agent === "title" ? "title" : input.agent === "compaction" ? "compaction" : "agent"
  if (input.structured) return "structured"
  if (input.parentSessionID) return "agent"
  return "main"
}

export function startRequest(input: {
  id: string
  sessionID: string
  messageID: string
  callID?: string
  category: RequestCategory
  providerID: string
  modelID: string
  kind: string
  now: number
}): void {
  Database.use((db) =>
    db
      .insert(RequestTable)
      .values({
        id: input.id,
        session_id: input.sessionID,
        message_id: input.messageID,
        call_id: input.callID ?? null,
        category: input.category,
        provider_id: input.providerID,
        model_id: input.modelID,
        kind: input.kind,
        started_at: input.now,
        finished_at: null,
        status: "ok",
        created_at: input.now,
      })
      .run(),
  )
}

export function finishRequest(id: string, status: "ok" | "error" | "interrupted" | "timeout", now: number): void {
  Database.use((db) =>
    db.update(RequestTable).set({ status, finished_at: now }).where(eq(RequestTable.id, id)).run(),
  )
}

export function recordUsage(input: {
  id: string
  requestID: string
  sessionID: string
  messageID: string
  input: number
  cacheRead: number
  cacheWrite: number
  output: number
  reasoning: number
  now: number
}): void {
  Database.use((db) =>
    db
      .insert(UsageTable)
      .values({
        id: input.id,
        request_id: input.requestID,
        session_id: input.sessionID,
        message_id: input.messageID,
        input_tokens: input.input,
        cache_read: input.cacheRead,
        cache_write: input.cacheWrite,
        output_tokens: input.output,
        reasoning_tokens: input.reasoning,
        created_at: input.now,
      })
      .run(),
  )
}

export function recordCallback(input: {
  id: string
  sessionID: string
  turnKey: string
  routeHash: string
  epoch: string
  tool: string
  argsHash: string
  now: number
}): void {
  Database.use((db) =>
    db
      .insert(CallbackTable)
      .values({
        id: input.id,
        session_id: input.sessionID,
        turn_key: input.turnKey,
        route_hash: input.routeHash,
        epoch: input.epoch,
        tool: input.tool,
        args_hash: input.argsHash,
        created_at: input.now,
      })
      .onConflictDoNothing()
      .run(),
  )
}

export function recordPrefix(input: {
  id: string
  sessionID: string
  messageID: string
  prefixHash: string
  segments: ReadonlyArray<{ key: string; hash: string }>
  now: number
}): void {
  Database.use((db) =>
    db
      .insert(PrefixTable)
      .values(
        input.segments.map((segment) => ({
          id: `${input.id}:${segment.key}`,
          session_id: input.sessionID,
          message_id: input.messageID,
          segment_key: segment.key,
          segment_hash: segment.hash,
          prefix_hash: input.prefixHash,
          created_at: input.now,
        })),
      )
      .run(),
  )
}

export function recordBank(bank: CompiledBank, key: { sessionID: string; turnKey: string; routeHash: string }): void {
  const now = Date.now()
  Database.transaction((db) => {
    db.insert(BankTable)
      .values({
        graph_hash: bank.graphHash,
        session_id: key.sessionID,
        turn_key: key.turnKey,
        route_hash: key.routeHash,
        epoch: bank.epoch,
        anchor_hash: bank.anchor?.anchorHash ?? "",
        plan_json: canonicalJson(bank),
        created_at: now,
      })
      .onConflictDoNothing()
      .run()
    for (const node of bank.nodes) {
      db.insert(NodeTable)
        .values({
          graph_hash: bank.graphHash,
          node_id: node.candidateID,
          state: "unresolved",
          call_id: null,
          receipt_hash: null,
          created_at: now,
          updated_at: now,
        })
        .onConflictDoNothing()
        .run()
    }
  })
}

export function loadBank(key: {
  sessionID: string
  turnKey: string
  routeHash: string
  epoch: string
  rootCallID?: string
}): { bank: CompiledBank; states: Map<string, NodeState> } | undefined {
  return Database.use((db) => {
    const rows = db
      .select()
      .from(BankTable)
      .where(
        and(
          eq(BankTable.session_id, key.sessionID),
          eq(BankTable.turn_key, key.turnKey),
          eq(BankTable.route_hash, key.routeHash),
          eq(BankTable.epoch, key.epoch),
        ),
      )
      .orderBy(desc(BankTable.created_at))
      .limit(8)
      .all()
    // Several plans can be admitted under one (session, turn, route, epoch)
    // tuple. The root call id is the only identity the caller always has, so
    // prefer the bank it names instead of shadowing on creation order.
    const row = key.rootCallID
      ? (rows.find((item) => {
          try {
            return (JSON.parse(item.plan_json) as CompiledBank).root.callID === key.rootCallID
          } catch {
            return false
          }
        }) ?? rows[0])
      : rows[0]
    if (!row) return undefined
    const nodes = db.select().from(NodeTable).where(eq(NodeTable.graph_hash, row.graph_hash)).all()
    return {
      bank: JSON.parse(row.plan_json) as CompiledBank,
      states: new Map(nodes.map((node) => [node.node_id, node.state as NodeState])),
    }
  })
}

export function setNodeState(input: {
  graphHash: string
  nodeID: string
  state: NodeState
  callID?: string | null
  receiptHash?: string | null
  expected?: ReadonlyArray<NodeState>
  now: number
}): boolean {
  return Database.use((db) => {
    const base = db.update(NodeTable).set({
      state: input.state,
      updated_at: input.now,
      ...(input.callID !== undefined ? { call_id: input.callID } : {}),
      ...(input.receiptHash !== undefined ? { receipt_hash: input.receiptHash } : {}),
    })
    const statement =
      input.expected && input.expected.length > 0
        ? base.where(
            and(
              eq(NodeTable.graph_hash, input.graphHash),
              eq(NodeTable.node_id, input.nodeID),
              inArray(NodeTable.state, [...input.expected]),
            ),
          )
        : base.where(and(eq(NodeTable.graph_hash, input.graphHash), eq(NodeTable.node_id, input.nodeID)))
    statement.run()
    const changes = (db.get(sql`SELECT changes() AS changes`) as { changes: number } | undefined)?.changes ?? 0
    return changes === 1
  })
}

export function invalidateGraph(input: {
  sessionID: string
  epoch: string
  reason: InvalidateReason
  now: number
}): number {
  return Database.use((db) => {
    const rows = db
      .select({ graph_hash: BankTable.graph_hash })
      .from(BankTable)
      .where(and(eq(BankTable.session_id, input.sessionID), eq(BankTable.epoch, input.epoch)))
      .all()
    return rows.reduce((sum, row) => {
      db.update(NodeTable)
        .set({ state: "invalidated", updated_at: input.now })
        .where(and(eq(NodeTable.graph_hash, row.graph_hash), inArray(NodeTable.state, ["unresolved", "eligible"])))
        .run()
      const changes = (db.get(sql`SELECT changes() AS changes`) as { changes: number } | undefined)?.changes ?? 0
      return sum + changes
    }, 0)
  })
}

// Anchor drift and user cancellation are session-wide: every graph of the
// session loses its pending nodes, executed receipts stay intact.
export function invalidateAll(input: { sessionID: string; reason: InvalidateReason; now: number }): number {
  return Database.use((db) => {
    const rows = db
      .select({ graph_hash: BankTable.graph_hash })
      .from(BankTable)
      .where(eq(BankTable.session_id, input.sessionID))
      .all()
    return rows.reduce((sum, row) => {
      db.update(NodeTable)
        .set({ state: "invalidated", updated_at: input.now })
        .where(and(eq(NodeTable.graph_hash, row.graph_hash), inArray(NodeTable.state, ["unresolved", "eligible"])))
        .run()
      const changes = (db.get(sql`SELECT changes() AS changes`) as { changes: number } | undefined)?.changes ?? 0
      return sum + changes
    }, 0)
  })
}

export function recordCertificate(input: {
  id: string
  graphHash: string
  decisionID: string
  predecessorReceipt: string
  exactArgs: Record<string, unknown>
  toolReceiptHash: string
  bypassedCallbackID: string
  guard: unknown
  slowCallsBefore: number
  slowCallsAfter: number
  verifiedAbsent: boolean
  epoch: string
  now: number
}): void {
  Database.use((db) =>
    db
      .insert(CertificateTable)
      .values({
        id: input.id,
        graph_hash: input.graphHash,
        decision_id: input.decisionID,
        predecessor_receipt: input.predecessorReceipt,
        exact_args_json: canonicalJson(input.exactArgs),
        tool_receipt_hash: input.toolReceiptHash,
        bypassed_callback_id: input.bypassedCallbackID,
        guard_json: canonicalJson(input.guard),
        slow_calls_before: input.slowCallsBefore,
        slow_calls_after: input.slowCallsAfter,
        verified_absent: input.verifiedAbsent,
        epoch: input.epoch,
        created_at: input.now,
      })
      .run(),
  )
}

export function recordBriefEvidence(input: {
  id: string
  sessionID: string
  graphHash: string
  certificateID: string
  commitmentIndex: number | null
  commitmentHash: string | null
  tool: string
  exitCode: number | null
  now: number
}): void {
  Database.use((db) =>
    db
      .insert(BriefEvidenceTable)
      .values({
        id: input.id,
        session_id: input.sessionID,
        graph_hash: input.graphHash,
        certificate_id: input.certificateID,
        commitment_index: input.commitmentIndex,
        commitment_hash: input.commitmentHash,
        tool: input.tool,
        exit_code: input.exitCode,
        created_at: input.now,
      })
      .run(),
  )
}

export function callbackAbsent(callbackID: string): boolean {
  return Database.use((db) => {
    const rows = db
      .select({ id: RequestTable.id })
      .from(RequestTable)
      .where(eq(RequestTable.call_id, callbackID))
      .limit(1)
      .all()
    return rows.length === 0
  })
}

// Only main requests carry the full tool set and can therefore originate a
// bypassed callback. Title, compaction and structured requests run with small
// models and must not spoil the "no extra request happened" check.
export function requestCount(sessionID: string): number {
  return Database.use((db) =>
    db
      .select({ id: RequestTable.id })
      .from(RequestTable)
      .where(and(eq(RequestTable.session_id, sessionID), eq(RequestTable.category, "main")))
      .all().length,
  )
}

export function recentCertificates(limit = 10) {
  return Database.use((db) => db.select().from(CertificateTable).orderBy(desc(CertificateTable.created_at)).limit(limit).all())
}

export function certificateForCallback(callbackID: string) {
  return Database.use((db) =>
    db.select().from(CertificateTable).where(eq(CertificateTable.bypassed_callback_id, callbackID)).get(),
  )
}

export function callbackRow(callbackID: string) {
  return Database.use((db) => db.select().from(CallbackTable).where(eq(CallbackTable.id, callbackID)).get())
}

export function requestByCall(callID: string) {
  return Database.use((db) => db.select().from(RequestTable).where(eq(RequestTable.call_id, callID)).all())
}

export function nodeSnapshot(sessionID: string) {
  return Database.use((db) => {
    const rows = db.select().from(BankTable).where(eq(BankTable.session_id, sessionID)).all()
    return rows.map((bank) => ({
      bank,
      nodes: db.select().from(NodeTable).where(eq(NodeTable.graph_hash, bank.graph_hash)).all(),
    }))
  })
}

export function receiptCommitment(anchor: WorkBriefAnchor | undefined, receipt: AuthenticatedReceipt) {
  if (!anchor || anchor.closeout.length === 0) return { index: null, hash: null }
  const haystack = [
    receipt.tool,
    receipt.exitCode === null ? "" : String(receipt.exitCode),
    typeof receipt.exactArgs.command === "string" ? receipt.exactArgs.command : "",
  ].join(" ")
  const index = anchor.closeout.findIndex((item) => item.length > 0 && haystack.includes(item.slice(0, 24)))
  if (index < 0) return { index: null, hash: null }
  return { index, hash: sha256(anchor.closeout[index]) }
}

export function hashArgs(args: Record<string, unknown>): string {
  return hashJson(args)
}
