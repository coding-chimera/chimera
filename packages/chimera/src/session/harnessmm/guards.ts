export * as HarnessMMGuards from "./guards"

import type { AuthenticatedReceipt, GuardExpr, GuardResult } from "./contracts"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function unsupported(detail: string): GuardResult {
  return { status: "unsupported", detail }
}

function truth(value: boolean, detail: string): GuardResult {
  return value ? { status: "true", detail } : { status: "false", detail }
}

function pickPath(value: unknown, path: string | undefined): { found: boolean; value?: unknown } {
  if (!path) return { found: true, value }
  const parts = path
    .replaceAll(/\[(\d+)\]/g, ".$1")
    .split(".")
    .filter(Boolean)
  let current = value
  for (const part of parts) {
    if (Array.isArray(current)) {
      const index = Number(part)
      if (!Number.isInteger(index) || index < 0 || index >= current.length) return { found: false }
      current = current[index]
      continue
    }
    if (!isRecord(current) || !(part in current)) return { found: false }
    current = current[part]
  }
  return { found: true, value: current }
}

function errorDiagnostics(structured: unknown): number | undefined {
  if (!isRecord(structured)) return undefined
  const diagnostics = structured.diagnostics
  // Host receipts normalize both shapes to a count object; raw arrays stay
  // accepted so guard evaluation can also run against a live tool metadata.
  if (isRecord(diagnostics)) {
    if (typeof diagnostics.errors !== "number" || typeof diagnostics.warnings !== "number") return undefined
    return diagnostics.errors
  }
  if (!Array.isArray(diagnostics)) return undefined
  return diagnostics.filter((item) => {
    if (!isRecord(item)) return false
    // LSP DiagnosticSeverity.Error = 1; string severities cover normalized tools.
    return item.severity === 1 || item.severity === "error" || item.severity === "Error"
  }).length
}

/**
 * Three-valued guard evaluation. It is deliberately pure CPU and only reads the
 * host-authenticated receipt: an untrusted or incomplete receipt can never make
 * a guard pass, it can only abstain.
 */
export function evaluate(guard: GuardExpr, receipt: AuthenticatedReceipt): GuardResult {
  if (!receipt.trusted) return unsupported("receipt is not trusted")
  if (receipt.outcome !== "completed") return unsupported(`receipt outcome is ${receipt.outcome}`)
  if (!isRecord(guard)) return unsupported("guard is not an object")
  if ("all" in guard) {
    if (!Array.isArray(guard.all)) return unsupported("all requires an array")
    let sawUnsupported: GuardResult | undefined
    for (const item of guard.all) {
      const result = evaluate(item, receipt)
      if (result.status === "false") return result
      if (result.status === "unsupported") sawUnsupported = result
    }
    return sawUnsupported ?? { status: "true" }
  }
  if ("return_code" in guard) {
    if (receipt.exitCode === null) return unsupported("receipt has no exit code")
    return truth(receipt.exitCode === guard.return_code, `exit ${receipt.exitCode}`)
  }
  if ("stdout_contains" in guard) {
    if (receipt.stdout === undefined) return unsupported("stdout was not separated from stderr")
    return truth(receipt.stdout.includes(guard.stdout_contains), "stdout substring")
  }
  if ("stdout_equals" in guard) {
    if (receipt.stdout === undefined) return unsupported("stdout was not separated from stderr")
    return truth(receipt.stdout === guard.stdout_equals, "stdout equality")
  }
  if ("stderr_empty" in guard) {
    if (receipt.stderr === undefined) return unsupported("stderr was not separated from stdout")
    return truth(receipt.stderr.trim().length === 0, "stderr emptiness")
  }
  if ("json_equals" in guard) {
    if (receipt.structured === undefined) return unsupported("receipt has no structured payload")
    const picked = pickPath(receipt.structured, guard.json_equals.path)
    if (!picked.found) return unsupported(`structured path ${guard.json_equals.path} is absent`)
    return truth(JSON.stringify(picked.value) === JSON.stringify(guard.json_equals.value), "structured equality")
  }
  if ("diagnostics_clean" in guard) {
    const errors = errorDiagnostics(receipt.structured)
    if (errors === undefined) return unsupported("receipt has no diagnostics array")
    return truth(errors === 0, `${errors} error diagnostics`)
  }
  if ("file_hash_eq" in guard) {
    if (receipt.contentHash === undefined) return unsupported("receipt has no content hash")
    const target = receipt.exactArgs.filePath ?? receipt.exactArgs.path
    if (typeof target !== "string" || target !== guard.file_hash_eq.path)
      return unsupported("receipt does not address the guarded path")
    return truth(receipt.contentHash === guard.file_hash_eq.hash, "file content hash")
  }
  if ("roi_pixel_hash_eq" in guard) {
    if (receipt.pixelHash === undefined) return unsupported("receipt has no pixel hash")
    return truth(receipt.pixelHash === guard.roi_pixel_hash_eq.hash, "region pixel hash")
  }
  return unsupported("guard is not a recognized primitive")
}

// Tier 2 uses specificity only to break ties between already-eligible nodes;
// it never creates eligibility. Counting leaves is the only monotone measure
// available without model scoring.
export function specificity(guard: GuardExpr): number {
  if (!isRecord(guard)) return 0
  if ("all" in guard && Array.isArray(guard.all)) return guard.all.reduce((sum, item) => sum + specificity(item), 0)
  return 1
}
