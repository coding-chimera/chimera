import { describe, expect, test } from "bun:test"
import { augmentBuiltin, hash, markUntrusted, read, toAuthenticated } from "@/session/harnessmm/receipts"

describe("HarnessMM receipts", () => {
  test("builtin shell receipts carry a real exit code", () => {
    const metadata = augmentBuiltin("bash", { exit: 2, output: "boom" })
    const receipt = read(metadata)
    expect(receipt).toEqual({
      version: 1,
      source: "shell",
      trusted: true,
      outcome: "completed",
      exitCode: 2,
      signal: null,
      httpStatus: null,
      contentHash: null,
    })
  })

  test("aborted shell calls collapse to interrupted", () => {
    const receipt = read(augmentBuiltin("bash", { exit: null, interrupted: true, signal: "SIGABRT" }))
    expect(receipt?.outcome).toBe("interrupted")
    expect(receipt?.signal).toBe("SIGABRT")
  })

  test("timeouts and external signal deaths keep their real outcome", () => {
    expect(read(augmentBuiltin("bash", { exit: null, timedOut: true }))?.outcome).toBe("timeout")
    const killed = read(augmentBuiltin("bash", { exit: null, signal: "SIGKILL" }))
    expect(killed?.outcome).toBe("interrupted")
    expect(killed?.signal).toBe("SIGKILL")
  })

  test("non-shell builtins are trusted builtin receipts", () => {
    expect(read(augmentBuiltin("read", { filePath: "a" }))?.source).toBe("builtin")
  })

  test("augmentation is idempotent", () => {
    const once = augmentBuiltin("bash", { exit: 0 })
    const twice = augmentBuiltin("bash", once)
    expect(twice).toBe(once)
  })

  test("plugin and MCP results are untrusted and cannot launder a trusted receipt", () => {
    const plugin = read(markUntrusted({}, "plugin"))
    expect(plugin?.trusted).toBe(false)
    expect(plugin?.source).toBe("plugin")

    const trusted = augmentBuiltin("bash", { exit: 0 })
    expect(markUntrusted(trusted, "mcp")).toBe(trusted)
  })

  test("invalid metadata is not a receipt", () => {
    expect(read(undefined)).toBeUndefined()
    expect(read({})).toBeUndefined()
    expect(read({ harnessmm: { version: 2, source: "shell", trusted: true, outcome: "completed" } })).toBeUndefined()
    expect(read({ harnessmm: { version: 1, source: "shell", trusted: true, outcome: "weird" } })).toBeUndefined()
    expect(
      read({ harnessmm: { version: 1, source: "shell", trusted: true, outcome: "completed", exitCode: "0" } }),
    ).toBeUndefined()
    expect(
      read({ harnessmm: { version: 1, source: "unknown", trusted: true, outcome: "completed" } }),
    ).toBeUndefined()
  })

  test("toAuthenticated downgrades a missing receipt to untrusted", () => {
    const receipt = toAuthenticated({
      receipt: undefined,
      sessionID: "s",
      messageID: "m",
      callID: "c",
      tool: "bash",
      exactArgs: { command: "echo hi" },
      finishedAt: 5,
    })
    expect(receipt.trusted).toBe(false)
    expect(receipt.exitCode).toBeNull()
    expect(receipt.finishedAt).toBe(5)
  })

  test("toAuthenticated carries diagnostics into the structured payload", () => {
    const receipt = toAuthenticated({
      receipt: read(augmentBuiltin("edit", { diagnostics: { errors: 0, warnings: 2 } }))!,
      sessionID: "s",
      messageID: "m",
      callID: "c",
      tool: "edit",
      exactArgs: { filePath: "a" },
      finishedAt: 1,
    })
    expect(receipt.structured).toEqual({ diagnostics: { errors: 0, warnings: 2 } })
  })

  test("LSP diagnostic maps are normalized to error and warning counts", () => {
    const receipt = read(
      augmentBuiltin("edit", {
        diagnostics: {
          "/a.ts": [{ severity: 1 }, { severity: 2 }],
          "/b.ts": [{ severity: "error" }, { severity: "hint" }],
        },
      }),
    )
    expect(receipt?.diagnostics).toEqual({ errors: 2, warnings: 1 })
    // A deferred diagnostics map carries no signal and must not claim clean.
    expect(read(augmentBuiltin("edit", { diagnostics: {} }))?.diagnostics).toBeUndefined()
  })

  test("the receipt hash is sensitive to args and outcome", () => {
    const base = toAuthenticated({
      receipt: read(augmentBuiltin("bash", { exit: 0 }))!,
      sessionID: "s",
      messageID: "m",
      callID: "c",
      tool: "bash",
      exactArgs: { command: "echo hi" },
      finishedAt: 1,
    })
    const changedArgs = { ...base, exactArgs: { command: "echo bye" } }
    const changedOutcome = { ...base, outcome: "failed" as const }
    expect(hash(changedArgs)).not.toBe(hash(base))
    expect(hash(changedOutcome)).not.toBe(hash(base))
    expect(hash({ ...base })).toBe(hash(base))
  })
})
