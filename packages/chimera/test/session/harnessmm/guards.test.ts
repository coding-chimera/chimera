import { describe, expect, test } from "bun:test"
import type { AuthenticatedReceipt, GuardExpr } from "@/session/harnessmm/contracts"
import { evaluate, specificity } from "@/session/harnessmm/guards"

function receipt(overrides: Partial<AuthenticatedReceipt> = {}): AuthenticatedReceipt {
  return {
    source: "shell",
    trusted: true,
    sessionID: "session",
    messageID: "message",
    callID: "call",
    tool: "bash",
    exactArgs: {},
    outcome: "completed",
    exitCode: 0,
    signal: null,
    httpStatus: null,
    finishedAt: 1,
    ...overrides,
  }
}

function status(guard: GuardExpr, value: AuthenticatedReceipt) {
  return evaluate(guard, value).status
}

describe("HarnessMM guards", () => {
  test("untrusted receipts are unsupported, never false", () => {
    expect(status({ return_code: 0 }, receipt({ trusted: false }))).toBe("unsupported")
  })

  test("non-completed receipts are unsupported even when the exit code matches", () => {
    expect(status({ return_code: 0 }, receipt({ outcome: "failed" }))).toBe("unsupported")
    expect(status({ stdout_contains: "ok" }, receipt({ outcome: "interrupted", stdout: "ok" }))).toBe("unsupported")
  })

  test("return_code compares the host exit code", () => {
    expect(status({ return_code: 0 }, receipt())).toBe("true")
    expect(status({ return_code: 0 }, receipt({ exitCode: 2 }))).toBe("false")
    expect(status({ return_code: 0 }, receipt({ exitCode: null }))).toBe("unsupported")
  })

  test("stdout guards require separated streams", () => {
    expect(status({ stdout_contains: "hello" }, receipt({ stdout: "well hello there" }))).toBe("true")
    expect(status({ stdout_contains: "hello" }, receipt({ stdout: "bye" }))).toBe("false")
    expect(status({ stdout_contains: "hello" }, receipt())).toBe("unsupported")
    expect(status({ stdout_equals: "ok\n" }, receipt({ stdout: "ok\n" }))).toBe("true")
    expect(status({ stdout_equals: "ok" }, receipt({ stdout: "ok\n" }))).toBe("false")
  })

  test("stderr_empty ignores surrounding whitespace", () => {
    expect(status({ stderr_empty: true }, receipt({ stderr: "  \n" }))).toBe("true")
    expect(status({ stderr_empty: true }, receipt({ stderr: "boom" }))).toBe("false")
    expect(status({ stderr_empty: true }, receipt())).toBe("unsupported")
  })

  test("json_equals follows dotted and indexed paths", () => {
    const structured = { result: { items: [{ value: 7 }] } }
    expect(status({ json_equals: { path: "result.items[0].value", value: 7 } }, receipt({ structured }))).toBe("true")
    expect(status({ json_equals: { path: "result.items[0].value", value: 8 } }, receipt({ structured }))).toBe("false")
    expect(status({ json_equals: { path: "result.items[3]", value: 7 } }, receipt({ structured }))).toBe("unsupported")
    expect(status({ json_equals: { value: 7 } }, receipt({ structured: 7 }))).toBe("true")
  })

  test("diagnostics_clean counts only error severities", () => {
    const clean = { diagnostics: [{ severity: 2 }, { severity: "warning" }] }
    const dirty = { diagnostics: [{ severity: 1 }, { severity: 2 }] }
    const normalized = { diagnostics: [{ severity: "error" }] }
    expect(status({ diagnostics_clean: true }, receipt({ structured: clean }))).toBe("true")
    expect(status({ diagnostics_clean: true }, receipt({ structured: dirty }))).toBe("false")
    expect(status({ diagnostics_clean: true }, receipt({ structured: normalized }))).toBe("false")
    expect(status({ diagnostics_clean: true }, receipt({ structured: {} }))).toBe("unsupported")
    // Host receipts normalize the LSP map to a count object.
    expect(status({ diagnostics_clean: true }, receipt({ structured: { diagnostics: { errors: 0, warnings: 2 } } }))).toBe(
      "true",
    )
    expect(status({ diagnostics_clean: true }, receipt({ structured: { diagnostics: { errors: 1, warnings: 0 } } }))).toBe(
      "false",
    )
  })

  test("hash and pixel guards require the matching host field", () => {
    const args = { exactArgs: { filePath: "a.txt" } }
    expect(status({ file_hash_eq: { path: "a.txt", hash: "abc" } }, receipt({ contentHash: "abc", ...args }))).toBe(
      "true",
    )
    expect(status({ file_hash_eq: { path: "a.txt", hash: "abc" } }, receipt({ contentHash: "def", ...args }))).toBe(
      "false",
    )
    expect(status({ file_hash_eq: { path: "a.txt", hash: "abc" } }, receipt({ contentHash: "abc" }))).toBe(
      "unsupported",
    )
    expect(status({ file_hash_eq: { path: "a.txt", hash: "abc" } }, receipt())).toBe("unsupported")
    expect(
      status({ roi_pixel_hash_eq: { region: [0, 0, 10, 10], hash: "px" } }, receipt({ pixelHash: "px" })),
    ).toBe("true")
    expect(status({ roi_pixel_hash_eq: { region: [0, 0, 10, 10], hash: "px" } }, receipt())).toBe("unsupported")
  })

  test("all returns false as soon as one leaf is false and keeps unsupported otherwise", () => {
    const guard: GuardExpr = { all: [{ return_code: 0 }, { stdout_contains: "ok" }] }
    expect(status(guard, receipt({ stdout: "ok" }))).toBe("true")
    expect(status(guard, receipt({ stdout: "no" }))).toBe("false")
    expect(status({ all: [{ stderr_empty: true }] }, receipt())).toBe("unsupported")
    expect(status({ all: [{ stderr_empty: true }, { return_code: 1 }] }, receipt())).toBe("false")
  })

  test("specificity counts leaves", () => {
    expect(specificity({ return_code: 0 })).toBe(1)
    expect(specificity({ all: [{ return_code: 0 }, { stdout_contains: "x" }] })).toBe(2)
    expect(specificity({ all: [{ all: [{ return_code: 0 }, { stderr_empty: true }] }, { stdout_contains: "x" }] })).toBe(3)
  })
})
