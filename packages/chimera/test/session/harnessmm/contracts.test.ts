import { describe, expect, test } from "bun:test"
import {
  augmentPlanSchema,
  canonicalJson,
  epochId,
  hashJson,
  readPlan,
  routeHash,
  stripPlan,
} from "@/session/harnessmm/contracts"

describe("HarnessMM contracts", () => {
  test("stripPlan removes the carrier field and keeps native arguments intact", () => {
    const input = { command: "echo hi", timeout: 5, chisel_plan: { candidates: [] } }
    expect(stripPlan("bash", input)).toEqual({ command: "echo hi", timeout: 5 })
    expect(stripPlan("bash", { command: "echo hi" })).toEqual({ command: "echo hi" })
    expect(stripPlan("read", { filePath: "a", chisel_plan: {} })).toEqual({ filePath: "a", chisel_plan: {} })
    expect(stripPlan("bash", undefined)).toBeUndefined()
  })

  test("readPlan only reads carrier tools", () => {
    const plan = { candidates: [{ candidate_id: "c1" }] }
    expect(readPlan("bash", { command: "echo hi", chisel_plan: plan })).toBe(plan)
    expect(readPlan("bash", { command: "echo hi" })).toBeUndefined()
    expect(readPlan("read", { filePath: "a", chisel_plan: plan })).toBeUndefined()
  })

  test("augmentPlanSchema appends an optional field without touching required", () => {
    const schema = {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
      additionalProperties: false,
    }
    const augmented = augmentPlanSchema(schema) as {
      properties: Record<string, unknown>
      required: string[]
      additionalProperties: boolean
    }
    expect(augmented.properties.chisel_plan).toBeDefined()
    expect(augmented.properties.command).toEqual({ type: "string" })
    expect(augmented.required).toEqual(["command"])
    expect(augmented.additionalProperties).toBe(false)
    expect(augmentPlanSchema(undefined)).toBeUndefined()
  })

  test("canonical JSON is key-order independent and hash-stable", () => {
    expect(canonicalJson({ b: 2, a: 1 })).toBe(canonicalJson({ a: 1, b: 2 }))
    expect(hashJson({ b: [2, { d: 4, c: 3 }], a: 1 })).toBe(hashJson({ a: 1, b: [2, { c: 3, d: 4 }] }))
    expect(hashJson({ a: 1 })).not.toBe(hashJson({ a: 2 }))
  })

  test("route and epoch hashes change when an input changes", () => {
    const route = { providerID: "p", modelID: "m", agentName: "build" }
    expect(routeHash(route)).toBe(routeHash({ ...route }))
    expect(routeHash(route)).not.toBe(routeHash({ ...route, variant: "high" }))
    const epoch = { compactionSeq: 0, remoteReplay: 0, baselineHash: "b", routeHash: "r" }
    expect(epochId(epoch)).toBe(epochId({ ...epoch }))
    expect(epochId(epoch)).not.toBe(epochId({ ...epoch, compactionSeq: 1 }))
  })
})
