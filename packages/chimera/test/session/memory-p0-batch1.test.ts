import { describe, expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { Auth } from "@/auth"
import { ModelTelemetry } from "@/agent/model-telemetry"
import { SubagentModelCatalog } from "@/agent/subagent-model-catalog"
import { resolveArchetypes, DEFAULT_ARCHETYPES, DEFAULT_POLICY } from "@/agent/subagent-model-scheduling"
import { SubagentModelSchedulingRuntime } from "@/agent/subagent-model-scheduling-runtime"
import { Config } from "@/config/config"
import { ConfigSubagentRouting } from "@/config/subagent-routing"
import { routeTable } from "@/graph/resolution/frameworks/expo-router"
import type { Node } from "@/graph/types"
import type { ResolutionContext } from "@/graph/resolution/types"
import { ProjectID } from "@/project/schema"
import { Provider } from "@/provider/provider"
import type { ProviderID } from "@/provider/schema"
import { READ_DEDUP_MAX_ANCHORS, READ_DEDUP_MAX_SESSIONS, __readDedupForTests } from "@/tool/read"
import { testEffect } from "../lib/effect"

const schedulingProviders = {
  "test-provider": {
    id: "test-provider",
    name: "Test Provider",
    source: "config",
    env: [],
    options: {},
    models: {
      "deepseek-v4.1-flash": {
        id: "deepseek-v4.1-flash",
        providerID: "test-provider",
        name: "deepseek-v4.1-flash",
        api: { id: "deepseek-v4.1-flash", url: "", npm: "@ai-sdk/openai" },
        capabilities: {
          temperature: true,
          reasoning: false,
          attachment: false,
          toolcall: true,
          input: { text: true, audio: false, image: false, video: false, pdf: false },
          output: { text: true, audio: false, image: false, video: false, pdf: false },
          interleaved: false,
        },
        cost: { input: 0.2, output: 0.4, cache: { read: 0.05, write: 0.1 } },
        limit: { context: 128000, output: 8192 },
        status: "active",
        options: {},
        headers: {},
        release_date: "2026-01-01",
        variants: {},
      },
    },
  },
} as unknown as Record<ProviderID, Provider.Info>
const schedulingAuths = {} as Record<string, Auth.Info>

const schedulingLayer = Layer.mergeAll(
  Config.defaultLayer,
  Layer.mock(Provider.Service)({ list: () => Effect.succeed(schedulingProviders) }),
  Layer.mock(Auth.Service)({ all: () => Effect.succeed(schedulingAuths) }),
  Layer.mock(ConfigSubagentRouting.Service)({ get: () => Effect.succeed(ConfigSubagentRouting.empty()) }),
)

const itScheduling = testEffect(schedulingLayer)

describe("P0 batch 1 regression guards", () => {
  test("ReadTool readDedup caps sessions at READ_DEDUP_MAX_SESSIONS and preserves keepSessionID", () => {
    const sessions = new Map<string, ReturnType<typeof __readDedupForTests.makeReadDedupWindow>>()
    const span = {
      ref: "readref://a.ts@deadbeef#L1-L1",
      filepath: "a.ts",
      start: 1,
      end: 1,
      contentHash: "sha256:deadbeef",
    }

    for (let i = 0; i < READ_DEDUP_MAX_SESSIONS + 10; i++) {
      const id = `ses_${i}`
      const win = __readDedupForTests.makeReadDedupWindow("initial")
      __readDedupForTests.addAnchor(win, "/tmp/a.ts", 1, "aa", span)
      sessions.set(id, win)
      __readDedupForTests.pruneReadDedupState({ sessions }, id)
    }

    expect(sessions.size).toBe(READ_DEDUP_MAX_SESSIONS)
    expect(sessions.has("ses_0")).toBe(false)
    expect(sessions.has(`ses_${READ_DEDUP_MAX_SESSIONS + 9}`)).toBe(true)

    // Anchor cap eviction: keep the active session even when older sessions push total past READ_DEDUP_MAX_ANCHORS.
    const heavy = __readDedupForTests.makeReadDedupWindow("initial")
    heavy.anchorCount = READ_DEDUP_MAX_ANCHORS
    sessions.set("ses_heavy", heavy)
    const active = __readDedupForTests.makeReadDedupWindow("initial")
    active.anchorCount = 10
    sessions.set("ses_active", active)
    __readDedupForTests.pruneReadDedupState({ sessions }, "ses_active")

    const totalAnchors = [...sessions.values()].reduce((sum, w) => sum + w.anchorCount, 0)
    expect(totalAnchors).toBeLessThanOrEqual(READ_DEDUP_MAX_ANCHORS)
    expect(sessions.has("ses_active")).toBe(true)
  })

  test("expo-router routeTable WeakMap reuses cached table by node array identity", () => {
    const nodesA: Node[] = [
      {
        id: "route_a",
        kind: "route",
        name: "/alpha",
        qualifiedName: "/alpha",
        filePath: "app/alpha.tsx",
        language: "tsx",
        startLine: 1,
        endLine: 1,
        startColumn: 0,
        endColumn: 1,
        isExported: true,
        updatedAt: 1,
      },
    ]
    const nodesB: Node[] = [...nodesA]

    const ctxA = {
      getProjectRoot: () => "/tmp/expo-a",
      getNodesByKind: () => nodesA,
    } as unknown as ResolutionContext
    const ctxB = {
      getProjectRoot: () => "/tmp/expo-b",
      getNodesByKind: () => nodesB,
    } as unknown as ResolutionContext

    const t1 = routeTable(ctxA)
    const t2 = routeTable(ctxA)
    const t3 = routeTable(ctxB)
    expect(t2).toBe(t1)
    expect(t3).not.toBe(t1)
  })

  itScheduling.instance(
    "SubagentModelSchedulingRuntime caches currentSnapshot across identical revisions and invalidates on ModelTelemetry.bumpRevision",
    () =>
      Effect.gen(function* () {
        const runtime = yield* SubagentModelSchedulingRuntime.make
        const input = { ruleset: [], projectID: ProjectID.make("p0-cache-test") }
        const first = yield* runtime.currentSnapshot(input)
        const second = yield* runtime.currentSnapshot(input)
        expect(second).toBe(first)

        ModelTelemetry.bumpRevision()
        const third = yield* runtime.currentSnapshot(input)
        expect(third).not.toBe(first)
        expect(third.catalog.routes.length).toBe(first.catalog.routes.length)
      }),
  )
})
