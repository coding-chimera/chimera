import { describe, expect, test } from "bun:test"
import { compare, compute } from "@/session/harnessmm/prefix"

const tools = {
  bash: { description: "run a shell command", inputSchema: { type: "object", properties: { command: { type: "string" } } } },
  read: { description: "read a file", inputSchema: { type: "object", properties: { filePath: { type: "string" } } } },
}

describe("HarnessMM prefix manifest", () => {
  test("is stable for identical bytes", () => {
    const first = compute(["alpha", "beta"], tools)
    const second = compute(["alpha", "beta"], { ...tools })
    expect(second).toEqual(first)
    expect(first.prefixHash).toMatch(/^[0-9a-f]{64}$/)
    expect(compare(first, second)).toEqual({ ok: true })
  })

  test("is independent of tool key order", () => {
    const first = compute(["alpha"], tools)
    const second = compute(["alpha"], { read: tools.read, bash: tools.bash })
    expect(second.prefixHash).toBe(first.prefixHash)
  })

  test("reports tool drift", () => {
    const baseline = compute(["alpha"], tools)
    const current = compute(["alpha"], { ...tools, bash: { ...tools.bash, description: "run a shell command (v2)" } })
    const result = compare(baseline, current)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.changed).toEqual(["tools"])
  })

  test("reports system drift at segment granularity", () => {
    const baseline = compute(["alpha", "beta"], tools)
    const current = compute(["alpha", "beta changed"], tools)
    const result = compare(baseline, current)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.changed).toEqual(["system", "system/1"])
  })

  test("reports added and removed segments", () => {
    const baseline = compute(["alpha"], tools)
    const added = compute(["alpha", "beta"], tools)
    const addedResult = compare(baseline, added)
    expect(addedResult.ok).toBe(false)
    if (!addedResult.ok) expect(addedResult.changed).toContain("system")

    const removedResult = compare(added, baseline)
    expect(removedResult.ok).toBe(false)
    if (!removedResult.ok) expect(removedResult.changed).toContain("system/1")
  })
})
