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
describe("ModelPolicy.disclosureEnabled", () => {
  test("defaults to off for qwen4-max and on for every other model", () => {
    expect(ModelPolicy.disclosureEnabled({ id: "qwen4-max" })).toBe(false)
    expect(ModelPolicy.disclosureEnabled({ id: "qwen4-max-2026-10-01" })).toBe(false)
    expect(ModelPolicy.disclosureEnabled({ id: "qwen3.8-flash" })).toBe(true)
    expect(ModelPolicy.disclosureEnabled({ id: "deepseek-v4.1-flash" })).toBe(true)
    expect(ModelPolicy.disclosureEnabled(undefined)).toBe(true)
  })

  test("global enabled overrides the built-in default", () => {
    expect(ModelPolicy.disclosureEnabled({ id: "qwen4-max" }, { enabled: true })).toBe(true)
    expect(ModelPolicy.disclosureEnabled({ id: "deepseek-v4.1-flash" }, { enabled: false })).toBe(false)
  })

  test("per-model entries beat the global switch and match exact or prefix keys", () => {
    const config = { enabled: false, models: { "qwen4-max": true, "deepseek-v4.1": false } }
    expect(ModelPolicy.disclosureEnabled({ id: "qwen4-max" }, config)).toBe(true)
    expect(ModelPolicy.disclosureEnabled({ id: "qwen4-max-2026-10-01" }, config)).toBe(true)
    expect(ModelPolicy.disclosureEnabled({ id: "deepseek-v4.1-flash-1214" }, config)).toBe(false)
    // a non-matching model falls through to the global switch
    expect(ModelPolicy.disclosureEnabled({ id: "glm-5.3-prime" }, config)).toBe(false)
  })

  test("the longest matching per-model key wins", () => {
    const config = { models: { "deepseek-v4": true, "deepseek-v4.1": false } }
    expect(ModelPolicy.disclosureEnabled({ id: "deepseek-v4.1-flash" }, config)).toBe(false)
    expect(ModelPolicy.disclosureEnabled({ id: "deepseek-v4-lite" }, config)).toBe(true)
  })

  test("keys are case-insensitive and prefix matching requires a separator", () => {
    expect(ModelPolicy.disclosureEnabled({ id: "Qwen4-Max" }, { models: { "qwen4-max": true } })).toBe(true)
    // `qwen4-maxx` is a different model, not a versioned snapshot
    expect(ModelPolicy.disclosureEnabled({ id: "qwen4-maxx" })).toBe(true)
  })
})
