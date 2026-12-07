import { describe, expect, test } from "bun:test"
import { randomUUID } from "crypto"
import { Effect } from "effect"
import * as Bank from "@/session/harnessmm/bank"
import type { AuthenticatedReceipt, BankKey, CompiledBank } from "@/session/harnessmm/contracts"
import { hashJson } from "@/session/harnessmm/contracts"
import * as Ledger from "@/session/harnessmm/ledger"

function freshKey(): BankKey {
  return { sessionID: `ses_bank_${randomUUID()}`, turnKey: "turn", routeHash: "route", epoch: "epoch" }
}

function bank(key: BankKey): CompiledBank {
  return {
    version: 1,
    graphHash: `graph_${randomUUID()}`,
    epoch: key.epoch,
    root: { tool: "bash", args: { command: "echo root" }, callID: "call_root" },
    nodes: [
      {
        candidateID: "c1",
        predecessorID: "root",
        tool: "bash",
        args: { command: "echo child" },
        argsHash: hashJson({ command: "echo child" }),
        guard: { return_code: 0 },
      },
    ],
    limits: { maximumCandidates: 8, maximumFastSteps: 8, minimumChain: 1 },
    createdAt: 1,
  }
}

function rootReceipt(key: BankKey, overrides: Partial<AuthenticatedReceipt> = {}): AuthenticatedReceipt {
  return {
    source: "shell",
    trusted: true,
    sessionID: key.sessionID,
    messageID: "message",
    callID: "call_root",
    tool: "bash",
    exactArgs: { command: "echo root" },
    outcome: "completed",
    exitCode: 0,
    signal: null,
    httpStatus: null,
    finishedAt: 1,
    ...overrides,
  }
}

describe("HarnessMM PersistentBank", () => {
  test("unresolved -> eligible -> dispatched -> completed is the only path", async () => {
    const key = freshKey()
    const graph = bank(key)
    await Effect.runPromise(Bank.admit(graph, key))
    expect(Ledger.loadBank(key)?.states.get("c1")).toBe("unresolved")

    const waiting = await Effect.runPromise(Bank.eligible({ key, receipts: new Map() }))
    expect(waiting.nodes).toEqual([])
    expect(Ledger.loadBank(key)?.states.get("c1")).toBe("unresolved")

    const eligible = await Effect.runPromise(
      Bank.eligible({ key, receipts: new Map([["root", rootReceipt(key)]]) }),
    )
    expect(eligible.nodes.map((node) => node.candidateID)).toEqual(["c1"])
    expect(Ledger.loadBank(key)?.states.get("c1")).toBe("eligible")

    const won = await Effect.runPromise(Bank.markDispatched({ graphHash: graph.graphHash, nodeID: "c1", callID: "call" }))
    expect(won).toBe(true)
    expect(Ledger.loadBank(key)?.states.get("c1")).toBe("dispatched")

    const second = await Effect.runPromise(
      Bank.markDispatched({ graphHash: graph.graphHash, nodeID: "c1", callID: "call_again" }),
    )
    expect(second).toBe(false)

    await Effect.runPromise(Bank.markCompleted({ graphHash: graph.graphHash, nodeID: "c1", receiptHash: "receipt" }))
    expect(Ledger.loadBank(key)?.states.get("c1")).toBe("completed")

    const replay = await Effect.runPromise(
      Bank.eligible({ key, receipts: new Map([["root", rootReceipt(key)]]) }),
    )
    expect(replay.nodes).toEqual([])
  })

  test("a failed predecessor guard leaves the node unresolved", async () => {
    const key = freshKey()
    const graph = bank(key)
    await Effect.runPromise(Bank.admit(graph, key))
    const eligible = await Effect.runPromise(
      Bank.eligible({ key, receipts: new Map([["root", rootReceipt(key, { exitCode: 3 })]]) }),
    )
    expect(eligible.nodes).toEqual([])
    expect(Ledger.loadBank(key)?.states.get("c1")).toBe("unresolved")
  })

  test("admit records a model callback for every node", async () => {
    const key = freshKey()
    const graph = bank(key)
    await Effect.runPromise(Bank.admit(graph, key))
    expect(Ledger.callbackRow(Bank.modelCallbackID(graph.graphHash, "c1"))?.tool).toBe("__model__:bash")
    expect(Ledger.callbackAbsent(Bank.modelCallbackID(graph.graphHash, "c1"))).toBe(true)
    Ledger.startRequest({
      id: `req_${randomUUID()}`,
      sessionID: key.sessionID,
      messageID: "message",
      callID: Bank.modelCallbackID(graph.graphHash, "c1"),
      category: "main",
      providerID: "provider",
      modelID: "model",
      kind: "chat",
      now: 1,
    })
    expect(Ledger.callbackAbsent(Bank.modelCallbackID(graph.graphHash, "c1"))).toBe(false)
  })

  test("invalidation only clears pending states", async () => {
    const key = freshKey()
    const pending = bank(key)
    await Effect.runPromise(Bank.admit(pending, key))
    await Effect.runPromise(Bank.eligible({ key, receipts: new Map([["root", rootReceipt(key)]]) }))

    const completed = bank(key)
    const completedKey = { ...key, turnKey: "turn-completed" }
    await Effect.runPromise(Bank.admit(completed, completedKey))
    await Effect.runPromise(Bank.markDispatched({ graphHash: completed.graphHash, nodeID: "c1", callID: "call" }))
    await Effect.runPromise(Bank.markCompleted({ graphHash: completed.graphHash, nodeID: "c1", receiptHash: "r" }))

    const invalidated = await Effect.runPromise(Bank.invalidate({ sessionID: key.sessionID, epoch: key.epoch, reason: "cancel" }))
    expect(invalidated).toBe(1)
    expect(Ledger.loadBank(key)?.states.get("c1")).toBe("invalidated")
    expect(
      Ledger.nodeSnapshot(key.sessionID).find((row) => row.bank.graph_hash === completed.graphHash)?.nodes[0].state,
    ).toBe("completed")
  })

  test("markInvalidated clears a dispatched node so it cannot complete", async () => {
    const key = freshKey()
    const graph = bank(key)
    await Effect.runPromise(Bank.admit(graph, key))
    await Effect.runPromise(Bank.markDispatched({ graphHash: graph.graphHash, nodeID: "c1", callID: "call" }))
    await Effect.runPromise(Bank.markInvalidated({ graphHash: graph.graphHash, nodeID: "c1" }))
    expect(Ledger.loadBank(key)?.states.get("c1")).toBe("invalidated")
    await Effect.runPromise(Bank.markCompleted({ graphHash: graph.graphHash, nodeID: "c1", receiptHash: "r" }))
    expect(Ledger.loadBank(key)?.states.get("c1")).toBe("invalidated")
  })
})
