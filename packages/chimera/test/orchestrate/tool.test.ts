import { afterEach, describe, expect, test } from "bun:test"
import { Effect, Result, Schema, Stream } from "effect"
import { Bus } from "../../src/bus"
import { Permission } from "../../src/permission"
import { Session } from "@/session/session"
import { SessionPrompt } from "../../src/session/prompt"
import { MessageV2 } from "../../src/session/message-v2"
import { makePromptHarness, testProviderConfig } from "../fixture/prompt-harness"
import {
  ORCHESTRATE_LOG_LIMIT,
  Parameters as OrchestrateParameters,
  appendOrchestrateLog,
  resolveMaxConcurrent,
} from "@/tool/orchestrate"
import ORCHESTRATE_DESCRIPTION from "../../src/tool/orchestrate.txt"
import { toJsonSchema } from "../../src/util/effect-zod"
import { disposeAllInstances, provideTmpdirServer } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

/**
 * End-to-end orchestrate tool coverage: the root model calls `orchestrate`, the
 * program fans out two real subagent dispatches in a worker process, and only
 * the program's curated return plus logs re-enter the parent context.
 */

const it = testEffect(makePromptHarness())

afterEach(async () => {
  await disposeAllInstances()
})

const CODE = [
  "const results = await orche.parallel([",
  '  () => orche.agent({ prompt: "alpha task", label: "alpha" }),',
  '  () => orche.agent({ prompt: "beta task", label: "beta" }),',
  "]);",
  'orche.log("fanout complete", results.filter(Boolean).length);',
  "return { total: results.length, ok: results.filter(Boolean).length };",
].join("\n")

function textOf(message: MessageV2.WithParts) {
  return message.parts
    .filter((part): part is MessageV2.TextPart => part.type === "text")
    .map((part) => part.text)
    .join("")
}

function toolPart(messages: MessageV2.WithParts[], tool: string) {
  return messages
    .flatMap((message) => message.parts)
    .find((part): part is MessageV2.ToolPart => part.type === "tool" && part.tool === tool)
}

function autoReply(permission: Permission.Interface, asked: string[], reply: (name: string) => "once" | "reject") {
  const bus = Effect.gen(function* () {
    return yield* Bus.Service
  })
  return Effect.gen(function* () {
    const service = yield* bus
    yield* Effect.forkScoped(
      Stream.runForEach(service.subscribe(Permission.Event.Asked), (event) =>
        permission.reply({ requestID: event.properties.id, reply: reply(event.properties.permission) }).pipe(
          Effect.tap(() => Effect.sync(() => asked.push(event.properties.permission))),
          Effect.ignore,
        ),
      ),
    )
  })
}

describe("orchestrate tool", () => {
  it.live(
    "fans out subagents and returns only the curated program result",
    () =>
      provideTmpdirServer(
        Effect.fnUntraced(function* ({ llm }) {
          const prompt = yield* SessionPrompt.Service
          const sessions = yield* Session.Service
          const permission = yield* Permission.Service
          const asked: string[] = []
          yield* autoReply(permission, asked, () => "once")

          const chat = yield* sessions.create({
            title: "Orchestrate parent",
            permission: [{ permission: "task", pattern: "*", action: "ask" }],
          })

          yield* llm.tool("orchestrate", { code: CODE, description: "fan out two" })
          yield* llm.text("child-alpha-raw")
          yield* llm.text("child-beta-raw")
          yield* llm.text("root summary")

          const result = yield* prompt.prompt({
            sessionID: chat.id,
            agent: "build",
            parts: [{ type: "text", text: "delegate this fan-out" }],
          })
          expect(result.info.role).toBe("assistant")

          const messages = yield* MessageV2.filterCompactedEffect(chat.id)
          const tool = toolPart(messages, "orchestrate")
          expect(tool).toBeDefined()
          if (!tool || tool.state.status !== "completed") throw new Error("orchestrate tool did not complete")

          // Curated return + logs are the only program output that reaches the parent.
          expect(tool.state.output).toContain("fanout complete 2")
          expect(tool.state.output).toContain('"total": 2')
          expect(tool.state.output).toContain('"ok": 2')

          // Child intermediate responses never enter the parent context.
          const parentText = messages.map(textOf).join("\n")
          expect(parentText).not.toContain("child-alpha-raw")
          expect(parentText).not.toContain("child-beta-raw")
          expect(tool.state.output).not.toContain("child-alpha-raw")
          expect(tool.state.output).not.toContain("child-beta-raw")
          expect(parentText).toContain("root summary")

          // Progress metadata records both children with their terminal status.
          const metadata = tool.state.metadata as
            | { agents?: { label: string; status: string }[]; logs?: string[] }
            | undefined
          const agents = metadata?.agents ?? []
          expect(agents.map((agent) => agent.label).sort()).toEqual(["alpha", "beta"])
          expect(agents.every((agent) => agent.status === "completed")).toBe(true)

          // orchestr.log lines ride the same metadata so the WebUI can stream them.
          expect(metadata?.logs).toContain("fanout complete 2")

          // One orchestrate approval plus one task approval per child.
          expect(asked.filter((name) => name === "orchestrate")).toHaveLength(1)
          expect(asked.filter((name) => name === "task")).toHaveLength(2)

          // Both children are real, persisted child sessions.
          expect(yield* sessions.children(chat.id)).toHaveLength(2)
        }),
        { git: true, config: (url) => testProviderConfig(url) },
      ),
    30_000,
  )

  it.live(
    "rejects the call without spawning children when the orchestrate approval is denied",
    () =>
      provideTmpdirServer(
        Effect.fnUntraced(function* ({ llm }) {
          const prompt = yield* SessionPrompt.Service
          const sessions = yield* Session.Service
          const permission = yield* Permission.Service
          const asked: string[] = []
          yield* autoReply(permission, asked, (name) => (name === "orchestrate" ? "reject" : "once"))

          const chat = yield* sessions.create({ title: "Orchestrate denied" })

          yield* llm.tool("orchestrate", { code: CODE, description: "denied fan-out" })

          yield* prompt.prompt({
            sessionID: chat.id,
            agent: "build",
            parts: [{ type: "text", text: "try to delegate" }],
          })

          const messages = yield* MessageV2.filterCompactedEffect(chat.id)
          const tool = toolPart(messages, "orchestrate")
          expect(tool?.state.status).toBe("error")
          if (tool?.state.status === "error") expect(tool.state.error).toContain("rejected")
          expect(asked).toEqual(["orchestrate"])
          expect(yield* sessions.children(chat.id)).toHaveLength(0)
        }),
        { git: true, config: (url) => testProviderConfig(url) },
      ),
    30_000,
  )
})

describe("orchestrate log tail", () => {
  test("keeps only the most recent lines", () => {
    const logs: string[] = []
    for (let index = 0; index < ORCHESTRATE_LOG_LIMIT + 5; index += 1) appendOrchestrateLog(logs, `line ${index}`)
    expect(logs).toHaveLength(ORCHESTRATE_LOG_LIMIT)
    expect(logs[0]).toBe("line 5")
    expect(logs.at(-1)).toBe(`line ${ORCHESTRATE_LOG_LIMIT + 4}`)
  })
})

function promptJsonExamples(text: string): unknown[] {
  return [...text.matchAll(/```json\n([\s\S]*?)\n```/g)].map((match) => JSON.parse(match[1]!))
}

describe("orchestrate parameters", () => {
  test("accepts real tool args with timeoutMs omitted", () => {
    const parsed = Schema.decodeUnknownSync(OrchestrateParameters)({
      code: "return 1",
      description: "no wall-clock budget",
    })
    expect(parsed.timeoutMs).toBeUndefined()
  })

  test("accepts 0 and negative timeoutMs values", () => {
    const zero = Schema.decodeUnknownSync(OrchestrateParameters)({
      code: "return 1",
      description: "zero budget",
      timeoutMs: 0,
    })
    expect(zero.timeoutMs).toBe(0)

    const negative = Schema.decodeUnknownSync(OrchestrateParameters)({
      code: "return 1",
      description: "negative budget",
      timeoutMs: -5,
    })
    expect(negative.timeoutMs).toBe(-5)
  })

  test("rejects an explicit null timeoutMs", () => {
    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(OrchestrateParameters)({
          code: "return 1",
          description: "null budget",
          timeoutMs: null,
        }),
      ),
    ).toBe(false)
  })

  test("keeps timeoutMs optional in the model-facing JSON schema", () => {
    const schema = toJsonSchema(OrchestrateParameters) as {
      properties?: Record<string, { type?: string; description?: string }>
      required?: string[]
    }
    const description = schema.properties?.timeoutMs?.description ?? ""
    expect(schema.properties?.timeoutMs?.type).toBe("number")
    expect(description).toMatch(/0[^.]{0,120}(unlimited|no global timer)/i)
    expect(description).toMatch(/negative[^.]{0,120}(unlimited|no global timer)/i)
    expect(description).toMatch(/positive[^.]{0,120}(budget|deadline)/i)
    expect(description).toMatch(/null[^.]{0,80}(reject|error)/i)
    expect(schema.required).toEqual(["code", "description"])
    expect(schema.required).not.toContain("timeoutMs")
  })

  test("description teaches the unlimited sentinel and decodes the fixed JSON template", () => {
    expect(ORCHESTRATE_DESCRIPTION).toMatch(/timeoutMs/)
    expect(ORCHESTRATE_DESCRIPTION).toMatch(/0[^.]{0,120}(unlimited|no global timer)/i)
    expect(ORCHESTRATE_DESCRIPTION).toMatch(/negative[^.]{0,120}(unlimited|no global timer)/i)
    expect(ORCHESTRATE_DESCRIPTION).toMatch(/positive[^.]{0,120}(budget|deadline)/i)
    expect(ORCHESTRATE_DESCRIPTION).toMatch(/null[^.]{0,80}(reject|error)/i)
    expect(ORCHESTRATE_DESCRIPTION).toMatch(/subagent[^.]{0,80}null/i)

    const examples = promptJsonExamples(ORCHESTRATE_DESCRIPTION)
    expect(examples.length).toBeGreaterThan(0)
    const parsed = examples.map((example) => Schema.decodeUnknownSync(OrchestrateParameters)(example))
    expect(parsed.some((entry) => entry.timeoutMs === 0 && entry.maxTotalAgents === undefined)).toBe(true)
    expect(ORCHESTRATE_DESCRIPTION).toContain("Omit `maxTotalAgents` for unlimited dispatches")
    expect(ORCHESTRATE_DESCRIPTION).not.toContain("default 64, hard cap 256")
  })

  test("routes single-layer work to task, homogeneous batches to chimera_swarm, and complex programs to orchestrate", () => {
    expect(ORCHESTRATE_DESCRIPTION).toContain(
      "single-layer one-off research, implementation, review, or verification axis",
    )
    expect(ORCHESTRATE_DESCRIPTION).toContain("use `task`")
    expect(ORCHESTRATE_DESCRIPTION).toContain("homogeneous single-layer bounded fan-out over one prompt shape")
    expect(ORCHESTRATE_DESCRIPTION).toContain("use `chimera_swarm` with explicit `items` + `prompt_template`")
    expect(ORCHESTRATE_DESCRIPTION).toContain("multi-stage pipeline")
    expect(ORCHESTRATE_DESCRIPTION).toContain(
      "single-agent program is justified only when the program's own capabilities are needed",
    )
    expect(ORCHESTRATE_DESCRIPTION).toContain("plan the whole program up front")
    expect(ORCHESTRATE_DESCRIPTION).toContain("Prefer `background: true` for any program")
    expect(ORCHESTRATE_DESCRIPTION).toContain("Never block the session with sleep, polling, or busy-waiting")
    expect(ORCHESTRATE_DESCRIPTION).not.toContain("default execution surface")
    expect(ORCHESTRATE_DESCRIPTION).not.toContain("Every substantive task")
  })

  test("resolves maxConcurrent to the default 16 when omitted", () => {
    expect(resolveMaxConcurrent(undefined)).toBe(16)
  })

  test("passes through a model-set maxConcurrent window", () => {
    expect(resolveMaxConcurrent(32)).toBe(32)
  })

  test("clamps maxConcurrent to the protocol pending-call ceiling", () => {
    expect(resolveMaxConcurrent(500)).toBe(128)
  })

  test("treats non-positive maxConcurrent as the default 16", () => {
    expect(resolveMaxConcurrent(0)).toBe(16)
    expect(resolveMaxConcurrent(-3)).toBe(16)
  })

  test("keeps maxConcurrent optional in the model-facing JSON schema", () => {
    const schema = toJsonSchema(OrchestrateParameters) as {
      properties?: Record<string, { type?: string; description?: string }>
      required?: string[]
    }
    const description = schema.properties?.maxConcurrent?.description ?? ""
    expect(schema.properties?.maxConcurrent?.type).toBe("number")
    expect(description).toMatch(/default 16/i)
    expect(description).toMatch(/clamped to 128/i)
    expect(schema.required).not.toContain("maxConcurrent")

    const omitted = Schema.decodeUnknownSync(OrchestrateParameters)({
      code: "return 1",
      description: "default window",
    })
    expect(omitted.maxConcurrent).toBeUndefined()
    const custom = Schema.decodeUnknownSync(OrchestrateParameters)({
      code: "return 1",
      description: "custom window",
      maxConcurrent: 32,
    })
    expect(custom.maxConcurrent).toBe(32)
  })
})
