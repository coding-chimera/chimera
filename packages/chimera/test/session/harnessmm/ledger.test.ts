import { describe, expect, test } from "bun:test"
import { randomUUID } from "crypto"
import { eq } from "drizzle-orm"
import { Database } from "@/storage/db"
import * as Ledger from "@/session/harnessmm/ledger"
import { BriefEvidenceTable, PrefixTable, UsageTable } from "@/session/harnessmm/harnessmm.sql"
import type { AuthenticatedReceipt, CompiledBank, WorkBriefAnchor } from "@/session/harnessmm/contracts"
import { hashJson } from "@/session/harnessmm/contracts"

function sessionID() {
  return `ses_ledger_${randomUUID()}`
}

function bank(graphHash: string, callID: string): CompiledBank {
  return {
    version: 1,
    graphHash,
    epoch: "",
    root: { tool: "bash", args: { command: "echo root" }, callID },
    nodes: [],
    limits: { maximumCandidates: 8, maximumFastSteps: 8, minimumChain: 1 },
    createdAt: 1,
  }
}

function rcpt(overrides: Partial<AuthenticatedReceipt> = {}): AuthenticatedReceipt {
  return {
    source: "shell",
    trusted: true,
    sessionID: "s",
    messageID: "m",
    callID: "c",
    tool: "bash",
    exactArgs: { command: "bun test" },
    outcome: "completed",
    exitCode: 0,
    signal: null,
    httpStatus: null,
    finishedAt: 1,
    ...overrides,
  }
}

describe("HarnessMM ledger", () => {
  test("request categories separate main, auxiliary, structured and subagent calls", () => {
    expect(Ledger.requestCategory({})).toBe("main")
    expect(Ledger.requestCategory({ small: true, agent: "title" })).toBe("title")
    expect(Ledger.requestCategory({ small: true, agent: "compaction" })).toBe("compaction")
    expect(Ledger.requestCategory({ small: true, agent: "other" })).toBe("agent")
    expect(Ledger.requestCategory({ structured: true })).toBe("structured")
    expect(Ledger.requestCategory({ parentSessionID: "parent" })).toBe("agent")
  })

  test("requests, usage, callbacks and prefixes are recorded", () => {
    const session = sessionID()
    const requestID = `req_${randomUUID()}`
    const callID = `call_${randomUUID()}`
    const callbackID = `harnessmm:model:${randomUUID()}`
    Ledger.startRequest({
      id: requestID,
      sessionID: session,
      messageID: "message",
      callID,
      category: "main",
      providerID: "provider",
      modelID: "model",
      kind: "chat",
      now: 1,
    })
    Ledger.recordUsage({
      id: `usage_${randomUUID()}`,
      requestID,
      sessionID: session,
      messageID: "message",
      input: 100,
      cacheRead: 40,
      cacheWrite: 10,
      output: 20,
      reasoning: 5,
      now: 2,
    })
    Ledger.finishRequest(requestID, "ok", 3)

    expect(Ledger.requestByCall(callID)).toHaveLength(1)
    expect(Ledger.requestByCall(callID)[0].status).toBe("ok")
    expect(Ledger.requestCount(session)).toBe(1)
    const usage = Database.use((db) => db.select().from(UsageTable).where(eq(UsageTable.request_id, requestID)).all())
    expect(usage).toHaveLength(1)
    expect(usage[0].cache_read).toBe(40)

    Ledger.recordCallback({
      id: callbackID,
      sessionID: session,
      turnKey: "turn",
      routeHash: "route",
      epoch: "epoch",
      tool: "bash",
      argsHash: hashJson({ command: "echo hi" }),
      now: 4,
    })
    expect(Ledger.callbackRow(callbackID)?.tool).toBe("bash")
    expect(Ledger.callbackAbsent(callbackID)).toBe(true)
    Ledger.startRequest({
      id: `req_callback_${randomUUID()}`,
      sessionID: session,
      messageID: "message",
      callID: callbackID,
      category: "main",
      providerID: "provider",
      modelID: "model",
      kind: "chat",
      now: 6,
    })
    expect(Ledger.callbackAbsent(callbackID)).toBe(false)

    Ledger.recordPrefix({
      id: `prefix_${randomUUID()}`,
      sessionID: session,
      messageID: "message",
      prefixHash: "prefix",
      segments: [
        { key: "system/0", hash: "a" },
        { key: "system/1", hash: "b" },
      ],
      now: 5,
    })
    expect(
      Database.use((db) => db.select().from(PrefixTable).where(eq(PrefixTable.session_id, session)).all()),
    ).toHaveLength(2)
  })

  test("certificates are linked to the bypassed callback and answer the audit question", () => {
    const callbackID = `harnessmm:model:${randomUUID()}`
    const id = `cert_${randomUUID()}`
    Ledger.recordCertificate({
      id,
      graphHash: "graph",
      decisionID: "graph:c1",
      predecessorReceipt: "predecessor",
      exactArgs: { command: "echo child" },
      toolReceiptHash: "receipt",
      bypassedCallbackID: callbackID,
      guard: { return_code: 0 },
      slowCallsBefore: 4,
      slowCallsAfter: 4,
      verifiedAbsent: true,
      epoch: "epoch",
      now: Date.now(),
    })
    expect(Ledger.certificateForCallback(callbackID)?.id).toBe(id)
    expect(Ledger.recentCertificates(50).some((row) => row.id === id)).toBe(true)
    const row = Ledger.certificateForCallback(callbackID)!
    expect(row.verified_absent).toBe(true)
    expect(row.slow_calls_before).toBe(row.slow_calls_after)
  })

  test("brief evidence rows carry the commitment index", () => {
    const session = sessionID()
    const id = `evidence_${randomUUID()}`
    Ledger.recordBriefEvidence({
      id,
      sessionID: session,
      graphHash: "graph",
      certificateID: "cert",
      commitmentIndex: 2,
      commitmentHash: "commitment",
      tool: "bash",
      exitCode: 0,
      now: 1,
    })
    const rows = Database.use((db) =>
      db.select().from(BriefEvidenceTable).where(eq(BriefEvidenceTable.id, id)).all(),
    )
    expect(rows).toHaveLength(1)
    expect(rows[0].commitment_index).toBe(2)
  })

  test("receipt commitments match closeout items against the receipt text", () => {
    const anchor: WorkBriefAnchor = {
      anchorHash: "anchor",
      intent: "intent",
      confirmedDecisions: [],
      constraints: [],
      acceptanceCriteria: [],
      closeout: ["bun test", "check the eval"],
      capturedAt: 1,
    }
    const matched = Ledger.receiptCommitment(anchor, rcpt({ exactArgs: { command: "bun test --timeout 30000" } }))
    expect(matched.index).toBe(0)
    expect(matched.hash).toMatch(/^[0-9a-f]{64}$/)
    expect(Ledger.receiptCommitment(anchor, rcpt({ exactArgs: { command: "echo nope" } })).index).toBeNull()
    expect(Ledger.receiptCommitment(undefined, rcpt()).index).toBeNull()
    expect(Ledger.receiptCommitment({ ...anchor, closeout: [] }, rcpt()).index).toBeNull()
  })

  test("bank lookup disambiguates several plans in one turn by root call id", () => {
    const session = sessionID()
    const key = { sessionID: session, turnKey: "turn", routeHash: "route" }
    Ledger.recordBank(bank("graph_a", "call_a"), key)
    Ledger.recordBank(bank("graph_b", "call_b"), key)
    expect(Ledger.loadBank({ ...key, epoch: "", rootCallID: "call_a" })?.bank.graphHash).toBe("graph_a")
    expect(Ledger.loadBank({ ...key, epoch: "", rootCallID: "call_b" })?.bank.graphHash).toBe("graph_b")
    // An unknown root id falls back to the newest bank instead of returning undefined.
    expect(Ledger.loadBank({ ...key, epoch: "", rootCallID: "call_missing" })?.bank.graphHash).toBeDefined()
  })

  test("requestCount ignores auxiliary requests that cannot originate a callback", () => {
    const session = sessionID()
    const insert = (category: Ledger.RequestCategory) =>
      Ledger.startRequest({
        id: `req_${randomUUID()}`,
        sessionID: session,
        messageID: "message",
        category,
        providerID: "provider",
        modelID: "model",
        kind: "chat",
        now: 1,
      })
    insert("main")
    insert("title")
    insert("compaction")
    insert("structured")
    expect(Ledger.requestCount(session)).toBe(1)
  })

  test("hashArgs is canonical across key order", () => {
    expect(Ledger.hashArgs({ b: 2, a: 1 })).toBe(Ledger.hashArgs({ a: 1, b: 2 }))
    expect(Ledger.hashArgs({ a: 1 })).not.toBe(Ledger.hashArgs({ a: 2 }))
  })
})
