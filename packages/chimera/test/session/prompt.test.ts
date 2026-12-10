import { NodeFileSystem } from "@effect/platform-node"
import CUTOFF_NOTE from "../../src/session/prompt/cutoff-note.txt"
import { FetchHttpClient } from "effect/unstable/http"
import { beforeEach, expect, test } from "bun:test"
import { Cause, Effect, Exit, Fiber, Layer } from "effect"
import path from "path"
import fs from "fs/promises"
import { fileURLToPath, pathToFileURL } from "url"
import { NamedError } from "@opencode-ai/core/util/error"
import { Agent as AgentSvc } from "../../src/agent/agent"
import { Bus } from "../../src/bus"
import { Command } from "../../src/command"
import { ChimeraPromptContext } from "@/chimera/prompt-context"
import { Config } from "@/config/config"
import { ConfigSubagentRouting } from "@/config/subagent-routing"
import { Auth } from "@/auth"
import { Image } from "../../src/image/image"
import { LSP } from "@/lsp/lsp"
import { Ledger } from "@/lsp/ledger"
import { MCP } from "../../src/mcp"
import { Permission } from "../../src/permission"
import { Plugin } from "../../src/plugin"
import { Provider as ProviderSvc } from "@/provider/provider"
import { Env } from "../../src/env"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { Question } from "../../src/question"
import { Todo } from "../../src/session/todo"
import { WorkBrief } from "../../src/session/work-brief"
import { Goal } from "../../src/session/goal"
import { ToolSearch } from "../../src/session/tool-search"
import { Session } from "@/session/session"
import { SessionMessageTable } from "../../src/storage/tables/session.sql"
import { LLM } from "../../src/session/llm"
import { MessageV2 } from "../../src/session/message-v2"
import { AppFileSystem } from "@opencode-ai/core/filesystem"
import { SessionCompaction } from "../../src/session/compaction"
import { RemoteCompaction } from "../../src/session/remote-compaction"
import { SessionSummary } from "../../src/session/summary"
import { Instruction } from "../../src/session/instruction"
import { SessionProcessor } from "../../src/session/processor"
import { SessionPrompt } from "../../src/session/prompt"
import { SessionRevert } from "../../src/session/revert"
import { SessionRunState } from "../../src/session/run-state"
import { MessageID, PartID, SessionID } from "../../src/contracts/session-ids"
import { SessionStatus } from "../../src/session/status"
import { SessionActivity } from "../../src/session/activity"
import { SessionV2 } from "../../src/v2/session"
import { SyncEvent } from "../../src/sync"
import { Skill } from "../../src/skill"
import { SystemPrompt } from "../../src/session/system"
import { Shell } from "../../src/shell/shell"
import { Snapshot } from "../../src/snapshot"
import { ToolRegistry } from "@/tool/registry"
import { DelegationLimiter } from "@/agent/delegation-limiter"
import { MemoryManagement } from "@/memory/management"
import { BrowserRuntime } from "@/browser/runtime"
import { Truncate } from "@/tool/truncate"
import * as Log from "@opencode-ai/core/util/log"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import * as Database from "../../src/storage/db"
import { Ripgrep } from "../../src/file/ripgrep"
import { Format } from "../../src/format"
import { provideTmpdirInstance, provideTmpdirServer } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { reply, TestLLMServer } from "../lib/llm-server"

void Log.init({ print: false })

let routingState: ConfigSubagentRouting.State = ConfigSubagentRouting.empty()
const routingLayer = Layer.succeed(
  ConfigSubagentRouting.Service,
  ConfigSubagentRouting.Service.of({
    get: () => Effect.succeed(routingState),
    prefer: () => Effect.die(new Error("unexpected preference mutation")),
    suppress: () => Effect.die(new Error("unexpected suppression mutation")),
    recordDelegation: () => Effect.succeed(routingState),
  }),
)

beforeEach(() => {
  routingState = ConfigSubagentRouting.empty()
})

const summary = Layer.succeed(
  SessionSummary.Service,
  SessionSummary.Service.of({
    summarize: () => Effect.void,
    diff: () => Effect.succeed([]),
    computeDiff: () => Effect.succeed([]),
  }),
)

const ref = {
  providerID: ProviderID.make("test"),
  modelID: ModelID.make("test-model"),
}

function defer<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function withSh<A, E, R>(fx: () => Effect.Effect<A, E, R>) {
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      const prev = process.env.SHELL
      process.env.SHELL = "/bin/sh"
      Shell.preferred.reset()
      return prev
    }),
    () => fx(),
    (prev) =>
      Effect.sync(() => {
        if (prev === undefined) delete process.env.SHELL
        else process.env.SHELL = prev
        Shell.preferred.reset()
      }),
  )
}

function toolPart(parts: MessageV2.Part[]) {
  return parts.find((part): part is MessageV2.ToolPart => part.type === "tool")
}

// Cancelling before the run is registered leaves it running to its own timeout,
// so wait for the tool part to reach the running state instead of assuming a
// fixed sleep was enough under suite load.
function waitForRunningTool(sessionID: SessionID) {
  return Effect.gen(function* () {
    for (let attempt = 0; attempt < 400; attempt++) {
      const messages = yield* MessageV2.filterCompactedEffect(sessionID)
      const running = messages
        .flatMap((message) => message.parts)
        .some((part) => part.type === "tool" && part.state.status === "running")
      if (running) return
      yield* Effect.sleep("25 millis")
    }
    yield* Effect.fail(new Error("tool never reached the running state"))
  })
}

function runtimeContextParts(messages: MessageV2.WithParts[]) {
  return messages
    .flatMap((msg) => msg.parts)
    .filter((part): part is MessageV2.TextPart => part.type === "text" && Boolean(part.metadata?.runtimeContext))
}

test("pre-save runtime-context lookup finds the newest metadata without consuming older history", () => {
  const sessionID = SessionID.make("session-runtime-context-lazy-history")
  const messageID = MessageID.ascending()
  const runtimePart = (hash: string): MessageV2.TextPart => ({
    id: PartID.ascending(),
    sessionID,
    messageID,
    type: "text",
    text: hash,
    metadata: {
      runtimeContext: {
        schemaVersion: 1,
        kind: "update",
        hash,
        sections: { workBrief: hash },
      },
    },
  })
  const consumed: string[] = []
  const history: Iterable<MessageV2.WithParts> = {
    *[Symbol.iterator]() {
      consumed.push("newest")
      yield {
        info: {} as MessageV2.Info,
        parts: [runtimePart("older-in-message"), runtimePart("newest")],
      }
      consumed.push("older")
      throw new Error("consumed older history")
    },
  }

  expect(SessionPrompt.latestRuntimeContext(history, true)?.hash).toBe("newest")
  expect(consumed).toEqual(["newest"])
})

type CompletedToolPart = MessageV2.ToolPart & { state: MessageV2.ToolStateCompleted }
type ErrorToolPart = MessageV2.ToolPart & { state: MessageV2.ToolStateError }

function completedTool(parts: MessageV2.Part[]) {
  const part = toolPart(parts)
  expect(part?.state.status).toBe("completed")
  return part?.state.status === "completed" ? (part as CompletedToolPart) : undefined
}

function errorTool(parts: MessageV2.Part[]) {
  const part = toolPart(parts)
  expect(part?.state.status).toBe("error")
  return part?.state.status === "error" ? (part as ErrorToolPart) : undefined
}

const mcp = Layer.succeed(
  MCP.Service,
  MCP.Service.of({
    status: () => Effect.succeed({}),
    statusSnapshot: () => Effect.succeed({}),
    ensure: () => Effect.void,
    clients: () => Effect.succeed({}),
    instructions: () => Effect.succeed([]),
    tools: () => Effect.succeed({}),
    prompts: () => Effect.succeed({}),
    promptsSnapshot: () => Effect.succeed({}),
    resources: () => Effect.succeed({}),
    resourcesSnapshot: () => Effect.succeed({}),
    resourceTemplates: () => Effect.succeed({}),
    add: () => Effect.succeed({ status: { status: "disabled" as const } }),
    connect: () => Effect.void,
    disconnect: () => Effect.void,
    getPrompt: () => Effect.succeed(undefined),
    readResource: () => Effect.succeed(undefined),
    startAuth: () => Effect.die("unexpected MCP auth in prompt-effect tests"),
    authenticate: () => Effect.die("unexpected MCP auth in prompt-effect tests"),
    finishAuth: () => Effect.die("unexpected MCP auth in prompt-effect tests"),
    removeAuth: () => Effect.void,
    supportsOAuth: () => Effect.succeed(false),
    hasStoredTokens: () => Effect.succeed(false),
    getAuthStatus: () => Effect.succeed("not_authenticated" as const),
  }),
)

const lsp = Layer.succeed(
  LSP.Service,
  LSP.Service.of({
    init: () => Effect.void,
    status: () => Effect.succeed([]),
    hasClients: () => Effect.succeed(false),
    touchFile: () => Effect.succeed(true),
    waitDiagnostics: () => Effect.succeed(true),
    diagnostics: () => Effect.succeed({}),
    hover: () => Effect.succeed(undefined),
    definition: () => Effect.succeed([]),
    typeDefinition: () => Effect.succeed([]),
    references: () => Effect.succeed([]),
    implementation: () => Effect.succeed([]),
    documentSymbol: () => Effect.succeed([]),
    workspaceSymbol: () => Effect.succeed([]),
    prepareCallHierarchy: () => Effect.succeed([]),
    incomingCalls: () => Effect.succeed([]),
    outgoingCalls: () => Effect.succeed([]),
  }),
)

const status = SessionStatus.layer.pipe(Layer.provideMerge(Bus.layer))
const run = SessionRunState.layer.pipe(Layer.provide(status))
const infra = Layer.mergeAll(NodeFileSystem.layer, CrossSpawnSpawner.defaultLayer)
function makeHttp(imageLayer: Layer.Layer<Image.Service> = Image.defaultLayer) {
  const deps = Layer.mergeAll(
    Session.defaultLayer,
    Snapshot.defaultLayer,
    LLM.defaultLayer,
    Env.defaultLayer,
    AgentSvc.defaultLayer,
    Command.defaultLayer,
    Permission.defaultLayer,
    ToolSearch.defaultLayer,
    Plugin.defaultLayer,
    Config.defaultLayer,
    routingLayer,
    Auth.defaultLayer,
    ProviderSvc.defaultLayer,
    Layer.mergeAll(lsp, Ledger.defaultLayer),
    mcp,
    AppFileSystem.defaultLayer,
    status,
    SyncEvent.defaultLayer,
  ).pipe(Layer.provideMerge(infra))
  const question = Question.layer.pipe(Layer.provideMerge(deps))
  const todo = Todo.layer.pipe(Layer.provideMerge(deps))
  const workBrief = WorkBrief.layer.pipe(Layer.provideMerge(deps))
  const goal = Goal.layer.pipe(Layer.provideMerge(deps))
  const activity = SessionActivity.layer.pipe(Layer.provideMerge(deps))
  const chimeraPromptContext = ChimeraPromptContext.layer.pipe(Layer.provideMerge(deps))
  const registry = ToolRegistry.layer.pipe(
    Layer.provideMerge(DelegationLimiter.defaultLayer),
    Layer.provide(Skill.defaultLayer),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(CrossSpawnSpawner.defaultLayer),
    Layer.provide(BrowserRuntime.defaultLayer),
    Layer.provide(Ripgrep.defaultLayer),
    Layer.provide(Format.defaultLayer),
    Layer.provide(MemoryManagement.defaultLayer),
    Layer.provideMerge(todo),
    Layer.provideMerge(workBrief),
    Layer.provideMerge(question),
    Layer.provideMerge(goal),
    Layer.provideMerge(deps),
  )
  const trunc = Truncate.layer.pipe(Layer.provideMerge(deps))
  const proc = SessionProcessor.layer.pipe(Layer.provide(summary), Layer.provide(imageLayer), Layer.provideMerge(deps))
  const compact = SessionCompaction.layer.pipe(
    Layer.provide(RemoteCompaction.disabledLayer),
    Layer.provideMerge(proc),
    Layer.provideMerge(deps),
  )
  return Layer.mergeAll(
    TestLLMServer.layer,
    SessionPrompt.layer.pipe(
      Layer.provide(SessionRevert.defaultLayer),
      Layer.provide(imageLayer),
      Layer.provide(RemoteCompaction.disabledLayer),
      Layer.provide(summary),
      Layer.provide(summary),
      Layer.provideMerge(run),
      Layer.provideMerge(compact),
      Layer.provideMerge(proc),
      Layer.provideMerge(registry),
      Layer.provideMerge(trunc),
      Layer.provideMerge(workBrief),
      Layer.provideMerge(activity),
      Layer.provideMerge(chimeraPromptContext),
      Layer.provide(Instruction.defaultLayer),
      Layer.provide(SystemPrompt.defaultLayer),
      Layer.provideMerge(deps),
    ),
  ).pipe(Layer.provide(summary))
}

const it = testEffect(makeHttp())
const unavailableImage = Layer.succeed(
  Image.Service,
  Image.Service.of({ normalize: () => Effect.fail(new Image.ResizerUnavailableError()) }),
)
const itNoResizer = testEffect(makeHttp(unavailableImage))
const unix = process.platform !== "win32" ? it.live : it.live.skip

// Config that registers a custom "test" provider with a "test-model" model
// so provider model lookup succeeds inside the loop.
const cfg = {
  provider: {
    test: {
      name: "Test",
      id: "test",
      env: [],
      npm: "@ai-sdk/openai-compatible",
      models: {
        "test-model": {
          id: "test-model",
          name: "Test Model",
          attachment: false,
          reasoning: false,
          temperature: false,
          tool_call: true,
          release_date: "2025-01-01",
          limit: { context: 100000, output: 10000 },
          cost: { input: 0, output: 0 },
          options: {},
        },
      },
      options: {
        apiKey: "test-key",
        baseURL: "http://localhost:1/v1",
      },
    },
    replay: {
      name: "Replay Provider",
      id: "replay",
      env: [],
      npm: "@ai-sdk/openai",
      wire_api: "responses" as const,
      remote_compaction: {
        profile: "codex-responses" as const,
        protocols: ["v2", "legacy"] as ["v2", "legacy"],
        auth: "provider-bearer" as const,
      },
      models: {
        model: {
          id: "model",
          name: "Replay Model",
          attachment: false,
          reasoning: true,
          temperature: false,
          tool_call: true,
          release_date: "2025-01-01",
          limit: { context: 100000, output: 10000 },
          cost: { input: 0, output: 0 },
          options: {},
          wire_api: "responses" as const,
          remote_compaction: true,
        },
        other: {
          id: "other",
          name: "Other Replay Model",
          attachment: false,
          reasoning: true,
          temperature: false,
          tool_call: true,
          release_date: "2025-01-01",
          limit: { context: 100000, output: 10000 },
          cost: { input: 0, output: 0 },
          options: {},
          wire_api: "responses" as const,
          remote_compaction: true,
        },
      },
      options: { apiKey: "test-key" },
    },
    openai: {
      name: "OpenAI",
      id: "openai",
      env: [],
      npm: "@ai-sdk/openai",
      models: {
        "gpt-5": {
          id: "gpt-5",
          name: "GPT-5",
          attachment: false,
          reasoning: true,
          temperature: false,
          tool_call: true,
          release_date: "2025-01-01",
          limit: { context: 100000, output: 10000 },
          cost: { input: 0, output: 0 },
          options: {},
        },
      },
      options: { apiKey: "test-key" },
    },
  },
}

function providerCfg(url: string) {
  return {
    ...cfg,
    provider: {
      ...cfg.provider,
      test: {
        ...cfg.provider.test,
        options: {
          ...cfg.provider.test.options,
          baseURL: url,
        },
      },
      replay: {
        ...cfg.provider.replay,
        options: {
          ...cfg.provider.replay.options,
          baseURL: url,
        },
      },
    },
  }
}

// Snapshot tracking spawns ~11 git processes on a session's first LLM step
// (~1s+). These loop-semantics tests don't exercise snapshots; disabling keeps
// their live budgets stable on machines with slow process spawn. Tests that
// spawn a real shell additionally get a 10s budget (shell spawn dominates).
function providerCfgNoSnapshot(url: string) {
  return { ...providerCfg(url), snapshot: false }
}

const user = Effect.fn("test.user")(function* (sessionID: SessionID, text: string) {
  const session = yield* Session.Service
  const msg = yield* session.updateMessage({
    id: MessageID.ascending(),
    role: "user",
    sessionID,
    agent: "build",
    model: ref,
    time: { created: Date.now() },
  })
  yield* session.updatePart({
    id: PartID.ascending(),
    messageID: msg.id,
    sessionID,
    type: "text",
    text,
  })
  return msg
})

// A synthetic runtime-context message shaped like ensureRuntimeContext's
// persistence: a deliberately stale hash makes the next loop step write an
// update, the inter-step message that used to shadow the turn owner's format.
const runtimeContextMessage = Effect.fn("test.runtimeContextMessage")(function* (
  sessionID: SessionID,
  hash: string,
) {
  const session = yield* Session.Service
  const msg = yield* session.updateMessage({
    id: MessageID.ascending(),
    role: "user",
    sessionID,
    agent: "build",
    model: ref,
    time: { created: Date.now() },
  })
  yield* session.updatePart({
    id: PartID.ascending(),
    messageID: msg.id,
    sessionID,
    type: "text",
    text: "<system-reminder>runtime context</system-reminder>",
    synthetic: true,
    metadata: {
      runtimeContext: {
        schemaVersion: 1,
        kind: "snapshot",
        hash,
        sections: { workBrief: hash },
      },
    },
  })
  return msg
})

const remoteCompactionLock = Effect.fn("test.remoteCompactionLock")(function* (
  sessionID: SessionID,
  model = { providerID: ProviderID.make("openai"), modelID: ModelID.make("gpt-5") },
) {
  const session = yield* Session.Service
  const msg = yield* session.updateMessage({
    id: MessageID.ascending(),
    role: "user",
    sessionID,
    agent: "build",
    model,
    time: { created: Date.now() },
  })
  yield* session.updatePart({
    id: PartID.ascending(),
    messageID: msg.id,
    sessionID,
    type: "compaction",
    auto: true,
    remote: {
      providerID: "openai",
      endpoint: "codex",
      implementation: "responses_compaction_v2",
      modelID: model.modelID,
      output: [{ type: "compaction", encrypted_content: "encrypted" }],
    },
  })
  return msg
})

const genericRemoteCompactionLock = Effect.fn("test.genericRemoteCompactionLock")(function* (
  sessionID: SessionID,
  compatibilityKey: string,
  encryptedContent: string,
  model = { providerID: ProviderID.make("replay"), modelID: ModelID.make("model") },
) {
  const session = yield* Session.Service
  const msg = yield* session.updateMessage({
    id: MessageID.ascending(),
    role: "user",
    sessionID,
    agent: "build",
    model,
    time: { created: Date.now() },
  })
  yield* session.updatePart({
    id: PartID.ascending(),
    messageID: msg.id,
    sessionID,
    type: "compaction",
    auto: true,
    remote: {
      providerID: model.providerID,
      endpoint: "provider",
      driver: "codex-responses",
      profile: "codex-responses",
      implementation: "responses_compaction_v2",
      modelID: model.modelID,
      wireModelID: model.modelID,
      replay: {
        format: "responses_compaction_v1",
        wire_api: "responses",
        compatibility_key: compatibilityKey,
      },
      output: [{ type: "compaction", encrypted_content: encryptedContent }],
    },
  })
  const assistant: MessageV2.Assistant = {
    id: MessageID.ascending(),
    role: "assistant",
    parentID: msg.id,
    sessionID,
    mode: "build",
    agent: "build",
    summary: true,
    finish: "stop",
    cost: 0,
    path: { cwd: "/tmp", root: "/tmp" },
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    modelID: model.modelID,
    providerID: model.providerID,
    time: { created: Date.now() },
  }
  yield* session.updateMessage(assistant)
  yield* session.updatePart({
    id: PartID.ascending(),
    messageID: assistant.id,
    sessionID,
    type: "text",
    text: "opaque remote summary sentinel",
  })
})

const seed = Effect.fn("test.seed")(function* (sessionID: SessionID, opts?: { finish?: string }) {
  const session = yield* Session.Service
  const msg = yield* user(sessionID, "hello")
  const assistant: MessageV2.Assistant = {
    id: MessageID.ascending(),
    role: "assistant",
    parentID: msg.id,
    sessionID,
    mode: "build",
    agent: "build",
    cost: 0,
    path: { cwd: "/tmp", root: "/tmp" },
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    modelID: ref.modelID,
    providerID: ref.providerID,
    time: { created: Date.now() },
    ...(opts?.finish ? { finish: opts.finish } : {}),
  }
  yield* session.updateMessage(assistant)
  yield* session.updatePart({
    id: PartID.ascending(),
    messageID: assistant.id,
    sessionID,
    type: "text",
    text: "hi there",
  })
  return { user: msg, assistant }
})

const addSubtask = (sessionID: SessionID, messageID: MessageID, model = ref) =>
  Effect.gen(function* () {
    const session = yield* Session.Service
    yield* session.updatePart({
      id: PartID.ascending(),
      messageID,
      sessionID,
      type: "subtask",
      prompt: "look into the cache key path",
      description: "inspect bug",
      agent: "general",
      model,
    })
  })

const boot = Effect.fn("test.boot")(function* (input?: { title?: string }) {
  const config = yield* Config.Service
  const prompt = yield* SessionPrompt.Service
  const run = yield* SessionRunState.Service
  const sessions = yield* Session.Service
  yield* config.get()
  const chat = yield* sessions.create(input ?? { title: "Pinned" })
  return { prompt, run, sessions, chat }
})

it.live("allows the locked remote compaction model", () =>
  provideTmpdirInstance(
    () =>
      Effect.gen(function* () {
        const { prompt, sessions, chat } = yield* boot()
        const locked = { providerID: ProviderID.make("openai"), modelID: ModelID.make("gpt-5") }
        yield* remoteCompactionLock(chat.id, locked)

        const result = yield* prompt.prompt({
          sessionID: chat.id,
          agent: "build",
          model: locked,
          noReply: true,
          parts: [{ type: "text", text: "continue" }],
        })
        const lock = yield* sessions.remoteCompactionLock(chat.id)

        expect(result.info.role).toBe("user")
        expect(result.info.role === "user" ? result.info.model.modelID : undefined).toBe(locked.modelID)
        expect(lock?.modelID).toBe(locked.modelID)
      }),
    { git: true, config: cfg },
  ),
)

it.live("normalizes over-limit image attachments before persisting", () =>
  provideTmpdirInstance(
    () =>
      Effect.gen(function* () {
        const { prompt, sessions, chat } = yield* boot()
        const fixture = yield* Effect.promise(() =>
          Bun.file(path.join(import.meta.dir, "..", "image", "fixtures", "picture-5mb-base64.png")).arrayBuffer(),
        )
        const url = `data:image/png;base64,${Buffer.from(fixture).toString("base64")}`
        yield* prompt.prompt({
          sessionID: chat.id,
          agent: "build",
          model: ref,
          noReply: true,
          parts: [{ type: "file", mime: "image/png", url }],
        })

        const filePart = (yield* sessions.messages({ sessionID: chat.id }))
          .flatMap((message) => message.parts)
          .find((part) => part.type === "file")
        expect(filePart).toBeDefined()
        if (filePart?.type === "file") {
          expect(filePart.url).not.toBe(url)
          expect(filePart.url.startsWith("data:")).toBe(true)
          expect(filePart.url.length).toBeLessThan(url.length)
        }
      }),
    { git: true, config: cfg },
  ),
)

itNoResizer.live("persists the original image attachment when the resizer is unavailable", () =>
    provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const { prompt, sessions, chat } = yield* boot()
          const fixture = yield* Effect.promise(() =>
            Bun.file(path.join(import.meta.dir, "..", "image", "fixtures", "picture-5mb-base64.png")).arrayBuffer(),
          )
          const url = `data:image/png;base64,${Buffer.from(fixture).toString("base64")}`
          yield* prompt.prompt({
            sessionID: chat.id,
            agent: "build",
            model: ref,
            noReply: true,
            parts: [{ type: "file", mime: "image/png", url }],
          })

          const filePart = (yield* sessions.messages({ sessionID: chat.id }))
            .flatMap((message) => message.parts)
            .find((part) => part.type === "file")
          expect(filePart?.type === "file" ? filePart.url : undefined).toBe(url)
        }),
      { git: true, config: cfg },
    ),
  )

it.live("fails with a size error when auto_resize is disabled and the image is over-limit", () =>
  provideTmpdirInstance(
    () =>
      Effect.gen(function* () {
        const { prompt, chat } = yield* boot()
        const fixture = yield* Effect.promise(() =>
          Bun.file(path.join(import.meta.dir, "..", "image", "fixtures", "picture-5mb-base64.png")).arrayBuffer(),
        )
        const url = `data:image/png;base64,${Buffer.from(fixture).toString("base64")}`
        const exit = yield* prompt
          .prompt({
            sessionID: chat.id,
            agent: "build",
            model: ref,
            noReply: true,
            parts: [{ type: "file", mime: "image/png", url }],
          })
          .pipe(Effect.exit)
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBeInstanceOf(Image.SizeError)
      }),
    {
      git: true,
      config: {
        ...cfg,
        attachment: { image: { auto_resize: false } },
      },
    },
  ),
)

it.live("rejects model changes after remote compaction", () =>
  provideTmpdirInstance(
    () =>
      Effect.gen(function* () {
        const { prompt, chat } = yield* boot()
        yield* remoteCompactionLock(chat.id)

        const promptExit = yield* prompt
          .prompt({
            sessionID: chat.id,
            agent: "build",
            model: ref,
            noReply: true,
            parts: [{ type: "text", text: "switch" }],
          })
          .pipe(Effect.exit)
        expect(Exit.isFailure(promptExit)).toBe(true)
        if (Exit.isFailure(promptExit)) {
          const error = Cause.squash(promptExit.cause)
          expect(error).toBeInstanceOf(NamedError.Unknown)
          if (NamedError.Unknown.isInstance(error)) expect(error.data.message).toContain("locked to openai/gpt-5")
        }

        const shellExit = yield* prompt
          .shell({ sessionID: chat.id, agent: "build", model: ref, command: "echo hi" })
          .pipe(Effect.exit)
        expect(Exit.isFailure(shellExit)).toBe(true)
        if (Exit.isFailure(shellExit)) {
          const error = Cause.squash(shellExit.cause)
          expect(error).toBeInstanceOf(NamedError.Unknown)
          if (NamedError.Unknown.isInstance(error)) expect(error.data.message).toContain("locked to openai/gpt-5")
        }
      }),
    { git: true, config: cfg },
  ),
)

it.live("generic route drift resumes with persisted full text history", () =>
  provideTmpdirServer(
    Effect.fnUntraced(function* ({ llm }) {
      const { prompt, sessions, chat } = yield* boot()
      const model = { providerID: ProviderID.make("replay"), modelID: ModelID.make("model") }
      const encryptedContent = "route-drift-encrypted-ciphertext-sentinel"
      yield* seed(chat.id)
      yield* genericRemoteCompactionLock(chat.id, "stale-route-binding", encryptedContent, model)
      yield* llm.text("resumed")

      const result = yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        model,
        parts: [{ type: "text", text: "continue after route drift" }],
      })

      expect(result.info.role).toBe("assistant")
      const persisted = JSON.stringify(yield* sessions.messages({ sessionID: chat.id }))
      expect(persisted).toContain("continue after route drift")
      const body = JSON.stringify((yield* llm.inputs).at(-1))
      expect(body).toContain("hello")
      expect(body).toContain("hi there")
      expect(body).toContain("continue after route drift")
      expect(body).not.toContain("__chimera_remote_compaction")
      expect(body).not.toContain("opaque remote summary sentinel")
      expect(body).not.toContain(encryptedContent)
    }),
    { git: true, config: providerCfg },
  ),
)

it.live("generic provider or logical model mismatch fails before persistence and LLM", () =>
  provideTmpdirServer(
    Effect.fnUntraced(function* ({ llm }) {
      const { prompt, sessions } = yield* boot()
      const cases = [
        {
          title: "Provider mismatch",
          model: ref,
          text: "provider mismatch must not persist",
        },
        {
          title: "Logical model mismatch",
          model: { providerID: ProviderID.make("replay"), modelID: ModelID.make("other") },
          text: "logical model mismatch must not persist",
        },
      ]
      for (const item of cases) {
        const chat = yield* sessions.create({ title: item.title })
        yield* genericRemoteCompactionLock(
          chat.id,
          "persisted-route-binding",
          "mismatch-encrypted-ciphertext-sentinel",
        )
        const before = yield* sessions.messages({ sessionID: chat.id })

        const exit = yield* prompt
          .prompt({
            sessionID: chat.id,
            agent: "build",
            model: item.model,
            parts: [{ type: "text", text: item.text }],
          })
          .pipe(Effect.exit)

        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
          const error = Cause.squash(exit.cause)
          expect(error).toBeInstanceOf(NamedError.Unknown)
          if (NamedError.Unknown.isInstance(error)) expect(error.data.message).toContain("locked to replay/model")
        }
        expect(yield* sessions.messages({ sessionID: chat.id })).toEqual(before)
      }
      expect(yield* llm.calls).toBe(0)
    }),
    { git: true, config: providerCfg },
  ),
)

// Loop semantics

it.live("loop exits immediately when last assistant has stop finish", () =>
  provideTmpdirServer(
    Effect.fnUntraced(function* ({ llm }) {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* seed(chat.id, { finish: "stop" })

      const result = yield* prompt.loop({ sessionID: chat.id })
      expect(result.info.role).toBe("assistant")
      if (result.info.role === "assistant") expect(result.info.finish).toBe("stop")
      expect(yield* llm.calls).toBe(0)
    }),
    { git: true, config: providerCfg },
  ),
)

it.live("loop calls LLM and returns assistant message", () =>
  provideTmpdirServer(
    Effect.fnUntraced(function* ({ llm }) {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Pinned",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "hello" }],
      })
      yield* llm.text("world")

      const result = yield* prompt.loop({ sessionID: chat.id })
      expect(result.info.role).toBe("assistant")
      const parts = result.parts.filter((p) => p.type === "text")
      expect(parts.some((p) => p.type === "text" && p.text === "world")).toBe(true)
      expect(yield* llm.hits).toHaveLength(1)
    }),
    { git: true, config: providerCfg },
  ),
)

it.live("loop skips stale compaction task when a newer user is present", () =>
  provideTmpdirServer(
    Effect.fnUntraced(function* ({ llm }) {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Pinned",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      const stale = yield* sessions.updateMessage({
        id: MessageID.ascending(),
        role: "user",
        sessionID: chat.id,
        agent: "build",
        model: ref,
        time: { created: Date.now() },
      })
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: stale.id,
        sessionID: chat.id,
        type: "compaction",
        auto: true,
      })
      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "latest" }],
      })
      const latest = (yield* sessions.messages({ sessionID: chat.id })).at(-1)?.info
      expect(latest?.role).toBe("user")
      yield* llm.text("handled latest")

      const result = yield* prompt.loop({ sessionID: chat.id })
      const all = yield* sessions.messages({ sessionID: chat.id })

      expect(result.info.role).toBe("assistant")
      if (result.info.role === "assistant") {
        expect(result.info.mode).toBe("build")
        expect(result.info.parentID).not.toBe(stale.id)
      }
      expect(all.some((msg) => msg.info.role === "assistant" && msg.info.mode === "compaction")).toBe(false)
      expect(yield* llm.calls).toBe(1)
    }),
    { git: true, config: providerCfg },
  ),
)

it.live("loop does not auto-compact stale preserved-tail tokens when a newer summary exists", () =>
  provideTmpdirServer(
    Effect.fnUntraced(function* ({ dir, llm }) {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Stale tail guard",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      const tailUser = yield* user(chat.id, "tail question")
      const tailAssistant: MessageV2.Assistant = {
        id: MessageID.ascending(),
        role: "assistant",
        parentID: tailUser.id,
        sessionID: chat.id,
        mode: "build",
        agent: "build",
        cost: 0,
        path: { cwd: dir, root: dir },
        tokens: { total: 95_000, input: 90_000, output: 5_000, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: ref.modelID,
        providerID: ref.providerID,
        time: { created: Date.now() },
        finish: "end_turn",
      }
      yield* sessions.updateMessage(tailAssistant)
      const compactionUser = yield* sessions.updateMessage({
        id: MessageID.ascending(),
        role: "user",
        sessionID: chat.id,
        agent: "build",
        model: ref,
        time: { created: Date.now() },
      })
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: compactionUser.id,
        sessionID: chat.id,
        type: "compaction",
        auto: true,
        tail_start_id: tailUser.id,
      })
      const summary: MessageV2.Assistant = {
        id: MessageID.ascending(),
        role: "assistant",
        parentID: compactionUser.id,
        sessionID: chat.id,
        mode: "compaction",
        agent: "build",
        cost: 0,
        path: { cwd: dir, root: dir },
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: ref.modelID,
        providerID: ref.providerID,
        time: { created: Date.now() },
        summary: true,
        finish: "end_turn",
      }
      yield* sessions.updateMessage(summary)
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: summary.id,
        sessionID: chat.id,
        type: "text",
        text: "compacted summary",
      })
      yield* user(chat.id, "continue the task")
      yield* llm.text("handled continuation")

      yield* prompt.loop({ sessionID: chat.id })

      const all = yield* sessions.messages({ sessionID: chat.id })
      expect(all.flatMap((msg) => msg.parts).filter((part) => part.type === "compaction")).toHaveLength(1)
    }),
    { git: true, config: providerCfgNoSnapshot },
  ),
)

it.live("loop auto-compacts an overflowing last turn when no newer summary exists", () =>
  provideTmpdirServer(
    Effect.fnUntraced(function* ({ dir, llm }) {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Overflow without summary",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      const previous = yield* user(chat.id, "previous question")
      const overflowing: MessageV2.Assistant = {
        id: MessageID.ascending(),
        role: "assistant",
        parentID: previous.id,
        sessionID: chat.id,
        mode: "build",
        agent: "build",
        cost: 0,
        path: { cwd: dir, root: dir },
        tokens: { total: 95_000, input: 90_000, output: 5_000, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: ref.modelID,
        providerID: ref.providerID,
        time: { created: Date.now() },
        finish: "end_turn",
      }
      yield* sessions.updateMessage(overflowing)
      yield* user(chat.id, "next question")
      yield* llm.text("compaction summary")
      yield* llm.text("handled next question")

      yield* prompt.loop({ sessionID: chat.id })

      const all = yield* sessions.messages({ sessionID: chat.id })
      expect(all.flatMap((msg) => msg.parts).filter((part) => part.type === "compaction").length).toBeGreaterThan(0)
    }),
    { git: true, config: providerCfgNoSnapshot },
  ),
)

it.live("prompt emits v2 prompted and synthetic events", () =>
  provideTmpdirServer(
    Effect.fnUntraced(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })

      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        parts: [
          { type: "text", text: "hello v2" },
          {
            type: "file",
            mime: "text/plain",
            filename: "note.txt",
            url: "data:text/plain;base64,bm90ZSBjb250ZW50",
          },
        ],
      })

      const messages = yield* SessionV2.Service.use((session) => session.messages({ sessionID: chat.id })).pipe(
        Effect.provide(SessionV2.defaultLayer),
      )
      const row = Database.use((db) =>
        db.select().from(SessionMessageTable).where(Database.eq(SessionMessageTable.session_id, chat.id)).get(),
      )
      expect(messages.find((message) => message.type === "user")).toMatchObject({ type: "user", text: "hello v2" })
      expect(typeof row?.data.time.created).toBe("number")
      expect(messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "synthetic", text: expect.stringContaining("Called the Read tool") }),
          expect.objectContaining({ type: "synthetic", text: "note content" }),
        ]),
      )
    }),
    { git: true, config: providerCfg },
  ),
)

it.live("static loop returns assistant text through local provider", () =>
  provideTmpdirServer(
    Effect.fnUntraced(function* ({ llm }) {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({
        title: "Prompt provider",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })

      yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "hello" }],
      })

      yield* llm.text("world")

      const result = yield* prompt.loop({ sessionID: session.id })
      expect(result.info.role).toBe("assistant")
      expect(result.parts.some((part) => part.type === "text" && part.text === "world")).toBe(true)
      expect(yield* llm.hits).toHaveLength(1)
      expect(yield* llm.pending).toBe(0)
    }),
    { git: true, config: providerCfg },
  ),
)

it.live("injects current work brief into the LLM input", () =>
  provideTmpdirServer(
    Effect.fnUntraced(function* ({ llm }) {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const workBrief = yield* WorkBrief.Service
      const session = yield* sessions.create({
        title: "Work brief",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })

      yield* workBrief.update({
        sessionID: session.id,
        brief: WorkBrief.normalize({
          intent: "ship prompt suffix",
          confirmedDecisions: ["Use mutable suffix instead of rewriting history."],
        }),
      })

      yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "hello" }],
      })

      yield* llm.text("world")
      yield* prompt.loop({ sessionID: session.id })

      const input = (yield* llm.inputs).at(-1) as { messages?: Array<{ role?: string; content?: unknown }> } | undefined
      const messages = input?.messages ?? []
      const runtimeIndex = messages.findIndex((msg) => msg.role === "user" && JSON.stringify(msg).includes("ship prompt suffix"))
      const userIndex = messages.findIndex((msg) => msg.role === "user" && JSON.stringify(msg).includes("hello"))
      expect(runtimeIndex).toBeGreaterThan(-1)
      expect(userIndex).toBeGreaterThan(runtimeIndex)
      expect(JSON.stringify(messages.filter((msg) => msg.role === "system"))).not.toContain("ship prompt suffix")
      const body = JSON.stringify(messages)
      expect(body).toContain("## Current Work Brief")
      expect(body).toContain("Use mutable suffix instead of rewriting history.")
    }),
    { git: true, config: providerCfg },
  ),
)

it.live("persists runtime context and appends updates only when it changes", () =>
  provideTmpdirServer(
    Effect.fnUntraced(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const workBrief = yield* WorkBrief.Service
      const session = yield* sessions.create({
        title: "Runtime context persistence",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      const runtimeParts = runtimeContextParts(yield* sessions.messages({ sessionID: session.id }))

      expect(runtimeParts).toHaveLength(0)
      yield* workBrief.update({
        sessionID: session.id,
        brief: WorkBrief.normalize({ intent: "first cache baseline" }),
      })
      yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "first" }],
      })
      const first = runtimeContextParts(yield* sessions.messages({ sessionID: session.id }))
      expect(first).toHaveLength(1)
      expect(first[0]?.metadata?.runtimeContext.kind).toBe("snapshot")
      expect(first[0]?.metadata?.runtimeContext.sections).toHaveProperty("subagentModels")
      expect(first[0]?.metadata?.runtimeContext.sections).toHaveProperty("subagentScheduling")
      expect(first[0]?.text).toContain("## Available Subagent Model Identities")
      expect(first[0]?.text).toContain("subagent_model_routes")
      expect(first[0]?.text).toContain("## Subagent Model Scheduling")
      expect(first[0]?.text).toContain("No model selector + workload => scheduler picks")

      yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "second" }],
      })
      const unchanged = runtimeContextParts(yield* sessions.messages({ sessionID: session.id }))
      expect(unchanged).toHaveLength(1)

      yield* workBrief.update({
        sessionID: session.id,
        brief: WorkBrief.normalize({ intent: "second cache baseline" }),
      })
      yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "third" }],
      })
      const changed = runtimeContextParts(yield* sessions.messages({ sessionID: session.id }))
      expect(changed).toHaveLength(2)
      expect(changed[1]?.metadata?.runtimeContext.kind).toBe("update")
      expect(changed[1]?.text).toContain("Runtime Context Update")
      expect(changed[1]?.text).toContain("second cache baseline")
    }),
    { git: true, config: providerCfg },
  ),
)

it.live("updates subagent model context once when effective task_model visibility changes", () =>
  provideTmpdirServer(
    Effect.fnUntraced(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({ title: "Subagent model visibility" })

      yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "first" }],
      })
      const first = runtimeContextParts(yield* sessions.messages({ sessionID: session.id }))
      expect(first).toHaveLength(1)
      expect(first[0]?.text).toContain('"test-model": 1 route')

      yield* sessions.setPermission({
        sessionID: session.id,
        permission: [{ permission: "task_model", pattern: "test/*", action: "deny" }],
      })
      yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "second" }],
      })
      const changed = runtimeContextParts(yield* sessions.messages({ sessionID: session.id }))
      expect(changed).toHaveLength(2)
      expect(changed[1]?.metadata?.runtimeContext.kind).toBe("update")
      expect(changed[1]?.metadata?.runtimeContext.sections).toHaveProperty("subagentScheduling")
      expect(changed[1]?.text).toContain("Available Subagent Model Identities")
      expect(changed[1]?.text).not.toContain('"test-model": 1 route')
      expect(changed[1]?.text).not.toContain("Subagent Model Scheduling")

      yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "third" }],
      })
      expect(runtimeContextParts(yield* sessions.messages({ sessionID: session.id }))).toHaveLength(2)
    }),
    { git: true, config: providerCfg },
  ),
)

it.live("updates subagent model context when the preferred route changes within the same provider", () =>
  provideTmpdirServer(
    Effect.fnUntraced(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({ title: "Preferred route change" })
      const prefer = (model: string): ConfigSubagentRouting.State => ({
        ...ConfigSubagentRouting.empty(),
        revision: 1,
        global: {
          providers: {},
          routes: {
            "shared-deployment": {
              [model]: { preference: { weight: 1, activity: 0, revision: 1 } },
            },
          },
        },
      })

      routingState = prefer("test/first-model")
      yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "first" }],
      })
      const first = runtimeContextParts(yield* sessions.messages({ sessionID: session.id }))
      expect(first).toHaveLength(1)
      expect(first[0]?.text).toContain("preferred test")
      expect(first[0]?.metadata?.runtimeContext.sections).toHaveProperty("subagentScheduling")

      routingState = prefer("test/second-model")
      yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "second" }],
      })
      const changed = runtimeContextParts(yield* sessions.messages({ sessionID: session.id }))
      expect(changed).toHaveLength(2)
      expect(changed[1]?.metadata?.runtimeContext.kind).toBe("update")
      expect(changed[1]?.text).toContain("preferred test")

      yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "third" }],
      })
      expect(runtimeContextParts(yield* sessions.messages({ sessionID: session.id }))).toHaveLength(2)
    }),
    {
      git: true,
      config: (url: string) => {
        const base = providerCfg(url)
        return {
          ...base,
          provider: {
            ...base.provider,
            test: {
              ...base.provider.test,
              models: {
                ...base.provider.test.models,
                "first-model": {
                  ...base.provider.test.models["test-model"],
                  id: "first-model",
                  name: "First Model",
                  capability_model_id: "shared-deployment",
                },
                "second-model": {
                  ...base.provider.test.models["test-model"],
                  id: "second-model",
                  name: "Second Model",
                  capability_model_id: "shared-deployment",
                },
              },
            },
          },
        }
      },
    },
  ),
)

it.live("omits subagent model context when delegation is denied or tools are disabled", () =>
  provideTmpdirServer(
    Effect.fnUntraced(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const parent = yield* sessions.create({ title: "Parent" })
      const child = yield* sessions.create({ title: "Child", parentID: parent.id })
      const denied = yield* sessions.create({
        title: "Denied",
        permission: [{ permission: "task" as const, pattern: "*" as const, action: "deny" as const }],
      })
      const disabled = yield* sessions.create({ title: "Disabled" })

      yield* prompt.prompt({
        sessionID: child.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "child" }],
      })
      yield* prompt.prompt({
        sessionID: denied.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "denied" }],
      })
      yield* prompt.prompt({
        sessionID: disabled.id,
        agent: "build",
        noReply: true,
        tools: { task: false, chimera_swarm: false },
        parts: [{ type: "text", text: "disabled" }],
      })

      // A delegation-capable child session (below the depth cap, task permission allowed)
      // sees the subagent model catalog.
      const childParts = runtimeContextParts(yield* sessions.messages({ sessionID: child.id }))
      expect(childParts.some((part) => part.text.includes("Available Subagent Model Identities"))).toBe(true)

      for (const sessionID of [denied.id, disabled.id]) {
        const parts = runtimeContextParts(yield* sessions.messages({ sessionID }))
        expect(parts.some((part) => part.metadata?.runtimeContext.sections.subagentModels !== undefined)).toBe(false)
        expect(parts.some((part) => part.text.includes("Available Subagent Model Identities"))).toBe(false)
        expect(parts.some((part) => part.metadata?.runtimeContext.sections.subagentScheduling !== undefined)).toBe(false)
        expect(parts.some((part) => part.text.includes("Subagent Model Scheduling"))).toBe(false)
      }
    }),
    { git: true, config: providerCfg },
  ),
)

it.live("can disable scheduling context without hiding subagent model identities", () =>
  provideTmpdirServer(
    Effect.fnUntraced(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({ title: "Scheduling disabled" })

      yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "first" }],
      })

      const parts = runtimeContextParts(yield* sessions.messages({ sessionID: session.id }))
      expect(parts).toHaveLength(1)
      expect(parts[0]?.metadata?.runtimeContext.sections).toHaveProperty("subagentModels")
      expect(parts[0]?.metadata?.runtimeContext.sections).not.toHaveProperty("subagentScheduling")
      expect(parts[0]?.text).toContain("Available Subagent Model Identities")
      expect(parts[0]?.text).not.toContain("Subagent Model Scheduling")
    }),
    {
      git: true,
      config: (url: string) => ({
        ...providerCfg(url),
        delegation: { scheduling: { enabled: false } },
      }),
    },
  ),
)

it.live("appends a runtime update when scheduling context is disabled", () =>
  provideTmpdirServer(
    Effect.fnUntraced(function* () {
      const config = yield* Config.Service
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({ title: "Scheduling context update" })

      yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "first" }],
      })
      const first = runtimeContextParts(yield* sessions.messages({ sessionID: session.id }))
      expect(first).toHaveLength(1)
      expect(first[0]?.metadata?.runtimeContext.sections).toHaveProperty("subagentScheduling")

      yield* config.update({ delegation: { scheduling: { enabled: false } } })
      yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "second" }],
      })
      const changed = runtimeContextParts(yield* sessions.messages({ sessionID: session.id }))
      expect(changed).toHaveLength(2)
      expect(changed[1]?.metadata?.runtimeContext.kind).toBe("update")
      expect(changed[1]?.metadata?.runtimeContext.sections).toHaveProperty("subagentModels")
      expect(changed[1]?.metadata?.runtimeContext.sections).not.toHaveProperty("subagentScheduling")
      expect(changed[1]?.text).toContain("Removed Sections:")
      expect(changed[1]?.text).toContain("- subagentScheduling")

      yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "third" }],
      })
      expect(runtimeContextParts(yield* sessions.messages({ sessionID: session.id }))).toHaveLength(2)
    }),
    { git: true, config: providerCfg },
  ),
)

it.live("injects Chimera execution context separately from work brief", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const session = yield* sessions.create({
          title: "Chimera context suffix",
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
        })
        const chimeraDir = path.join(dir, ".codegraph", "chimera")
        yield* Effect.promise(() => fs.mkdir(chimeraDir, { recursive: true }))
        yield* Effect.promise(() => Bun.write(path.join(chimeraDir, "tool-provenance.jsonl"), `${JSON.stringify({
          schemaVersion: 1,
          id: "chg_prompt_context",
          origin: "tool",
          provenanceStrength: "strong",
          actor: {
            sessionID: session.id,
            messageID: "msg_prompt_context",
            callID: "call_prompt_context",
            agent: "build",
          },
          tool: {
            id: "edit",
            callID: "call_prompt_context",
            messageID: "msg_prompt_context",
            sessionID: session.id,
            agent: "build",
          },
          project: {
            root: dir,
            worktree: dir,
            directory: dir,
          },
          status: "success",
          startedAt: "2026-01-01T00:00:00.000Z",
          finishedAt: "2026-01-01T00:00:01.000Z",
          graph: {
            before: { revision: "before_revision" },
            after: { revision: "after_revision" },
            sync: { changedFiles: [] },
          },
          files: [{ absolutePath: path.join(dir, "src", "context.ts"), graphPath: "src/context.ts", insideGraph: true }],
          metadata: { diff: "" },
        })}\n`))
        yield* Effect.promise(() => Bun.write(path.join(chimeraDir, "predesign-runs.jsonl"), `${JSON.stringify({
          schemaVersion: 1,
          id: "predesign_prompt_context",
          sessionID: session.id,
          messageID: "msg_predesign_context",
          callID: "call_predesign_context",
          agent: "build",
          intent: "update the Chimera context suffix",
          files: ["src/context.ts"],
          seedNodes: [],
          impactedNodes: [],
          fileDependents: [],
          evidence: [],
          snapshotRevision: "predesign_revision",
          payload: {},
          createdAt: "2026-01-01T00:00:00.500Z",
        })}\n`))

        yield* prompt.prompt({
          sessionID: session.id,
          agent: "build",
          noReply: true,
          parts: [{ type: "text", text: "hello" }],
        })

        yield* llm.text("world")
        yield* prompt.loop({ sessionID: session.id })

        const input = (yield* llm.inputs).at(-1) as { messages?: Array<{ role?: string; content?: unknown }> } | undefined
        const messages = input?.messages ?? []
        const runtimeIndex = messages.findIndex((msg) => msg.role === "user" && JSON.stringify(msg).includes("## Chimera Execution Context"))
        const userIndex = messages.findIndex((msg) => msg.role === "user" && JSON.stringify(msg).includes("hello"))
        expect(runtimeIndex).toBeGreaterThan(-1)
        expect(userIndex).toBeGreaterThan(runtimeIndex)
        expect(JSON.stringify(messages.filter((msg) => msg.role === "system"))).not.toContain("## Chimera Execution Context")
        const body = JSON.stringify(messages)
        expect(body).toContain("Recent Predesign Evidence")
        expect(body).toContain("predesign_prompt_context")
        expect(body).toContain("update the Chimera context suffix")
        expect(body).toContain("chg_prompt_context")
        expect(body).toContain("src/context.ts")
        expect(body).not.toContain("## Chimera Temporal Context")
      }),
    { git: true, config: providerCfg },
  ),
)

it.live("does not auto-update work brief after final assistant turn", () =>
  provideTmpdirServer(
    Effect.fnUntraced(function* ({ llm }) {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const workBrief = yield* WorkBrief.Service
      const session = yield* sessions.create({
        title: "Work brief auto update",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })

      yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "please implement a compact work brief sidebar panel" }],
      })

      yield* llm.text("done")
      yield* prompt.loop({ sessionID: session.id })

      const brief = yield* workBrief.get(session.id)
      expect(brief.intent).toBeUndefined()
      expect(brief.relevantEvidence).toEqual([])
    }),
    { git: true, config: providerCfg },
  ),
)

it.live("static loop consumes queued replies across turns", () =>
  provideTmpdirServer(
    Effect.fnUntraced(function* ({ llm }) {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({
        title: "Prompt provider turns",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })

      yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "hello one" }],
      })

      yield* llm.text("world one")

      const first = yield* prompt.loop({ sessionID: session.id })
      expect(first.info.role).toBe("assistant")
      expect(first.parts.some((part) => part.type === "text" && part.text === "world one")).toBe(true)

      yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "hello two" }],
      })

      yield* llm.text("world two")

      const second = yield* prompt.loop({ sessionID: session.id })
      expect(second.info.role).toBe("assistant")
      expect(second.parts.some((part) => part.type === "text" && part.text === "world two")).toBe(true)

      expect(yield* llm.hits).toHaveLength(2)
      expect(yield* llm.pending).toBe(0)
    }),
    { git: true, config: providerCfg },
  ),
)

it.live("loop continues when finish is tool-calls", () =>
  provideTmpdirServer(
    Effect.fnUntraced(function* ({ llm }) {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({
        title: "Pinned",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "hello" }],
      })
      yield* llm.tool("first", { value: "first" })
      yield* llm.text("second")

      const result = yield* prompt.loop({ sessionID: session.id })
      expect(yield* llm.calls).toBe(2)
      expect(result.info.role).toBe("assistant")
      if (result.info.role === "assistant") {
        expect(result.parts.some((part) => part.type === "text" && part.text === "second")).toBe(true)
        expect(result.info.finish).toBe("stop")
      }
    }),
    { git: true, config: providerCfg },
  ),
)

it.live("glob tool keeps instance context during prompt runs", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const session = yield* sessions.create({
          title: "Glob context",
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
        })
        const file = path.join(dir, "probe.txt")
        yield* Effect.promise(() => Bun.write(file, "probe"))

        yield* prompt.prompt({
          sessionID: session.id,
          agent: "build",
          noReply: true,
          parts: [{ type: "text", text: "find text files" }],
        })
        yield* llm.tool("glob", { pattern: "**/*.txt" })
        yield* llm.text("done")

        const result = yield* prompt.loop({ sessionID: session.id })
        expect(result.info.role).toBe("assistant")

        const msgs = yield* MessageV2.filterCompactedEffect(session.id)
        const tool = msgs
          .flatMap((msg) => msg.parts)
          .find(
            (part): part is CompletedToolPart =>
              part.type === "tool" && part.tool === "glob" && part.state.status === "completed",
          )
        if (!tool) return

        expect(tool.state.output).toContain(file)
        expect(tool.state.output).not.toContain("No context found for instance")
        expect(result.parts.some((part) => part.type === "text" && part.text === "done")).toBe(true)
      }),
    { git: true, config: providerCfg },
  ),
)

it.live("loop continues when finish is stop but assistant has tool parts", () =>
  provideTmpdirServer(
    Effect.fnUntraced(function* ({ llm }) {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({
        title: "Pinned",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "hello" }],
      })
      yield* llm.push(reply().tool("first", { value: "first" }).stop())
      yield* llm.text("second")

      const result = yield* prompt.loop({ sessionID: session.id })
      expect(yield* llm.calls).toBe(2)
      expect(result.info.role).toBe("assistant")
      if (result.info.role === "assistant") {
        expect(result.parts.some((part) => part.type === "text" && part.text === "second")).toBe(true)
        expect(result.info.finish).toBe("stop")
      }
    }),
    { git: true, config: providerCfg },
  ),
)

it.live("loop exits when stop finish only has provider-executed tool parts", () =>
  provideTmpdirServer(
    Effect.fnUntraced(function* ({ llm }) {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({
        title: "Provider executed",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      const parent = yield* user(session.id, "search")
      const assistant = yield* sessions.updateMessage({
        id: MessageID.ascending(),
        role: "assistant",
        parentID: parent.id,
        sessionID: session.id,
        mode: "build",
        agent: "build",
        cost: 0,
        path: { cwd: "/tmp", root: "/tmp" },
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: ref.modelID,
        providerID: ref.providerID,
        time: { created: Date.now() },
        finish: "stop",
      } satisfies MessageV2.Assistant)
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: assistant.id,
        sessionID: session.id,
        type: "tool",
        tool: "web_search",
        callID: "ws_1",
        state: {
          status: "completed",
          input: { action: { type: "search", query: "weather" } },
          output: '{"status":"completed"}',
          title: "web_search result",
          metadata: { providerOutput: { status: "completed" } },
          time: { start: 0, end: 1 },
        },
        metadata: { providerExecuted: true },
      } satisfies MessageV2.ToolPart)

      const result = yield* prompt.loop({ sessionID: session.id })
      expect(yield* llm.calls).toBe(0)
      expect(result.info.id).toBe(assistant.id)
    }),
    { git: true, config: providerCfg },
  ),
)

it.live("failed subtask preserves metadata on error tool state", () =>
  provideTmpdirServer(
    Effect.fnUntraced(function* ({ llm }) {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* llm.tool("task", {
        description: "inspect bug",
        prompt: "look into the cache key path",
        subagent_type: "general",
      })
      yield* llm.text("done")
      const msg = yield* user(chat.id, "hello")
      yield* addSubtask(chat.id, msg.id)

      const result = yield* prompt.loop({ sessionID: chat.id })
      expect(result.info.role).toBe("assistant")
      expect(yield* llm.calls).toBe(2)

      const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
      const taskMsg = msgs.find((item) => item.info.role === "assistant" && item.info.agent === "general")
      expect(taskMsg?.info.role).toBe("assistant")
      if (!taskMsg || taskMsg.info.role !== "assistant") return

      const tool = errorTool(taskMsg.parts)
      if (!tool) return

      expect(tool.state.error).toContain("Tool execution failed")
      expect(tool.state.metadata).toBeDefined()
      expect(tool.state.metadata?.sessionId).toBeDefined()
      expect(tool.state.metadata?.model).toEqual({
        providerID: ProviderID.make("test"),
        modelID: ModelID.make("missing-model"),
      })
    }),
    {
      git: true,
      config: (url) => ({
        ...providerCfg(url),
        agent: {
          general: {
            model: "test/missing-model",
          },
        },
      }),
    },
  ),
)

it.live(
  "running subtask preserves metadata after tool-call transition",
  () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ llm }) {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({ title: "Pinned" })
        yield* llm.hang
        const msg = yield* user(chat.id, "hello")
        yield* addSubtask(chat.id, msg.id)

        const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)

        const tool = yield* Effect.promise(async () => {
          const end = Date.now() + 5_000
          while (Date.now() < end) {
            const msgs = await Effect.runPromise(MessageV2.filterCompactedEffect(chat.id))
            const taskMsg = msgs.find((item) => item.info.role === "assistant" && item.info.agent === "general")
            const tool = taskMsg?.parts.find((part): part is MessageV2.ToolPart => part.type === "tool")
            if (tool?.state.status === "running" && tool.state.metadata?.sessionId) return tool
            await new Promise((done) => setTimeout(done, 20))
          }
          throw new Error("timed out waiting for running subtask metadata")
        })

        if (tool.state.status !== "running") return
        expect(typeof tool.state.metadata?.sessionId).toBe("string")
        expect(tool.state.title).toBeDefined()
        expect(tool.state.metadata?.model).toBeDefined()

        yield* prompt.cancel(chat.id)
        yield* Fiber.await(fiber)
      }),
      { git: true, config: providerCfg },
    ),
  5_000,
)

it.live(
  "canceling a running task preserves metadata and stops the child session",
  () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ llm }) {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const statuses = yield* SessionStatus.Service
        const chat = yield* sessions.create({
          title: "Pinned",
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
        })
        yield* llm.tool("task", {
          description: "inspect bug",
          prompt: "look into the cache key path",
          subagent_type: "general",
        })
        yield* llm.hang
        yield* user(chat.id, "hello")

        const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)

        const tool = yield* Effect.promise(async () => {
          const end = Date.now() + 5_000
          while (Date.now() < end) {
            const msgs = await Effect.runPromise(MessageV2.filterCompactedEffect(chat.id))
            const assistant = msgs.findLast((item) => item.info.role === "assistant" && item.info.agent === "build")
            const tool = assistant?.parts.find(
              (part): part is MessageV2.ToolPart => part.type === "tool" && part.tool === "task",
            )
            if (tool?.state.status === "running" && tool.state.metadata?.sessionId) return tool
            await new Promise((done) => setTimeout(done, 20))
          }
          throw new Error("timed out waiting for running task metadata")
        })

        if (tool.state.status !== "running") return
        const child = tool.state.metadata?.sessionId
        expect(typeof child).toBe("string")
        if (typeof child !== "string") return
        const childID = SessionID.make(child)
        expect(tool.state.title).toBe("inspect bug")
        expect(tool.state.metadata?.model).toBeDefined()
        yield* llm.wait(2)
        expect((yield* statuses.get(childID)).type).toBe("busy")

        yield* prompt.cancel(chat.id)
        yield* Fiber.await(fiber)
        expect((yield* statuses.get(childID)).type).toBe("idle")
      }),
      { git: true, config: providerCfg },
    ),
  10_000,
)

it.live(
  "loop sets status to busy then idle",
  () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ llm }) {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const status = yield* SessionStatus.Service

        yield* llm.hang

        const chat = yield* sessions.create({})
        yield* user(chat.id, "hi")

        const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
        yield* llm.wait(1)
        expect((yield* status.get(chat.id)).type).toBe("busy")
        yield* prompt.cancel(chat.id)
        yield* Fiber.await(fiber)
        expect((yield* status.get(chat.id)).type).toBe("idle")
      }),
      { git: true, config: providerCfgNoSnapshot },
    ),
  3_000,
)

// Cancel semantics

it.live(
  "cancel interrupts loop and resolves with an assistant message",
  () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ llm }) {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({ title: "Pinned" })
        yield* seed(chat.id)

        yield* llm.hang

        yield* user(chat.id, "more")

        const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
        yield* llm.wait(1)
        yield* prompt.cancel(chat.id)
        const exit = yield* Fiber.await(fiber)
        expect(Exit.isSuccess(exit)).toBe(true)
        if (Exit.isSuccess(exit)) {
          expect(exit.value.info.role).toBe("assistant")
        }
      }),
      { git: true, config: providerCfgNoSnapshot },
    ),
  3_000,
)

it.live(
  "cancel records MessageAbortedError on interrupted process",
  () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ llm }) {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({ title: "Pinned" })
        yield* llm.hang
        yield* user(chat.id, "hello")

        const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
        yield* llm.wait(1)
        yield* prompt.cancel(chat.id)
        const exit = yield* Fiber.await(fiber)
        expect(Exit.isSuccess(exit)).toBe(true)
        if (Exit.isSuccess(exit)) {
          const info = exit.value.info
          if (info.role === "assistant") {
            expect(info.error?.name).toBe("MessageAbortedError")
          }
        }
      }),
      { git: true, config: providerCfgNoSnapshot },
    ),
  3_000,
)

it.live(
  "cancel finalizes active inline tool execute as interrupted error",
  () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ llm }) {
        const ready = defer<void>()
        const aborted = defer<void>()
        const registry = yield* ToolRegistry.Service
        const { read } = yield* registry.named()
        const original = read.execute
        read.execute = (_args: Parameters<typeof original>[0], ctx: Parameters<typeof original>[1]) =>
          Effect.callback<never>(() => {
            ready.resolve()
            ctx.abort.addEventListener("abort", () => aborted.resolve(), { once: true })
            return Effect.sync(() => aborted.resolve())
          })
        yield* Effect.addFinalizer(() => Effect.sync(() => void (read.execute = original)))

        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({
          title: "Pinned",
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
        })
        yield* user(chat.id, "hello")
        yield* llm.tool("read", { filePath: path.join(process.cwd(), "missing.txt") })

        const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
        yield* Effect.promise(() => ready.promise)
        yield* prompt.cancel(chat.id)
        yield* Effect.promise(() => aborted.promise)

        const exit = yield* Fiber.await(fiber)
        expect(Exit.isSuccess(exit)).toBe(true)

        const tool = (yield* MessageV2.filterCompactedEffect(chat.id))
          .flatMap((msg) => msg.parts)
          .find((part): part is MessageV2.ToolPart => part.type === "tool" && part.tool === "read")
        expect(tool?.state.status).toBe("error")
        if (tool?.state.status !== "error") return

        expect(tool.state.metadata?.interrupted).toBe(true)
        expect(tool.state.time.end).toBeDefined()
        },
        Effect.scoped,
      ),
      { git: true, config: providerCfg },
    ),
  30_000,
)

it.live(
  "cancel finalizes subtask tool state",
  () =>
    provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const ready = defer<void>()
          const aborted = defer<void>()
          const registry = yield* ToolRegistry.Service
          const { task } = yield* registry.named()
          const original = task.execute
          task.execute = (_args, ctx) =>
            Effect.callback<never>((_resume) => {
              ready.resolve()
              ctx.abort.addEventListener("abort", () => aborted.resolve(), { once: true })
              return Effect.sync(() => aborted.resolve())
            })
          yield* Effect.addFinalizer(() => Effect.sync(() => void (task.execute = original)))

          const { prompt, chat } = yield* boot()
          const msg = yield* user(chat.id, "hello")
          yield* addSubtask(chat.id, msg.id)

          const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
          yield* Effect.promise(() => ready.promise)
          yield* prompt.cancel(chat.id)
          yield* Effect.promise(() => aborted.promise)

          const exit = yield* Fiber.await(fiber)
          expect(Exit.isSuccess(exit)).toBe(true)

          const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
          const taskMsg = msgs.find((item) => item.info.role === "assistant" && item.info.agent === "general")
          expect(taskMsg?.info.role).toBe("assistant")
          if (!taskMsg || taskMsg.info.role !== "assistant") return

          const tool = toolPart(taskMsg.parts)
          expect(tool?.type).toBe("tool")
          if (!tool) return

          expect(tool.state.status).not.toBe("running")
          expect(taskMsg.info.time.completed).toBeDefined()
          expect(taskMsg.info.finish).toBeDefined()
        }).pipe(Effect.scoped),
      { git: true, config: cfg },
    ),
  30_000,
)

it.live(
  "cancel propagates from slash command subtask to child session",
  () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ llm }) {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const status = yield* SessionStatus.Service
        const chat = yield* sessions.create({ title: "Pinned" })
        yield* llm.hang
        const msg = yield* user(chat.id, "hello")
        yield* addSubtask(chat.id, msg.id)

        const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
        yield* llm.wait(1)

        const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
        const taskMsg = msgs.find((item) => item.info.role === "assistant" && item.info.agent === "general")
        const tool = taskMsg ? toolPart(taskMsg.parts) : undefined
        const sessionID = tool?.state.status === "running" ? tool.state.metadata?.sessionId : undefined
        expect(typeof sessionID).toBe("string")
        if (typeof sessionID !== "string") throw new Error("missing child session id")
        const childID = SessionID.make(sessionID)
        expect((yield* status.get(childID)).type).toBe("busy")

        yield* prompt.cancel(chat.id)
        const exit = yield* Fiber.await(fiber)
        expect(Exit.isSuccess(exit)).toBe(true)

        expect((yield* status.get(chat.id)).type).toBe("idle")
        expect((yield* status.get(childID)).type).toBe("idle")
      }),
      { git: true, config: providerCfg },
    ),
  10_000,
)

it.live(
  "cancel with queued callers resolves all cleanly",
  () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ llm }) {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({ title: "Pinned" })
        yield* llm.hang
        yield* user(chat.id, "hello")

        const a = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
        yield* llm.wait(1)
        const b = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
        yield* Effect.sleep(50)

        yield* prompt.cancel(chat.id)
        const [exitA, exitB] = yield* Effect.all([Fiber.await(a), Fiber.await(b)])
        expect(Exit.isSuccess(exitA)).toBe(true)
        expect(Exit.isSuccess(exitB)).toBe(true)
        if (Exit.isSuccess(exitA) && Exit.isSuccess(exitB)) {
          expect(exitA.value.info.id).toBe(exitB.value.info.id)
        }
      }),
      { git: true, config: providerCfgNoSnapshot },
    ),
  3_000,
)

// Queue semantics

it.live("concurrent loop callers get same result", () =>
  provideTmpdirInstance(
    (_dir) =>
      Effect.gen(function* () {
        const { prompt, run, chat } = yield* boot()
        yield* seed(chat.id, { finish: "stop" })

        const [a, b] = yield* Effect.all([prompt.loop({ sessionID: chat.id }), prompt.loop({ sessionID: chat.id })], {
          concurrency: "unbounded",
        })

        expect(a.info.id).toBe(b.info.id)
        expect(a.info.role).toBe("assistant")
        yield* run.assertNotBusy(chat.id)
      }),
    { git: true, config: cfg },
  ),
)

it.live(
  "concurrent loop callers all receive same error result",
  () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ llm }) {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({ title: "Pinned" })

        yield* llm.fail("boom")
        yield* user(chat.id, "hello")

        const [a, b] = yield* Effect.all([prompt.loop({ sessionID: chat.id }), prompt.loop({ sessionID: chat.id })], {
          concurrency: "unbounded",
        })
        expect(a.info.id).toBe(b.info.id)
        expect(a.info.role).toBe("assistant")
      }),
      { git: true, config: providerCfgNoSnapshot },
    ),
  3_000,
)

it.live(
  "prompt submitted during an active run is included in the next LLM input",
  () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ llm }) {
        const gate = defer<void>()
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({ title: "Pinned" })

        yield* llm.hold("first", gate.promise)
        yield* llm.text("second")

        const a = yield* prompt
          .prompt({
            sessionID: chat.id,
            agent: "build",
            model: ref,
            parts: [{ type: "text", text: "first" }],
          })
          .pipe(Effect.forkChild)

        yield* llm.wait(1)

        const id = MessageID.ascending()
        const b = yield* prompt
          .prompt({
            sessionID: chat.id,
            messageID: id,
            agent: "build",
            model: ref,
            parts: [{ type: "text", text: "second" }],
          })
          .pipe(Effect.forkChild)

        yield* Effect.promise(async () => {
          const end = Date.now() + 5000
          while (Date.now() < end) {
            const msgs = await Effect.runPromise(sessions.messages({ sessionID: chat.id }))
            if (msgs.some((msg) => msg.info.role === "user" && msg.info.id === id)) return
            await new Promise((done) => setTimeout(done, 20))
          }
          throw new Error("timed out waiting for second prompt to save")
        })

        gate.resolve()

        const [ea, eb] = yield* Effect.all([Fiber.await(a), Fiber.await(b)])
        expect(Exit.isSuccess(ea)).toBe(true)
        expect(Exit.isSuccess(eb)).toBe(true)
        expect(yield* llm.calls).toBe(2)

        const msgs = yield* sessions.messages({ sessionID: chat.id })
        const assistants = msgs.filter((msg) => msg.info.role === "assistant")
        expect(assistants).toHaveLength(2)
        const last = assistants.at(-1)
        if (!last || last.info.role !== "assistant") throw new Error("expected second assistant")
        expect(last.info.parentID).toBe(id)
        expect(last.parts.some((part) => part.type === "text" && part.text === "second")).toBe(true)

        const inputs = yield* llm.inputs
        expect(inputs).toHaveLength(2)
        expect(JSON.stringify(inputs.at(-1)?.messages)).toContain("second")
      }),
      { git: true, config: providerCfgNoSnapshot },
    ),
  3_000,
)

it.live(
  "assertNotBusy throws BusyError when loop running",
  () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ llm }) {
        const prompt = yield* SessionPrompt.Service
        const run = yield* SessionRunState.Service
        const sessions = yield* Session.Service
        yield* llm.hang

        const chat = yield* sessions.create({})
        yield* user(chat.id, "hi")

        const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
        yield* llm.wait(1)

        const exit = yield* run.assertNotBusy(chat.id).pipe(Effect.exit)
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
          expect(Cause.squash(exit.cause)).toBeInstanceOf(Session.BusyError)
        }

        yield* prompt.cancel(chat.id)
        yield* Fiber.await(fiber)
      }),
      { git: true, config: providerCfgNoSnapshot },
    ),
  3_000,
)

it.live("assertNotBusy succeeds when idle", () =>
  provideTmpdirInstance(
    (_dir) =>
      Effect.gen(function* () {
        const run = yield* SessionRunState.Service
        const sessions = yield* Session.Service

        const chat = yield* sessions.create({})
        const exit = yield* run.assertNotBusy(chat.id).pipe(Effect.exit)
        expect(Exit.isSuccess(exit)).toBe(true)
      }),
    { git: true },
  ),
)

// Shell semantics

it.live(
  "shell rejects with BusyError when loop running",
  () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ llm }) {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({ title: "Pinned" })
        yield* llm.hang
        yield* user(chat.id, "hi")

        const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
        yield* llm.wait(1)

        const exit = yield* prompt.shell({ sessionID: chat.id, agent: "build", command: "echo hi" }).pipe(Effect.exit)
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
          expect(Cause.squash(exit.cause)).toBeInstanceOf(Session.BusyError)
        }

        yield* prompt.cancel(chat.id)
        yield* Fiber.await(fiber)
      }),
      { git: true, config: providerCfgNoSnapshot },
    ),
  3_000,
)

unix("shell captures stdout and stderr in completed tool output", () =>
  provideTmpdirInstance(
    (_dir) =>
      Effect.gen(function* () {
        const { prompt, run, chat } = yield* boot()
        const result = yield* prompt.shell({
          sessionID: chat.id,
          agent: "build",
          command: "printf out && printf err >&2",
        })

        expect(result.info.role).toBe("assistant")
        const tool = completedTool(result.parts)
        if (!tool) return

        expect(tool.state.output).toContain("out")
        expect(tool.state.output).toContain("err")
        expect(tool.state.metadata.output).toContain("out")
        expect(tool.state.metadata.output).toContain("err")
        yield* run.assertNotBusy(chat.id)
      }),
    { git: true, config: cfg },
  ),
)

unix("shell completes a fast command on the preferred shell", () =>
  provideTmpdirInstance(
    (dir) =>
      Effect.gen(function* () {
        const { prompt, run, chat } = yield* boot()
        const result = yield* prompt.shell({
          sessionID: chat.id,
          agent: "build",
          command: "pwd",
        })

        expect(result.info.role).toBe("assistant")
        const tool = completedTool(result.parts)
        if (!tool) return

        expect(tool.state.input.command).toBe("pwd")
        expect(tool.state.output).toContain(dir)
        expect(tool.state.metadata.output).toContain(dir)
        yield* run.assertNotBusy(chat.id)
      }),
    { git: true, config: cfg },
  ),
)

unix(
  "shell uses configured shell over env shell",
  () =>
    withSh(() =>
      provideTmpdirInstance(
        (_dir) =>
          Effect.gen(function* () {
            if (!Bun.which("bash")) return

            const { prompt, chat } = yield* boot()
            const result = yield* prompt.shell({
              sessionID: chat.id,
              agent: "build",
              command: "[[ 1 -eq 1 ]] && printf configured",
            })

            const tool = completedTool(result.parts)
            if (!tool) return
            expect(tool.state.output).toContain("configured")
          }),
        { git: true, config: { ...cfg, shell: "bash" } },
      ),
    ),
  30_000,
)

unix("shell commands can change directory after startup", () =>
  provideTmpdirInstance(
    (dir) =>
      Effect.gen(function* () {
        const { prompt, run, chat } = yield* boot()
        const parent = path.dirname(dir)
        const result = yield* prompt.shell({
          sessionID: chat.id,
          agent: "build",
          command: "cd .. && pwd",
        })

        expect(result.info.role).toBe("assistant")
        const tool = completedTool(result.parts)
        if (!tool) return

        expect(tool.state.output).toContain(parent)
        expect(tool.state.metadata.output).toContain(parent)
        yield* run.assertNotBusy(chat.id)
      }),
    { git: true, config: cfg },
  ),
)

unix("shell lists files from the project directory", () =>
  provideTmpdirInstance(
    (dir) =>
      Effect.gen(function* () {
        const { prompt, run, chat } = yield* boot()
        yield* Effect.promise(() => Bun.write(path.join(dir, "README.md"), "# e2e\n"))

        const result = yield* prompt.shell({
          sessionID: chat.id,
          agent: "build",
          command: "command ls",
        })

        expect(result.info.role).toBe("assistant")
        const tool = completedTool(result.parts)
        if (!tool) return

        expect(tool.state.input.command).toBe("command ls")
        expect(tool.state.output).toContain("README.md")
        expect(tool.state.metadata.output).toContain("README.md")
        yield* run.assertNotBusy(chat.id)
      }),
    { git: true, config: cfg },
  ),
)

unix("shell captures stderr from a failing command", () =>
  provideTmpdirInstance(
    (_dir) =>
      Effect.gen(function* () {
        const { prompt, run, chat } = yield* boot()
        const result = yield* prompt.shell({
          sessionID: chat.id,
          agent: "build",
          command: "command -v __nonexistent_cmd_e2e__ || echo 'not found' >&2; exit 1",
        })

        expect(result.info.role).toBe("assistant")
        const tool = completedTool(result.parts)
        if (!tool) return

        expect(tool.state.output).toContain("not found")
        expect(tool.state.metadata.output).toContain("not found")
        yield* run.assertNotBusy(chat.id)
      }),
    { git: true, config: cfg },
  ),
)

unix(
  "shell updates running metadata before process exit",
  () =>
    withSh(() =>
      provideTmpdirInstance(
        (_dir) =>
          Effect.gen(function* () {
            const { prompt, chat } = yield* boot()

            const fiber = yield* prompt
              .shell({ sessionID: chat.id, agent: "build", command: "printf first && sleep 0.2 && printf second" })
              .pipe(Effect.forkChild)

            yield* Effect.promise(async () => {
              const start = Date.now()
              while (Date.now() - start < 5000) {
                const msgs = await MessageV2.filterCompacted(MessageV2.stream(chat.id))
                const taskMsg = msgs.find((item) => item.info.role === "assistant")
                const tool = taskMsg ? toolPart(taskMsg.parts) : undefined
                if (tool?.state.status === "running" && tool.state.metadata?.output.includes("first")) return
                await new Promise((done) => setTimeout(done, 20))
              }
              throw new Error("timed out waiting for running shell metadata")
            })

            const exit = yield* Fiber.await(fiber)
            expect(Exit.isSuccess(exit)).toBe(true)
          }),
        { git: true, config: cfg },
      ),
    ),
  30_000,
)

// Regression for upstream 765ae641d7: a mid-execution tool metadata update must
// not reset the already-persisted running `state.time.start`. The fork's
// SessionTools architecture does not exist, so this drives the real
// resolveTools metadata callback through a live prompt loop with the bash tool,
// which emits one metadata update per output chunk.
unix(
  "preserves running tool start time across metadata updates",
  () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ llm }) {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const session = yield* sessions.create({
          title: "Tool time start",
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
        })
        yield* prompt.prompt({
          sessionID: session.id,
          agent: "build",
          noReply: true,
          parts: [{ type: "text", text: "run the probe command" }],
        })
        yield* llm.tool("bash", { command: "printf first && sleep 0.4 && printf second", description: "probe" })
        yield* llm.text("done")

        const loop = yield* prompt.loop({ sessionID: session.id }).pipe(Effect.forkChild)

        const observedStart = yield* Effect.promise(async () => {
          const deadline = Date.now() + 8000
          while (Date.now() < deadline) {
            const msgs = await MessageV2.filterCompacted(MessageV2.stream(session.id))
            const part = msgs
              .flatMap((msg) => msg.parts)
              .find(
                (candidate): candidate is MessageV2.ToolPart =>
                  candidate.type === "tool" && candidate.tool === "bash",
              )
            if (part?.state.status === "running") {
              const output = String(part.state.metadata?.output ?? "")
              if (output.includes("first") && !output.includes("second")) return part.state.time.start
            }
            await new Promise((done) => setTimeout(done, 10))
          }
          throw new Error("timed out waiting for running bash metadata")
        })

        const exit = yield* Fiber.await(loop)
        expect(Exit.isSuccess(exit)).toBe(true)

        const msgs = yield* MessageV2.filterCompactedEffect(session.id)
        const completed = msgs
          .flatMap((msg) => msg.parts)
          .find(
            (candidate): candidate is CompletedToolPart =>
              candidate.type === "tool" && candidate.tool === "bash" && candidate.state.status === "completed",
          )
        if (!completed) return
        expect(completed.state.time.start).toBe(observedStart)
      }),
      { git: true, config: providerCfgNoSnapshot },
    ),
  20_000,
)

it.live(
  "loop waits while shell runs and starts after shell exits",
  () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ llm }) {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({
          title: "Pinned",
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
        })
        yield* llm.text("after-shell")

        const sh = yield* prompt
          .shell({ sessionID: chat.id, agent: "build", command: "sleep 0.2" })
          .pipe(Effect.forkChild)
        yield* Effect.sleep(50)

        const loop = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
        yield* Effect.sleep(50)

        expect(yield* llm.calls).toBe(0)

        yield* Fiber.await(sh)
        const exit = yield* Fiber.await(loop)

        expect(Exit.isSuccess(exit)).toBe(true)
        if (Exit.isSuccess(exit)) {
          expect(exit.value.info.role).toBe("assistant")
          expect(exit.value.parts.some((part) => part.type === "text" && part.text === "after-shell")).toBe(true)
        }
        expect(yield* llm.calls).toBe(1)
      }),
      { git: true, config: providerCfgNoSnapshot },
    ),
  10_000,
)

it.live(
  "shell completion resumes queued loop callers",
  () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ llm }) {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({
          title: "Pinned",
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
        })
        yield* llm.text("done")

        const sh = yield* prompt
          .shell({ sessionID: chat.id, agent: "build", command: "sleep 0.2" })
          .pipe(Effect.forkChild)
        yield* Effect.sleep(50)

        const a = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
        const b = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
        yield* Effect.sleep(50)

        expect(yield* llm.calls).toBe(0)

        yield* Fiber.await(sh)
        const [ea, eb] = yield* Effect.all([Fiber.await(a), Fiber.await(b)])

        expect(Exit.isSuccess(ea)).toBe(true)
        expect(Exit.isSuccess(eb)).toBe(true)
        if (Exit.isSuccess(ea) && Exit.isSuccess(eb)) {
          expect(ea.value.info.id).toBe(eb.value.info.id)
          expect(ea.value.info.role).toBe("assistant")
        }
        expect(yield* llm.calls).toBe(1)
      }),
      { git: true, config: providerCfgNoSnapshot },
    ),
  10_000,
)

unix(
  "command ! expansion uses configured shell over env shell",
  () =>
    withSh(() =>
      provideTmpdirServer(
        ({ llm }) =>
          Effect.gen(function* () {
            if (!Bun.which("bash")) return

            const { prompt, chat } = yield* boot()
            yield* llm.text("done")

            const result = yield* prompt.command({
              sessionID: chat.id,
              command: "probe",
              arguments: "",
            })

            expect(result.info.role).toBe("assistant")
            const inputs = yield* llm.inputs
            expect(JSON.stringify(inputs.at(-1)?.messages)).toContain("configured")
          }),
        {
          git: true,
          config: (url) => ({
            ...providerCfg(url),
            shell: "bash",
            command: {
              probe: {
                template: "Probe: !`[[ 1 -eq 1 ]] && printf configured`",
              },
            },
          }),
        },
      ),
    ),
  30_000,
)

unix(
  "command ! expansion includes successful shell output",
  () =>
    provideTmpdirServer(
      ({ llm }) =>
        Effect.gen(function* () {
          const { prompt, chat } = yield* boot()
          yield* llm.text("done")

          yield* prompt.command({
            sessionID: chat.id,
            command: "probe",
            arguments: "",
          })

          const inputs = yield* llm.inputs
          expect(JSON.stringify(inputs.at(-1)?.messages)).toContain("expanded")
        }),
      {
        git: true,
        config: (url) => ({
          ...providerCfg(url),
          command: {
            probe: {
              template: "Probe: !`printf expanded`",
            },
          },
        }),
      },
    ),
)

unix(
  "command ! expansion keeps stdout after non-zero shell exit",
  () =>
    provideTmpdirServer(
      ({ llm }) =>
        Effect.gen(function* () {
          const { prompt, chat } = yield* boot()
          yield* llm.text("done")

          yield* prompt.command({
            sessionID: chat.id,
            command: "probe",
            arguments: "",
          })

          const inputs = yield* llm.inputs
          expect(JSON.stringify(inputs.at(-1)?.messages)).toContain("retained")
        }),
      {
        git: true,
        config: (url) => ({
          ...providerCfg(url),
          command: {
            probe: {
              template: "Probe: !`printf retained; exit 7`",
            },
          },
        }),
      },
    ),
)

unix(
  "cancel interrupts shell and resolves cleanly",
  () =>
    withSh(() =>
      provideTmpdirInstance(
        (_dir) =>
          Effect.gen(function* () {
            const { prompt, run, chat } = yield* boot()

            const sh = yield* prompt
              .shell({ sessionID: chat.id, agent: "build", command: "sleep 30" })
              .pipe(Effect.forkChild)
            yield* waitForRunningTool(chat.id)

            yield* prompt.cancel(chat.id)

            const status = yield* SessionStatus.Service
            expect((yield* status.get(chat.id)).type).toBe("idle")
            const busy = yield* run.assertNotBusy(chat.id).pipe(Effect.exit)
            expect(Exit.isSuccess(busy)).toBe(true)

            const exit = yield* Fiber.await(sh)
            expect(Exit.isSuccess(exit)).toBe(true)
            if (Exit.isSuccess(exit)) {
              expect(exit.value.info.role).toBe("assistant")
              const tool = completedTool(exit.value.parts)
              if (tool) {
                expect(tool.state.output).toContain("User aborted the command")
              }
            }
          }),
        { git: true, config: cfg },
      ),
    ),
  60_000,
)

unix(
  "cancel persists aborted shell result when shell ignores TERM",
  () =>
    withSh(() =>
      provideTmpdirInstance(
        (_dir) =>
          Effect.gen(function* () {
            const { prompt, chat } = yield* boot()

            const sh = yield* prompt
              .shell({ sessionID: chat.id, agent: "build", command: "trap '' TERM; sleep 30" })
              .pipe(Effect.forkChild)
            yield* waitForRunningTool(chat.id)

            yield* prompt.cancel(chat.id)

            const exit = yield* Fiber.await(sh)
            expect(Exit.isSuccess(exit)).toBe(true)
            if (Exit.isSuccess(exit)) {
              expect(exit.value.info.role).toBe("assistant")
              const tool = completedTool(exit.value.parts)
              if (tool) {
                expect(tool.state.output).toContain("User aborted the command")
              }
            }
          }),
        { git: true, config: cfg },
      ),
    ),
  60_000,
)

unix(
  "cancel finalizes interrupted bash tool output through normal truncation",
  () =>
    provideTmpdirServer(
      ({ dir, llm }) =>
        Effect.gen(function* () {
          const prompt = yield* SessionPrompt.Service
          const sessions = yield* Session.Service
          const chat = yield* sessions.create({
            title: "Interrupted bash truncation",
            permission: [{ permission: "*", pattern: "*", action: "allow" }],
          })

          yield* prompt.prompt({
            sessionID: chat.id,
            agent: "build",
            noReply: true,
            parts: [{ type: "text", text: "run bash" }],
          })

          yield* llm.tool("bash", {
            command:
              'i=0; while [ "$i" -lt 4000 ]; do printf "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx %05d\\n" "$i"; i=$((i + 1)); done; sleep 30',
            description: "Print many lines",
            timeout: 30_000,
            workdir: path.resolve(dir),
          })

          const run = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
          yield* llm.wait(1)
          // Cancel only after the shell emitted the whole line range: the tool
          // must finalize real output through truncation, and a fixed sleep
          // races process startup on a loaded machine.
          yield* Effect.gen(function* () {
            for (let attempt = 0; attempt < 400; attempt++) {
              const messages = yield* MessageV2.filterCompactedEffect(chat.id)
              const ready = messages.flatMap((message) => message.parts).some((part) => {
                if (part.type !== "tool" || part.state.status !== "running") return false
                const output = part.state.metadata?.output
                return typeof output === "string" && output.includes("03999")
              })
              if (ready) return
              yield* Effect.sleep(25)
            }
            throw new Error("shell output never reached the final line before cancel")
          })
          yield* prompt.cancel(chat.id)

          const exit = yield* Fiber.await(run)
          expect(Exit.isSuccess(exit)).toBe(true)
          if (Exit.isFailure(exit)) return

          const tool = completedTool(exit.value.parts)
          if (!tool) return

          expect(tool.state.metadata.truncated).toBe(true)
          expect(typeof tool.state.metadata.outputPath).toBe("string")
          expect(tool.state.output).toMatch(/\.\.\.output truncated\.\.\./)
          expect(tool.state.output).toMatch(/Full output saved to:\s+\S+/)
          expect(tool.state.output).not.toContain("Tool execution aborted")
        }),
      { git: true, config: providerCfg },
    ),
  60_000,
)

unix(
  "cancel interrupts loop queued behind shell",
  () =>
    provideTmpdirInstance(
      (_dir) =>
        Effect.gen(function* () {
          const { prompt, chat } = yield* boot()

          const sh = yield* prompt
            .shell({ sessionID: chat.id, agent: "build", command: "sleep 30" })
            .pipe(Effect.forkChild)
          yield* waitForRunningTool(chat.id)

          const loop = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
          yield* Effect.sleep(50)

          yield* prompt.cancel(chat.id)

          const exit = yield* Fiber.await(loop)
          expect(Exit.isSuccess(exit)).toBe(true)
          if (Exit.isSuccess(exit)) {
            const tool = completedTool(exit.value.parts)
            expect(tool?.state.output).toContain("User aborted the command")
          }

          yield* Fiber.await(sh)
        }),
      { git: true, config: cfg },
    ),
  60_000,
)

unix(
  "shell rejects when another shell is already running",
  () =>
    withSh(() =>
      provideTmpdirInstance(
        (_dir) =>
          Effect.gen(function* () {
            const { prompt, chat } = yield* boot()

            const a = yield* prompt
              .shell({ sessionID: chat.id, agent: "build", command: "sleep 30" })
              .pipe(Effect.forkChild)
            yield* Effect.sleep(50)

            const exit = yield* prompt
              .shell({ sessionID: chat.id, agent: "build", command: "echo hi" })
              .pipe(Effect.exit)
            expect(Exit.isFailure(exit)).toBe(true)
            if (Exit.isFailure(exit)) {
              expect(Cause.squash(exit.cause)).toBeInstanceOf(Session.BusyError)
            }

            yield* prompt.cancel(chat.id)
            yield* Fiber.await(a)
          }),
        { git: true, config: cfg },
      ),
    ),
  30_000,
)

// Abort signal propagation tests for inline tool execution

/** Override a tool's execute to hang until aborted. Returns ready/aborted defers and a finalizer. */
function hangUntilAborted(tool: { execute: (...args: any[]) => any }) {
  const ready = defer<void>()
  const aborted = defer<void>()
  const original = tool.execute
  tool.execute = (_args: any, ctx: any) => {
    ready.resolve()
    ctx.abort.addEventListener("abort", () => aborted.resolve(), { once: true })
    return Effect.callback<never>(() => {})
  }
  const restore = Effect.addFinalizer(() => Effect.sync(() => void (tool.execute = original)))
  return { ready, aborted, restore }
}

it.live(
  "interrupt propagates abort signal to read tool via file part (text/plain)",
  () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const registry = yield* ToolRegistry.Service
          const { read } = yield* registry.named()
          const { ready, aborted, restore } = hangUntilAborted(read)
          yield* restore

          const prompt = yield* SessionPrompt.Service
          const sessions = yield* Session.Service
          const chat = yield* sessions.create({ title: "Abort Test" })

          const testFile = path.join(dir, "test.txt")
          yield* Effect.promise(() => Bun.write(testFile, "hello world"))

          const fiber = yield* prompt
            .prompt({
              sessionID: chat.id,
              agent: "build",
              parts: [
                { type: "text", text: "read this" },
                { type: "file", url: `file://${testFile}`, filename: "test.txt", mime: "text/plain" },
              ],
            })
            .pipe(Effect.forkChild)

          yield* Effect.promise(() => ready.promise)
          yield* Fiber.interrupt(fiber)

          yield* Effect.promise(() =>
            Promise.race([
              aborted.promise,
              new Promise<void>((_, reject) =>
                setTimeout(() => reject(new Error("abort signal not propagated within 2s")), 2_000),
              ),
            ]),
          )
        }).pipe(Effect.scoped),
      { git: true, config: cfg },
    ),
  30_000,
)

it.live(
  "interrupt propagates abort signal to read tool via file part (directory)",
  () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const registry = yield* ToolRegistry.Service
          const { read } = yield* registry.named()
          const { ready, aborted, restore } = hangUntilAborted(read)
          yield* restore

          const prompt = yield* SessionPrompt.Service
          const sessions = yield* Session.Service
          const chat = yield* sessions.create({ title: "Abort Test" })

          const fiber = yield* prompt
            .prompt({
              sessionID: chat.id,
              agent: "build",
              parts: [
                { type: "text", text: "read this" },
                { type: "file", url: `file://${dir}`, filename: "dir", mime: "application/x-directory" },
              ],
            })
            .pipe(Effect.forkChild)

          yield* Effect.promise(() => ready.promise)
          yield* Fiber.interrupt(fiber)

          yield* Effect.promise(() =>
            Promise.race([
              aborted.promise,
              new Promise<void>((_, reject) =>
                setTimeout(() => reject(new Error("abort signal not propagated within 2s")), 2_000),
              ),
            ]),
          )
        }).pipe(Effect.scoped),
      { git: true, config: cfg },
    ),
  30_000,
)

// Missing file handling

it.live("does not fail the prompt when a file part is missing", () =>
  provideTmpdirInstance(
    (dir) =>
      Effect.gen(function* () {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const session = yield* sessions.create({})

        const missing = path.join(dir, "does-not-exist.ts")
        const msg = yield* prompt.prompt({
          sessionID: session.id,
          agent: "build",
          noReply: true,
          parts: [
            { type: "text", text: "please review @does-not-exist.ts" },
            {
              type: "file",
              mime: "text/plain",
              url: `file://${missing}`,
              filename: "does-not-exist.ts",
            },
          ],
        })

        if (msg.info.role !== "user") throw new Error("expected user message")
        const hasFailure = msg.parts.some(
          (part) => part.type === "text" && part.synthetic && part.text.includes("Read tool failed to read"),
        )
        expect(hasFailure).toBe(true)

        yield* sessions.remove(session.id)
      }),
    { git: true, config: cfg },
  ),
)

it.live("keeps stored part order stable when file resolution is async", () =>
  provideTmpdirInstance(
    (dir) =>
      Effect.gen(function* () {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const session = yield* sessions.create({})

        const missing = path.join(dir, "still-missing.ts")
        const msg = yield* prompt.prompt({
          sessionID: session.id,
          agent: "build",
          noReply: true,
          parts: [
            {
              type: "file",
              mime: "text/plain",
              url: `file://${missing}`,
              filename: "still-missing.ts",
            },
            { type: "text", text: "after-file" },
          ],
        })

        if (msg.info.role !== "user") throw new Error("expected user message")

        const stored = MessageV2.get({
          sessionID: session.id,
          messageID: msg.info.id,
        })
        const text = stored.parts.filter((part) => part.type === "text").map((part) => part.text)

        expect(text[0]?.startsWith("Called the Read tool with the following input:")).toBe(true)
        expect(text[1]?.includes("Read tool failed to read")).toBe(true)
        expect(text[2]).toBe("after-file")

        yield* sessions.remove(session.id)
      }),
    { git: true, config: cfg },
  ),
)

// Special characters in filenames

it.live("handles filenames with # character", () =>
  provideTmpdirInstance(
    (dir) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => Bun.write(path.join(dir, "file#name.txt"), "special content\n"))

        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const session = yield* sessions.create({})
        const parts = yield* prompt.resolvePromptParts("Read @file#name.txt")
        const fileParts = parts.filter((part) => part.type === "file")

        expect(fileParts.length).toBe(1)
        expect(fileParts[0].filename).toBe("file#name.txt")
        expect(fileParts[0].url).toContain("%23")

        const decodedPath = fileURLToPath(fileParts[0].url)
        expect(decodedPath).toBe(path.join(dir, "file#name.txt"))

        const message = yield* prompt.prompt({
          sessionID: session.id,
          parts,
          noReply: true,
        })
        const stored = MessageV2.get({ sessionID: session.id, messageID: message.info.id })
        const textParts = stored.parts.filter((part) => part.type === "text")
        const hasContent = textParts.some((part) => part.text.includes("special content"))
        expect(hasContent).toBe(true)

        yield* sessions.remove(session.id)
      }),
    { git: true, config: cfg },
  ),
)

// Regression: empty assistant turn loop

it.live("does not loop empty assistant turns for a simple reply", () =>
  provideTmpdirServer(
    Effect.fnUntraced(function* ({ llm }) {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({ title: "Prompt regression" })

      yield* llm.text("packages/chimera/src/session/processor.ts")

      const result = yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        parts: [{ type: "text", text: "Where is SessionProcessor?" }],
      })

      expect(result.info.role).toBe("assistant")
      expect(result.parts.some((part) => part.type === "text" && part.text.includes("processor.ts"))).toBe(true)

      const msgs = yield* sessions.messages({ sessionID: session.id })
      expect(msgs.filter((msg) => msg.info.role === "assistant")).toHaveLength(1)
      expect(yield* llm.calls).toBe(1)
    }),
    { git: true, config: providerCfg },
  ),
)

it.live(
  "records aborted errors when prompt is cancelled mid-stream",
  () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ llm }) {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const session = yield* sessions.create({ title: "Prompt cancel regression" })

        yield* llm.hang

        const fiber = yield* prompt
          .prompt({
            sessionID: session.id,
            agent: "build",
            parts: [{ type: "text", text: "Cancel me" }],
          })
          .pipe(Effect.forkChild)

        yield* llm.wait(1)
        yield* prompt.cancel(session.id)

        const exit = yield* Fiber.await(fiber)
        expect(Exit.isSuccess(exit)).toBe(true)
        if (Exit.isSuccess(exit)) {
          expect(exit.value.info.role).toBe("assistant")
          if (exit.value.info.role === "assistant") {
            expect(exit.value.info.error?.name).toBe("MessageAbortedError")
          }
        }

        const msgs = yield* sessions.messages({ sessionID: session.id })
        const last = msgs.findLast((msg) => msg.info.role === "assistant")
        expect(last?.info.role).toBe("assistant")
        if (last?.info.role === "assistant") {
          expect(last.info.error?.name).toBe("MessageAbortedError")
        }
      }),
      { git: true, config: providerCfgNoSnapshot },
    ),
  3_000,
)

// Agent variant

it.live("applies agent variant only when using agent model", () =>
  provideTmpdirInstance(
    (_dir) =>
      Effect.gen(function* () {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const session = yield* sessions.create({})

        const other = yield* prompt.prompt({
          sessionID: session.id,
          agent: "build",
          model: { providerID: ProviderID.make("opencode"), modelID: ModelID.make("kimi-k2.5-free") },
          noReply: true,
          parts: [{ type: "text", text: "hello" }],
        })
        if (other.info.role !== "user") throw new Error("expected user message")
        expect(other.info.model.variant).toBeUndefined()

        const match = yield* prompt.prompt({
          sessionID: session.id,
          agent: "build",
          noReply: true,
          parts: [{ type: "text", text: "hello again" }],
        })
        if (match.info.role !== "user") throw new Error("expected user message")
        expect(match.info.model).toEqual({
          providerID: ProviderID.make("test"),
          modelID: ModelID.make("test-model"),
          variant: "xhigh",
        })
        expect(match.info.model.variant).toBe("xhigh")

        const override = yield* prompt.prompt({
          sessionID: session.id,
          agent: "build",
          noReply: true,
          variant: "high",
          parts: [{ type: "text", text: "hello third" }],
        })
        if (override.info.role !== "user") throw new Error("expected user message")
        expect(override.info.model.variant).toBe("high")

        yield* sessions.remove(session.id)
      }),
    {
      git: true,
      config: {
        ...cfg,
        provider: {
          ...cfg.provider,
          test: {
            ...cfg.provider.test,
            models: {
              "test-model": {
                ...cfg.provider.test.models["test-model"],
                variants: { xhigh: {}, high: {} },
              },
            },
          },
        },
        agent: {
          build: {
            model: "test/test-model",
            variant: "xhigh",
          },
        },
      },
    },
  ),
)

// Agent / command resolution errors

it.live(
  "unknown agent throws typed error",
  () =>
    provideTmpdirInstance(
      (_dir) =>
        Effect.gen(function* () {
          const prompt = yield* SessionPrompt.Service
          const sessions = yield* Session.Service
          const session = yield* sessions.create({})
          const exit = yield* prompt
            .prompt({
              sessionID: session.id,
              agent: "nonexistent-agent-xyz",
              noReply: true,
              parts: [{ type: "text", text: "hello" }],
            })
            .pipe(Effect.exit)

          expect(Exit.isFailure(exit)).toBe(true)
          if (Exit.isFailure(exit)) {
            const err = Cause.squash(exit.cause)
            expect(err).not.toBeInstanceOf(TypeError)
            expect(NamedError.Unknown.isInstance(err)).toBe(true)
            if (NamedError.Unknown.isInstance(err)) {
              expect(err.data.message).toContain('Agent not found: "nonexistent-agent-xyz"')
            }
          }
        }),
      { git: true },
    ),
  30_000,
)

it.live(
  "unknown agent error includes available agent names",
  () =>
    provideTmpdirInstance(
      (_dir) =>
        Effect.gen(function* () {
          const prompt = yield* SessionPrompt.Service
          const sessions = yield* Session.Service
          const session = yield* sessions.create({})
          const exit = yield* prompt
            .prompt({
              sessionID: session.id,
              agent: "nonexistent-agent-xyz",
              noReply: true,
              parts: [{ type: "text", text: "hello" }],
            })
            .pipe(Effect.exit)

          expect(Exit.isFailure(exit)).toBe(true)
          if (Exit.isFailure(exit)) {
            const err = Cause.squash(exit.cause)
            expect(NamedError.Unknown.isInstance(err)).toBe(true)
            if (NamedError.Unknown.isInstance(err)) {
              expect(err.data.message).toContain("build")
            }
          }
        }),
      { git: true },
    ),
  30_000,
)

it.live(
  "init-graph command initializes graph without editing AGENTS.md",
  () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const prompt = yield* SessionPrompt.Service
          const commands = yield* Command.Service
          const sessions = yield* Session.Service
          const agentsPath = path.join(dir, "AGENTS.md")
          yield* Effect.promise(() => fs.writeFile(agentsPath, "existing instructions\n"))

          const listed = yield* commands.list()
          expect(listed.some((command) => command.name === Command.Default.INIT_GRAPH)).toBe(true)

          const session = yield* sessions.create({})
          const result = yield* prompt.command({
            sessionID: session.id,
            command: Command.Default.INIT_GRAPH,
            model: "test/test-model",
            arguments: "",
          })

          expect(result.info.role).toBe("assistant")
          expect(result.parts.find((part) => part.type === "text")?.text).toContain("Chimera graph initialized.")
          expect(yield* Effect.promise(() => Bun.file(path.join(dir, ".chimera", "codegraph.db")).exists())).toBe(true)
          expect(yield* Effect.promise(() => fs.readFile(agentsPath, "utf8"))).toBe("existing instructions\n")
        }),
      { git: true },
    ),
  30_000,
)

it.live(
  "unknown command throws typed error with available names",
  () =>
    provideTmpdirInstance(
      (_dir) =>
        Effect.gen(function* () {
          const prompt = yield* SessionPrompt.Service
          const sessions = yield* Session.Service
          const session = yield* sessions.create({})
          const exit = yield* prompt
            .command({
              sessionID: session.id,
              command: "nonexistent-command-xyz",
              arguments: "",
            })
            .pipe(Effect.exit)

          expect(Exit.isFailure(exit)).toBe(true)
          if (Exit.isFailure(exit)) {
            const err = Cause.squash(exit.cause)
            expect(err).not.toBeInstanceOf(TypeError)
            expect(NamedError.Unknown.isInstance(err)).toBe(true)
            if (NamedError.Unknown.isInstance(err)) {
              expect(err.data.message).toContain('Command not found: "nonexistent-command-xyz"')
              expect(err.data.message).toContain("init")
            }
          }
        }),
      { git: true },
    ),
  30_000,
)

// Prompt tools -> permission slot updates

it.live("prompt tools slot replaces matching rule and keeps unrelated bash/edit rules", () =>
  provideTmpdirInstance(
    () =>
      Effect.gen(function* () {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({
          title: "Pinned",
          permission: [
            { permission: "bash", pattern: "*", action: "allow" },
            { permission: "edit", pattern: "*", action: "allow" },
          ],
        })
        yield* prompt.prompt({
          sessionID: chat.id,
          agent: "build",
          noReply: true,
          parts: [{ type: "text", text: "hello" }],
          tools: { task: false },
        })
        const persisted = yield* sessions.get(chat.id)
        expect(persisted.permission).toEqual([
          { permission: "bash", pattern: "*", action: "allow" },
          { permission: "edit", pattern: "*", action: "allow" },
          { permission: "task", pattern: "*", action: "deny" },
        ])
        expect(Permission.evaluate("task", "*", persisted.permission ?? []).action).toBe("deny")
        expect(Permission.evaluate("bash", "*", persisted.permission ?? []).action).toBe("allow")
        expect(Permission.evaluate("edit", "*", persisted.permission ?? []).action).toBe("allow")
      }),
    { git: true, config: cfg },
  ),
)

it.live("prompt tools same-slot prior allow is replaced by one final deny override", () =>
  provideTmpdirInstance(
    () =>
      Effect.gen(function* () {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({
          title: "Pinned",
          permission: [{ permission: "task", pattern: "*", action: "allow" }],
        })
        yield* prompt.prompt({
          sessionID: chat.id,
          agent: "build",
          noReply: true,
          parts: [{ type: "text", text: "hello" }],
          tools: { task: false },
        })
        const persisted = yield* sessions.get(chat.id)
        expect(persisted.permission).toEqual([{ permission: "task", pattern: "*", action: "deny" }])
        expect(Permission.evaluate("task", "*", persisted.permission ?? []).action).toBe("deny")
      }),
    { git: true, config: cfg },
  ),
)

it.live("prompt tools true and false both apply via Permission.evaluate on an empty permission", () =>
  provideTmpdirInstance(
    () =>
      Effect.gen(function* () {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({})
        yield* prompt.prompt({
          sessionID: chat.id,
          agent: "build",
          noReply: true,
          parts: [{ type: "text", text: "hello" }],
          tools: { task: false, bash: true },
        })
        const persisted = yield* sessions.get(chat.id)
        expect(Permission.evaluate("task", "*", persisted.permission ?? []).action).toBe("deny")
        expect(Permission.evaluate("bash", "*", persisted.permission ?? []).action).toBe("allow")
      }),
    { git: true, config: cfg },
  ),
)

it.live("prompt without tools leaves persisted permission untouched", () =>
  provideTmpdirInstance(
    () =>
      Effect.gen(function* () {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({
          title: "Pinned",
          permission: [{ permission: "task", pattern: "*", action: "allow" }],
        })
        yield* prompt.prompt({
          sessionID: chat.id,
          agent: "build",
          noReply: true,
          parts: [{ type: "text", text: "hello" }],
        })
        const before = yield* sessions.get(chat.id)
        expect(before.permission).toEqual([{ permission: "task", pattern: "*", action: "allow" }])
        yield* prompt.prompt({
          sessionID: chat.id,
          agent: "build",
          noReply: true,
          parts: [{ type: "text", text: "hello again" }],
          tools: {},
        })
        const after = yield* sessions.get(chat.id)
        expect(after.permission).toEqual([{ permission: "task", pattern: "*", action: "allow" }])
      }),
    { git: true, config: cfg },
  ),
)

it.live("prompt nested task and chimera_swarm denies stay effective without erasing derived rules", () =>
  provideTmpdirInstance(
    () =>
      Effect.gen(function* () {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({
          title: "Pinned",
          permission: [
            { permission: "task", pattern: "*", action: "deny" },
            { permission: "bash", pattern: "*", action: "allow" },
          ],
        })
        yield* prompt.prompt({
          sessionID: chat.id,
          agent: "build",
          noReply: true,
          parts: [{ type: "text", text: "hello" }],
          tools: { task: false, chimera_swarm: false },
        })
        const persisted = yield* sessions.get(chat.id)
        expect(persisted.permission).toEqual([
          { permission: "bash", pattern: "*", action: "allow" },
          { permission: "task", pattern: "*", action: "deny" },
          { permission: "chimera_swarm", pattern: "*", action: "deny" },
        ])
        expect(Permission.evaluate("task", "*", persisted.permission ?? []).action).toBe("deny")
        expect(Permission.evaluate("chimera_swarm", "*", persisted.permission ?? []).action).toBe("deny")
        expect(Permission.evaluate("bash", "*", persisted.permission ?? []).action).toBe("allow")
      }),
    { git: true, config: cfg },
  ),
)

test("cutoff note tells the model to act immediately after output budget exhaustion", () => {
  expect(CUTOFF_NOTE).toContain("finish reason: length")
  expect(CUTOFF_NOTE).toContain("no tool call or text produced")
  expect(CUTOFF_NOTE).toContain("Immediately perform one concrete action")
})

// Regression for #31245: a command template referencing @file plus the same
// file already passed in input.parts used to inject the file content twice.
// resolvePromptParts file parts must be deduplicated against input.parts.
it.live("command file references deduplicate against input.parts (regression for #31245)", () =>
  provideTmpdirServer(
    Effect.fnUntraced(function* ({ dir, llm }) {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Dedup" })
      const unique = "dedup-probe-manifest.json"
      const filePath = path.join(dir, unique)
      yield* Effect.promise(() => fs.writeFile(filePath, "{ \"name\": \"probe\" }\n"))
      yield* llm.text("done")

      yield* prompt.command({
        sessionID: chat.id,
        command: "dedup",
        arguments: "",
        parts: [
          {
            type: "file",
            url: pathToFileURL(filePath).href,
            filename: unique,
            mime: "text/plain",
          },
        ],
      })

      const inputs = yield* llm.inputs
      const request = JSON.stringify(inputs)
      // The file content must be injected exactly once: deduplicated between
      // the template (@file) part and the identical input.parts file part.
      // The content block is rendered via the Read tool with this unique line.
      const occurrences = request.split("End of file - total 1 lines").length - 1
      expect(occurrences).toBe(1)
    }),
    {
      git: true,
      config: (url) => ({
        ...providerCfg(url),
        command: {
          dedup: {
            template: "Read @dedup-probe-manifest.json and summarize"
          },
        },
      }),
    },
  )
)

// chat wire + alibailian structured output uses the native response_format
// path: no synthetic StructuredOutput tool, no tool_choice, no tool-usage
// system prompt. The SDK parses/validates the final text and SessionPrompt
// records the object on the assistant message.
function nativeStructuredOutputCfg(url: string) {
  const base = providerCfg(url)
  return {
    ...base,
    provider: {
      ...base.provider,
      test: {
        ...base.provider.test,
        wire_api: "chat" as const,
        backend_semantics: "alibailian" as const,
        models: {
          "test-model": {
            ...base.provider.test.models["test-model"],
            wire_api: "chat" as const,
            backend_semantics: "alibailian" as const,
          },
        },
      },
    },
  }
}

const nativeSchema = {
  type: "object",
  properties: { answer: { type: "number" } },
  required: ["answer"],
  additionalProperties: false,
}

it.live("chat + alibailian json_schema keeps the loop tool-only and extracts in a final tool-free call", () =>
  provideTmpdirServer(
    Effect.fnUntraced(function* ({ llm }) {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      // Step 1 is the agentic loop turn (no response_format); step 2 is the
      // final extraction call.
      yield* llm.text("ok")
      yield* llm.text('{"answer":4}')
      const chat = yield* sessions.create({ title: "Native structured output" })

      const result = yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        model: ref,
        format: { type: "json_schema", schema: nativeSchema, retryCount: 0 },
        parts: [{ type: "text", text: "What is 2 + 2?" }],
      })

      expect(result.info.role).toBe("assistant")
      if (result.info.role !== "assistant") return
      expect(result.info.structured).toEqual({ answer: 4 })
      expect(result.info.error).toBeUndefined()

      const inputs = (yield* llm.inputs).filter(
        (body) => !JSON.stringify(body).includes("Generate a title for this conversation"),
      )
      expect(inputs).toHaveLength(2)
      const loopRequest = inputs[0]!
      const extractionRequest = inputs[1]!

      // Agentic loop: tools present, no synthetic tool, no forced choice, no
      // response_format.
      const loopTools = Array.isArray(loopRequest.tools) ? (loopRequest.tools as Array<Record<string, any>>) : []
      expect(loopTools.length).toBeGreaterThan(0)
      expect(loopTools.some((entry) => entry?.function?.name === "StructuredOutput")).toBe(false)
      expect(loopRequest.tool_choice).not.toBe("required")
      expect(JSON.stringify(loopRequest.tool_choice)).not.toContain("StructuredOutput")
      expect(loopRequest.response_format).toBeUndefined()
      expect(JSON.stringify(loopRequest)).not.toContain("You MUST use the StructuredOutput tool")

      // Extraction: no tools, native response_format, schema in the prompt.
      const extractionTools = Array.isArray(extractionRequest.tools) ? extractionRequest.tools : []
      expect(extractionTools).toHaveLength(0)
      expect(extractionRequest.response_format).toBeDefined()
      const extractionMessages = extractionRequest.messages as Array<{ role: string; content: unknown }>
      const instruction = extractionMessages.at(-1)?.content
      expect(typeof instruction).toBe("string")
      expect(instruction).toContain("JSON Schema")
      expect(instruction).toContain('"answer"')
    }),
    { config: nativeStructuredOutputCfg },
  ),
)

it.live("chat + alibailian json_schema maps a failed extraction to StructuredOutputError", () =>
  provideTmpdirServer(
    Effect.fnUntraced(function* ({ llm }) {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      yield* llm.text("ok")
      yield* llm.text("this is not json")
      const chat = yield* sessions.create({ title: "Native structured output failure" })

      const result = yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        model: ref,
        format: { type: "json_schema", schema: nativeSchema, retryCount: 0 },
        parts: [{ type: "text", text: "What is 2 + 2?" }],
      })

      expect(result.info.role).toBe("assistant")
      if (result.info.role !== "assistant") return
      expect(result.info.structured).toBeUndefined()
      expect(result.info.error?.name).toBe("StructuredOutputError")

      const inputs = (yield* llm.inputs).filter(
        (body) => !JSON.stringify(body).includes("Generate a title for this conversation"),
      )
      expect(inputs).toHaveLength(2)
      expect(inputs[1]?.response_format).toBeDefined()
    }),
    { config: nativeStructuredOutputCfg },
  ),
)

// Regression for the structural bypass: a turn can end at the loop-top exit
// (normal end of turn) instead of the per-step branch, so the post-loop hook
// must still run the native extraction request.
const seedFinishedTurn = (sessions: Session.Interface, sessionID: SessionID, text: string) =>
  Effect.gen(function* () {
    const msgs = yield* sessions.messages({ sessionID })
    const user = msgs.find((msg) => msg.info.role === "user")?.info
    if (!user) throw new Error("missing seeded user message")
    const assistant: MessageV2.Assistant = {
      id: MessageID.ascending(),
      role: "assistant",
      parentID: user.id,
      sessionID,
      mode: "build",
      agent: "build",
      finish: "stop",
      cost: 0,
      path: { cwd: "/tmp", root: "/tmp" },
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      modelID: ref.modelID,
      providerID: ref.providerID,
      time: { created: Date.now() },
    }
    yield* sessions.updateMessage(assistant)
    yield* sessions.updatePart({
      id: PartID.ascending(),
      messageID: assistant.id,
      sessionID,
      type: "text",
      text,
    })
  })

it.live("loop-top turn end still extracts native structured output", () =>
  provideTmpdirServer(
    Effect.fnUntraced(function* ({ llm }) {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Loop-top structured output" })
      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        model: ref,
        noReply: true,
        format: { type: "json_schema", schema: nativeSchema, retryCount: 0 },
        parts: [{ type: "text", text: "What is 2 + 2?" }],
      })
      yield* seedFinishedTurn(sessions, chat.id, "final report after exploration")
      yield* llm.text('{"answer":4}')

      const result = yield* prompt.loop({ sessionID: chat.id })
      expect(result.info.role).toBe("assistant")
      if (result.info.role !== "assistant") return
      expect(result.info.structured).toEqual({ answer: 4 })
      expect(result.info.error).toBeUndefined()

      const inputs = (yield* llm.inputs).filter(
        (body) => !JSON.stringify(body).includes("Generate a title for this conversation"),
      )
      expect(inputs).toHaveLength(1)
      const extraction = inputs[0]!
      const tools = Array.isArray(extraction.tools) ? extraction.tools : []
      expect(tools).toHaveLength(0)
      expect(extraction.response_format).toBeDefined()
      const messages = extraction.messages as Array<{ role: string; content: unknown }>
      const instruction = messages.at(-1)?.content
      expect(typeof instruction).toBe("string")
      expect(instruction).toContain("JSON Schema")
      expect(instruction).toContain('"answer"')
      // The extraction request carries the final assistant report.
      expect(JSON.stringify(messages)).toContain("final report after exploration")
    }),
    { config: nativeStructuredOutputCfg },
  ),
)

it.live("loop-top turn end maps a failed extraction to StructuredOutputError", () =>
  provideTmpdirServer(
    Effect.fnUntraced(function* ({ llm }) {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Loop-top structured output failure" })
      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        model: ref,
        noReply: true,
        format: { type: "json_schema", schema: nativeSchema, retryCount: 0 },
        parts: [{ type: "text", text: "What is 2 + 2?" }],
      })
      yield* seedFinishedTurn(sessions, chat.id, "final report")
      yield* llm.text("not json")

      const result = yield* prompt.loop({ sessionID: chat.id })
      expect(result.info.role).toBe("assistant")
      if (result.info.role !== "assistant") return
      expect(result.info.structured).toBeUndefined()
      expect(result.info.error?.name).toBe("StructuredOutputError")
    }),
    { config: nativeStructuredOutputCfg },
  ),
)

it.live("structured output survives a runtime-context update between loop steps", () =>
  provideTmpdirServer(
    Effect.fnUntraced(function* ({ llm }) {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const parent = yield* sessions.create({ title: "Parent" })
      const child = yield* sessions.create({ title: "Child", parentID: parent.id })
      // A stale runtime-context snapshot forces the first step to persist an
      // update, so step two's `lastUser` is synthetic and carries no format.
      yield* runtimeContextMessage(child.id, "stale-hash")
      yield* prompt.prompt({
        sessionID: child.id,
        agent: "build",
        model: ref,
        noReply: true,
        format: { type: "json_schema", schema: nativeSchema, retryCount: 0 },
        parts: [{ type: "text", text: "What is 2 + 2?" }],
      })
      yield* llm.tool("glob", { pattern: "**/*.txt" })
      yield* llm.tool("StructuredOutput", { answer: 4 })

      const result = yield* prompt.loop({ sessionID: child.id })
      expect(result.info.role).toBe("assistant")
      if (result.info.role !== "assistant") return
      expect(result.info.structured).toEqual({ answer: 4 })
      expect(result.info.error).toBeUndefined()

      const updates = runtimeContextParts(yield* sessions.messages({ sessionID: child.id })).filter(
        (part) => part.metadata?.runtimeContext.kind === "update",
      )
      expect(updates.length).toBeGreaterThan(0)

      const inputs = (yield* llm.inputs).filter(
        (body) => !JSON.stringify(body).includes("Generate a title for this conversation"),
      )
      expect(inputs.length).toBeGreaterThanOrEqual(2)
      const second = inputs[1]!
      const tools = Array.isArray(second.tools) ? (second.tools as Array<Record<string, any>>) : []
      expect(tools.some((entry) => entry?.function?.name === "StructuredOutput")).toBe(true)
      expect(JSON.stringify(second)).toContain("You MUST use the StructuredOutput tool")
      expect(second.tool_choice).toBe("required")
    }),
    { git: true, config: providerCfg },
  ),
)

it.live("loop-top native extraction uses the turn owner format when runtime context tops lastUser", () =>
  provideTmpdirServer(
    Effect.fnUntraced(function* ({ llm }) {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const parent = yield* sessions.create({ title: "Parent" })
      const chat = yield* sessions.create({ title: "Loop-top structured output", parentID: parent.id })
      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        model: ref,
        noReply: true,
        format: { type: "json_schema", schema: nativeSchema, retryCount: 0 },
        parts: [{ type: "text", text: "What is 2 + 2?" }],
      })
      // The newest user message is synthetic; the format lives on the owner.
      yield* runtimeContextMessage(chat.id, "stale-hash")
      yield* seedFinishedTurn(sessions, chat.id, "final report after exploration")
      yield* llm.text('{"answer":4}')

      const result = yield* prompt.loop({ sessionID: chat.id })
      expect(result.info.role).toBe("assistant")
      if (result.info.role !== "assistant") return
      expect(result.info.structured).toEqual({ answer: 4 })
      expect(result.info.error).toBeUndefined()

      const inputs = (yield* llm.inputs).filter(
        (body) => !JSON.stringify(body).includes("Generate a title for this conversation"),
      )
      expect(inputs).toHaveLength(1)
      expect(inputs[0]?.response_format).toBeDefined()
    }),
    { config: nativeStructuredOutputCfg },
  ),
)
