import { Effect, Schema } from "effect"
import * as Tool from "./tool"
import DESCRIPTION from "./harnessmm-status.txt"
import * as Ledger from "@/session/harnessmm/ledger"

export const Parameters = Schema.Struct({
  sessionID: Schema.optional(Schema.String).annotate({
    description: "Session to inspect. Defaults to the current session.",
  }),
  limit: Schema.optional(Schema.Number).annotate({
    description: "Maximum recent certificates to list. Defaults to 5.",
  }),
})

export const HarnessMMStatusTool = Tool.define<typeof Parameters, Record<string, unknown>, never>(
  "harnessmm_status",
  Effect.gen(function* () {
    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params, ctx) =>
        Effect.gen(function* () {
          const sessionID = params.sessionID ?? ctx.sessionID
          const limit = Math.max(1, Math.min(20, Math.floor(params.limit ?? 5)))
          const banks = yield* Effect.sync(() => Ledger.nodeSnapshot(sessionID))
          const certificates = yield* Effect.sync(() => Ledger.recentCertificates(limit))
          const lines = [
            `## HarnessMM status (${sessionID})`,
            "",
            banks.length === 0 ? "No bank recorded for this session." : `Banks: ${banks.length}`,
            ...banks.flatMap((row) => [
              `- graph ${row.bank.graph_hash.slice(0, 12)} epoch ${row.bank.epoch.slice(0, 12)} anchor ${row.bank.anchor_hash.slice(0, 12) || "none"}`,
              ...row.nodes.map((node) => `  - ${node.node_id}: ${node.state}${node.call_id ? ` (${node.call_id})` : ""}`),
            ]),
            "",
            `Recent certificates: ${certificates.length}`,
            ...certificates.map(
              (item) =>
                `- ${item.decision_id} tool_receipt ${item.tool_receipt_hash.slice(0, 12)} absent ${item.verified_absent} slow ${item.slow_calls_before}->${item.slow_calls_after}`,
            ),
          ]
          return {
            title: "HarnessMM status",
            output: lines.join("\n"),
            metadata: {
              sessionID,
              banks: banks.map((row) => ({
                graphHash: row.bank.graph_hash,
                epoch: row.bank.epoch,
                anchorHash: row.bank.anchor_hash,
                nodes: row.nodes.map((node) => ({
                  nodeID: node.node_id,
                  state: node.state,
                  callID: node.call_id,
                })),
              })),
              certificates: certificates.map((item) => ({
                id: item.id,
                decisionID: item.decision_id,
                graphHash: item.graph_hash,
                verifiedAbsent: item.verified_absent,
                slowCallsBefore: item.slow_calls_before,
                slowCallsAfter: item.slow_calls_after,
              })),
            },
          }
        }),
    } satisfies Tool.DefWithoutID<typeof Parameters, Record<string, unknown>>
  }),
)
