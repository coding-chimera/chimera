export * as HarnessMMBank from "./bank"

import { Effect } from "effect"
import type {
  AuthenticatedReceipt,
  BankKey,
  CompiledBank,
  EligibleSet,
  InvalidateReason,
  NodeState,
} from "./contracts"
import { hashJson, sha256 } from "./contracts"
import { evaluate } from "./guards"
import * as Ledger from "./ledger"

export function admit(bank: CompiledBank, key: { sessionID: string; turnKey: string; routeHash: string }): Effect.Effect<void> {
  return Effect.sync(() => {
    Ledger.recordBank(bank, key)
    for (const node of bank.nodes) {
      Ledger.recordCallback({
        id: modelCallbackID(bank.graphHash, node.candidateID),
        sessionID: key.sessionID,
        turnKey: key.turnKey,
        routeHash: key.routeHash,
        epoch: bank.epoch,
        tool: `__model__:${node.tool}`,
        argsHash: node.argsHash,
        now: Date.now(),
      })
    }
  })
}

export function modelCallbackID(graphHash: string, nodeID: string): string {
  return `harnessmm:model:${graphHash}:${nodeID}`
}

export function eligible(input: {
  key: BankKey
  receipts: ReadonlyMap<string, AuthenticatedReceipt>
}): Effect.Effect<EligibleSet> {
  return Effect.sync(() => {
    const loaded = Ledger.loadBank(input.key)
    if (!loaded) return { nodes: [], receiptsHash: sha256("") }
    const now = Date.now()
    const selected = []
    for (const node of loaded.bank.nodes) {
      const state = loaded.states.get(node.candidateID)
      if (state !== "unresolved" && state !== "eligible") continue
      const predecessor = node.predecessorID === "root" ? input.receipts.get("root") : input.receipts.get(node.predecessorID)
      if (!predecessor) continue
      const guard = evaluate(node.guard, predecessor)
      if (guard.status !== "true") continue
      if (state === "unresolved") {
        const won = Ledger.setNodeState({
          graphHash: loaded.bank.graphHash,
          nodeID: node.candidateID,
          state: "eligible",
          expected: ["unresolved"],
          now,
        })
        if (!won) continue
      }
      selected.push(node)
    }
    const receiptsHash = hashJson(
      [...input.receipts.entries()]
        .map(([key, receipt]) => [key, receipt.callID, receipt.outcome, receipt.exitCode])
        .sort(([a], [b]) => String(a).localeCompare(String(b))),
    )
    return { nodes: selected, receiptsHash }
  })
}

export function markDispatched(input: {
  graphHash: string
  nodeID: string
  callID: string
}): Effect.Effect<boolean> {
  return Effect.sync(() =>
    Ledger.setNodeState({
      graphHash: input.graphHash,
      nodeID: input.nodeID,
      state: "dispatched",
      callID: input.callID,
      expected: ["unresolved", "eligible"],
      now: Date.now(),
    }),
  )
}

export function markCompleted(input: {
  graphHash: string
  nodeID: string
  receiptHash: string
}): Effect.Effect<void> {
  return Effect.sync(() => {
    Ledger.setNodeState({
      graphHash: input.graphHash,
      nodeID: input.nodeID,
      state: "completed",
      receiptHash: input.receiptHash,
      expected: ["dispatched"],
      now: Date.now(),
    })
  })
}

export function markInvalidated(input: {
  graphHash: string
  nodeID: string
}): Effect.Effect<void> {
  return Effect.sync(() => {
    Ledger.setNodeState({
      graphHash: input.graphHash,
      nodeID: input.nodeID,
      state: "invalidated",
      expected: ["unresolved", "eligible", "dispatched"],
      now: Date.now(),
    })
  })
}

export function invalidate(input: {
  sessionID: string
  epoch: string
  reason: InvalidateReason
}): Effect.Effect<number> {
  return Effect.sync(() =>
    Ledger.invalidateGraph({
      sessionID: input.sessionID,
      epoch: input.epoch,
      reason: input.reason,
      now: Date.now(),
    }),
  )
}

export function snapshot(key: BankKey): Effect.Effect<CompiledBank | undefined> {
  return Effect.sync(() => Ledger.loadBank(key)?.bank)
}
