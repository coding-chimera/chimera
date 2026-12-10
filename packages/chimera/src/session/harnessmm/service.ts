export * as HarnessMM from "./service"

import { randomUUID } from "crypto"
import { Context, Effect, Layer, Schema } from "effect"
import { Bus } from "@/bus"
import { BusEvent } from "@/bus/bus-event"
import { Config } from "@/config/config"
import { ConfigHarnessMM } from "@/config/harnessmm"
import { WorkBrief } from "../work-brief"
import { HarnessMMAnchor } from "./anchor"
import { HarnessMMBank, modelCallbackID } from "./bank"
import {
  epochId,
  hashJson,
  type AuthenticatedReceipt,
  type BankKey,
  type CompiledBank,
  type CompiledNode,
  type EligibleSet,
  type InvalidateReason,
} from "./contracts"
import * as Ledger from "./ledger"
import { compare, type PrefixManifest } from "./prefix"
import { HarnessMMReceipts } from "./receipts"
import { select } from "./select"

export type Bypass = {
  readonly graphHash: string
  readonly epoch: string
  readonly node: CompiledNode
  readonly callID: string
  readonly callbackID: string
  readonly predecessorHash: string
  readonly slowCallsBefore: number
}

type Dispatch = Bypass & {
  readonly sessionID: string
  readonly turnKey: string
  readonly routeHash: string
  readonly decisionID: string
}

export interface Interface {
  readonly admit: (input: {
    readonly bank: CompiledBank
    readonly key: { readonly sessionID: string; readonly turnKey: string; readonly routeHash: string }
  }) => Effect.Effect<void>
  readonly eligible: (input: { readonly key: BankKey; readonly receipt?: AuthenticatedReceipt }) => Effect.Effect<EligibleSet>
  readonly markDispatched: (input: { readonly graphHash: string; readonly nodeID: string; readonly callID: string }) => Effect.Effect<boolean>
  readonly markCompleted: (input: { readonly graphHash: string; readonly nodeID: string; readonly receiptHash: string }) => Effect.Effect<void>
  readonly invalidate: (input: { readonly sessionID: string; readonly epoch: string; readonly reason: InvalidateReason }) => Effect.Effect<void>
  readonly snapshot: (key: BankKey) => Effect.Effect<CompiledBank | undefined>
  readonly epochFor: (input: { readonly sessionID: string; readonly routeHash: string }) => Effect.Effect<string>
  readonly setBaseline: (input: { readonly sessionID: string; readonly hash: string }) => Effect.Effect<void>
  readonly assertPrefix: (input: {
    readonly sessionID: string
    readonly messageID: string
    readonly manifest: PrefixManifest
  }) => Effect.Effect<{ readonly ok: boolean; readonly changed: ReadonlyArray<string> }>
  readonly noteRootReceipt: (input: {
    readonly key: BankKey
    readonly receipt: AuthenticatedReceipt
  }) => Effect.Effect<void>
  readonly intercept: (input: {
    readonly key: BankKey
    readonly receipt?: AuthenticatedReceipt
    readonly currentAnchorHash?: string
  }) => Effect.Effect<Bypass | undefined>
  readonly observeSettled: (input: {
    readonly callID: string
    readonly receipt: AuthenticatedReceipt
  }) => Effect.Effect<void>
  readonly noteCompaction: (input: { readonly sessionID: string; readonly remote: boolean }) => Effect.Effect<void>
  readonly cancel: (input: { readonly sessionID: string }) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/HarnessMM") {}

// Process-wide session state. chimera composes prompt, processor and LLM as
// separate layers, and each owns a HarnessMM instance; epoch, receipts and
// baselines must agree across all of them or a plan admitted in one instance
// becomes invisible to the interceptor in another. Session ids keep entries
// disjoint, and the state is rebuilt from the ledger on restart.
const receipts = new Map<string, Map<string, AuthenticatedReceipt>>()
const dispatchByCall = new Map<string, Dispatch>()
const graphSessions = new Map<string, string>()
// Only banks admitted under the latest (turn, route, epoch) scope can still be
// dispatched; older rows are history and must not drive anchor drift.
const latestScopes = new Map<string, { turnKey: string; routeHash: string; epoch: string }>()
const compaction = new Map<string, { seq: number; remote: number }>()
const baselines = new Map<string, string>()
const prefixBaselines = new Map<string, PrefixManifest>()

const MAX_TRACKED_SESSIONS = 256

function forgetSession(sessionID: string) {
  for (const [graphHash, owner] of graphSessions) {
    if (owner !== sessionID) continue
    receipts.delete(graphHash)
    graphSessions.delete(graphHash)
  }
  for (const [callID, dispatch] of dispatchByCall) {
    if (dispatch.sessionID === sessionID) dispatchByCall.delete(callID)
  }
  latestScopes.delete(sessionID)
  compaction.delete(sessionID)
  baselines.delete(sessionID)
  prefixBaselines.delete(sessionID)
}

function clearSessionReceipts(sessionID: string) {
  for (const [graphHash, owner] of graphSessions) {
    if (owner !== sessionID) continue
    receipts.get(graphHash)?.clear()
  }
  for (const [callID, dispatch] of dispatchByCall) {
    if (dispatch.sessionID === sessionID) dispatchByCall.delete(callID)
  }
  latestScopes.delete(sessionID)
}

// A long-lived process must not accumulate one entry per session forever; the
// oldest session is evicted once the cap is reached.
function evictIfNeeded() {
  while (baselines.size > MAX_TRACKED_SESSIONS) {
    const oldest = baselines.keys().next().value
    if (oldest === undefined) return
    forgetSession(oldest)
  }
  // latestScopes is populated on admit, which can happen before any prefix
  // baseline exists; cap it independently so a session that only admits plans
  // cannot grow the map without bound.
  while (latestScopes.size > MAX_TRACKED_SESSIONS) {
    const oldest = latestScopes.keys().next().value
    if (oldest === undefined) return
    forgetSession(oldest)
  }
}

export const Event = {
  // The stream itself never blocks on drift; this event is the observable
  // record that the frozen prefix contract was violated.
  PrefixDrift: BusEvent.define(
    "harnessmm.prefix.drift",
    Schema.Struct({
      sessionID: Schema.String,
      changed: Schema.Array(Schema.String),
    }),
  ),
}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const bus = yield* Bus.Service
    const settings = Effect.map(config.get(), (cfg) => ConfigHarnessMM.resolve(cfg.experimental?.harnessmm))

    // Anchor drift is a session-wide invalidation trigger. The subscription is
    // event-driven; intercept separately re-checks the loaded bank against the
    // current brief so a missed event cannot keep a stale plan alive. It is
    // installed on first admission: Bus subscriptions resolve the current
    // instance, which does not exist while a bare service layer is built.
    let unsubscribe: (() => void) | undefined
    const subscribeAnchorDrift = Effect.sync(() => {
      if (unsubscribe) return
      try {
        unsubscribe = Bus.subscribe(WorkBrief.Event.Updated, (event) => {
          Effect.runSync(
            Effect.sync(() => {
              const sessionID = event.properties.sessionID
              const scope = latestScopes.get(sessionID)
              if (!scope) return
              const next = HarnessMMAnchor.fromBrief(event.properties.brief, Date.now()).anchorHash
              // Bank rows are append-only history. Only the latest admitted
              // (turn, route, epoch) scope can still dispatch, so only its
              // pending nodes are evidence that the brief really drifted.
              const rows = Ledger.nodeSnapshot(sessionID).filter(
                (row) =>
                  row.bank.turn_key === scope.turnKey &&
                  row.bank.route_hash === scope.routeHash &&
                  row.bank.epoch === scope.epoch,
              )
              const pending = rows.filter((row) =>
                row.nodes.some((node) => node.state === "unresolved" || node.state === "eligible"),
              )
              if (!pending.some((row) => row.bank.anchor_hash !== "" && row.bank.anchor_hash !== next)) return
              Ledger.invalidateAll({ sessionID, reason: "anchor-drift", now: Date.now() })
              for (const row of rows) {
                // A dispatched node already ran under the old brief; keep its
                // receipt map so observeSettled can still certify it.
                if (row.nodes.some((node) => node.state === "dispatched")) continue
                receipts.delete(row.bank.graph_hash)
                graphSessions.delete(row.bank.graph_hash)
              }
            }).pipe(Effect.ignoreCause({ log: true })),
          )
        })
      } catch {
        // A missing instance context degrades to bank-only mode: the graph still
        // works, but anchor updates cannot invalidate it in this process.
        unsubscribe = undefined
      }
    })
    yield* Effect.addFinalizer(() => Effect.sync(() => unsubscribe?.()))

    const admit: Interface["admit"] = Effect.fn("HarnessMM.admit")(function* (input) {
      yield* subscribeAnchorDrift
      yield* HarnessMMBank.admit(input.bank, input.key)
      // Re-admission of an already admitted graph must keep its receipts:
      // wiping them would strand nodes that already completed.
      if (!receipts.has(input.bank.graphHash)) receipts.set(input.bank.graphHash, new Map())
      graphSessions.set(input.bank.graphHash, input.key.sessionID)
      // Re-insert so the cap evicts the least recently admitted session, not
      // the one that happened to be created first.
      latestScopes.delete(input.key.sessionID)
      latestScopes.set(input.key.sessionID, {
        turnKey: input.key.turnKey,
        routeHash: input.key.routeHash,
        epoch: input.bank.epoch,
      })
      evictIfNeeded()
    })

    const eligible: Interface["eligible"] = Effect.fn("HarnessMM.eligible")(function* (input) {
      const graphHash = Ledger.loadBank(input.key)?.bank.graphHash
      if (!graphHash) return { nodes: [], receiptsHash: hashJson([]) }
      const map = receipts.get(graphHash) ?? new Map<string, AuthenticatedReceipt>()
      if (input.receipt) map.set("root", input.receipt)
      receipts.set(graphHash, map)
      return yield* HarnessMMBank.eligible({ key: input.key, receipts: map })
    })

    const markDispatched: Interface["markDispatched"] = (input) => HarnessMMBank.markDispatched(input)
    const markCompleted: Interface["markCompleted"] = (input) => HarnessMMBank.markCompleted(input)
    const invalidate: Interface["invalidate"] = Effect.fn("HarnessMM.invalidate")(function* (input) {
      yield* HarnessMMBank.invalidate(input)
    })
    const snapshot: Interface["snapshot"] = (key) => HarnessMMBank.snapshot(key)

    const epochFor: Interface["epochFor"] = Effect.fn("HarnessMM.epochFor")(function* (input) {
      const state = compaction.get(input.sessionID) ?? { seq: 0, remote: 0 }
      return epochId({
        compactionSeq: state.seq,
        remoteReplay: state.remote,
        baselineHash: baselines.get(input.sessionID) ?? "",
        routeHash: input.routeHash,
      })
    })

    const setBaseline: Interface["setBaseline"] = Effect.fn("HarnessMM.setBaseline")(function* (input) {
      baselines.set(input.sessionID, input.hash)
    })

    const assertPrefix: Interface["assertPrefix"] = Effect.fn("HarnessMM.assertPrefix")(function* (input) {
      const now = Date.now()
      const baseline = prefixBaselines.get(input.sessionID)
      const record = () =>
        Ledger.recordPrefix({
          id: `harnessmm:prefix:${input.sessionID}:${randomUUID()}`,
          sessionID: input.sessionID,
          messageID: input.messageID,
          prefixHash: input.manifest.prefixHash,
          segments: input.manifest.segments,
          now,
        })
      if (!baseline) {
        prefixBaselines.set(input.sessionID, input.manifest)
        baselines.set(input.sessionID, input.manifest.prefixHash)
        record()
        return { ok: true, changed: [] }
      }
      const result = compare(baseline, input.manifest)
      if (!result.ok) {
        record()
        Ledger.invalidateAll({ sessionID: input.sessionID, reason: "prefix-drift", now })
        prefixBaselines.set(input.sessionID, input.manifest)
        baselines.set(input.sessionID, input.manifest.prefixHash)
        yield* bus.publish(Event.PrefixDrift, { sessionID: input.sessionID, changed: [...result.changed] })
        return { ok: false, changed: result.changed }
      }
      return { ok: true, changed: [] as ReadonlyArray<string> }
    })

    const noteRootReceipt: Interface["noteRootReceipt"] = Effect.fn("HarnessMM.noteRootReceipt")(function* (input) {
      const graphHash = Ledger.loadBank({ ...input.key, rootCallID: input.receipt.callID })?.bank.graphHash
      if (!graphHash) return
      const map = receipts.get(graphHash) ?? new Map<string, AuthenticatedReceipt>()
      map.set("root", input.receipt)
      receipts.set(graphHash, map)
    })

    const intercept: Interface["intercept"] = Effect.fn("HarnessMM.intercept")(function* (input) {
      const cfg = yield* settings
      if (!cfg.enabled || !cfg.bypass) return undefined
      // The root tool call id is the only identity the caller always carries;
      // several plans admitted in the same turn share the bank key otherwise.
      const loaded = Ledger.loadBank({ ...input.key, rootCallID: input.receipt?.callID })
      if (!loaded) return undefined
      // Dispatch-time anchor check: the event subscription is the fast path,
      // not the only guard. A bank admitted under a brief that has since
      // changed must not keep bypassing even when the update event was missed
      // (another directory's Bus, a swallowed callback, or a restart).
      const bankAnchor = loaded.bank.anchor?.anchorHash ?? ""
      if (
        input.currentAnchorHash &&
        bankAnchor !== "" &&
        bankAnchor !== input.currentAnchorHash
      ) {
        // Invalidate only this graph's pending nodes: sibling graphs in the
        // same (session, epoch) may still be anchored to the current brief.
        // The bank row is immutable, so a later step re-enters this branch;
        // with no pending node left it writes nothing.
        for (const [nodeID, state] of loaded.states) {
          if (state !== "unresolved" && state !== "eligible") continue
          yield* HarnessMMBank.markInvalidated({ graphHash: loaded.bank.graphHash, nodeID })
        }
        return undefined
      }
      if (cfg.oncePerGraph && [...loaded.states.values()].some((state) => state === "completed")) {
        // The ablation allows one bypass per graph, then discards the rest of
        // that graph; other graphs in the same session are untouched.
        for (const [nodeID, state] of loaded.states) {
          if (state !== "unresolved" && state !== "eligible") continue
          yield* HarnessMMBank.markInvalidated({ graphHash: loaded.bank.graphHash, nodeID })
        }
        return undefined
      }
      const map = receipts.get(loaded.bank.graphHash) ?? new Map<string, AuthenticatedReceipt>()
      if (input.receipt && input.receipt.callID === loaded.bank.root.callID) map.set("root", input.receipt)
      receipts.set(loaded.bank.graphHash, map)
      // Reuse the bank we just loaded: a second lookup by the bare key could
      // select a sibling graph from the same turn.
      const eligibleSet = yield* HarnessMMBank.eligible({
        key: { ...input.key, rootCallID: loaded.bank.root.callID },
        receipts: map,
      })
      const selected = select(eligibleSet.nodes, cfg.tier)
      if (selected.kind === "abstain") return undefined
      const now = Date.now()
      const callID = `harnessmm:call:${loaded.bank.graphHash}:${selected.node.candidateID}:${now}`
      const won = yield* HarnessMMBank.markDispatched({
        graphHash: loaded.bank.graphHash,
        nodeID: selected.node.candidateID,
        callID,
      })
      if (!won) return undefined
      // The certificate must name the receipt the guard actually consumed:
      // for a non-root node that is its own predecessor, not the root.
      const predecessor =
        selected.node.predecessorID === "root" ? map.get("root") : map.get(selected.node.predecessorID)
      const bypass: Bypass = {
        graphHash: loaded.bank.graphHash,
        epoch: loaded.bank.epoch,
        node: selected.node,
        callID,
        callbackID: modelCallbackID(loaded.bank.graphHash, selected.node.candidateID),
        predecessorHash: predecessor ? HarnessMMReceipts.hash(predecessor) : "",
        slowCallsBefore: Ledger.requestCount(input.key.sessionID),
      }
      dispatchByCall.set(callID, {
        ...bypass,
        sessionID: input.key.sessionID,
        turnKey: input.key.turnKey,
        routeHash: input.key.routeHash,
        decisionID: `${loaded.bank.graphHash}:${selected.node.candidateID}`,
      })
      return bypass
    })

    const observeSettled: Interface["observeSettled"] = Effect.fn("HarnessMM.observeSettled")(function* (input) {
      const dispatch = dispatchByCall.get(input.callID)
      if (!dispatch) return
      dispatchByCall.delete(input.callID)
      if (input.receipt.outcome !== "completed") {
        yield* HarnessMMBank.markInvalidated({ graphHash: dispatch.graphHash, nodeID: dispatch.node.candidateID })
        // A failed callback only discredits its node; a denied, aborted,
        // interrupted or timed-out step casts doubt on the whole epoch.
        if (input.receipt.outcome !== "failed") {
          Ledger.invalidateAll({ sessionID: dispatch.sessionID, reason: "interrupt", now: Date.now() })
          clearSessionReceipts(dispatch.sessionID)
          return
        }
        receipts.get(dispatch.graphHash)?.delete(dispatch.node.candidateID)
        return
      }
      const slowCallsAfter = Ledger.requestCount(dispatch.sessionID)
      // The bypass ran in place of exactly one main request. If the count
      // moved, the model had a chance to emit the same call, so the
      // certificate cannot claim the callback was absent.
      if (slowCallsAfter !== dispatch.slowCallsBefore) {
        yield* HarnessMMBank.markInvalidated({ graphHash: dispatch.graphHash, nodeID: dispatch.node.candidateID })
        return
      }
      const receiptHash = Ledger.hashArgs({
        callID: input.receipt.callID,
        outcome: input.receipt.outcome,
        exitCode: input.receipt.exitCode,
        contentHash: input.receipt.contentHash ?? null,
      })
      const certificateID = `harnessmm:cert:${dispatch.graphHash}:${dispatch.node.candidateID}:${Date.now()}`
      Ledger.recordCertificate({
        id: certificateID,
        graphHash: dispatch.graphHash,
        decisionID: dispatch.decisionID,
        predecessorReceipt: dispatch.predecessorHash,
        exactArgs: dispatch.node.args,
        toolReceiptHash: receiptHash,
        bypassedCallbackID: dispatch.callbackID,
        guard: dispatch.node.guard,
        slowCallsBefore: dispatch.slowCallsBefore,
        slowCallsAfter,
        verifiedAbsent: true,
        epoch: dispatch.epoch,
        now: Date.now(),
      })
      yield* HarnessMMBank.markCompleted({
        graphHash: dispatch.graphHash,
        nodeID: dispatch.node.candidateID,
        receiptHash,
      })
      receipts.get(dispatch.graphHash)?.set(dispatch.node.candidateID, input.receipt)
    })

    const noteCompaction: Interface["noteCompaction"] = Effect.fn("HarnessMM.noteCompaction")(function* (input) {
      const cfg = yield* settings
      if (!cfg.enabled) return
      const current = compaction.get(input.sessionID) ?? { seq: 0, remote: 0 }
      compaction.set(input.sessionID, {
        seq: current.seq + 1,
        remote: current.remote + (input.remote ? 1 : 0),
      })
      Ledger.invalidateAll({ sessionID: input.sessionID, reason: "compaction", now: Date.now() })
      // The epoch advances with the compaction counter; receipts from the old
      // epoch can no longer be consumed, and dispatch entries would leak.
      clearSessionReceipts(input.sessionID)
    })

    const cancel: Interface["cancel"] = Effect.fn("HarnessMM.cancel")(function* (input) {
      const cfg = yield* settings
      if (!cfg.enabled) return
      Ledger.invalidateAll({ sessionID: input.sessionID, reason: "cancel", now: Date.now() })
      forgetSession(input.sessionID)
    })

    return Service.of({
      admit,
      eligible,
      markDispatched,
      markCompleted,
      invalidate,
      snapshot,
      epochFor,
      setBaseline,
      assertPrefix,
      noteRootReceipt,
      intercept,
      observeSettled,
      noteCompaction,
      cancel,
    })
  }),
)

export const defaultLayer = layer.pipe(Layer.provide(Config.defaultLayer), Layer.provide(Bus.layer))
