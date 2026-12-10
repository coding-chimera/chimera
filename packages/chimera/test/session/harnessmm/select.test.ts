import { describe, expect, test } from "bun:test"
import type { CompiledNode, GuardExpr } from "@/session/harnessmm/contracts"
import { select } from "@/session/harnessmm/select"

function node(id: string, guard: GuardExpr = { return_code: 0 }): CompiledNode {
  return {
    candidateID: id,
    predecessorID: "root",
    tool: "bash",
    args: { command: `echo ${id}` },
    argsHash: "hash",
    guard,
  }
}

describe("HarnessMM selector", () => {
  test("tier 1 abstains without a candidate", () => {
    expect(select([], 1)).toEqual({ kind: "abstain", reason: "no-candidate" })
  })

  test("tier 1 selects a unique candidate", () => {
    const only = node("only")
    expect(select([only], 1)).toEqual({ kind: "selected", node: only })
  })

  test("tier 1 abstains with multiple candidates even when one guard is stronger", () => {
    const nodes = [node("strong", { all: [{ return_code: 0 }, { stdout_contains: "ok" }] }), node("weak")]
    expect(select(nodes, 1)).toEqual({ kind: "abstain", reason: "multiple-candidates" })
  })

  test("tier 2 selects the strictly strongest guard", () => {
    const strong = node("strong", { all: [{ return_code: 0 }, { stdout_contains: "ok" }] })
    const weak = node("weak")
    expect(select([weak, strong], 2)).toEqual({ kind: "selected", node: strong })
  })

  test("tier 2 abstains when the strongest guard ties", () => {
    expect(select([node("a"), node("b")], 2)).toEqual({ kind: "abstain", reason: "no-unique-strong" })
  })
})
