import { describe, expect, test } from "bun:test"
import { Cause, Effect, Exit } from "effect"
import { compile, isSelfDetaching, type CompileInput } from "@/session/harnessmm/compiler"
import type { ChiselCandidate, CompileRejection, GuardExpr } from "@/session/harnessmm/contracts"

const bashSchema = {
  type: "object",
  properties: { command: { type: "string" } },
  required: ["command"],
  additionalProperties: false,
}

const readSchema = {
  type: "object",
  properties: { filePath: { type: "string" } },
  required: ["filePath"],
  additionalProperties: false,
}

const rootArgs = { command: "echo root" }

function candidate(overrides: Partial<ChiselCandidate> = {}): ChiselCandidate {
  return {
    candidate_id: "c1",
    predecessor_id: "root",
    tool: "bash",
    arguments: { command: "echo child" },
    guard: { return_code: 0 },
    ...overrides,
  }
}

function input(overrides: Partial<CompileInput> = {}): CompileInput {
  return {
    plan: { candidates: [candidate()] },
    root: { tool: "bash", args: rootArgs, callID: "call_root" },
    liveSchemas: new Map<string, unknown>([
      ["bash", bashSchema],
      ["read", readSchema],
      ["workbrief", { type: "object", properties: {}, additionalProperties: true }],
    ]),
    limits: { maximumCandidates: 8, maximumFastSteps: 8, minimumChain: 1 },
    now: 1_700_000_000_000,
    ...overrides,
  }
}

async function expectRejection(value: CompileInput): Promise<CompileRejection> {
  const exit = await Effect.runPromise(Effect.exit(compile(value)))
  if (Exit.isSuccess(exit)) throw new Error("expected the compiler to reject the plan")
  return Cause.squash(exit.cause) as CompileRejection
}

async function expectSuccess(value: CompileInput) {
  return Effect.runPromise(compile(value))
}

describe("HarnessMM compiler", () => {
  test("compiles a legal chain with stable hashes and cloned arguments", async () => {
    const plan = input({
      plan: {
        candidates: [
          candidate({ candidate_id: "c2", predecessor_id: "c1", arguments: { command: "echo two" } }),
          candidate({ candidate_id: "c1" }),
        ],
      },
    })
    const first = await expectSuccess(plan)
    const reordered = await expectSuccess(
      input({ plan: { candidates: [...(plan.plan as { candidates: ChiselCandidate[] }).candidates].reverse() } }),
    )
    expect(first.nodes.map((node) => node.candidateID)).toEqual(["c2", "c1"])
    expect(first.graphHash).toBe(reordered.graphHash)
    expect(first.graphHash).toMatch(/^[0-9a-f]{64}$/)
    expect(first.epoch).toBe("")

    const source = (plan.plan as { candidates: ChiselCandidate[] }).candidates[0]
    source.arguments.command = "mutated later"
    expect(first.nodes[0].args).toEqual({ command: "echo two" })
    expect(first.nodes[0].argsHash).toMatch(/^[0-9a-f]{64}$/)
  })

  test("root must be a foreground carrier", async () => {
    const rejection = await expectRejection(
      input({ root: { tool: "read", args: { filePath: "a.txt" }, callID: "call_root" } }),
    )
    expect(rejection.code).toBe("root_fg_sync")
  })

  test("rejects a detaching root shell command", async () => {
    const rejection = await expectRejection(
      input({ root: { tool: "bash", args: { command: "sleep 10 &" }, callID: "call_root" } }),
    )
    expect(rejection.code).toBe("root_fg_sync")
  })

  test("accepts sequencing operators that are not detachment", () => {
    expect(isSelfDetaching("echo a && echo b")).toBe(false)
    expect(isSelfDetaching("echo a & echo b")).toBe(true)
    expect(isSelfDetaching("nohup node server.js")).toBe(true)
    expect(isSelfDetaching("start notepad")).toBe(true)
  })

  test("redirections and quoted ampersands are not detachment", () => {
    expect(isSelfDetaching("bun test 2>&1")).toBe(false)
    expect(isSelfDetaching("bun test &> out.log")).toBe(false)
    expect(isSelfDetaching("bun test >& out.log")).toBe(false)
    expect(isSelfDetaching("echo 'a & b'")).toBe(false)
    expect(isSelfDetaching('bash -c "sleep 1 & wait"')).toBe(false)
  })

  test("rejects an empty candidate list", async () => {
    const rejection = await expectRejection(input({ plan: { candidates: [] } }))
    expect(rejection.code).toBe("empty")
  })

  test("rejects too many candidates before looking at their contents", async () => {
    const candidates = Array.from({ length: 3 }, (_, index) =>
      candidate({ candidate_id: `c${index}`, arguments: { command: `echo ${index}` } }),
    )
    const rejection = await expectRejection(
      input({
        plan: { candidates },
        limits: { maximumCandidates: 2, maximumFastSteps: 8, minimumChain: 1 },
      }),
    )
    expect(rejection.code).toBe("bounds")
    expect(rejection.detail).toContain("exceeds 2")
  })

  test("rejects a chain deeper than maximumFastSteps", async () => {
    const rejection = await expectRejection(
      input({
        plan: {
          candidates: [
            candidate({ candidate_id: "c1" }),
            candidate({ candidate_id: "c2", predecessor_id: "c1", arguments: { command: "echo two" } }),
          ],
        },
        limits: { maximumCandidates: 8, maximumFastSteps: 1, minimumChain: 1 },
      }),
    )
    expect(rejection.code).toBe("bounds")
    expect(rejection.nodeID).toBe("c2")
  })

  test("rejects a chain shorter than minimumChain", async () => {
    const rejection = await expectRejection(
      input({ limits: { maximumCandidates: 8, maximumFastSteps: 8, minimumChain: 2 } }),
    )
    expect(rejection.code).toBe("bounds")
  })

  test("minimumChain is a graph-level floor, not a per-node one", async () => {
    const compiled = await expectSuccess(
      input({
        plan: {
          candidates: [
            candidate({ candidate_id: "c1" }),
            candidate({ candidate_id: "c2", predecessor_id: "c1", arguments: { command: "echo two" } }),
            candidate({ candidate_id: "s1", arguments: { command: "echo side" } }),
          ],
        },
        limits: { maximumCandidates: 8, maximumFastSteps: 8, minimumChain: 2 },
      }),
    )
    expect(compiled.nodes.map((node) => node.candidateID)).toEqual(["c1", "c2", "s1"])
  })

  test("rejects the reserved root candidate id", async () => {
    const rejection = await expectRejection(
      input({ plan: { candidates: [candidate({ candidate_id: "root" })] } }),
    )
    expect(rejection.code).toBe("dag")
    expect(rejection.detail).toContain("reserved")
  })

  test("rejects a candidate that mutates session state", async () => {
    const rejection = await expectRejection(
      input({
        plan: { candidates: [candidate({ tool: "workbrief", arguments: { constraints: ["only read"] } })] },
      }),
    )
    expect(rejection.code).toBe("session_state")
    expect(rejection.nodeID).toBe("c1")
  })

  test("rejects duplicate candidate ids", async () => {
    const rejection = await expectRejection(
      input({ plan: { candidates: [candidate(), candidate({ arguments: { command: "echo other" } })] } }),
    )
    expect(rejection.code).toBe("dag")
    expect(rejection.detail).toContain("duplicate")
  })

  test("rejects a missing predecessor", async () => {
    const rejection = await expectRejection(
      input({ plan: { candidates: [candidate({ predecessor_id: "ghost" })] } }),
    )
    expect(rejection.code).toBe("dag")
    expect(rejection.detail).toContain("ghost")
  })

  test("rejects a cycle", async () => {
    const rejection = await expectRejection(
      input({
        plan: {
          candidates: [
            candidate({ candidate_id: "c1", predecessor_id: "c2" }),
            candidate({ candidate_id: "c2", predecessor_id: "c1", arguments: { command: "echo two" } }),
          ],
        },
      }),
    )
    expect(rejection.code).toBe("dag")
    expect(rejection.detail).toContain("cycle")
  })

  test("rejects a candidate that duplicates the root call", async () => {
    const rejection = await expectRejection(
      input({ plan: { candidates: [candidate({ arguments: { command: rootArgs.command } })] } }),
    )
    expect(rejection.code).toBe("no_root_duplicate")
  })

  test("rejects an unavailable tool", async () => {
    const rejection = await expectRejection(input({ plan: { candidates: [candidate({ tool: "nope" })] } }))
    expect(rejection.code).toBe("tool_and_args")
    expect(rejection.detail).toContain("not available")
  })

  test("rejects unclosed placeholders", async () => {
    const rejection = await expectRejection(
      input({ plan: { candidates: [candidate({ arguments: { command: "echo {{value}}" } })] } }),
    )
    expect(rejection.code).toBe("tool_and_args")
    expect(rejection.detail).toContain("placeholder")
  })

  test("angle brackets are literal shell text, not placeholders", async () => {
    const compiled = await expectSuccess(
      input({ plan: { candidates: [candidate({ arguments: { command: "echo <T> > note" } })] } }),
    )
    expect(compiled.nodes[0].args.command).toBe("echo <T> > note")
  })

  test("rejects arguments that violate the live schema", async () => {
    const rejection = await expectRejection(
      input({ plan: { candidates: [candidate({ arguments: { command: 1 } })] } }),
    )
    expect(rejection.code).toBe("tool_and_args")
    expect(rejection.detail).toContain("command")
  })

  test("rejects a guard with more than one key", async () => {
    const rejection = await expectRejection(
      input({ plan: { candidates: [candidate({ guard: { return_code: 0, stdout_contains: "x" } })] } }),
    )
    expect(rejection.code).toBe("guard_keys")
  })

  test("rejects an empty all guard", async () => {
    const rejection = await expectRejection(
      input({ plan: { candidates: [candidate({ guard: { all: [] } })] } }),
    )
    expect(rejection.code).toBe("guard_keys")
  })

  test("rejects an unknown guard primitive", async () => {
    const rejection = await expectRejection(
      input({ plan: { candidates: [candidate({ guard: { magic: true } as unknown as GuardExpr })] } }),
    )
    expect(rejection.code).toBe("guard_keys")
  })

  test("rejects a non-object arguments field", async () => {
    const rejection = await expectRejection(
      input({ plan: { candidates: [candidate({ arguments: "echo hi" as unknown as Record<string, unknown> })] } }),
    )
    expect(rejection.code).toBe("tool_and_args")
  })
})
