import { afterEach, describe, expect, test } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Cause, Effect, Exit, Layer } from "effect"
import { Bus } from "@/bus"
import { Chimera } from "@/chimera"
import { ReadOnlyPool } from "@/chimera/read-only-pool"
import { ChimeraPromptContext } from "@/chimera/prompt-context"
import type { ProjectGraphState } from "@/chimera"
import { databaseStorePath, readActiveEditIntentClaims, readAuditRuns, readEditIntentWaiters, readPredesignRuns, registerEditIntentClaims, registerEditIntentWaiter } from "@/chimera/store"
import { SessionToolMetadata } from "@/chimera/session-tool-metadata"
import { CodeGraph, DatabaseConnection, getDatabasePath } from "@/graph"
import type { Node as CodeGraphNode } from "@/graph"
import { createDatabase } from "@/graph/db/sqlite-adapter"
import { CURRENT_SCHEMA_VERSION, getCurrentVersion } from "@/graph/db/migrations"
import { Agent } from "@/agent/agent"
import { ModelTelemetry } from "@/agent/model-telemetry"
import { InstanceState } from "@/effect/instance-state"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { MessageID, SessionID } from "@/contracts/session-ids"
import {
  ChimeraAuditRecentTool,
  ChimeraAuditTool,
  ChimeraFileSymbolsTool,
  ChimeraInitGraphTool,
  ChimeraOracleGetTool,
  ChimeraOracleRecentTool,
  ChimeraObligationClaimTool,
  ChimeraObligationResolveTool,
  ChimeraObligationsListTool,
  ChimeraObligationsSyncTool,
  ChimeraPredesignTool,
  ChimeraSearchTool,
  ChimeraStatusTool,
  enrichQueryOutput,
  isSentenceLikeQuery,
} from "@/tool/chimera"
import { Tool } from "@/tool/tool"
import { Truncate } from "@/tool/truncate"
import { disposeAllInstances, provideTmpdirInstance, TestInstance, tmpdir } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import type { Session } from "@/session/session"

const ctx = {
  sessionID: SessionID.make("ses_test-chimera-session"),
  messageID: MessageID.make("msg_test-chimera-message"),
  callID: "call_chimera",
  agent: "build",
  abort: AbortSignal.any([]),
  messages: [],
  metadata: () => Effect.void,
  ask: () => Effect.void,
}

// render() now takes an explicit Session.Interface; these tests exercise only
// the provenance/oracle sections, where the messages reader is never consulted
// (the discovery hint needs >=4 text-tool parts to fire).
const stubSessions = { messages: () => Effect.succeed([]) } as unknown as Session.Interface

const it = testEffect(Layer.mergeAll(Bus.layer, Agent.defaultLayer, Truncate.defaultLayer, ChimeraPromptContext.layer))

describe("isSentenceLikeQuery", () => {
  test("flags whole-prompt natural-language queries", () => {
    expect(isSentenceLikeQuery("access level extraction default visibility")).toBe(true)
    expect(isSentenceLikeQuery("make the indexer report a meaningful default")).toBe(true)
    // G-round bench gap: a 3-word lowercase query returned 15 cross-package noise hits.
    expect(isSentenceLikeQuery("visibility extractor lang")).toBe(true)
  })

  test("keeps identifier, path, filter, and short concept queries untouched", () => {
    expect(isSentenceLikeQuery("system prompt")).toBe(false)
    expect(isSentenceLikeQuery("getVisibility hook contract")).toBe(false)
    expect(isSentenceLikeQuery("kind:function name:send transport")).toBe(false)
    expect(isSentenceLikeQuery("packages/chimera/src/graph/extraction/tree-sitter.ts visibility default")).toBe(false)
    expect(isSentenceLikeQuery("resolveMethodOnType(capitalized, methodName, ref, context)")).toBe(false)
  })
})

afterEach(async () => {
  await disposeAllInstances()
})

const runStatus = Effect.fn("ChimeraToolTest.runStatus")(function* (
  args: Tool.InferParameters<typeof ChimeraStatusTool>,
  next: Tool.Context = ctx,
) {
  const info = yield* ChimeraStatusTool
  const tool = yield* info.init()
  return yield* tool.execute(args, next)
})

const runInitGraph = Effect.fn("ChimeraToolTest.runInitGraph")(function* (
  args: Tool.InferParameters<typeof ChimeraInitGraphTool>,
  next: Tool.Context = ctx,
) {
  const info = yield* ChimeraInitGraphTool
  const tool = yield* info.init()
  return yield* tool.execute(args, next)
})

const runSearch = Effect.fn("ChimeraToolTest.runSearch")(function* (
  args: Tool.InferParameters<typeof ChimeraSearchTool>,
  next: Tool.Context = ctx,
) {
  const info = yield* ChimeraSearchTool
  const tool = yield* info.init()
  return yield* tool.execute(args, next)
})

const initGraph = Effect.fn("ChimeraToolTest.initGraph")(function* () {
  return yield* Chimera.initProjectGraph({ watch: false })
})

const runFileSymbols = Effect.fn("ChimeraToolTest.runFileSymbols")(function* (
  args: Tool.InferParameters<typeof ChimeraFileSymbolsTool>,
  next: Tool.Context = ctx,
) {
  const info = yield* ChimeraFileSymbolsTool
  const tool = yield* info.init()
  return yield* tool.execute(args, next)
})

const runPredesign = Effect.fn("ChimeraToolTest.runPredesign")(function* (
  args: Tool.InferParameters<typeof ChimeraPredesignTool>,
  next: Tool.Context = ctx,
) {
  const info = yield* ChimeraPredesignTool
  const tool = yield* info.init()
  return yield* tool.execute(args, next)
})

const runAudit = Effect.fn("ChimeraToolTest.runAudit")(function* (
  args: Tool.InferParameters<typeof ChimeraAuditTool>,
  next: Tool.Context = ctx,
) {
  const info = yield* ChimeraAuditTool
  const tool = yield* info.init()
  return yield* tool.execute(args, next)
})

const runAuditRecent = Effect.fn("ChimeraToolTest.runAuditRecent")(function* (
  args: Tool.InferParameters<typeof ChimeraAuditRecentTool>,
  next: Tool.Context = ctx,
) {
  const info = yield* ChimeraAuditRecentTool
  const tool = yield* info.init()
  return yield* tool.execute(args, next)
})

const runOracleRecent = Effect.fn("ChimeraToolTest.runOracleRecent")(function* (
  args: Tool.InferParameters<typeof ChimeraOracleRecentTool>,
  next: Tool.Context = ctx,
) {
  const info = yield* ChimeraOracleRecentTool
  const tool = yield* info.init()
  return yield* tool.execute(args, next)
})

const runOracleGet = Effect.fn("ChimeraToolTest.runOracleGet")(function* (
  args: Tool.InferParameters<typeof ChimeraOracleGetTool>,
  next: Tool.Context = ctx,
) {
  const info = yield* ChimeraOracleGetTool
  const tool = yield* info.init()
  return yield* tool.execute(args, next)
})

const runObligationsSync = Effect.fn("ChimeraToolTest.runObligationsSync")(function* (
  args: Tool.InferParameters<typeof ChimeraObligationsSyncTool>,
  next: Tool.Context = ctx,
) {
  const info = yield* ChimeraObligationsSyncTool
  const tool = yield* info.init()
  return yield* tool.execute(args, next)
})

const runObligationsList = Effect.fn("ChimeraToolTest.runObligationsList")(function* (
  args: Tool.InferParameters<typeof ChimeraObligationsListTool>,
  next: Tool.Context = ctx,
) {
  const info = yield* ChimeraObligationsListTool
  const tool = yield* info.init()
  return yield* tool.execute(args, next)
})

const runObligationClaim = Effect.fn("ChimeraToolTest.runObligationClaim")(function* (
  args: Tool.InferParameters<typeof ChimeraObligationClaimTool>,
  next: Tool.Context = ctx,
) {
  const info = yield* ChimeraObligationClaimTool
  const tool = yield* info.init()
  return yield* tool.execute(args, next)
})

const runObligationResolve = Effect.fn("ChimeraToolTest.runObligationResolve")(function* (
  args: Tool.InferParameters<typeof ChimeraObligationResolveTool>,
  next: Tool.Context = ctx,
) {
  const info = yield* ChimeraObligationResolveTool
  const tool = yield* info.init()
  return yield* tool.execute(args, next)
})

const trackWrite = Effect.fn("ChimeraToolTest.trackWrite")(function* (input: {
  filePath: string
  content: string
  patch: string
  callID: string
  init?: boolean
}) {
  if (input.init !== false) yield* initGraph()
  yield* Chimera.trackToolMutation(
    {
      toolID: "write",
      ctx: { ...ctx, callID: input.callID },
      files: [input.filePath],
      metadata: {
        exists: true,
        filePath: input.filePath,
        diff: input.patch,
      },
    },
    Effect.promise(() => fs.writeFile(input.filePath, input.content)),
  )
})

const downgradeGraphSchema = (root: string, version = 6) => {
  const raw = createDatabase(getDatabasePath(root))
  try {
    raw.db.exec("DELETE FROM schema_versions")
    raw.db.prepare("INSERT INTO schema_versions (version, applied_at, description) VALUES (?, ?, ?)").run(version, Date.now(), "test downgrade")
  } finally {
    raw.db.close()
  }
}

const graphSchemaVersion = (root: string) => {
  const raw = createDatabase(getDatabasePath(root))
  try {
    return getCurrentVersion(raw.db)
  } finally {
    raw.db.close()
  }
}

describe("tool.chimera", () => {
  it.instance("documents CodePlan atomic label glossary for audit workflows", () =>
    Effect.gen(function* () {
      const audit = yield* ChimeraAuditTool.pipe(Effect.flatMap((info) => info.init()))
      const auditRecent = yield* ChimeraAuditRecentTool.pipe(Effect.flatMap((info) => info.init()))
      const obligationsSync = yield* ChimeraObligationsSyncTool.pipe(Effect.flatMap((info) => info.init()))

      expect(audit.description).toContain("CodePlan atomic label glossary")
      expect(audit.description).toContain("`MMS` modified method signature")
      expect(audit.description).toContain("`MMB` modified method body")
      expect(audit.description).toContain("`DI` deleted import/using statement")

      for (const description of [auditRecent.description, obligationsSync.description]) {
        expect(description).toContain("See chimera_audit description for the CodePlan atomic label glossary")
        expect(description).not.toContain("`MMB` modified method body")
      }
    }),
  )
  it.instance("reports uninitialized status without creating graph data", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() => fs.writeFile(path.join(test.directory, "tracked.ts"), "export const tracked = 1\n"))

      const result = yield* runStatus({ refresh: true })

      expect(result.title).toBe("Chimera status")
      expect(result.output).toContain("Chimera graph surface is not initialized.")
      expect(result.metadata.initialized).toBe(false)
      expect(result.metadata.dataRootStatus).toBe("uninitialized")
      expect(yield* Effect.promise(() => Bun.file(path.join(test.directory, ".chimera")).exists())).toBe(false)
    }),
  )

  it.instance("initializes graph via chimera_init_graph tool", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() => fs.writeFile(path.join(test.directory, "tracked.ts"), "export const tracked = 1\n"))

      const result = yield* runInitGraph({ refresh: true })

      expect(result.title).toBe("Chimera init graph")
      expect(result.output).toContain("Chimera graph initialized.")
      expect(result.metadata.initialized).toBe(true)
      expect(result.metadata.revision).toEqual(expect.any(String))
      expect(result.metadata.fileCount).toBeGreaterThan(0)
      expect(result.metadata.nodeCount).toBeGreaterThan(0)

      const status = yield* runStatus({ refresh: false })
      expect(status.metadata.initialized).toBe(true)
      expect(yield* Effect.promise(() => fs.stat(path.join(test.directory, ".chimera", "codegraph.db")))).toBeTruthy()
    }),
  )

  it.instance("runs tool mutations without initializing graph data", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const filePath = path.join(test.directory, "mutation.ts")
      const content = "export const mutation = 1\n"

      yield* trackWrite({
        filePath,
        content,
        callID: "call_chimera_mutation_without_init",
        init: false,
        patch: `--- mutation.ts
+++ mutation.ts
@@ -0,0 +1,1 @@
+export const mutation = 1
`,
      })

      expect(yield* Effect.promise(() => Bun.file(filePath).text())).toBe(content)
      expect(yield* Effect.promise(() => Bun.file(path.join(test.directory, ".chimera", "codegraph.db")).exists())).toBe(false)
      expect(yield* Effect.promise(() => Bun.file(path.join(test.directory, ".codegraph", "codegraph.db")).exists())).toBe(false)
    }),
  )

  it.instance("reports ready status after explicit graph init", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() => fs.writeFile(path.join(test.directory, "tracked.ts"), "export const tracked = 1\n"))
      yield* initGraph()

      const result = yield* runStatus({ refresh: true })

      expect(result.title).toBe("Chimera status")
      expect(result.output).toContain("Chimera graph surface is ready.")
      expect(result.output).toContain("Pending obligations: 0")
      expect(result.metadata.initialized).toBe(true)
      expect(result.metadata.snapshot?.fileCount).toBeGreaterThan(0)
      expect(result.metadata.snapshot?.nodeCount).toBeGreaterThan(0)
      expect(result.metadata.snapshot?.revision).toEqual(expect.any(String))
      expect(result.metadata.pendingObligations).toBe(0)
      expect(result.metadata.dataRootStatus).toBe("current")

      const marker = yield* Effect.promise(() => fs.stat(path.join(test.directory, ".chimera", "codegraph.db")))
      expect(marker.isFile()).toBe(true)
      expect(yield* Effect.promise(() => Bun.file(path.join(test.directory, ".codegraph", "codegraph.db")).exists())).toBe(false)
    }),
  )


  it.instance("stays strictly read-only: default and refresh: true both leave status unsynced", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() => fs.writeFile(path.join(test.directory, "tracked.ts"), "export const tracked = 1\n"))
      yield* Effect.promise(() => Bun.$`git add tracked.ts && git commit -q -m baseline`.cwd(test.directory))
      yield* initGraph()

      const before = (yield* runStatus({})).metadata.snapshot?.nodeCount ?? 0

      // A modified tracked file is never picked up, whether or not refresh is set.
      yield* Effect.promise(() => fs.writeFile(path.join(test.directory, "tracked.ts"), "export const tracked = 1\nexport function lateStatusSymbol() { return 1 }\n"))

      const unsynced = yield* runStatus({})
      expect(unsynced.metadata.snapshot?.nodeCount).toBe(before)

      const requested = yield* runStatus({ refresh: true })
      expect(requested.metadata.snapshot?.nodeCount).toBe(before)
    }),
    { git: true },
  )

  it.instance("stays strictly read-only: refresh: true does not sync search", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() => fs.writeFile(path.join(test.directory, "tracked.ts"), "export const tracked = 1\n"))
      yield* Effect.promise(() => Bun.$`git add tracked.ts && git commit -q -m baseline`.cwd(test.directory))
      yield* initGraph()

      yield* Effect.promise(() => fs.writeFile(path.join(test.directory, "tracked.ts"), "export const tracked = 1\nexport function lateSearchSymbol() { return 1 }\n"))

      const unsynced = yield* runSearch({ query: "lateSearchSymbol" })
      expect(unsynced.metadata.results).toHaveLength(0)

      const requested = yield* runSearch({ query: "lateSearchSymbol", refresh: true })
      expect(requested.metadata.results).toHaveLength(0)
    }),
    { git: true },
  )

  it.instance("reports a pending migration without applying it even when status gets refresh: true", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() => fs.writeFile(path.join(test.directory, "tracked.ts"), "export const tracked = 1\n"))
      yield* initGraph()
      yield* Effect.sync(() => downgradeGraphSchema(test.directory))

      const status = yield* runStatus({ refresh: true })
      expect(status.metadata.needsMigration).toBe(true)
      expect(graphSchemaVersion(test.directory)).toBe(6)
    }),
  )

  it.instance("reports a pending migration without applying it even when search gets refresh: true", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() => fs.writeFile(path.join(test.directory, "tracked.ts"), "export const tracked = 1\n"))
      yield* initGraph()
      yield* Effect.sync(() => downgradeGraphSchema(test.directory))

      const search = yield* runSearch({ query: "tracked", refresh: true })
      expect(search.metadata.needsMigration).toBe(true)
      expect(graphSchemaVersion(test.directory)).toBe(6)
    }),
  )

  it.instance("reports structured migration-required status for outdated graph schema", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() => fs.writeFile(path.join(test.directory, "tracked.ts"), "export const tracked = 1\n"))
      yield* initGraph()
      yield* Effect.sync(() => downgradeGraphSchema(test.directory))

      const status = yield* runStatus({ refresh: false })
      expect(status.title).toBe("Chimera status")
      expect(status.output).toContain("schema version 6 is outdated")
      expect(status.output).toContain("chimera graph index")
      expect(status.metadata.initialized).toBe(true)
      expect(status.metadata.needsMigration).toBe(true)
      expect(status.metadata.schemaVersion).toBe(6)
      expect(status.metadata.requiredVersion).toBe(CURRENT_SCHEMA_VERSION)

      const search = yield* runSearch({ query: "tracked", refresh: false })
      expect(search.output).toContain("Static graph evidence (0 results):")
      expect(search.output).toContain("chimera graph index")
      expect(search.metadata.needsMigration).toBe(true)
      expect(search.metadata.results).toHaveLength(0)

      // Read-only tools must not migrate the database
      expect(graphSchemaVersion(test.directory)).toBe(6)
    }),
  )

  it.instance("returns read-only scoped graph state to the pool without closing cached graph state", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() => fs.writeFile(path.join(test.directory, "scoped.ts"), "export const scoped = 1\n"))
      yield* initGraph()

      const readOnlyState = yield* Chimera.withProjectGraph(
        { readOnly: true, watch: false, sync: false },
        (state) => Effect.succeed(state),
      )
      // Pooled contract: the read-only connection is returned to the pool on
      // release (stays open and warm), and its lease is consumed.
      expect(readOnlyState.graph.snapshot().fileCount).toBeGreaterThan(0)
      expect(Chimera.readOnlyLeaseForTest(readOnlyState)).toBeUndefined()
      expect(ReadOnlyPool.readOnlyPoolStats(test.directory).size).toBe(1)
      expect(ReadOnlyPool.readOnlyPoolStats(test.directory).inUse).toBe(0)

      const cachedState = yield* Chimera.withProjectGraph(
        { watch: false, sync: false },
        (state) => Effect.succeed(state),
      )
      expect(cachedState.graph.snapshot().fileCount).toBeGreaterThan(0)
      ReadOnlyPool.resetReadOnlyPoolForTest()
    }),
  )

  it.instance("searches indexed symbols", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() =>
        fs.writeFile(path.join(test.directory, "search.ts"), "export function trackedSearch() { return 1 }\n"),
      )
      yield* initGraph()

      const result = yield* runSearch({ query: "trackedSearch" })

      expect(result.title).toBe("Chimera search")
      expect(result.output).toContain("trackedSearch")
      expect(result.output).toContain("terms: trackedSearch(")
      expect(result.output).toContain("candidates before limit")
      expect(result.metadata.results.some((item) => item.node.name === "trackedSearch")).toBe(true)
    }),
  )

  it.instance("lists indexed symbols for a known file", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() =>
        fs.writeFile(path.join(test.directory, "symbols.ts"), "export function trackedFileSymbol() { return 1 }\n"),
      )
      yield* initGraph()

      const result = yield* runFileSymbols({ filePath: "symbols.ts" })

      expect(result.title).toBe("Chimera file symbols")
      expect(result.output).toContain("trackedFileSymbol")
      expect(result.metadata.results.some((item) => item.node.name === "trackedFileSymbol")).toBe(true)
    }),
  )

  it.instance("reads the existing snapshot by default and force-syncs an explicit file path only with refresh: true", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() => fs.writeFile(path.join(test.directory, "baseline.ts"), "export const baseline = 1\n"))
      yield* initGraph()
      yield* Effect.promise(() => fs.writeFile(path.join(test.directory, "late-symbol.ts"), "export function lateSymbol() { return 1 }\n"))

      // Default: no sync — the unindexed file is absent from the snapshot.
      const unsynced = yield* runFileSymbols({ filePath: "late-symbol.ts" })
      expect(unsynced.metadata.results.some((item) => item.node.name === "lateSymbol")).toBe(false)

      // Explicit refresh opts into the independent per-file force sync.
      const result = yield* runFileSymbols({ filePath: "late-symbol.ts", refresh: true })

      expect(result.title).toBe("Chimera file symbols")
      expect(result.metadata.results.some((item) => item.node.name === "lateSymbol")).toBe(true)
    }),
  )

  it.instance("records pre-design evidence for a risky mutation", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() => fs.writeFile(path.join(test.directory, "source.ts"), "export function source() { return 1 }\n"))
      yield* Effect.promise(() =>
        fs.writeFile(
          path.join(test.directory, "caller.ts"),
          "import { source } from './source'\nexport function caller() { return source() }\n",
        ),
      )
      yield* initGraph()

      const stages: string[] = []
      const result = yield* runPredesign(
        { intent: "change source behavior", files: ["source.ts"], symbols: ["source"] },
        {
          ...ctx,
          metadata: (value: { metadata?: Record<string, any> }) =>
            Effect.sync(() => {
              const stage = value.metadata?.chimeraPredesignStage
              if (stage?.status === "running") stages.push(stage.stage)
            }),
        },
      )
      const runs = yield* Effect.promise(() =>
        readPredesignRuns(test.directory, path.join(test.directory, ".chimera", "chimera", "predesign-runs.jsonl"), {
          sessionID: ctx.sessionID,
        }),
      )
      const persisted = SessionToolMetadata.forPersistence("chimera_predesign", result.metadata)
      const recovered = yield* Effect.promise(() => SessionToolMetadata.recover(persisted))

      expect(result.title).toBe("Chimera pre-design")
      expect(result.output).toContain("Chimera pre-design evidence recorded.")
      expect(result.output).not.toContain("Mutation gate guidance")
      expect(result.metadata.runID).toEqual(expect.stringMatching(/^predesign_/))
      expect(runs[0]?.id).toBe(result.metadata.runID)
      expect(runs[0]?.intent).toBe("change source behavior")
      expect(runs[0]?.files).toContain("source.ts")
      // Declared files register advisory edit-intent claims for this session.
      expect(result.output).toContain("Edit-intent claims:")
      expect(result.output).toContain("Registered on 1 declared file(s)")
      const claims = yield* Effect.promise(() => readActiveEditIntentClaims(test.directory, { files: ["source.ts"] }))
      expect(claims).toHaveLength(1)
      expect(claims[0]!.sessionID).toBe(ctx.sessionID)
      expect(claims[0]!.id).toBe(result.metadata.runID)
      expect(stages).toEqual(["permission", "open graph", "sync files", "build impact", "record run", "register claims", "return result"])
      expect(SessionToolMetadata.isPersisted(persisted)).toBe(true)
      expect(JSON.stringify(persisted).length).toBeLessThan(JSON.stringify(result.metadata).length)
      expect(recovered).toMatchObject({ status: "recovered", metadata: JSON.parse(JSON.stringify(result.metadata)) })
    }),
  )

  it.instance("reports claim conflicts in the pre-design receipt and queues the later session", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() => fs.writeFile(path.join(test.directory, "source.ts"), "export function source() { return 1 }\n"))
      yield* initGraph()

      const first = yield* runPredesign({ intent: "first work", files: ["source.ts"] })
      expect(first.output).toContain("Registered on 1 declared file(s)")
      expect(first.output).not.toContain("CONFLICT")

      const second = yield* runPredesign(
        { intent: "second work", files: ["source.ts"] },
        { ...ctx, sessionID: SessionID.make("ses_second"), messageID: MessageID.make("msg_second"), callID: "call_second" },
      )
      const secondClaims = yield* Effect.promise(() => readActiveEditIntentClaims(test.directory, { files: ["source.ts"], sessionID: "ses_second" }))
      expect(secondClaims).toHaveLength(1)
      expect(secondClaims[0]!.id).toBe(second.metadata.runID)
      expect(second.output).toContain("CONFLICT: source.ts is already claimed by session ses_test-chimera-session")
      expect(second.output).toContain("your claim is queued behind it")
      // The later session queued as a waiter for the release wake.
      const waiters = yield* Effect.promise(() =>
        readEditIntentWaiters(test.directory, { sessionID: "ses_second", status: "waiting" }),
      )
      expect(waiters.map((waiter) => waiter.filePath)).toEqual(["source.ts"])
      expect(waiters[0]!.blockerSessionID).toBe(ctx.sessionID)
    }),
  )

  it.instance("records a claims-bearing pre-design without a graph, degrading impact evidence", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      // No initGraph: the predesign handler must skip the graph stages and
      // still register claims (the store is created lazily, store-only).
      expect(CodeGraph.isInitialized(test.directory)).toBe(false)
      const stages: string[] = []
      const result = yield* runPredesign(
        { intent: "modify source without a graph", files: ["source.ts"] },
        {
          ...ctx,
          metadata: (value: { metadata?: Record<string, any> }) =>
            Effect.sync(() => {
              const stage = value.metadata?.chimeraPredesignStage
              if (stage?.status === "running") stages.push(stage.stage)
            }),
        },
      )
      expect(result.title).toBe("Chimera pre-design")
      expect(result.output).toContain("Graph surface is not initialized")
      expect(result.output).toContain("not indexed (graph uninitialized)")
      expect(result.output).toContain("Registered on 1 declared file(s)")
      expect(result.metadata.runID).toEqual(expect.stringMatching(/^predesign_/))
      expect(stages).toEqual(["permission", "build impact", "record run", "register claims", "return result"])
      // Claims landed in the lazily created store-only database; the graph
      // surface still reads as uninitialized.
      const claims = yield* Effect.promise(() => readActiveEditIntentClaims(test.directory, { files: ["source.ts"] }))
      expect(claims).toHaveLength(1)
      expect(claims[0]!.sessionID).toBe(ctx.sessionID)
      expect(CodeGraph.isInitialized(test.directory)).toBe(false)
      // The declared run is recorded too (readPredesignRuns falls through to the store).
      const runs = yield* Effect.promise(() =>
        readPredesignRuns(test.directory, path.join(test.directory, ".chimera", "chimera", "predesign-runs.jsonl"), { sessionID: ctx.sessionID }),
      )
      expect(runs[0]?.id).toBe(result.metadata.runID)
    }),
  )

  it.instance("caps pre-design output while preserving full metadata", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const symbols = Array.from({ length: 15 }, (_, i) => `capSeed${i.toString().padStart(2, "0")}`)
      yield* Effect.promise(() =>
        fs.writeFile(
          path.join(test.directory, "source.ts"),
          symbols.map((symbol) => `export function ${symbol}() { return "${symbol}" }`).join("\n"),
        ),
      )
      yield* initGraph()

      const result = yield* runPredesign({ intent: "review many seeds", files: ["source.ts"], symbols })

      expect(result.metadata.seeds.length).toBeGreaterThan(12)
      expect(result.output).toContain("Evidence summary:")
      expect(result.output).toContain(`seeds: ${result.metadata.seeds.length} symbol(s)`)
      expect(result.output).not.toContain("Seed symbols (")
      expect(result.output).not.toContain("Impact evidence (")
      // The receipt is a compact gate-satisfaction record; bulk stays in metadata/store.
      expect(result.output.length).toBeLessThan(2500)
    }),
  )

  it.instance("audits changed files into propagation findings", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() => fs.writeFile(path.join(test.directory, "base.ts"), "export function base() { return 1 }\n"))
      yield* Effect.promise(() =>
        fs.writeFile(
          path.join(test.directory, "consumer.ts"),
          "import { base } from './base'\nexport function consumer() { return base() }\n",
        ),
      )
      yield* Effect.promise(() =>
        fs.writeFile(
          path.join(test.directory, "consumer-two.ts"),
          "import { base } from './base'\nexport function consumerTwo() { return base() + 1 }\n",
        ),
      )
      yield* initGraph()

      const result = yield* runAudit({ filePath: "base.ts", depth: 2 })

      expect(result.title).toBe("Chimera audit")
      expect(result.output).toContain("Propagation findings")
      expect(result.output).toContain("Change classification")
      expect(result.output).toContain("Behavior-boundary evidence")
      expect(result.output).not.toContain("Closeout guidance")
      expect(result.output).not.toContain("Lifecycle guidance")
      expect(result.output).toContain("cause_chain")
      expect(result.output).not.toContain("required_action")
      expect(result.output).not.toContain("review_or_update")
      expect(result.output).toContain("Swarm follow-up")
      expect(result.output).toContain("chimera_swarm")
      expect(result.output).toContain('preset: "audit-followup"')
      expect(result.metadata.changedFiles).toContain("base.ts")
      expect(result.metadata.classifications[0].classification).toBe("source")
      expect(result.metadata.obligations.length).toBeGreaterThan(0)
      expect(result.metadata.obligations[0].causeChain.length).toBeGreaterThan(0)
    }),
  )

  it.instance("audits dependent test files through usage-edge file projection", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() => fs.writeFile(path.join(test.directory, "base.ts"), "export function base() { return 1 }\n"))
      yield* Effect.promise(() =>
        fs.writeFile(
          path.join(test.directory, "base.test.ts"),
          "import { base } from './base'\nexport function verifiesBase() { return base() }\n",
        ),
      )
      yield* initGraph()
      const db = DatabaseConnection.open(getDatabasePath(test.directory))
      try {
        db.getDb().prepare("DELETE FROM edges WHERE kind = 'imports'").run()
      } finally {
        db.close()
      }

      const result = yield* runAudit({ filePath: "base.ts", refresh: false, depth: 2 })

      expect(result.metadata.fileDependents).toContain("base.test.ts")
      expect(result.metadata.obligations.some((item) => item.evidence.includes(":file_dependents") && item.target === "base.test.ts")).toBe(true)
    }),
  )

  it.instance("does not reuse recent provenance change facts for explicit audits", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const explicitFile = path.join(test.directory, "explicit.ts")
      const recentFile = path.join(test.directory, "package.json")
      yield* Effect.promise(() => fs.writeFile(explicitFile, "export function explicitAudit() { return 1 }\n"))
      yield* trackWrite({
        filePath: recentFile,
        content: "{\n  \"name\": \"recent\"\n}\n",
        callID: "call_chimera_explicit_audit_recent_isolation",
        patch: `--- package.json
+++ package.json
@@ -0,0 +1,3 @@
+{
+  "name": "recent"
+}
`,
      })

      const result = yield* runAudit({ files: ["explicit.ts"], refresh: false })
      const factFiles = new Set(result.metadata.changeFacts.map((fact) => fact.filePath))

      expect(result.metadata.source).toBe("input")
      expect(result.metadata.changedFiles).toEqual(["explicit.ts"])
      expect(factFiles).toContain("explicit.ts")
      expect(factFiles).not.toContain("package.json")
    }),
  )

  it.instance("records bounded shadow Oracle telemetry for a bound child session", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const recorder = (ModelTelemetry as typeof ModelTelemetry & {
        recordShadowOracle?: (input: {
          projectID: string
          sessionID: string
          oracleID: string
          verificationKind: string
          status: string
          trusted: boolean
          occurredAt?: number
        }) => Promise<void>
      }).recordShadowOracle
      const binder = (ModelTelemetry as typeof ModelTelemetry & {
        bindShadowDelegationBestEffort?: (input: {
          delegation: ModelTelemetry.ShadowDelegation
          sessionID: string
        }) => ModelTelemetry.ShadowDelegation | undefined
      }).bindShadowDelegationBestEffort

      const rootOracle = yield* Chimera.recordToolOracle({
        kind: "shell",
        toolID: "bash",
        ctx,
        status: "pass",
        verificationKind: "typecheck",
        trusted: true,
        finishedAt: "2026-08-23T12:00:00.000Z",
        payload: {
          shell: {
            command: "secret command",
            cwd: test.directory,
            output: "secret output",
            diff: "secret diff",
            path: "secret path",
          },
        },
      })
      expect(rootOracle.tool.sessionID).toBe(ctx.sessionID)
      if (!recorder || !binder) return

      const instance = yield* InstanceState.context
      const decision = ModelTelemetry.createShadowDecision({
        projectID: instance.project.id,
        workload: "verification",
        action: ModelTelemetry.actionForRoute({
          route: "openai/gpt-5.6-luna",
          identity: "gpt-5.6-luna",
          selectionSource: "explicit",
        }),
      })
      const delegation = ModelTelemetry.createShadowDelegation(decision)
      const bound = binder({ delegation, sessionID: ctx.sessionID })
      if (!bound) return

      const childOracle = yield* Chimera.recordToolOracle({
        kind: "shell",
        toolID: "bash",
        ctx: { ...ctx, sessionID: ctx.sessionID },
        status: "pass",
        verificationKind: "typecheck",
        trusted: true,
        finishedAt: "2026-08-23T12:00:01.000Z",
        payload: {
          shell: {
            command: "child secret command",
            cwd: test.directory,
            output: "child secret output",
            diff: "child secret diff",
            path: "child secret path",
          },
        },
      })
      expect(childOracle.id).toBeTruthy()
      yield* Effect.promise(() => ModelTelemetry.drainBestEffort())

      const events = ModelTelemetry.read({ projectID: instance.project.id, limit: 100 }).filter((event) => event.eventType === "verification.recorded")
      expect(events).toHaveLength(1)
      expect(events[0]?.verification).toMatchObject({ kind: "typecheck", status: "pass", linked: true })
      expect(Object.keys(events[0]?.verification ?? {}).every((key) => ["kind", "status", "linked", "trusted"].includes(key))).toBe(true)
      const serialized = JSON.stringify(events[0])
      for (const value of ["child secret command", "child secret output", "child secret diff", "child secret path"]) {
        expect(serialized).not.toContain(value)
      }
    }),
  )

  it.instance("recalls oracle results with linked mutation provenance", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const filePath = path.join(test.directory, "oracle.ts")
      yield* trackWrite({
        filePath,
        content: "export function oracleSubject() { return 2 }\n",
        callID: "call_chimera_oracle_mutation",
        patch: `--- oracle.ts
+++ oracle.ts
@@ -0,0 +1,1 @@
+export function oracleSubject() { return 2 }
`,
      })
      yield* Chimera.recordToolOracle({
        kind: "shell",
        toolID: "bash",
        ctx: { ...ctx, callID: "call_chimera_oracle_shell" },
        status: "fail",
        payload: {
          shell: {
            command: "bun typecheck",
            cwd: test.directory,
            description: "typecheck",
            exit: 1,
            output: "type error",
            truncated: false,
          },
        },
      })

      const recent = yield* runOracleRecent({ limit: 5 })
      const oracle = recent.metadata.oracles[0]
      const found = yield* runOracleGet({ oracleID: oracle.id })
      const parsed = JSON.parse(found.output) as { oracle: { payload: { shell: { output: string } } }; linkedChanges: Array<{ files: string[] }> }

      expect(recent.title).toBe("Chimera oracle results")
      expect(recent.output).toContain("\"oracle\"")
      expect(oracle.kind).toBe("shell")
      expect(oracle.status).toBe("fail")
      expect(oracle.linkedChanges[0]?.toolID).toBe("write")
      expect(oracle.linkedChanges[0]?.files).toContain("oracle.ts")
      expect(found.title).toBe("Chimera oracle result")
      expect(parsed.oracle.payload.shell.output).toBe("type error")
      expect(parsed.linkedChanges[0]?.files).toContain("oracle.ts")
    }),
  )


  it.instance("filters passing oracle results and marks old linked changes replayable", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const filePath = path.join(test.directory, "oracle-matrix.ts")
      yield* trackWrite({
        filePath,
        content: "export function oracleMatrix() { return 2 }\n",
        callID: "call_chimera_oracle_matrix_mutation",
        patch: `--- oracle-matrix.ts
+++ oracle-matrix.ts
@@ -0,0 +1,1 @@
+export function oracleMatrix() { return 2 }
`,
      })
      yield* Chimera.recordToolOracle({
        kind: "shell",
        toolID: "bash",
        ctx: { ...ctx, callID: "call_chimera_oracle_matrix_pass" },
        status: "pass",
        payload: {
          shell: {
            command: "bun test",
            cwd: test.directory,
            description: "passing test",
            exit: 0,
            output: "ok",
            truncated: false,
          },
        },
      })
      yield* trackWrite({
        filePath: path.join(test.directory, "post-oracle.ts"),
        content: "export const postOracle = 1\n",
        callID: "call_chimera_oracle_matrix_followup_mutation",
        patch: `--- post-oracle.ts
+++ post-oracle.ts
@@ -0,0 +1,1 @@
+export const postOracle = 1
`,
      })
      yield* Chimera.recordToolOracle({
        kind: "shell",
        toolID: "bash",
        ctx: { ...ctx, callID: "call_chimera_oracle_matrix_fail" },
        status: "fail",
        payload: {
          shell: {
            command: "bun typecheck",
            cwd: test.directory,
            description: "failing typecheck",
            exit: 1,
            output: "type error",
            truncated: false,
          },
        },
      })
      yield* Chimera.recordToolOracle({
        kind: "lsp",
        toolID: "lsp",
        ctx: { ...ctx, callID: "call_chimera_oracle_matrix_unknown" },
        status: "unknown",
        payload: {
          lsp: {
            diagnostics: { "oracle-matrix.ts": [{ message: "diagnostic" }] },
            diagnosticCount: 1,
          },
        },
      })

      const filtered = yield* runOracleRecent({ limit: 10 })
      const withPassing = yield* runOracleRecent({ limit: 10, includePassing: true })
      const parsed = JSON.parse(withPassing.output) as {
        oracles: Array<{
          oracle: { status: "pass" | "fail" | "unknown" }
          linkedChanges: Array<{ replayLifecycle?: { status: string; reason: string } }>
        }>
        swarmFollowup?: { tool: string; preset: string; from?: string; reason: string }
      }
      const statuses = new Set(filtered.metadata.oracles.map((oracle) => oracle.status))
      const passing = parsed.oracles.find((oracle) => oracle.oracle.status === "pass")
      const failing = parsed.oracles.find((oracle) => oracle.oracle.status === "fail")

      expect(statuses.has("pass")).toBe(false)
      expect(statuses.has("fail")).toBe(true)
      expect(statuses.has("unknown")).toBe(true)
      expect(withPassing.metadata.oracles.some((oracle) => oracle.status === "pass")).toBe(true)
      expect(passing?.linkedChanges[0]?.replayLifecycle?.status).toBe("replayable")
      expect(failing?.linkedChanges[0]?.replayLifecycle?.status).toBe("replayable")
      expect(failing?.linkedChanges[0]?.replayLifecycle?.reason).toContain("replayable evidence")
      expect(parsed.swarmFollowup?.tool).toBe("chimera_swarm")
      expect(parsed.swarmFollowup?.preset).toBe("oracle-followup")
      expect(parsed.swarmFollowup?.from).toBe("failing_or_unknown_oracles")

      const promptContext = yield* ChimeraPromptContext.Service
      const context = yield* promptContext.render(ctx.sessionID, stubSessions)
      expect(context).toContain("failing/unknown oracle evidence is linked to the latest mutation")
      expect(context).toContain("Linked Verification Evidence")
      expect(context).toContain("shell exit 1: bun typecheck")
      expect(context).toContain("apocalypse: block")
      expect(context).toContain(
        "for full output via `chimera_oracle_get`, pass the oracle ref and call it directly by its exact id when it is in your tool list or listed under `Revealed Deferred Tools`; only when it is in neither, reveal it once with `tool_search`, then call it directly. Never call `tool_search` again for a tool that is already revealed",
      )
      expect(context).toContain("ordinary: warn")
      expect(context).not.toContain("ordinary: block")
    }),
  )

  it.instance("records audit evidence automatically for tracked mutations", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const filePath = path.join(test.directory, "auto-audit.ts")
      yield* trackWrite({
        filePath,
        content: "export function autoAudit() { return 1 }\n",
        callID: "call_chimera_auto_audit_mutation",
        patch: `--- auto-audit.ts
+++ auto-audit.ts
@@ -0,0 +1,1 @@
+export function autoAudit() { return 1 }
`,
      })

      const audits = yield* Effect.promise(() => readAuditRuns(test.directory, { limit: 5 }))
      const auto = audits.find((audit) => audit.source === "track-tool-mutation")
      expect(auto).toBeDefined()
      expect(auto?.provenanceID).toContain("call_chimera_auto_audit_mutation")

      const promptContext = yield* ChimeraPromptContext.Service
      const context = yield* promptContext.render(ctx.sessionID, stubSessions)

      expect(context).toContain("ordinary: pass")
      expect(context).toContain("apocalypse: pass")
      expect(context).toContain("latest audit evidence: audit_")
      expect(context).not.toContain("run `chimera_audit_recent` before claiming completion")
    }),
  )

  it.instance("keeps ordinary closeout as a warning when audit evidence is missing for the latest mutation", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const filePath = path.join(test.directory, "ordinary-closeout.ts")
      yield* trackWrite({
        filePath,
        content: "export function ordinaryCloseout() { return 1 }\n",
        callID: "call_chimera_ordinary_missing_audit",
        patch: `--- ordinary-closeout.ts
+++ ordinary-closeout.ts
@@ -0,0 +1,1 @@
+export function ordinaryCloseout() { return 1 }
`,
      })

      // Simulate degraded auto-recording (or a legacy record written before
      // audits were automatic): provenance stays, audit rows are dropped.
      const raw = createDatabase(databaseStorePath(test.directory))
      try {
        raw.db.exec("DELETE FROM chimera_audit_run")
      } finally {
        raw.db.close()
      }

      const promptContext = yield* ChimeraPromptContext.Service
      const context = yield* promptContext.render(ctx.sessionID, stubSessions)

      expect(context).toContain("ordinary: warn — latest mutation has no recorded audit evidence")
      expect(context).not.toContain("ordinary: block")
      expect(context).toContain("apocalypse: block — latest mutation has no recorded audit run")
      expect(context).toContain("run `chimera_audit_recent` before claiming completion")
      expect(context).toContain("latest audit evidence: none recorded for latest mutation")
    }),
  )
  it.instance("signals frontend component mutation without trusted verification evidence", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* trackWrite({
        filePath: path.join(test.directory, "case-detail.tsx"),
        content: "export function CaseDetail() { return null }\n",
        callID: "call_chimera_frontend_gap_mutation",
        patch: `--- case-detail.tsx
+++ case-detail.tsx
@@ -0,0 +1,1 @@
+export function CaseDetail() { return null }
`,
      })

      const promptContext = yield* ChimeraPromptContext.Service
      const context = yield* promptContext.render(ctx.sessionID, stubSessions)
      expect(context).toContain("Frontend component mutation without trusted verification evidence")

      yield* Chimera.recordToolOracle({
        kind: "shell",
        toolID: "bash",
        ctx: { ...ctx, callID: "call_chimera_frontend_gap_lint" },
        status: "pass",
        payload: {
          shell: {
            command: "npm run lint",
            cwd: test.directory,
            description: "passing lint",
            exit: 0,
            output: "ok",
            truncated: false,
          },
        },
      })

      const verified = yield* promptContext.render(ctx.sessionID, stubSessions)
      expect(verified).not.toContain("Frontend component mutation without trusted verification evidence")
    }),
  )

  it.instance("keeps frontend verification gap signal for unverified component mutations", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* trackWrite({
        filePath: path.join(test.directory, "plain.ts"),
        content: "export const plain = 1\n",
        callID: "call_chimera_frontend_gap_plain",
        patch: `--- plain.ts
+++ plain.ts
@@ -0,0 +1,1 @@
+export const plain = 1
`,
      })

      const promptContext = yield* ChimeraPromptContext.Service
      const plainContext = yield* promptContext.render(ctx.sessionID, stubSessions)
      expect(plainContext).not.toContain("Frontend component mutation")

      yield* trackWrite({
        filePath: path.join(test.directory, "widget.vue"),
        content: "<template><div /></template>\n",
        callID: "call_chimera_frontend_gap_vue",
        patch: `--- widget.vue
+++ widget.vue
@@ -0,0 +1,1 @@
+<template><div /></template>
`,
      })
      yield* Chimera.recordToolOracle({
        kind: "shell",
        toolID: "bash",
        ctx: { ...ctx, callID: "call_chimera_frontend_gap_ls" },
        status: "pass",
        payload: {
          shell: {
            command: "ls -la",
            cwd: test.directory,
            description: "list files",
            exit: 0,
            output: "ok",
            truncated: false,
          },
        },
      })

      const context = yield* promptContext.render(ctx.sessionID, stubSessions)
      expect(context).toContain("Frontend component mutation without trusted verification evidence")
    }),
  )
  it.instance("syncs an existing explicit file path before auditing", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() => fs.writeFile(path.join(test.directory, "baseline.ts"), "export const baseline = 1\n"))
      yield* initGraph()
      yield* Effect.promise(() => fs.writeFile(path.join(test.directory, "late-audit.ts"), "export function lateAudit() { return 1 }\n"))

      const result = yield* runAudit({ filePath: "late-audit.ts", refresh: true })

      expect(result.title).toBe("Chimera audit")
      expect(result.metadata.changedFiles).toContain("late-audit.ts")
      expect(result.metadata.seedNodes.some((node) => node?.payload.name === "lateAudit")).toBe(true)
    }),
  )

  it.instance("audits callable rename through removed before-graph caller relations", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const base = path.join(test.directory, "base.ts")
      yield* Effect.promise(() => fs.writeFile(base, "export function target() { return 1 }\n"))
      yield* Effect.promise(() =>
        fs.writeFile(
          path.join(test.directory, "consumer.ts"),
          "import { target } from './base'\nexport function consumer() { return target() }\n",
        ),
      )

      yield* trackWrite({
        filePath: base,
        content: "export function renamed() { return 1 }\n",
        callID: "call_chimera_relation_delta_callable",
        patch: `--- base.ts
+++ base.ts
@@ -1,1 +1,1 @@
-export function target() { return 1 }
+export function renamed() { return 1 }
`,
      })

      const result = yield* runAuditRecent({ refresh: false })
      const fact = result.metadata.changeFacts.find((item) =>
        item.evidence.relationDelta?.removedRelations.some((relation) => relation.payload.relation === "CalledBy"),
      )
      const candidate = result.metadata.obligations.find((item) =>
        item.evidence === "codegraph:relation_delta:removed:CalledBy" &&
        item.causeChain.some((link) => link.type === "removed_relation" && link.evidence.includes("CalledBy")),
      )

      expect(result.metadata.source).toBe("recent_provenance")
      expect(fact?.evidence.relationDelta?.removedRelations.some((relation) => relation.payload.otherNode.name === "consumer")).toBe(true)
      expect(candidate?.target).toContain("consumer")
      expect(candidate?.causeChain.map((link) => link.type)).toContain("removed_relation")
      expect(result.output).toContain("codegraph:removed_relation:CalledBy")
    }),
  )

  it.instance("audits export removal through removed before-graph importer relations", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const exportsFile = path.join(test.directory, "exports.ts")
      yield* Effect.promise(() => fs.writeFile(exportsFile, "export function value() { return 1 }\n"))
      yield* Effect.promise(() =>
        fs.writeFile(
          path.join(test.directory, "importer.ts"),
          "import { value } from './exports'\nexport function importer() { return value() }\n",
        ),
      )

      yield* trackWrite({
        filePath: exportsFile,
        content: "export function other() { return 1 }\n",
        callID: "call_chimera_relation_delta_importer",
        patch: `--- exports.ts
+++ exports.ts
@@ -1,1 +1,1 @@
-export function value() { return 1 }
+export function other() { return 1 }
`,
      })

      const result = yield* runAuditRecent({ refresh: false })
      const fact = result.metadata.changeFacts.find((item) =>
        item.evidence.relationDelta?.removedRelations.some((relation) =>
          relation.payload.otherNode.filePath === "importer.ts" && relation.payload.relation !== "ContainedBy",
        ),
      )
      const candidate = result.metadata.obligations.find((item) =>
        item.evidence.startsWith("codegraph:relation_delta:removed:") &&
        item.target.includes("importer.ts") &&
        item.causeChain.some((link) => link.type === "removed_relation"),
      )

      expect(result.metadata.source).toBe("recent_provenance")
      expect(fact?.evidence.relationDelta?.removedRelations.some((relation) => relation.payload.otherNode.filePath === "importer.ts")).toBe(true)
      expect(candidate?.target).toContain("importer.ts")
      expect(candidate?.causeChain.map((link) => link.type)).toContain("removed_relation")
      expect(result.output).toContain("codegraph:removed_relation:")
    }),
  )

  it.instance("audits override redirect through added after-graph relation evidence", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const implementation = path.join(test.directory, "implementation.ts")
      yield* Effect.promise(() =>
        fs.writeFile(
          path.join(test.directory, "contract.ts"),
          "export class TaskRunner {\n  run() { return 0 }\n}\n",
        ),
      )
      yield* Effect.promise(() =>
        fs.writeFile(
          implementation,
          "import { TaskRunner } from './contract'\nexport class Runner extends TaskRunner {\n  other() { return 1 }\n}\n",
        ),
      )

      yield* trackWrite({
        filePath: implementation,
        content: "import { TaskRunner } from './contract'\nexport class Runner extends TaskRunner {\n  run() { return 1 }\n}\n",
        callID: "call_chimera_relation_delta_override_redirect",
        patch: `--- implementation.ts
+++ implementation.ts
@@ -1,4 +1,4 @@
 import { TaskRunner } from './contract'
 export class Runner extends TaskRunner {
-  other() { return 1 }
+  run() { return 1 }
 }
`,
      })

      const result = yield* runAuditRecent({ refresh: false })
      const fact = result.metadata.changeFacts.find((item) =>
        item.evidence.relationDelta?.addedRelations.some((relation) =>
          relation.payload.relation === "CalledBy" && relation.payload.otherNode.qualifiedName.includes("TaskRunner"),
        ),
      )
      const candidate = result.metadata.obligations.find((item) =>
        item.evidence === "codegraph:relation_delta:added:CalledBy" &&
        item.causeChain.some((link) => link.type === "added_relation" && link.evidence.includes("CalledBy")),
      )

      expect(result.metadata.source).toBe("recent_provenance")
      expect(fact?.evidence.relationDelta?.addedRelations.some((relation) => relation.payload.focalNode.qualifiedName.includes("Runner"))).toBe(true)
      expect(candidate?.target).toContain("TaskRunner")
      expect(candidate?.causeChain.map((link) => link.type)).toContain("added_relation")
      expect(result.output).toContain("codegraph:added_relation:CalledBy")
    }),
  )

  it.instance("preserves caller relation evidence for signature deltas", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const base = path.join(test.directory, "base.ts")
      yield* Effect.promise(() => fs.writeFile(base, "export function format(value: string) { return value.trim() }\n"))
      yield* Effect.promise(() =>
        fs.writeFile(
          path.join(test.directory, "consumer.ts"),
          "import { format } from './base'\nexport function render() { return format('x') }\n",
        ),
      )

      yield* trackWrite({
        filePath: base,
        content: "export function format(value: string, fallback = '') { return (value || fallback).trim() }\n",
        callID: "call_chimera_relation_delta_signature",
        patch: `--- base.ts
+++ base.ts
@@ -1,1 +1,1 @@
-export function format(value: string) { return value.trim() }
+export function format(value: string, fallback = '') { return (value || fallback).trim() }
`,
      })

      const result = yield* runAuditRecent({ refresh: false })
      const fact = result.metadata.changeFacts.find((item) =>
        item.subjectKind === "signature" &&
        item.evidence.relationDelta?.beforeRelations.some((relation) => relation.payload.relation === "CalledBy") &&
        item.evidence.relationDelta?.afterRelations.some((relation) => relation.payload.relation === "CalledBy"),
      )

      expect(result.metadata.source).toBe("recent_provenance")
      expect(fact?.evidence.relationDelta?.beforeRelations.some((relation) => relation.payload.otherNode.name === "render")).toBe(true)
      expect(fact?.evidence.relationDelta?.afterRelations.some((relation) => relation.payload.otherNode.name === "render")).toBe(true)
      expect(result.output).toContain("relation_delta:")
      expect(result.output).toContain("codeplan_atomic_label: MMS")
      expect(result.output).not.toContain("codeplan_atomic_label: MMS (modified method signature)")
      expect(result.output).toContain("chimera:impact_label:method_signature:codeplan_atomic:MMS")
    }),
  )

  it.instance("keeps caller relations stable for a pure insertion inside an existing function", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const base = path.join(test.directory, "insert-base.ts")
      yield* Effect.promise(() => fs.writeFile(base, "export function target() {\n  return 1\n}\n"))
      yield* Effect.promise(() =>
        fs.writeFile(
          path.join(test.directory, "insert-consumer.ts"),
          "import { target } from './insert-base'\nexport function consumer() { return target() }\n",
        ),
      )

      yield* trackWrite({
        filePath: base,
        content: "export function target() {\n  const local = 2\n  return 1\n}\n",
        callID: "call_chimera_relation_delta_pure_insert",
        patch: `--- insert-base.ts
+++ insert-base.ts
@@ -1,3 +1,4 @@
 export function target() {
+  const local = 2
   return 1
 }
`,
      })

      const result = yield* runAuditRecent({ refresh: false })
      const fact = result.metadata.changeFacts.find((item) => item.filePath === "insert-base.ts" && item.subjectKind === "body")

      expect(result.metadata.source).toBe("recent_provenance")
      expect(fact?.evidence.beforeNode?.payload.name).toBe("target")
      expect(fact?.evidence.afterNode?.payload.name).toBe("target")
      expect(fact?.evidence.relationDelta).toBeUndefined()
      expect(result.metadata.obligations.some((item) => item.evidence === "codegraph:relation_delta:added:CalledBy")).toBe(false)
    }),
  )

  it.instance("keeps pre-edit projections for mutations spanning more than 64 files", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const files = Array.from({ length: 70 }, (_, index) => path.join(test.directory, `many-${index}.ts`))
      const source = (index: number) => `export function many${index}(value: number) {\n  return value\n}\n`
      const edited = (index: number) => `export function many${index}(value: number) {\n  this.value = value\n  return value\n}\n`
      yield* Effect.promise(() => Promise.all(files.map((filePath, index) => fs.writeFile(filePath, source(index)))))
      yield* initGraph()

      yield* Chimera.trackToolMutation(
        {
          toolID: "edit",
          ctx: { ...ctx, callID: "call_chimera_many_file_projections" },
          files,
          metadata: {
            files: files.map((filePath, index) => ({
              filePath,
              patch: `--- many-${index}.ts\n+++ many-${index}.ts\n@@ -1,3 +1,4 @@\n export function many${index}(value: number) {\n+  this.value = value\n   return value\n }\n`,
            })),
          },
        },
        Effect.promise(() => Promise.all(files.map((filePath, index) => fs.writeFile(filePath, edited(index))))),
      )

      const result = yield* runAuditRecent({ refresh: false })
      const fact = result.metadata.changeFacts.find((item) => item.filePath === "many-0.ts" && item.subjectKind === "body")
      const beforeSignals = fact?.evidence.beforeNode?.payload.languageSignals?.map((signal) => signal.kind) ?? []
      const afterSignals = fact?.evidence.afterNode?.payload.languageSignals?.map((signal) => signal.kind) ?? []

      expect(result.metadata.source).toBe("recent_provenance")
      expect(beforeSignals).not.toContain("this_field_write")
      expect(afterSignals).toContain("this_field_write")
    }),
  )

  it.instance("keeps local-only TS body signal details out of default audit output", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const base = path.join(test.directory, "body-local.ts")
      yield* Effect.promise(() => fs.writeFile(base, "export function calculate(value: number) {\n  const local = value + 1\n  return value\n}\n"))

      yield* trackWrite({
        filePath: base,
        content: "export function calculate(value: number) {\n  const local = value + 2\n  return value\n}\n",
        callID: "call_chimera_language_signal_local_only",
        patch: `--- body-local.ts
+++ body-local.ts
@@ -1,4 +1,4 @@
 export function calculate(value: number) {
-  const local = value + 1
+  const local = value + 2
   return value
 }
`,
      })

      const result = yield* runAuditRecent({ refresh: false })
      const fact = result.metadata.changeFacts.find((item) => item.subjectKind === "body" && item.filePath === "body-local.ts")

      expect(result.metadata.source).toBe("recent_provenance")
      expect(fact?.confidence).toBeLessThan(0.5)
      expect(fact?.evidence.rule).toBe("method_body.self_review")
      expect(fact?.evidence.languageSignals?.some((signal) => signal.kind === "local_only_change")).toBe(true)
      expect(result.output).not.toContain("codegraph_language_signal:local_only_change")
      expect(result.output).not.toContain("codegraph.language.body.local_only")
      expect(result.output).toContain("codeplan_atomic_label: MMB")
      expect(result.output).toContain("statement_effect: local_only")
      expect(result.output).not.toContain("codeplan_atomic_label: MMB (modified method body)")
    }),
  )

  it.instance("keeps local-only body audit findings at self review", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const base = path.join(test.directory, "body-local-dependent.ts")
      yield* Effect.promise(() => fs.writeFile(base, "export function calculate(value: number) {\n  const local = value + 1\n  return value\n}\n"))
      yield* Effect.promise(() =>
        fs.writeFile(
          path.join(test.directory, "body-local-consumer.ts"),
          "import { calculate } from './body-local-dependent'\nexport function consumer() { return calculate(1) }\n",
        ),
      )

      yield* trackWrite({
        filePath: base,
        content: "export function calculate(value: number) {\n  const local = value + 2\n  return value\n}\n",
        callID: "call_chimera_language_signal_local_only_self_review",
        patch: `--- body-local-dependent.ts
+++ body-local-dependent.ts
@@ -1,4 +1,4 @@
 export function calculate(value: number) {
-  const local = value + 1
+  const local = value + 2
   return value
 }
`,
      })

      const result = yield* runAuditRecent({ refresh: false })

      expect(result.metadata.fileDependents).toHaveLength(0)
      expect(result.metadata.obligations.some((item) => item.evidence === "chimera:may_impact_rule:codeplan.MMB.self_review:self_review")).toBe(true)
      expect(result.metadata.obligations.some((item) => item.target.includes("body-local-consumer"))).toBe(false)
      expect(result.output).toContain("chimera:impact_label:method_body")
      expect(result.output).toContain("chimera:impact_label:method_body:codeplan_atomic:MMB")
      expect(result.output).toContain("codeplan.MMB.self_review")
      expect(result.output).not.toContain("method_body.local_self_review")
    }),
  )

  it.instance("keeps caller-visible TS body signal details out of default audit output", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const base = path.join(test.directory, "body-visible.ts")
      yield* Effect.promise(() => fs.writeFile(base, "export function calculate(value: number) {\n  return value + 1\n}\n"))

      yield* trackWrite({
        filePath: base,
        content: "export function calculate(value: number) {\n  return value + 2\n}\n",
        callID: "call_chimera_language_signal_return_value",
        patch: `--- body-visible.ts
+++ body-visible.ts
@@ -1,3 +1,3 @@
 export function calculate(value: number) {
-  return value + 1
+  return value + 2
 }
`,
      })

      const result = yield* runAuditRecent({ refresh: false })
      const fact = result.metadata.changeFacts.find((item) => item.subjectKind === "body" && item.filePath === "body-visible.ts")
      const persisted = SessionToolMetadata.forPersistence("chimera_audit_recent", result.metadata)
      const recovered = yield* Effect.promise(() => SessionToolMetadata.recover(persisted))

      expect(result.metadata.source).toBe("recent_provenance")
      expect(result.metadata.auditRunID).toEqual(expect.any(String))
      expect(result.output).toContain(`Audit run: ${result.metadata.auditRunID}`)
      expect(fact?.confidence).toBeGreaterThanOrEqual(0.8)
      expect(fact?.evidence.rule).toBe("method_body.statement_effect")
      expect(fact?.evidence.statementEffect?.effect).toBe("return_value_change")
      expect(fact?.evidence.languageSignals?.some((signal) => signal.kind === "return_value_changed")).toBe(true)
      expect(result.output).toContain("statement_effect: return_value_change")
      expect(result.output).not.toContain("codegraph_language_signal:return_value_changed")
      expect(result.output).not.toContain("codegraph.language.body.caller_visible")
      expect((yield* Effect.promise(() => readAuditRuns(test.directory, { provenanceID: result.metadata.provenance?.id }))).some((item) => item.id === result.metadata.auditRunID)).toBe(true)
      expect(SessionToolMetadata.isPersisted(persisted)).toBe(true)
      expect(JSON.stringify(persisted).length).toBeLessThan(JSON.stringify(result.metadata).length)
      expect(recovered).toMatchObject({ status: "recovered", metadata: JSON.parse(JSON.stringify(result.metadata)) })
    }),
  )

  it.instance(
    "falls back to git diff changes when no recent provenance exists",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        yield* Effect.promise(() => fs.writeFile(path.join(test.directory, "base.ts"), "export function base() { return 1 }\n"))
        yield* Effect.promise(() =>
          fs.writeFile(
            path.join(test.directory, "consumer.ts"),
            "import { base } from './base'\nexport function consumer() { return base() }\n",
          ),
        )
        yield* Effect.promise(() => Bun.$`git add base.ts consumer.ts`.cwd(test.directory).quiet())
        yield* Effect.promise(() => Bun.$`git commit -m baseline`.cwd(test.directory).quiet())
        yield* initGraph()
        yield* Effect.promise(() => fs.writeFile(path.join(test.directory, "base.ts"), "export function base() { return 2 }\n"))

        const result = yield* runAuditRecent({})

        expect(result.title).toBe("Chimera audit")
        expect(result.output).toContain("Source: git_diff")
        expect(result.metadata.source).toBe("git_diff")
        expect(result.metadata.changedFiles).toContain("base.ts")
        expect(result.metadata.changedFiles.some((file) => file.startsWith(".chimera/") || file.startsWith(".codegraph/"))).toBe(false)
      }),
    { git: true },
  )

  it.instance("syncs and updates persistent obligations", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() => fs.writeFile(path.join(test.directory, "base.ts"), "export function base() { return 1 }\n"))
      yield* Effect.promise(() =>
        fs.writeFile(
          path.join(test.directory, "consumer.ts"),
          "import { base } from './base'\nexport function consumer() { return base() }\n",
        ),
      )
      yield* Effect.promise(() =>
        fs.writeFile(
          path.join(test.directory, "consumer-two.ts"),
          "import { base } from './base'\nexport function consumerTwo() { return base() + 1 }\n",
        ),
      )
      yield* initGraph()

      const synced = yield* runObligationsSync({ filePath: "base.ts", depth: 2 })
      const obligation = synced.metadata.obligations[0]

      expect(synced.title).toBe("Chimera obligations")
      expect(synced.output).toContain("Chimera obligations synced")
      expect(synced.metadata.synced).toBeGreaterThan(0)
      expect(obligation.status).toBe("pending")
      expect(obligation.classification).toBe("source")
      expect(obligation.causeChain?.length).toBeGreaterThan(0)
      expect(synced.output).toContain("Swarm follow-up")
      expect(synced.output).toContain("chimera_swarm")
      expect(synced.output).toContain('preset: "audit-followup"')

      const active = yield* runObligationsList({ refresh: false })
      expect(active.output).toContain("Swarm follow-up")
      expect(active.output).toContain('from: "active_obligations"')

      const status = yield* runStatus({ refresh: false })
      expect(status.output).toContain(`Pending obligations: ${synced.metadata.obligations.length}`)
      expect(status.metadata.pendingObligations).toBe(synced.metadata.obligations.length)

      const promptContext = yield* ChimeraPromptContext.Service
      const context = yield* promptContext.render(ctx.sessionID, stubSessions)
      expect(context).toContain("## Chimera Execution Context")
      expect(context).toContain("Active Obligations")
      expect(context).toContain("Closeout Gate")
      expect(context).toContain("ordinary:")
      expect(context).toContain("apocalypse:")
      expect(context).toContain("ordinary: warn — active obligations remain; review, resolve, ignore, or explicitly justify ordinary closeout")
      expect(context).not.toContain("ordinary: block")
      expect(context).toContain("apocalypse: block — all active obligations must be resolved or ignored")
      // The prompt context renders at most MAX_ACTIVE_OBLIGATIONS (8) active obligations
      // in store order (created_at ASC, id ASC). Whether the refresh sees the ImportedBy
      // relation as a relation-delta addition is timing-dependent, so a sync can yield
      // more than 8 candidates and audit-order obligations[0] may be truncated away.
      // All obligations from one sync share createdAt, so store order is id-sorted and
      // the lowest id is always rendered.
      expect(context).toContain(synced.metadata.obligations.map((item) => item.id).toSorted()[0])

      const claimed = yield* runObligationClaim({ obligationID: obligation.id })
      expect(claimed.metadata.obligations[0].status).toBe("claimed")

      const resolved = yield* runObligationResolve({ obligationID: obligation.id, note: "reviewed caller" })
      expect(resolved.metadata.obligations[0].status).toBe("resolved")
      yield* Effect.forEach(synced.metadata.obligations.slice(1), (item) =>
        runObligationResolve({ obligationID: item.id, note: "reviewed caller" }),
      )

      const listed = yield* runObligationsList({ status: "resolved" })
      expect(listed.metadata.obligations.some((item) => item.id === obligation.id)).toBe(true)
      expect(yield* Effect.promise(() => Bun.file(path.join(test.directory, ".chimera", "codegraph.db")).exists())).toBe(true)
      expect(yield* Effect.promise(() => Bun.file(path.join(test.directory, ".chimera", "chimera", "obligations.json")).exists())).toBe(false)
      expect(yield* Effect.promise(() => Bun.file(path.join(test.directory, ".codegraph", "codegraph.db")).exists())).toBe(false)
    }),
  )
})
type GraphFileEntry = { label: string; mtimeMs: number; size: number }

const graphFiles = Effect.fn("ChimeraToolTest.graphFiles")(function* (root: string) {
  const base = path.join(root, ".chimera")
  const collect = async (dir: string): Promise<GraphFileEntry[]> => {
    const entries = (await fs.readdir(dir, { withFileTypes: true })).toSorted((a, b) => a.name.localeCompare(b.name))
    const nested = await Promise.all(
      entries.map(async (entry) => {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) return collect(full)
        const info = await fs.stat(full)
        return [{ label: path.relative(base, full).replaceAll("\\", "/"), mtimeMs: info.mtimeMs, size: info.size }]
      }),
    )
    return nested.flat()
  }
  return yield* Effect.promise(() => collect(base))
})

// SQLite db-shm bookkeeping churns with concurrent readers; the WAL must stay
// byte-stable in size for read-only cross-project access (a growing WAL means
// someone wrote frames), and every other graph file must be fully stable.
const stableGraphFiles = (entries: GraphFileEntry[]) =>
  entries
    .filter((entry) => !/\.db-shm$/.test(entry.label))
    .map((entry) => `${entry.label} ${/\.db-wal$/.test(entry.label) ? "size-only" : entry.mtimeMs} ${entry.size}`)
    .join("\n")

const crossMarkerLine = (root: string) => `Project: ${root} (cross-project, read-only)`

// Second project fixture: an independent temp instance with its own initialized graph,
// built with the same tmpdir + initGraph flow as the local fixtures.
const projectB = Effect.fn("ChimeraToolTest.projectB")(function* () {
  return yield* provideTmpdirInstance((dir) =>
    Effect.gen(function* () {
      yield* Effect.promise(() => fs.writeFile(path.join(dir, "shared.ts"), "export function crossProjectMarker() { return 1 }\n"))
      yield* Effect.promise(() =>
        fs.writeFile(
          path.join(dir, "consumer.ts"),
          "import { crossProjectMarker } from './shared'\nexport function crossProjectConsumer() { return crossProjectMarker() + 1 }\n",
        ),
      )
      yield* Effect.promise(() => fs.mkdir(path.join(dir, "nested")))
      yield* Effect.promise(() =>
        fs.writeFile(path.join(dir, "nested", "deep.ts"), "export function nestedCrossMarker() { return 2 }\n"),
      )
      yield* initGraph()
      return dir
    }),
  ).pipe(Effect.provide(CrossSpawnSpawner.defaultLayer))
})

describe("cross-project projectPath", () => {
  it.instance("queries another initialized project's graph strictly through projectPath", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() =>
        fs.writeFile(path.join(test.directory, "local.ts"), "export function localOnlyMarker() { return 1 }\n"),
      )
      yield* initGraph()
      const bRoot = yield* projectB()

      const search = yield* runSearch({ query: "crossProjectMarker", projectPath: bRoot })
      expect(search.title).toBe("Chimera search")
      expect(search.output.split("\n")[0]).toBe(crossMarkerLine(bRoot))
      expect(search.output).toContain("crossProjectMarker")
      expect(search.output).toContain("shared.ts")
      expect(search.metadata.crossProject).toBe(true)
      expect(search.metadata.projectRoot).toBe(bRoot)
      expect(search.metadata.results.some((item) => item.node.name === "crossProjectMarker")).toBe(true)

      const localQuery = yield* runSearch({ query: "localOnlyMarker", projectPath: bRoot })
      expect(localQuery.output).toContain("Static graph evidence (0 results):")
      expect(localQuery.metadata.results).toHaveLength(0)

      const fromSubdir = yield* runSearch({ query: "nestedCrossMarker", projectPath: path.join(bRoot, "nested") })
      expect(fromSubdir.output.split("\n")[0]).toBe(crossMarkerLine(bRoot))
      expect(fromSubdir.metadata.crossProject).toBe(true)
      expect(fromSubdir.metadata.projectRoot).toBe(bRoot)
      expect(fromSubdir.metadata.results.some((item) => item.node.name === "nestedCrossMarker")).toBe(true)

      const deepFile = yield* runFileSymbols({ filePath: "nested/deep.ts", projectPath: bRoot })
      expect(deepFile.output).toContain(crossMarkerLine(bRoot))
      expect(deepFile.metadata.crossProject).toBe(true)
      expect(deepFile.metadata.results.some((item) => item.node.name === "nestedCrossMarker")).toBe(true)

      const symbols = yield* runFileSymbols({ filePath: "shared.ts", projectPath: bRoot })
      expect(symbols.title).toBe("Chimera file symbols")
      expect(symbols.output).toContain(crossMarkerLine(bRoot))
      expect(symbols.output).toContain("crossProjectMarker")
      expect(symbols.metadata.crossProject).toBe(true)
      expect(symbols.metadata.projectRoot).toBe(bRoot)
      expect(symbols.metadata.results.some((item) => item.node.name === "crossProjectMarker")).toBe(true)

      const status = yield* runStatus({ projectPath: bRoot })
      expect(status.title).toBe("Chimera status")
      expect(status.output).toContain("Chimera graph surface is ready.")
      expect(status.output).toContain(crossMarkerLine(bRoot))
      expect(status.metadata.crossProject).toBe(true)
      expect(status.metadata.projectRoot).toBe(bRoot)
      expect(status.metadata.snapshot?.fileCount).toBeGreaterThan(0)

      const omitted = yield* runSearch({ query: "crossProjectMarker" })
      expect(omitted.output).not.toContain("cross-project")
      expect(omitted.metadata.crossProject).toBe(false)
    }),
  )

  it.instance("never writes target graph data or syncs filePath seeds for cross reads", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() => fs.writeFile(path.join(test.directory, "baseline.ts"), "export const baseline = 1\n"))
      yield* initGraph()
      const bRoot = yield* projectB()
      yield* Effect.promise(() => fs.writeFile(path.join(bRoot, "late-cross.ts"), "export function lateCrossSymbol() { return 5 }\n"))

      const before = yield* graphFiles(bRoot)
      const beforeStatus = yield* runStatus({ projectPath: bRoot, refresh: false })
      expect(beforeStatus.metadata.snapshot?.nodeCount).toBeGreaterThan(0)

      const symbols = yield* runFileSymbols({ filePath: "late-cross.ts", projectPath: bRoot, refresh: true })
      expect(symbols.metadata.crossProject).toBe(true)
      expect(symbols.metadata.results).toHaveLength(0)
      expect(symbols.output).toContain("No indexed symbols found")

      const search = yield* runSearch({ query: "lateCrossSymbol", projectPath: bRoot })
      expect(search.metadata.results).toHaveLength(0)

      const afterStatus = yield* runStatus({ projectPath: bRoot, refresh: false })
      expect(afterStatus.metadata.snapshot?.nodeCount).toBe(beforeStatus.metadata.snapshot?.nodeCount)

      // Contrast: the same call shape with explicit refresh: true on the current project does
      // sync the unindexed file seed, proving the cross skip above is what kept the target index unchanged.
      yield* Effect.promise(() => fs.writeFile(path.join(test.directory, "late-local.ts"), "export function lateLocalSymbol() { return 6 }\n"))
      const local = yield* runFileSymbols({ filePath: "late-local.ts", refresh: true })
      expect(local.metadata.results.some((item) => item.node.name === "lateLocalSymbol")).toBe(true)
      expect(local.metadata.crossProject ?? false).toBe(false)

      const after = yield* graphFiles(bRoot)
      expect(after.map((entry) => entry.label)).toEqual(before.map((entry) => entry.label))
      expect(stableGraphFiles(after)).toBe(stableGraphFiles(before))
    }),
  )

  it.instance("treats a projectPath resolving to the current project root as local", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() =>
        fs.writeFile(path.join(test.directory, "local.ts"), "export function localRootMarker() { return 1 }\n"),
      )
      yield* initGraph()

      const search = yield* runSearch({ query: "localRootMarker", projectPath: test.directory })
      expect(search.output).not.toContain("cross-project")
      expect(search.metadata.crossProject).toBe(false)
      expect(search.metadata.projectRoot).toBe(test.directory)
      expect(search.metadata.results.some((item) => item.node.name === "localRootMarker")).toBe(true)

      const status = yield* runStatus({ projectPath: test.directory })
      expect(status.output).not.toContain("cross-project")
      expect(status.metadata.crossProject).toBe(false)
      expect(status.metadata.initialized).toBe(true)

      yield* Effect.promise(() =>
        fs.writeFile(path.join(test.directory, "late-local-root.ts"), "export function lateLocalRootSymbol() { return 2 }\n"),
      )
      const symbols = yield* runFileSymbols({ filePath: "late-local-root.ts", projectPath: test.directory, refresh: true })
      expect(symbols.output).not.toContain("cross-project")
      expect(symbols.metadata.crossProject).toBe(false)
      expect(symbols.metadata.projectRoot).toBe(test.directory)
      expect(symbols.metadata.results.some((item) => item.node.name === "lateLocalRootSymbol")).toBe(true)
    }),
  )

  it.instance("reports uninitialized cross targets and throws for seed-opening tools", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() => fs.writeFile(path.join(test.directory, "local.ts"), "export const local = 1\n"))
      yield* initGraph()
      const target = yield* Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
      )
      const bRoot = target.path
      yield* Effect.promise(() => fs.writeFile(path.join(bRoot, "b-source.ts"), "export function bOnlySymbol() { return 1 }\n"))

      const status = yield* runStatus({ projectPath: bRoot, refresh: true })
      expect(status.output).toContain("Chimera graph surface is not initialized.")
      expect(status.output).toContain(crossMarkerLine(bRoot))
      expect(status.metadata.initialized).toBe(false)
      expect(status.metadata.crossProject).toBe(true)
      expect(status.metadata.projectRoot).toBe(bRoot)
      expect(status.metadata.dataRootStatus).toBe("uninitialized")

      const search = yield* runSearch({ query: "bOnlySymbol", projectPath: bRoot, refresh: true })
      expect(search.output).toContain(crossMarkerLine(bRoot))
      expect(search.output).toContain("Static graph evidence (0 results):")
      expect(search.output).toContain("not initialized for the projectPath target")
      expect(search.output).toContain("chimera graph init")
      expect(search.output).toContain("chimera graph index")
      expect(search.metadata.initialized).toBe(false)
      expect(search.metadata.crossProject).toBe(true)
      expect(search.metadata.results).toHaveLength(0)

      const symbolsExit = yield* runFileSymbols({ filePath: "b-source.ts", projectPath: bRoot }).pipe(Effect.exit)
      expect(Exit.isFailure(symbolsExit)).toBe(true)
      if (Exit.isFailure(symbolsExit)) {
        const error = Cause.squash(symbolsExit.cause)
        const message = error instanceof Error ? error.message : String(error)
        expect(message).toContain("Chimera graph is not initialized")
        expect(message).toContain(`in ${bRoot}`)
        expect(message).toContain("chimera graph init")
      }

      expect(yield* Effect.promise(() => Bun.file(path.join(bRoot, ".chimera")).exists())).toBe(false)
      expect(yield* Effect.promise(() => Bun.file(path.join(bRoot, ".codegraph")).exists())).toBe(false)
    }),
  )
  it.instance("reports structured migration-required status for outdated cross-project schema", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() => fs.writeFile(path.join(test.directory, "local.ts"), "export const local = 1\n"))
      yield* initGraph()
      const bRoot = yield* projectB()
      yield* Effect.sync(() => downgradeGraphSchema(bRoot))

      const status = yield* runStatus({ projectPath: bRoot, refresh: false })
      expect(status.output).toContain(crossMarkerLine(bRoot))
      expect(status.output).toContain("schema version 6 is outdated")
      expect(status.output).toContain("in that project")
      expect(status.metadata.needsMigration).toBe(true)
      expect(status.metadata.crossProject).toBe(true)
      expect(status.metadata.projectRoot).toBe(bRoot)

      const search = yield* runSearch({ query: "crossProjectMarker", projectPath: bRoot, refresh: false })
      expect(search.output).toContain(crossMarkerLine(bRoot))
      expect(search.output).toContain("chimera graph index")
      expect(search.metadata.needsMigration).toBe(true)
      expect(search.metadata.results).toHaveLength(0)

      const symbols = yield* runFileSymbols({ filePath: "shared.ts", projectPath: bRoot, refresh: false })
      expect(symbols.output).toContain(crossMarkerLine(bRoot))
      expect(symbols.output).toContain("chimera graph index")
      expect(symbols.metadata.needsMigration).toBe(true)
      expect(symbols.metadata.results).toHaveLength(0)

      // The cross-project read-only surface must not migrate the target database
      expect(graphSchemaVersion(bRoot)).toBe(6)
    }),
  )
  it.instance("reports missing indexed git-tracked files in status", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() => fs.writeFile(path.join(test.directory, "tracked.ts"), "export const tracked = 1\n"))
      yield* initGraph()

      // Commit a new file while the working tree stays clean: git status is
      // empty, so the status must surface the index gap explicitly.
      yield* Effect.promise(() => fs.writeFile(path.join(test.directory, "late.ts"), "export const late = 1\n"))
      yield* Effect.promise(() => Bun.$`git add late.ts && git commit -q -m add-late`.cwd(test.directory))

      const result = yield* runStatus({ refresh: false })
      expect(result.metadata.missingFiles).toBe(1)
      expect(result.output).toContain("Graph is missing 1 git-tracked file from the index")
    }),
    { git: true },
  )
  it.instance("refreshes committed files that git status cannot see and throttles the reconcile", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() => fs.writeFile(path.join(test.directory, "tracked.ts"), "export const tracked = 1\n"))

      // Build the index with sync disabled (the defect scenario: the graph was
      // indexed while the later file did not exist yet).
      yield* Chimera.openProjectGraph({ init: true, watch: false })

      yield* Effect.promise(() => fs.writeFile(path.join(test.directory, "late.ts"), "export const late = 1\n"))
      yield* Effect.promise(() => Bun.$`git add late.ts && git commit -q -m add-late`.cwd(test.directory))

      // The first refresh must reconcile the committed-but-unindexed file even
      // though git status reports a clean worktree.
      const state = yield* Chimera.openProjectGraph({ sync: true, watch: false })
      expect(state.graph.files().map((file) => file.path)).toContain("late.ts")
      expect((yield* runStatus({ refresh: false })).metadata.missingFiles).toBe(0)

      // The reconcile is throttled, so a second committed file is not picked
      // up by an immediate refresh.
      yield* Effect.promise(() => fs.writeFile(path.join(test.directory, "gamma.ts"), "export const gamma = 1\n"))
      yield* Effect.promise(() => Bun.$`git add gamma.ts && git commit -q -m add-gamma`.cwd(test.directory))
      yield* Chimera.openProjectGraph({ sync: true, watch: false })

      expect((yield* runStatus({ refresh: false })).metadata.missingFiles).toBe(1)
    }),
    { git: true },
  )

  it.instance("evicts a cached graph state whose database was removed externally", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() => fs.writeFile(path.join(test.directory, "tracked.ts"), "export const tracked = 1\n"))
      yield* initGraph()
      expect(yield* Effect.promise(() => Bun.file(path.join(test.directory, ".chimera", "codegraph.db")).exists())).toBe(true)

      // External removal (rm -rf .chimera) must not reuse the stale cached
      // handle: the next open fails cleanly instead of querying an unlinked
      // database, and the evicted cache rebuilds on re-init.
      yield* Effect.promise(() => fs.rm(path.join(test.directory, ".chimera"), { recursive: true, force: true }))

      const exit = yield* Chimera.openProjectGraph({ sync: true, watch: false }).pipe(Effect.exit)
      const exitMessage = Exit.isFailure(exit) ? Cause.prettyErrors(exit.cause).join(" ") : ""
      expect(Exit.isFailure(exit)).toBe(true)
      expect(exitMessage).toContain("not initialized")

      yield* initGraph()
      const status = yield* runStatus({ refresh: false })
      expect(status.metadata.initialized).toBe(true)
      expect(status.metadata.missingFiles).toBe(0)
    }),
  )
})

describe("search/file_symbols output enrichment", () => {
  it.instance("search output carries definition excerpts and companion test hints", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() =>
        fs.writeFile(
          path.join(test.directory, "glyphs.ts"),
          "export function trackedGlyph() {\n  return 'glyph'\n}\n",
        ),
      )
      yield* Effect.promise(() =>
        fs.writeFile(
          path.join(test.directory, "glyphs.test.ts"),
          "import { trackedGlyph } from './glyphs'\nexport function glyphCompanion() { return trackedGlyph() }\n",
        ),
      )
      yield* initGraph()

      const result = yield* runSearch({ query: "trackedGlyph" })

      expect(result.output).toContain("trackedGlyph")
      expect(result.output).toContain("  return 'glyph'")
      expect(result.output).toContain("  Tests: glyphs.test.ts")
      expect(result.output).toContain("terms: trackedGlyph(")
      expect(result.metadata.results.some((item) => item.node.name === "trackedGlyph")).toBe(true)
    }),
  )

  it.instance("file_symbols output carries definition excerpts and companion test hints", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() =>
        fs.writeFile(
          path.join(test.directory, "glyphs.ts"),
          "export function trackedGlyph() {\n  return 'glyph'\n}\n",
        ),
      )
      yield* Effect.promise(() =>
        fs.writeFile(
          path.join(test.directory, "glyphs.test.ts"),
          "import { trackedGlyph } from './glyphs'\n",
        ),
      )
      yield* initGraph()

      const result = yield* runFileSymbols({ filePath: "glyphs.ts" })

      expect(result.output).toContain("trackedGlyph")
      expect(result.output).toContain("  return 'glyph'")
      expect(result.output).toContain("  Tests: glyphs.test.ts")
      expect(result.metadata.results.some((item) => item.node.name === "trackedGlyph")).toBe(true)
    }),
  )

  it.instance("search top hits carry Refs blocks with caller source lines", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() =>
        fs.writeFile(
          path.join(test.directory, "glyphs.ts"),
          "export function trackedGlyph() {\n  return 'glyph'\n}\n",
        ),
      )
      yield* Effect.promise(() => fs.mkdir(path.join(test.directory, "consumers"), { recursive: true }))
      yield* Effect.promise(() =>
        fs.writeFile(
          path.join(test.directory, "consumers", "one.ts"),
          "import { trackedGlyph } from '../glyphs'\nexport const alpha = trackedGlyph()\nexport const beta = trackedGlyph()\n",
        ),
      )
      yield* Effect.promise(() =>
        fs.writeFile(
          path.join(test.directory, "consumers", "two.ts"),
          "import { trackedGlyph } from '../glyphs'\nexport const gamma = trackedGlyph()\nexport const delta = trackedGlyph()\n",
        ),
      )
      yield* initGraph()

      const result = yield* runSearch({ query: "trackedGlyph" })

      expect(result.metadata.results.some((item) => item.node.name === "trackedGlyph")).toBe(true)
      expect(result.metadata.results.some((item) => item.node.name === "trackedGlyph")).toBe(true)
      expect(result.output).toMatch(/Refs\(\d+\):/)
      expect(result.output).toContain("consumers/one.ts:2 export const alpha = trackedGlyph()")
      expect(result.output).toContain("consumers/two.ts:2 export const gamma = trackedGlyph()")
    }),
  )

  it.instance("refs enrichment degrades by budget: source text, then low-ranked blocks", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() =>
        fs.writeFile(
          path.join(test.directory, "glyphs.ts"),
          "export function trackedGlyph() {\n  return 'glyph'\n}\nexport function secondGlyph() {\n  return trackedGlyph()\n}\n",
        ),
      )
      yield* Effect.promise(() => fs.mkdir(path.join(test.directory, "consumers"), { recursive: true }))
      yield* Effect.promise(() =>
        fs.writeFile(
          path.join(test.directory, "consumers", "one.ts"),
          "import { trackedGlyph } from '../glyphs'\nexport const alpha = trackedGlyph()\n",
        ),
      )
      yield* Effect.promise(() =>
        fs.writeFile(
          path.join(test.directory, "consumers", "two.ts"),
          "import { trackedGlyph } from '../glyphs'\nexport const beta = trackedGlyph()\n",
        ),
      )
      yield* Effect.promise(() =>
        fs.writeFile(
          path.join(test.directory, "consumers", "three.ts"),
          "import { trackedGlyph } from '../glyphs'\nexport const zeta = trackedGlyph()\n",
        ),
      )

      const glyphNode = (id: string, name: string, filePath: string, startLine: number, endLine: number, kind: CodeGraphNode["kind"] = "function") =>
        ({ id, kind, name, qualifiedName: id, filePath, language: "typescript" as const, startLine, endLine, startColumn: 0, endColumn: 0, isExported: true, updatedAt: 0 })
      const glyph = glyphNode("fn:glyphs:trackedGlyph", "trackedGlyph", "glyphs.ts", 1, 3)
      const second = glyphNode("fn:glyphs:secondGlyph", "secondGlyph", "glyphs.ts", 4, 6)
      const oneAlpha = glyphNode("fn:one:alpha", "alpha", "consumers/one.ts", 2, 3)
      const twoBeta = glyphNode("fn:two:beta", "beta", "consumers/two.ts", 2, 3)
      const threeZeta = glyphNode("fn:three:zeta", "zeta", "consumers/three.ts", 2, 3)
      const oneFile = glyphNode("file:one", "one.ts", "consumers/one.ts", 1, 2, "file")
      const twoFile = glyphNode("file:two", "two.ts", "consumers/two.ts", 1, 2, "file")
      const threeFile = glyphNode("file:three", "three.ts", "consumers/three.ts", 1, 2, "file")
      const relation = (other: ReturnType<typeof glyphNode>, edgeKind: "calls" | "imports", line: number) => ({
        relation: edgeKind === "imports" ? "ImportedBy" : "CalledBy",
        direction: "incoming",
        edgeKind,
        edge: { source: other.id, target: glyph.id, kind: edgeKind, line, column: 1 },
        otherNode: other,
        sourceNode: other,
        targetNode: glyph,
        provenance: undefined,
        quality: "exact",
      })
      const fakeGraph = {
        files: () => [] as { path: string }[],
        incomingRelations: (id: string) => id === glyph.id
            ? [relation(oneAlpha, "calls", 2), relation(twoBeta, "calls", 2), relation(threeZeta, "calls", 2),
               relation(oneFile, "imports", 1), relation(twoFile, "imports", 1), relation(threeFile, "imports", 1)]
          : id === second.id ? [relation(twoFile, "imports", 1)] : [],
      }
      const state = { projectRoot: test.directory, artifact: "test", storePath: "test", graph: fakeGraph } as unknown as ProjectGraphState
      const run = (budgetBytes: number) =>
        Effect.promise(() => enrichQueryOutput(state, [glyph, second], { refs: true, budgetBytes }))

      // Thresholds computed with the same per-line cost the formatter uses (1 + utf8 bytes):
      // hit1 (6 sites) renders `Refs(6):` + 3 symbol sites + 2 file-level sites + `+1 more` hint;
      // hit2 (1 site) renders `Refs(1):` + 1 file-level site; excerpts cover both glyphs.ts hits.
      const bytes = (line: string) => 1 + new TextEncoder().encode(line).length
      const sumBytes = (lines: string[]) => lines.reduce((total, line) => total + bytes(line), 0)
      const bareHit1 = sumBytes([
        "  Refs(6):",
        "  consumers/one.ts:2",
        "  consumers/two.ts:2",
        "  consumers/three.ts:2",
        "  consumers/one.ts:1 (file-level)",
        "  consumers/two.ts:1 (file-level)",
        "  +1 more (chimera_audit ref:node:fn:glyphs:trackedGlyph 可展开)",
      ])
      const bareHit2 = sumBytes(["  Refs(1):", "  consumers/two.ts:1 (file-level)"])
      const excerptTotal = sumBytes([
        "  export function trackedGlyph() {",
        "  return 'glyph'",
        "  }",
        "  export function secondGlyph() {",
        "  return trackedGlyph()",
        "  }",
      ])

      const full = yield* run(100000)
      expect(full.lines).toContain("  Refs(6):")
      expect(full.lines).toContain("  consumers/one.ts:2 export const alpha = trackedGlyph()")
      expect(full.lines.some((line) => line.startsWith("  +1 more (chimera_audit ref:node:fn:glyphs:trackedGlyph"))).toBe(true)
      expect(full.lines).toContain("  Refs(1):")
      expect(full.lines).toContain("  return 'glyph'")

      // Budget = bare hit1 + bare hit2 + excerpts: Refs source text is stripped, blocks kept.
      const bare = yield* run(bareHit1 + bareHit2 + excerptTotal)
      expect(bare.lines).toContain("  Refs(6):")
      expect(bare.lines).toContain("  consumers/one.ts:2")
      expect(bare.lines).toContain("  consumers/three.ts:1 (file-level)")
      expect(bare.lines.some((line) => line.startsWith("  +1 more (chimera_audit"))).toBe(true)
      expect(bare.lines).not.toContain("export const alpha = trackedGlyph()")
      expect(bare.lines.every((line) => !/^  consumers\/[^:]+:\d+ [^(]/.test(line))).toBe(true)
      expect(bare.lines).toContain("  return 'glyph'")

      // Budget = bare hit1 + excerpts - 1: the lower-ranked Refs block drops before excerpts do.
      const noRefs = yield* run(bareHit1 + excerptTotal - 1)
      expect(noRefs.lines.some((line) => line.startsWith("  Refs("))).toBe(false)
      expect(noRefs.lines).toContain("  return 'glyph'")
      expect(noRefs.lines).toContain("  export function secondGlyph() {")

      // Budget 1: no enrichment survives.
      const none = yield* run(1)
      expect(none.lines.some((line) => line.startsWith("  Refs("))).toBe(false)
      expect(none.lines).not.toContain("  return 'glyph'")
      expect(none.lines).not.toContain("  Tests:")
    }),
  )
})

describe("tool.chimera audit_recent explicit edit-intent unlock", () => {
  it.instance("chimera_audit_recent releases the session's edit-intent claims and reports the unlock", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const target = path.join(test.directory, "unlock.ts")
      yield* trackWrite({
        filePath: target,
        content: "export const unlock = 1\n",
        patch: `--- unlock.ts
+++ unlock.ts
@@ -0,0 +1 @@
+export const unlock = 1
`,
        callID: "call_chimera_audit_explicit_unlock",
      })
      yield* Effect.promise(() =>
        registerEditIntentClaims(test.directory, {
          id: "predesign_unlock",
          sessionID: ctx.sessionID,
          agent: "build",
          files: ["unlock.ts"],
          intent: "unlock test",
        }),
      )
      yield* Effect.promise(() =>
        registerEditIntentWaiter(test.directory, {
          sessionID: "ses_unlock_waiter",
          filePath: "unlock.ts",
          blockerSessionID: ctx.sessionID,
          reason: "mutation_gate:edit",
        }),
      )

      const result = yield* runAuditRecent({ refresh: false })
      expect(result.output).toContain("Released 1 edit-intent claim(s): unlock.ts; woke 1 queued session(s).")
      const active = yield* Effect.promise(() => readActiveEditIntentClaims(test.directory, { sessionID: ctx.sessionID }))
      expect(active).toHaveLength(0)
      const woken = yield* Effect.promise(() =>
        readEditIntentWaiters(test.directory, { sessionID: "ses_unlock_waiter", status: "woken" }),
      )
      expect(woken).toHaveLength(1)
    }),
  )

  it.instance("chimera_audit_recent stays silent about edit-intent claims when the session holds none", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const target = path.join(test.directory, "quiet.ts")
      yield* trackWrite({
        filePath: target,
        content: "export const quiet = 1\n",
        patch: `--- quiet.ts
+++ quiet.ts
@@ -0,0 +1 @@
+export const quiet = 1
`,
        callID: "call_chimera_audit_explicit_quiet",
      })
      const result = yield* runAuditRecent({ refresh: false })
      expect(result.output).not.toContain("edit-intent claim")
    }),
  )

  it.instance("chimera_audit_recent degrades to an audit-less closeout that still releases claims without a graph", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      // No graph anywhere: claims still registered, and the explicit
      // closeout unlock must fire so the wake loop never waits on graph state.
      expect(CodeGraph.isInitialized(test.directory)).toBe(false)
      yield* Effect.promise(() =>
        registerEditIntentClaims(test.directory, {
          id: "predesign_nograph_unlock",
          sessionID: ctx.sessionID,
          agent: "build",
          files: ["loose.ts"],
          intent: "unlock without a graph",
        }),
      )
      yield* Effect.promise(() =>
        registerEditIntentWaiter(test.directory, {
          sessionID: "ses_nograph_waiter",
          filePath: "loose.ts",
          blockerSessionID: ctx.sessionID,
          reason: "mutation_gate:edit",
        }),
      )

      const result = yield* runAuditRecent({ refresh: false })
      expect(result.title).toBe("Chimera audit")
      expect(result.output).toContain("graph surface is not initialized")
      expect(result.output).toContain("Released 1 edit-intent claim(s): loose.ts; woke 1 queued session(s).")
      const active = yield* Effect.promise(() => readActiveEditIntentClaims(test.directory, { sessionID: ctx.sessionID }))
      expect(active).toHaveLength(0)
      const woken = yield* Effect.promise(() =>
        readEditIntentWaiters(test.directory, { sessionID: "ses_nograph_waiter", status: "woken" }),
      )
      expect(woken).toHaveLength(1)
    }),
  )
})
