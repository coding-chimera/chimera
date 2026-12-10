import { describe, expect, test } from "bun:test"
import { fromBrief, hash } from "@/session/harnessmm/anchor"

const base = {
  intent: "ship the kernel",
  confirmedDecisions: ["D1 carrier field"],
  constraints: ["prefix byte frozen"],
  acceptanceCriteria: ["tests green"],
  openQuestions: [],
  closeout: ["run the eval"],
}

describe("HarnessMM Work Brief anchor", () => {
  test("hashes the six steering fields", () => {
    const first = fromBrief(base, 1)
    const second = fromBrief({ ...base, confirmedDecisions: [...base.confirmedDecisions] }, 2)
    expect(second.anchorHash).toBe(first.anchorHash)
    expect(hash(first)).toBe(first.anchorHash)
    expect(first.capturedAt).toBe(1)
  })

  test("changing any covered field changes the anchor", () => {
    const original = fromBrief(base, 1).anchorHash
    expect(fromBrief({ ...base, intent: "ship something else" }, 1).anchorHash).not.toBe(original)
    expect(fromBrief({ ...base, confirmedDecisions: ["D2 another"] }, 1).anchorHash).not.toBe(original)
    expect(fromBrief({ ...base, constraints: ["prefix may drift"] }, 1).anchorHash).not.toBe(original)
    expect(fromBrief({ ...base, acceptanceCriteria: ["tests optional"] }, 1).anchorHash).not.toBe(original)
    expect(fromBrief({ ...base, openQuestions: ["which branch?"] }, 1).anchorHash).not.toBe(original)
    expect(fromBrief({ ...base, closeout: ["skip the eval"] }, 1).anchorHash).not.toBe(original)
  })

  test("an empty intent hashes like an absent one", () => {
    const absent = fromBrief({ ...base, intent: undefined }, 1).anchorHash
    const empty = fromBrief({ ...base, intent: "" }, 1).anchorHash
    expect(absent).toBe(empty)
  })

  test("copies the arrays so later mutation cannot drift the anchor", () => {
    const decisions = ["D1"]
    const anchor = fromBrief({ ...base, confirmedDecisions: decisions }, 1)
    decisions.push("D2")
    expect(anchor.confirmedDecisions).toEqual(["D1"])
    expect(hash(anchor)).toBe(anchor.anchorHash)
  })
})
