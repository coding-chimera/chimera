import { describe, expect, test } from "bun:test"
import { ModelPolicy } from "@/provider/model-policy"

describe("ModelPolicy.isQwen4Max", () => {
  test("matches bare, dated, and provider-prefixed qwen4-max ids", () => {
    expect(ModelPolicy.isQwen4Max({ id: "qwen4-max" })).toBe(true)
    expect(ModelPolicy.isQwen4Max({ id: "qwen4-max-2026-10-01" })).toBe(true)
    expect(ModelPolicy.isQwen4Max({ id: "test/qwen4-max" })).toBe(true)
    expect(ModelPolicy.isQwen4Max({ api: { id: "test/qwen4-max" } })).toBe(true)
    expect(ModelPolicy.isQwen4Max({ capability_model_id: "qwen4-max-2026-10-01" })).toBe(true)
  })

  test("rejects other model families and an undefined model", () => {
    expect(ModelPolicy.isQwen4Max(undefined)).toBe(false)
    expect(ModelPolicy.isQwen4Max({})).toBe(false)
    for (const id of ["qwen3.8-flash", "qwen3.8-27b", "claude-sonnet-4", "gpt-5.5", "qwen4-maxx"]) {
      expect(ModelPolicy.isQwen4Max({ id })).toBe(false)
    }
  })
})
