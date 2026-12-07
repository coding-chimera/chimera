export * as HarnessMMReceipts from "./receipts"

import {
  canonicalJson,
  sha256,
  type AuthenticatedReceipt,
  type HarnessMMReceipt,
  type ReceiptOutcome,
} from "./contracts"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

const OUTCOMES: ReadonlyArray<string> = [
  "completed",
  "failed",
  "denied",
  "timeout",
  "aborted",
  "interrupted",
  "unknown",
]

export function read(metadata: unknown): HarnessMMReceipt | undefined {
  if (!isRecord(metadata)) return undefined
  const receipt = metadata.harnessmm
  if (!isRecord(receipt) || receipt.version !== 1) return undefined
  if (typeof receipt.source !== "string" || typeof receipt.trusted !== "boolean") return undefined
  if (typeof receipt.outcome !== "string" || !OUTCOMES.includes(receipt.outcome)) return undefined
  return receipt as unknown as HarnessMMReceipt
}

export function toAuthenticated(input: {
  readonly receipt: HarnessMMReceipt | undefined
  readonly sessionID: string
  readonly messageID: string
  readonly callID: string
  readonly tool: string
  readonly exactArgs: Record<string, unknown>
  readonly finishedAt: number
}): AuthenticatedReceipt {
  const receipt = input.receipt
  if (!receipt)
    return {
      source: "builtin",
      trusted: false,
      sessionID: input.sessionID,
      messageID: input.messageID,
      callID: input.callID,
      tool: input.tool,
      exactArgs: input.exactArgs,
      outcome: "completed",
      exitCode: null,
      signal: null,
      httpStatus: null,
      finishedAt: input.finishedAt,
    }
  return {
    source: receipt.source,
    trusted: receipt.trusted,
    sessionID: input.sessionID,
    messageID: input.messageID,
    callID: input.callID,
    tool: input.tool,
    exactArgs: input.exactArgs,
    outcome: receipt.outcome as ReceiptOutcome,
    exitCode: receipt.exitCode,
    signal: receipt.signal,
    httpStatus: receipt.httpStatus,
    ...(typeof receipt.contentHash === "string" ? { contentHash: receipt.contentHash } : {}),
    ...(receipt.diagnostics ? { structured: { diagnostics: receipt.diagnostics } } : {}),
    finishedAt: input.finishedAt,
  }
}

export function hash(receipt: AuthenticatedReceipt): string {
  return sha256(
    canonicalJson({
      source: receipt.source,
      trusted: receipt.trusted,
      tool: receipt.tool,
      exactArgs: receipt.exactArgs,
      outcome: receipt.outcome,
      exitCode: receipt.exitCode,
      signal: receipt.signal,
      httpStatus: receipt.httpStatus,
      contentHash: receipt.contentHash ?? null,
      finishedAt: receipt.finishedAt,
    }),
  )
}

/**
 * Host-side receipt for builtin tools. Callers gate on
 * `ctx.extra.harnessmm === true`, so a disabled kernel leaves metadata
 * byte-identical to the pre-feature path.
 */
export function augmentBuiltin(tool: string, metadata: Record<string, any>): Record<string, any> {
  if (read(metadata)) return metadata
  const exitCode = typeof metadata.exit === "number" ? metadata.exit : null
  const interrupted = metadata.interrupted === true
  const source = tool === "bash" ? "shell" : "builtin"
  const diagnostics = isRecord(metadata.diagnostics)
    ? {
        errors: typeof metadata.diagnostics.errors === "number" ? metadata.diagnostics.errors : 0,
        warnings: typeof metadata.diagnostics.warnings === "number" ? metadata.diagnostics.warnings : 0,
      }
    : undefined
  const receipt: HarnessMMReceipt = {
    version: 1,
    source,
    trusted: true,
    outcome: interrupted ? "interrupted" : "completed",
    exitCode,
    signal: typeof metadata.signal === "string" ? metadata.signal : null,
    httpStatus: typeof metadata.httpStatus === "number" ? metadata.httpStatus : null,
    contentHash: typeof metadata.contentHash === "string" ? metadata.contentHash : null,
    ...(diagnostics ? { diagnostics } : {}),
  }
  return { ...metadata, harnessmm: receipt }
}

export function markUntrusted(
  metadata: Record<string, any>,
  source: "plugin" | "mcp" | "task",
): Record<string, any> {
  const existing = read(metadata)
  if (existing?.trusted === true) return metadata
  const receipt: HarnessMMReceipt = {
    version: 1,
    source,
    trusted: false,
    outcome: existing?.outcome ?? "unknown",
    exitCode: existing?.exitCode ?? null,
    signal: existing?.signal ?? null,
    httpStatus: existing?.httpStatus ?? null,
    contentHash: existing?.contentHash ?? null,
  }
  return { ...metadata, harnessmm: receipt }
}
