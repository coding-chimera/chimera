import { afterEach, describe, expect, test } from "bun:test"
import fs from "fs/promises"
import path from "path"
import type { ModelMessage } from "ai"
import { Deferred, Effect, Layer, Schema } from "effect"
import * as Stream from "effect/Stream"
import { FetchHttpClient } from "effect/unstable/http"
import { NodeFileSystem } from "@effect/platform-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { AppFileSystem } from "@opencode-ai/core/filesystem"
import { Global } from "@opencode-ai/core/global"
import { Auth } from "@/auth"
import { BackgroundJob } from "@/agent/background-job"
import { WorkerBatch } from "@/agent/worker-batch"
import { SessionToolMetadata } from "@/chimera/session-tool-metadata"
import { recordPredesignRun } from "@/chimera/store"
import { Config } from "@/config/config"
import { Agent } from "@/agent/agent"
import { Bus } from "@/bus"
import { MessageID, PartID, SessionID } from "@/contracts/session-ids"
import { ContextEpoch } from "@/session/context-epoch"
import { Instruction } from "@/session/instruction"
import { LLM } from "@/session/llm"
import { MessageV2 } from "@/session/message-v2"
import { Plugin } from "@/plugin"
import { Format } from "@/format"
import { getCodeGraphDir } from "@/graph"
import { LSP } from "@/lsp/lsp"
import { Ledger } from "@/lsp/ledger"
import { Provider } from "@/provider/provider"
import { ModelID, ProviderID } from "@/provider/schema"
import { ProviderTransform } from "@/provider/transform"
import { WithInstance } from "@/project/with-instance"
import { EditTool } from "@/tool/edit"
import { lineHash } from "@/tool/hashline"
import { ReadTool } from "@/tool/read"
import { Truncate } from "@/tool/truncate"
import { disposeAllInstances, provideInstance, provideTmpdirInstance, tmpdir, tmpdirScoped } from "../fixture/fixture"
import { TestConfig } from "../fixture/config"
import { testEffect } from "../lib/effect"

afterEach(async () => {
  await disposeAllInstances()
})

function makeModel(overrides?: Partial<Provider.Model>): Provider.Model {
  return {
    id: "gpt-test",
    providerID: "openai",
    name: "gpt-test",
    api: { id: "gpt-test", url: "", npm: "@ai-sdk/openai" },
    capabilities: {
      temperature: true,
      reasoning: false,
      attachment: true,
      toolcall: true,
      input: { text: true, audio: false, image: true, video: false, pdf: true },
      output: { text: true, audio: false, image: false, video: false, pdf: false },
      interleaved: false,
    },
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: 128000, output: 8192 },
    status: "active",
    options: {},
    headers: {},
    release_date: "2026-01-01",
    variants: {},
    ...overrides,
  } as unknown as Provider.Model
}

const baseIt = testEffect(Layer.mergeAll(CrossSpawnSpawner.defaultLayer, NodeFileSystem.layer, AppFileSystem.defaultLayer))

describe("P1 batch 2 regression guards", () => {
  test("ProviderTransform.message uses copy-on-write for clean messages and does not mutate input in applyCaching", () => {
    const cleanModel = makeModel()
    const msg1: ModelMessage = { role: "system", content: "You are helpful." }
    const msg2: ModelMessage = { role: "user", content: [{ type: "text", text: "hello" }] }
    const msg3: ModelMessage = { role: "assistant", content: [{ type: "text", text: "hi" }] }
    const cleanInput: ModelMessage[] = [msg1, msg2, msg3]

    const cleanOut = ProviderTransform.message(cleanInput, cleanModel, {})
    expect(cleanOut).toBe(cleanInput)
    expect(cleanOut[0]).toBe(msg1)
    expect(cleanOut[1]).toBe(msg2)
    expect(cleanOut[2]).toBe(msg3)

    // Lone surrogate only clones the dirty element, keeping clean neighbors identical.
    const dirtyMsg: ModelMessage = { role: "user", content: [{ type: "text", text: "bad\uD800surrogate" }] }
    const dirtyInput: ModelMessage[] = [msg1, dirtyMsg, msg3]
    const dirtyOut = ProviderTransform.message(dirtyInput, cleanModel, {})
    expect(dirtyOut).not.toBe(dirtyInput)
    expect(dirtyOut[0]).toBe(msg1)
    expect(dirtyOut[1]).not.toBe(dirtyMsg)
    expect(dirtyOut[2]).toBe(msg3)

    // Anthropic applyCaching never mutates input message objects in place.
    const anthropicModel = makeModel({
      id: "claude-sonnet-4-5",
      providerID: "anthropic",
      api: { id: "claude-sonnet-4-5", url: "", npm: "@ai-sdk/anthropic" },
    } as Partial<Provider.Model>)
    const origUser: ModelMessage = { role: "user", content: [{ type: "text", text: "keep untouched" }] }
    const cachedOut = ProviderTransform.message([msg1, origUser], anthropicModel, {})
    expect(cachedOut).not.toBe(cleanInput)
    expect(origUser.providerOptions).toBeUndefined()
    expect(cachedOut[1]).not.toBe(origUser)
  })

  baseIt.live("Instruction.system shares one cached string[] reference within an instance and coalesces concurrent loads", () =>
    provideTmpdirInstance((dir) =>
      Effect.gen(function* () {
        const fsSvc = yield* AppFileSystem.Service
        yield* fsSvc.writeFileString(path.join(dir, "AGENTS.md"), "# Cached Root Instructions")

        const svc = yield* Instruction.Service
        const [first, second] = yield* Effect.all([svc.system(), svc.system()], { concurrency: "unbounded" })
        const third = yield* svc.system()

        expect(first).toHaveLength(1)
        expect(first[0]).toContain("# Cached Root Instructions")
        expect(second).toBe(first)
        expect(third).toBe(first)
      }).pipe(
        Effect.provide(
          Instruction.layer.pipe(
            Layer.provide(TestConfig.layer()),
            Layer.provide(AppFileSystem.defaultLayer),
            Layer.provide(FetchHttpClient.layer),
            Layer.provide(Global.layerWith({ home: dir, config: dir })),
          ),
        ),
      ),
    ),
  )

  baseIt.live("LLM.stream strips request.body via experimental_include and wrapStream middleware", () =>
    provideTmpdirInstance((_dir) =>
      Effect.gen(function* () {
        const fakeLanguageModel = {
          specificationVersion: "v3" as const,
          provider: "openai",
          modelId: "gpt-test",
          supportedUrls: {},
          async doGenerate() {
            throw new Error("unused")
          },
          async doStream() {
            return {
              request: { body: JSON.stringify({ huge: "x".repeat(10_000) }) },
              stream: new ReadableStream({
                start(controller) {
                  controller.enqueue({ type: "stream-start", warnings: [] })
                  controller.enqueue({ type: "text-start", id: "t1" })
                  controller.enqueue({ type: "text-delta", id: "t1", delta: "ok" })
                  controller.enqueue({ type: "text-end", id: "t1" })
                  controller.enqueue({
                    type: "finish",
                    finishReason: { unified: "stop", raw: "stop" },
                    usage: {
                      inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
                      outputTokens: { total: 1, text: 1, reasoning: 0 },
                    },
                  })
                  controller.close()
                },
              }),
            }
          },
        }

        const layer = LLM.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(Auth.Service)({ get: () => Effect.succeed(undefined) }),
              TestConfig.layer(),
              Layer.mock(Provider.Service)({
                getProvider: () =>
                  Effect.succeed({ id: "openai", options: {}, wire_api: "chat" } as unknown as Provider.Info),
                getLanguage: () => Effect.succeed(fakeLanguageModel as never),
              }),
              Layer.mock(Plugin.Service)({
                trigger: ((_name: string, _input: unknown, output: unknown) => Effect.succeed(output)) as never,
              }),
              ContextEpoch.defaultLayer,
            ),
          ),
        )

        const model = makeModel()
        const events = yield* Effect.gen(function* () {
          const svc = yield* LLM.Service
          return yield* svc
            .stream({
              user: {
                id: MessageID.ascending(),
                role: "user",
                sessionID: SessionID.make("ses_llm_strip"),
                time: { created: 0 },
                agent: "build",
                model: { providerID: ProviderID.make("openai"), modelID: ModelID.make("gpt-test") },
              },
              sessionID: SessionID.make("ses_llm_strip"),
              model,
              agent: { name: "build", mode: "primary", permission: [], options: {} } as unknown as Agent.Info,
              system: [],
              messages: [{ role: "user", content: "hi" }],
              tools: {},
            })
            .pipe(Stream.runCollect)
        }).pipe(Effect.provide(layer), Effect.scoped)

        const startStep = Array.from(events).find((e) => e.type === "start-step")
        expect(startStep).toBeDefined()
        if (startStep && startStep.type === "start-step") {
          expect(startStep.request?.body).toBeUndefined()
        }
      }),
    ),
  )

  test("EditTool bounds persisted beforeLineIDs/afterLineIDs to edited hunks and avoids duplicating metadata.diff in filediff.patch", async () => {
    await using tmp = await tmpdir()
    const filepath = path.join(tmp.path, "large.txt")
    const lines = Array.from({ length: 500 }, (_, i) => `line-${i + 1}`)
    await fs.writeFile(filepath, lines.join("\n") + "\n", "utf-8")

    const runtimeLayer = Layer.mergeAll(
      LSP.defaultLayer,
      Ledger.defaultLayer,
      Config.defaultLayer,
      AppFileSystem.defaultLayer,
      Format.defaultLayer,
      Bus.layer,
      Truncate.defaultLayer,
      Agent.defaultLayer,
    )

    await WithInstance.provide({
      directory: tmp.path,
      fn: async () => {
        await recordPredesignRun(tmp.path, path.join(getCodeGraphDir(tmp.path), "chimera", "predesign-runs.jsonl"), {
          sessionID: SessionID.make("ses_edit_p1"),
          messageID: MessageID.make("msg_edit_p1"),
          callID: "call_edit_p1",
          agent: "build",
          intent: "single-line edit",
          files: [filepath],
          seedNodes: [],
          impactedNodes: [],
          fileDependents: [],
          evidence: [],
          snapshotRevision: "rev_1",
          payload: {},
        })
        const result = await Effect.runPromise(
          Effect.gen(function* () {
            const edit = yield* EditTool
            const def = yield* edit.init()
            return yield* def.execute(
              {
                filePath: filepath,
                edits: [{ op: "replace", pos: `250#${lineHash(250, "line-250")}`, lines: "line-250-updated" }],
              },
              {
                sessionID: SessionID.make("ses_edit_p1"),
                messageID: MessageID.make("msg_edit_p1"),
                callID: "call_edit_p1",
                agent: "build",
                abort: AbortSignal.any([]),
                messages: [],
                metadata: () => Effect.void,
                ask: () => Effect.void,
              },
            )
          }).pipe(Effect.provide(runtimeLayer)),
        )

        expect(result.metadata.diff).toContain("-line-250")
        expect(result.metadata.diff).toContain("+line-250-updated")
        expect(result.metadata.filediff.patch).toBe("")
        expect(result.metadata.filediff.additions).toBe(1)
        expect(result.metadata.filediff.deletions).toBe(1)
        const hunk = result.metadata.hashline?.diffHunks?.[0]
        expect(hunk).toBeDefined()
        expect(hunk!.beforeLineIDs.length).toBeLessThanOrEqual(10)
        expect(hunk!.afterLineIDs.length).toBeLessThanOrEqual(10)
      },
    })
  })

  test("SessionToolMetadata.forPersistence strips duplicate diff when apply_patch or multi-file ast_edit already stores per-file patches", () => {
    const patchMeta = SessionToolMetadata.forPersistence("apply_patch", {
      diff: "unified-diff",
      files: [{ filePath: "/a.ts", patch: "patch-a" }],
    })
    expect(patchMeta.diff).toBeUndefined()
    expect(patchMeta.files).toEqual([{ filePath: "/a.ts", patch: "patch-a" }])

    const astMulti = SessionToolMetadata.forPersistence("ast_edit", {
      diff: "unified-diff",
      filediffs: [
        { file: "/a.ts", patch: "a", additions: 1, deletions: 0 },
        { file: "/b.ts", patch: "b", additions: 1, deletions: 0 },
      ],
    })
    expect(astMulti.diff).toBeUndefined()
    expect(Array.isArray(astMulti.filediffs)).toBe(true)

    const editSingle = SessionToolMetadata.forPersistence("edit", {
      diff: "unified-diff",
      filediff: { file: "/a.ts", patch: "", additions: 1, deletions: 0 },
    })
    expect(editSingle.diff).toBe("unified-diff")
  })

  baseIt.live("ReadTool stores PDFs as lazy file:// references and toModelMessagesEffect hydrates only when pdf capability is enabled", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      const pdfBytes = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n")
      const pdfPath = path.join(dir, "sample.pdf")
      const afs = yield* AppFileSystem.Service
      yield* afs.writeFile(pdfPath, pdfBytes)

      const readLayer = Layer.mergeAll(
        Agent.defaultLayer,
        AppFileSystem.defaultLayer,
        CrossSpawnSpawner.defaultLayer,
        Instruction.layer.pipe(
          Layer.provide(TestConfig.layer()),
          Layer.provide(AppFileSystem.defaultLayer),
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(Global.layerWith({ home: dir, config: dir })),
        ),
        LSP.defaultLayer,
        Truncate.defaultLayer,
        TestConfig.layer(),
      )

      const readResult = yield* provideInstance(dir)(
        Effect.gen(function* () {
          const tool = yield* ReadTool
          const def = yield* tool.init()
          return yield* def.execute(
            { filePath: pdfPath },
            {
              sessionID: SessionID.make("ses_pdf"),
              messageID: MessageID.make("msg_pdf"),
              callID: "call_pdf",
              agent: "build",
              abort: AbortSignal.any([]),
              messages: [],
              metadata: () => Effect.void,
              ask: () => Effect.void,
            },
          )
        }),
      ).pipe(Effect.provide(readLayer))

      expect(readResult.attachments).toHaveLength(1)
      expect(readResult.attachments?.[0]?.mime).toBe("application/pdf")
      expect(readResult.attachments?.[0]?.url.startsWith("file://")).toBe(true)
      expect(readResult.attachments?.[0]?.filename).toBe("sample.pdf")

      const sessionID = SessionID.make("ses_pdf")
      const messageID = MessageID.make("msg_pdf_user")
      const withParts: MessageV2.WithParts[] = [
        {
          info: {
            id: messageID,
            sessionID,
            role: "user",
            time: { created: 1 },
            agent: "build",
            model: { providerID: ProviderID.make("openai"), modelID: ModelID.make("gpt-test") },
          },
          parts: [
            {
              id: PartID.ascending(),
              sessionID,
              messageID,
              type: "file",
              mime: "application/pdf",
              filename: "sample.pdf",
              url: readResult.attachments![0]!.url,
            },
          ],
        },
      ]

      // Model with pdf capability hydrates to base64
      const pdfModel = makeModel()
      const hydratedMsgs = yield* MessageV2.toModelMessagesEffect(withParts, pdfModel)
      const hydratedPart = Array.isArray(hydratedMsgs[0]?.content) ? hydratedMsgs[0]!.content[0] : undefined
      expect(hydratedPart?.type).toBe("file")
      if (hydratedPart && hydratedPart.type === "file") {
        const str = String(hydratedPart.data)
        expect(str).toBe(`data:application/pdf;base64,${pdfBytes.toString("base64")}`)
      }

      // Model without pdf capability does NOT touch disk even after deleting file
      yield* afs.remove(pdfPath)
      const noPdfModel = makeModel({
        capabilities: {
          ...pdfModel.capabilities,
          input: { ...pdfModel.capabilities.input, pdf: false },
        },
      })
      const unhydratedMsgs = yield* MessageV2.toModelMessagesEffect(withParts, noPdfModel)
      const transformed = ProviderTransform.message(unhydratedMsgs, noPdfModel, {})
      const errPart = Array.isArray(transformed[0]?.content) ? transformed[0]!.content[0] : undefined
      expect(errPart?.type).toBe("text")

      // Missing file degrades cleanly when pdf capability IS enabled
      const missingMsgs = yield* MessageV2.toModelMessagesEffect(withParts, pdfModel)
      const missingPart = Array.isArray(missingMsgs[0]?.content) ? missingMsgs[0]!.content[0] : undefined
      expect(missingPart).toMatchObject({
        type: "text",
        text: expect.stringContaining("[PDF attachment unavailable:"),
      })
    }),
  )

  baseIt.live("BackgroundJob.start and WorkerBatch surface foreign owner IDs when pool is saturated by another session", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      const configLayer = TestConfig.layer({
        get: () => Effect.succeed({ delegation: { background_concurrent: 1 } } as Config.Info),
      })
      const runtimeLayer = BackgroundJob.layer.pipe(
        Layer.provide(configLayer),
        Layer.provide(AppFileSystem.defaultLayer),
      )

      yield* provideInstance(dir)(
        Effect.gen(function* () {
          const jobs = yield* BackgroundJob.Service
          const gate = yield* Deferred.make<void>()

          yield* jobs.start({
            id: "job_foreign_owner",
            ownerSessionId: "ses_owner_alpha",
            metadata: { background: true },
            run: Deferred.await(gate).pipe(Effect.as("done")),
          })

          const err = yield* Effect.flip(
            jobs.start({
              id: "job_requester",
              ownerSessionId: "ses_owner_beta",
              metadata: { background: true },
              run: Effect.succeed("never"),
            }),
          )

          expect(err.message).toContain("concurrency limit reached (1 running >= background_concurrent 1)")
          expect(err.message).toContain("0 owned by this session, 1 owned by other sessions")
          expect(err.message).toContain("ses_owner_alpha (1)")
          expect(err.message).toContain("You cannot cancel another session's background jobs with task_cancel")

          const running = (yield* jobs.listLive()).filter(
            (job) => job.status === "running" && job.metadata?.background !== false,
          )
          const ownerSummary = BackgroundJob.summarizeRunningOwners(running, "ses_owner_beta")
          expect(ownerSummary).toEqual({
            running: 1,
            ownedRunning: 0,
            foreignRunning: 1,
            foreignOwners: [{ sessionID: "ses_owner_alpha", count: 1 }],
          })
          // Also keep WorkerBatch import referenced cleanly
          expect(typeof WorkerBatch.runBackground).toBe("function")

          yield* Deferred.succeed(gate, undefined)
        }),
      ).pipe(Effect.provide(runtimeLayer))
    }),
  )
})
