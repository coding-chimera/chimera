import { Effect, Schema } from "effect"
import * as Tool from "./tool"
import DESCRIPTION from "./harnessmm-receipts.txt"
import * as Ledger from "@/session/harnessmm/ledger"

export const Parameters = Schema.Struct({
  callID: Schema.String.annotate({
    description: "Tool call id to inspect (the id shown on a tool part).",
  }),
})

export const HarnessMMReceiptsTool = Tool.define<typeof Parameters, Record<string, unknown>, never>(
  "harnessmm_receipts",
  Effect.gen(function* () {
    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params) =>
        Effect.gen(function* () {
          const callback = yield* Effect.sync(() => Ledger.callbackRow(`harnessmm:tool:${params.callID}`))
          const requests = yield* Effect.sync(() => Ledger.requestByCall(params.callID))
          const certificates = yield* Effect.sync(() => Ledger.recentCertificates(5))
          const lines = [
            `## HarnessMM receipt (${params.callID})`,
            "",
            callback
              ? `- callback ${callback.tool} args ${callback.args_hash.slice(0, 12)} at ${new Date(callback.created_at).toISOString()}`
              : "- callback: none recorded",
            `- physical requests carrying this call id: ${requests.length}`,
            ...requests.map(
              (request) => `  - ${request.id} ${request.category} ${request.status}`,
            ),
            "",
            "Recent certificates:",
            ...certificates.map(
              (item) =>
                `- ${item.id} decision ${item.decision_id} bypassed ${item.bypassed_callback_id} absent ${item.verified_absent}`,
            ),
          ]
          return {
            title: "HarnessMM receipt",
            output: lines.join("\n"),
            metadata: {
              callID: params.callID,
              callback: callback
                ? {
                    id: callback.id,
                    tool: callback.tool,
                    argsHash: callback.args_hash,
                    createdAt: callback.created_at,
                  }
                : undefined,
              requests: requests.map((request) => ({
                id: request.id,
                category: request.category,
                status: request.status,
              })),
              certificates: certificates.map((item) => ({
                id: item.id,
                decisionID: item.decision_id,
                bypassedCallbackID: item.bypassed_callback_id,
                verifiedAbsent: item.verified_absent,
              })),
            },
          }
        }),
    } satisfies Tool.DefWithoutID<typeof Parameters, Record<string, unknown>>
  }),
)
