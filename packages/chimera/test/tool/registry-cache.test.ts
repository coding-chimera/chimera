import { afterEach, describe, expect, test } from "bun:test"
import path from "path"
import { Deferred, Effect, Fiber, Layer } from "effect"
import * as Scope from "effect/Scope"
import * as TestClock from "effect/testing/TestClock"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { ToolRegistry } from "@/tool/registry"
import { BrowserRuntime } from "@/browser/runtime"
import { disposeAllInstances, provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { TestConfig } from "../fixture/config"
import { Config } from "@/config/config"
import { ConfigSubagentRouting } from "@/config/subagent-routing"
import { AppFileSystem } from "@opencode-ai/core/filesystem"
import { Plugin } from "@/plugin"
import { Question } from "@/question"
import { Todo } from "@/session/todo"
import { WorkBrief } from "@/session/work-brief"
import { Goal } from "@/session/goal"
import { ToolSearch } from "@/session/tool-search"
import { Skill } from "@/skill"
import { Agent } from "@/agent/agent"
import { Session } from "@/session/session"
import { Provider } from "@/provider/provider"
import { LSP } from "@/lsp/lsp"
import { Ledger } from "@/lsp/ledger"
import { Instruction } from "@/session/instruction"
import { Bus } from "@/bus"
import { FetchHttpClient } from "effect/unstable/http"
import { Format } from "@/format"
import { Ripgrep } from "@/file/ripgrep"
import * as Truncate from "@/tool/truncate"
import { InstanceState } from "@/effect/instance-state"
import { ProviderID, ModelID } from "@/provider/schema"
import { Auth } from "@/auth"
import { MemoryManagement } from "@/memory/management"
import { DelegationLimiter } from "../../src/agent/delegation-limiter"
import { Parameters as TaskParameters, TaskTool } from "@/tool/task"
import { toJsonSchema } from "@/util/effect-zod"

const node = CrossSpawnSpawner.defaultLayer
// Production `Config.get` returns a stable per-instance object; mirror that so
// the registry cache is exercised the same way it is in a running session.
let testConfig: Config.Info = {}
const configLayer = TestConfig.layer({
  get: () => Effect.succeed(testConfig),
  directories: () => InstanceState.directory.pipe(Effect.map((dir) => [path.join(dir, ".chimera")])),
})
let authAllCount = 0
// Test-only injection points for the describeTask single-flight regressions:
// a one-shot defect, and a gate that holds the build open while the test
// interrupts the owner fiber.
let authAllFailOnce = false
let authAllGate: Deferred.Deferred<void> | undefined
let authAllStarted: Deferred.Deferred<void> | undefined
const authLayer = Layer.mock(Auth.Service)({
  get: () => Effect.succeed(undefined),
  all: () =>
    Effect.suspend(() => {
      authAllCount += 1
      if (authAllFailOnce) {
        authAllFailOnce = false
        return Effect.die(new Error("transient auth outage"))
      }
      if (authAllGate) {
        if (authAllStarted) Deferred.doneUnsafe(authAllStarted, Effect.void)
        return Effect.as(Deferred.await(authAllGate), {})
      }
      return Effect.succeed({})
    }),
  revision: () => Effect.succeed(0),
  set: () => Effect.void,
  remove: () => Effect.void,
})

// In-memory routing state so the test can bump its revision and prove that
// describeTask invalidation is revision-driven, not clock-driven.
let routingRevision = 0
let routingFailOnce = false
const routingLayer = Layer.mock(ConfigSubagentRouting.Service)({
  get: () =>
    Effect.suspend(() => {
      if (routingFailOnce) {
        routingFailOnce = false
        return Effect.fail(new ConfigSubagentRouting.StateFileError({ operation: "read", detail: "transient" }))
      }
      return Effect.succeed({ ...ConfigSubagentRouting.empty(), revision: routingRevision })
    }),
  prefer: () => Effect.die("unused"),
  suppress: () => Effect.die("unused"),
  recordDelegation: () => Effect.die("unused"),
})

const registryLayer = Layer.provide(
  ToolRegistry.layer.pipe(
    Layer.provide(Layer.mergeAll(configLayer, routingLayer, DelegationLimiter.defaultLayer)),
    Layer.provide(authLayer),
    Layer.provide(Plugin.defaultLayer),
    Layer.provide(Question.defaultLayer),
    Layer.provide(Todo.defaultLayer),
    Layer.provide(Layer.mergeAll(WorkBrief.defaultLayer, Goal.defaultLayer, ToolSearch.defaultLayer)),
    Layer.provide(Skill.defaultLayer),
    Layer.provide(Agent.defaultLayer),
    Layer.provide(Session.defaultLayer),
    Layer.provide(Provider.defaultLayer),
    Layer.provide(Layer.mergeAll(LSP.defaultLayer, Ledger.defaultLayer)),
    Layer.provide(Instruction.defaultLayer),
    Layer.provide(AppFileSystem.defaultLayer),
    Layer.provide(Bus.layer),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Format.defaultLayer),
    Layer.provide(node),
    Layer.provide(BrowserRuntime.defaultLayer),
    Layer.provide(Ripgrep.defaultLayer),
    Layer.provide(Truncate.defaultLayer),
  ),
  MemoryManagement.defaultLayer,
)

const it = testEffect(Layer.mergeAll(registryLayer, node))

afterEach(async () => {
  authAllFailOnce = false
  authAllGate = undefined
  authAllStarted = undefined
  routingFailOnce = false
  await disposeAllInstances()
})

const buildAgent = (permission: Agent.Info["permission"] = [{ permission: "task", pattern: "*", action: "allow" }]) => ({
  name: "build",
  mode: "primary" as const,
  permission,
  options: {},
})

describe("tool.registry caching", () => {
  it.instance("reuses the tool list for repeated calls with the same config", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const agent = buildAgent()
      const input = {
        providerID: ProviderID.make("test"),
        modelID: ModelID.make("test-model"),
        agent,
      }

      const first = yield* registry.tools(input)
      const second = yield* registry.tools(input)

      expect(second).toBe(first)
      expect(second[0]).toBe(first[0])
      expect(second.map((tool) => tool.id)).toEqual(first.map((tool) => tool.id))
    }),
  )

  it.instance("recomputes the tool list when the agent permission changes", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const model = { providerID: ProviderID.make("test"), modelID: ModelID.make("test-model") }

      const first = yield* registry.tools({ ...model, agent: buildAgent() })
      const second = yield* registry.tools({
        ...model,
        agent: buildAgent([{ permission: "task", pattern: "*", action: "deny" }]),
      })

      expect(second).not.toBe(first)
    }),
  )

  it.instance("recomputes the tool list when the config instance changes", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const agent = buildAgent()
      const input = {
        providerID: ProviderID.make("test"),
        modelID: ModelID.make("test-model"),
        agent,
      }

      const first = yield* registry.tools(input)
      const previous = testConfig
      testConfig = {}
      const second = yield* registry.tools(input)
      testConfig = previous

      expect(second).not.toBe(first)
    }),
  )

  it.instance("reuses the task description across repeated task/swarm/orchestrate tool lookups", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const agent = buildAgent()
      const model = { providerID: ProviderID.make("test"), modelID: ModelID.make("test-model") }

      const first = yield* registry.tools({ ...model, agent })
      const task = first.find((tool) => tool.id === TaskTool.id)
      const swarm = first.find((tool) => tool.id === "chimera_swarm")
      const orchestrate = first.find((tool) => tool.id === "orchestrate")

      expect(task).toBeDefined()
      expect(swarm).toBeDefined()
      expect(orchestrate).toBeDefined()
      // Each task-like tool appends the same shared describeTask output.
      const suffix = (description: string) => description.slice(description.indexOf("Available agent types"))
      expect(suffix(task!.description)).toBe(suffix(swarm!.description))
      expect(suffix(task!.description)).toBe(suffix(orchestrate!.description))
    }),
  )

  it.instance("computes the task description once for concurrent tool lookups", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const agent = buildAgent()
      const input = { providerID: ProviderID.make("test"), modelID: ModelID.make("test-model"), agent }

      authAllCount = 0
      yield* Effect.all(
        Array.from({ length: 4 }, () => registry.tools(input)),
        { concurrency: "unbounded" },
      )

      // Four concurrent lookups each call describeTask three times, but the
      // shared in-flight computation runs the scheduling view only once.
      expect(authAllCount).toBe(1)
    }),
  )

  it.effect("does not rebuild the task description when only the clock advances", () =>
    provideTmpdirInstance((_dir) =>
      Effect.gen(function* () {
        const registry = yield* ToolRegistry.Service
        const agent = buildAgent()
        const input = { providerID: ProviderID.make("test"), modelID: ModelID.make("test-model"), agent }

        authAllCount = 0
        routingRevision = 0
        const first = yield* registry.tools(input)
        const builds = authAllCount

        yield* TestClock.adjust("31 seconds")
        const second = yield* registry.tools(input)

        expect(second).toBe(first)
        expect(authAllCount).toBe(builds)
      }),
    ),
  )

  it.instance("recomputes the task description when the routing revision bumps", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const agent = buildAgent()
      const input = { providerID: ProviderID.make("test"), modelID: ModelID.make("test-model"), agent }

      authAllCount = 0
      routingRevision = 0
      const first = yield* registry.tools(input)
      const builds = authAllCount

      routingRevision += 1
      const second = yield* registry.tools(input)

      expect(second).not.toBe(first)
      expect(authAllCount).toBe(builds + 1)
      expect(second.map((tool) => tool.description)).toEqual(first.map((tool) => tool.description))
    }),
  )

  it.instance("recomputes the task description after a transient build failure", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const agent = buildAgent()
      const input = { providerID: ProviderID.make("test"), modelID: ModelID.make("test-model"), agent }

      authAllCount = 0
      routingRevision = 0
      authAllFailOnce = true
      const first = yield* Effect.exit(registry.tools(input))
      expect(first._tag).toBe("Failure")
      expect(authAllCount).toBe(1)

      // The failed build must not poison the cache slot: the next lookup
      // recomputes and succeeds instead of replaying the failure.
      const second = yield* registry.tools(input)
      expect(authAllCount).toBe(2)
      const task = second.find((tool) => tool.id === TaskTool.id)
      expect(task?.description).toContain("Available agent types")
    }),
  )

  it.instance("owner interruption does not cancel concurrent awaiters", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const agent = buildAgent()
      const input = { providerID: ProviderID.make("test"), modelID: ModelID.make("test-model"), agent }
      const scope = yield* Scope.Scope

      authAllCount = 0
      routingRevision = 0
      const gate = Deferred.makeUnsafe<void>()
      const started = Deferred.makeUnsafe<void>()
      authAllGate = gate
      authAllStarted = started

      // Owner claims the slot and blocks inside the build (uninterruptible).
      const owner = yield* Effect.forkIn(scope)(registry.tools(input))
      yield* Deferred.await(started)

      // A concurrent lookup shares the in-flight build.
      const awaiter = yield* Effect.forkIn(scope)(registry.tools(input))

      // Cancel the owner while the build is still in flight. interruptUnsafe
      // registers the cancellation synchronously without blocking on the
      // owner's uninterruptible region (Fiber.interrupt would await it).
      const interruptorId = yield* Effect.fiberId
      owner.interruptUnsafe(interruptorId)

      // Let the build finish; the awaiter must complete, not inherit the cancel.
      Deferred.doneUnsafe(gate, Effect.void)
      const result = yield* Fiber.join(awaiter)
      expect(authAllCount).toBe(1)
      const task = result.find((tool) => tool.id === TaskTool.id)
      expect(task?.description).toContain("Available agent types")

      const ownerExit = yield* Effect.exit(Fiber.join(owner))
      expect(ownerExit._tag).toBe("Failure")
    }),
  )

  it.instance("holds the routing revision across a transient state read failure", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const agent = buildAgent()
      const input = { providerID: ProviderID.make("test"), modelID: ModelID.make("test-model"), agent }

      authAllCount = 0
      routingRevision = 3
      const first = yield* registry.tools(input)
      const builds = authAllCount

      // A transient routing read failure must not collapse the revision to 0
      // and force a rebuild; the cached disclosure is reused.
      routingFailOnce = true
      const second = yield* registry.tools(input)

      expect(second).toBe(first)
      expect(authAllCount).toBe(builds)
      routingRevision = 0
    }),
  )
})

describe("toJsonSchema caching", () => {
  test("returns the same JSON Schema reference for the same parameter schema", () => {
    const first = toJsonSchema(TaskParameters)
    const second = toJsonSchema(TaskParameters)

    expect(second).toBe(first)
    expect(JSON.stringify(second)).toBe(JSON.stringify(first))
  })

  test("keeps wire bytes stable while memoizing", () => {
    const cached = toJsonSchema(TaskParameters)
    // A structurally identical derivation must match the memoized bytes.
    expect(JSON.parse(JSON.stringify(cached))).toEqual(JSON.parse(JSON.stringify(toJsonSchema(TaskParameters))))
  })
})