import { describe, expect, test } from "bun:test"
import { finishEvents, planOf, startEvents, type Bypass } from "@/session/harnessmm/bypass"

const bypass: Bypass = {
  graphHash: "graph",
  epoch: "epoch",
  node: {
    candidateID: "c1",
    predecessorID: "root",
    tool: "bash",
    args: { command: "echo child" },
    argsHash: "hash",
    guard: { return_code: 0 },
  },
  callID: "harnessmm:call:graph:c1:1",
  callbackID: "harnessmm:model:graph:c1",
  predecessorHash: "receipt",
  slowCallsBefore: 3,
}

describe("HarnessMM bypass event plan", () => {
  test("start events use the fixed provider event family in order", () => {
    expect(startEvents({ callID: "call", tool: "bash", args: { command: "echo hi" } })).toEqual([
      { type: "start-step" },
      { type: "tool-input-start", id: "call", toolName: "bash" },
      { type: "tool-call", toolCallId: "call", toolName: "bash", input: { command: "echo hi" } },
    ])
  })

  test("planOf forwards the certified node arguments byte-for-byte", () => {
    const events = planOf(bypass)
    expect(events).toHaveLength(3)
    expect(events[2]).toEqual({
      type: "tool-call",
      toolCallId: bypass.callID,
      toolName: "bash",
      input: bypass.node.args,
    })
  })

  test("success finishes with tool-result and a zero-usage tool-calls step", () => {
    expect(finishEvents({ callID: "call", result: { ok: true, value: { output: "hi" } } })).toEqual([
      { type: "tool-result", toolCallId: "call", output: { output: "hi" } },
      {
        type: "finish-step",
        finishReason: "tool-calls",
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      },
    ])
  })

  test("failure finishes with tool-error and still closes the step", () => {
    const error = new Error("boom")
    const events = finishEvents({ callID: "call", result: { ok: false, error } })
    expect(events[0]).toEqual({ type: "tool-error", toolCallId: "call", error })
    expect(events[1]).toEqual({
      type: "finish-step",
      finishReason: "tool-calls",
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    })
  })
})
