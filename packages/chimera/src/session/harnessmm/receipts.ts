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

const SOURCES: ReadonlyArray<string> = ["builtin", "shell", "task", "plugin", "mcp"]

const nullableNumber = (value: unknown) => value === undefined || value === null || typeof value === "number"

export function read(metadata: unknown): HarnessMMReceipt | undefined {
  if (!isRecord(metadata)) return undefined
  const receipt = metadata.harnessmm
  if (!isRecord(receipt) || receipt.version !== 1) return undefined
  if (typeof receipt.source !== "string" || !SOURCES.includes(receipt.source)) return undefined
  if (typeof receipt.trusted !== "boolean") return undefined
  if (typeof receipt.outcome !== "string" || !OUTCOMES.includes(receipt.outcome)) return undefined
  if (!nullableNumber(receipt.exitCode) || !nullableNumber(receipt.httpStatus)) return undefined
  if (receipt.signal !== undefined && receipt.signal !== null && typeof receipt.signal !== "string") return undefined
  if (receipt.contentHash !== undefined && receipt.contentHash !== null && typeof receipt.contentHash !== "string")
    return undefined
  if (receipt.diagnostics !== undefined && receipt.diagnostics !== null && !isRecord(receipt.diagnostics))
    return undefined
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

// Builtins report diagnostics either as a legacy count object or as the LSP
// map edit/write/apply_patch actually return: absolute path -> Diagnostic[].
function countDiagnostics(value: unknown): { errors: number; warnings: number } | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.errors === "number" || typeof value.warnings === "number")
    return {
      errors: typeof value.errors === "number" ? value.errors : 0,
      warnings: typeof value.warnings === "number" ? value.warnings : 0,
    }
  const lists = Object.values(value)
  if (!lists.some(Array.isArray)) return undefined
  let errors = 0
  let warnings = 0
  for (const list of lists) {
    if (!Array.isArray(list)) continue
    for (const item of list) {
      if (!isRecord(item)) continue
      // LSP DiagnosticSeverity: 1 = Error, 2 = Warning.
      if (item.severity === 1 || item.severity === "error" || item.severity === "Error") errors++
      else if (item.severity === 2 || item.severity === "warning" || item.severity === "Warning") warnings++
    }
  }
  return { errors, warnings }
}

/**
 * Host-side receipt for builtin tools. Callers gate on
 * `ctx.extra.harnessmm === true`, so a disabled kernel leaves metadata
 * byte-identical to the pre-feature path.
 */
export function augmentBuiltin(tool: string, metadata: Record<string, unknown>): Record<string, unknown> {
  if (read(metadata)) return metadata
  const exitCode = typeof metadata.exit === "number" ? metadata.exit : null
  const interrupted = metadata.interrupted === true
  const timedOut = metadata.timedOut === true
  const signal = typeof metadata.signal === "string" ? metadata.signal : null
  const source = tool === "bash" ? "shell" : "builtin"
  const diagnostics = countDiagnostics(metadata.diagnostics)
  const receipt: HarnessMMReceipt = {
    version: 1,
    source,
    trusted: true,
    outcome: interrupted ? "interrupted" : timedOut ? "timeout" : exitCode === null && signal !== null ? "interrupted" : "completed",
    exitCode,
    signal,
    httpStatus: typeof metadata.httpStatus === "number" ? metadata.httpStatus : null,
    contentHash: typeof metadata.contentHash === "string" ? metadata.contentHash : null,
    ...(diagnostics ? { diagnostics } : {}),
  }
  return { ...metadata, harnessmm: receipt }
}

export function markUntrusted(
  metadata: Record<string, unknown>,
  source: "plugin" | "mcp" | "task",
): Record<string, unknown> {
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
