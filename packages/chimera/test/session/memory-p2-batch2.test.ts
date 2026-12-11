import { $ } from "bun"
import { afterAll, describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Effect, Layer, ManagedRuntime } from "effect"
import { NodeFileSystem } from "@effect/platform-node"
import * as NodePath from "@effect/platform-node/NodePath"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { AppFileSystem } from "@opencode-ai/core/filesystem"
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/unstable/http"
import { Bus } from "@/bus"
import { File } from "@/file"
import { Ripgrep } from "@/file/ripgrep"
import { Git } from "@/git"
import { Config } from "@/config/config"
import { Provider } from "@/provider/provider"
import { ToolRegistry } from "@/tool/registry"
import { ShareNext } from "@/share/share-next"
import { Account } from "@/account/account"
import { AccountRepo } from "@/account/repo"
import { Session } from "@/session/session"
import { runSessionRemoveHooks } from "@/util/session-cleanup-hooks"
import { BrowserArtifact } from "@/browser/artifact"
import { BrowserRuntime } from "@/browser/runtime"
import { LSP } from "@/lsp/lsp"
import * as LSPClient from "@/lsp/client"
import * as LSPServer from "@/lsp/server"
import { MCP } from "@/mcp"
import { OrchestrateRuntime } from "@/orchestrate/runtime"
import { spyOn } from "bun:test"
import { resetDatabase } from "../fixture/db"
import { disposeAllInstances, provideInstance, tmpdir } from "../fixture/fixture"

describe("Phase 2 Batch 2 memory optimizations", () => {
  afterAll(async () => {
    await disposeAllInstances()
  })

  test("Provider.state shares read-only config state across git worktrees and isolates non-git dirs", async () => {
    await using repo = await tmpdir({ git: true })
    const worktree2 = `${repo.path}-wt2`
    await $`git worktree add ${worktree2} -b wt2`.cwd(repo.path).quiet()
    const nongit = await fs.mkdtemp(path.join(os.tmpdir(), "chimera-nongit-"))

    const runtime = ManagedRuntime.make(Provider.defaultLayer)
    try {
      const p1 = await runtime.runPromise(provideInstance(repo.path)(Provider.Service.use((s) => s.list())))
      const p2 = await runtime.runPromise(provideInstance(worktree2)(Provider.Service.use((s) => s.list())))
      const p3 = await runtime.runPromise(provideInstance(nongit)(Provider.Service.use((s) => s.list())))

      expect(p1).toBe(p2)
      expect(p3).not.toBe(p1)
    } finally {
      await runtime.dispose()
      await $`git worktree remove --force ${worktree2}`.cwd(repo.path).quiet().nothrow()
      await fs.rm(nongit, { recursive: true, force: true })
    }
  })

  test("ToolRegistry shares static builtin Tool.Defs across worktrees while keeping dynamic tools isolated", async () => {
    await using repo = await tmpdir({ git: true })
    const worktree2 = `${repo.path}-wt2`
    await $`git worktree add ${worktree2} -b wt2-tools`.cwd(repo.path).quiet()

    const runtime = ManagedRuntime.make(ToolRegistry.defaultLayer)
    try {
      const tools1 = await runtime.runPromise(provideInstance(repo.path)(ToolRegistry.Service.use((s) => s.all())))
      const tools2 = await runtime.runPromise(provideInstance(worktree2)(ToolRegistry.Service.use((s) => s.all())))

      const byId1 = new Map(tools1.map((t) => [t.id, t]))
      const byId2 = new Map(tools2.map((t) => [t.id, t]))

      expect(byId1.get("read")).toBe(byId2.get("read"))
      expect(byId1.get("glob")).toBe(byId2.get("glob"))
      expect(byId1.get("grep")).toBe(byId2.get("grep"))
      expect(byId1.get("bash")).not.toBe(byId2.get("bash"))
      expect(byId1.get("task")).not.toBe(byId2.get("task"))
    } finally {
      await runtime.dispose()
      await $`git worktree remove --force ${worktree2}`.cwd(repo.path).quiet().nothrow()
    }
  })

  test("File.init is lazy and defers rg --files scan until File.search", async () => {
    await using dir = await tmpdir()
    await fs.writeFile(path.join(dir.path, "alpha.ts"), "export const a = 1\n")

    let rgCalls = 0
    // Spy using File.layer with a thin Ripgrep counter wrapper.
    const spyLayer = File.layer.pipe(
      Layer.provide(
        Layer.effect(
          Ripgrep.Service,
          Effect.gen(function* () {
            const real = yield* Ripgrep.Service
            return Ripgrep.Service.of({
              ...real,
              files: (input) => {
                rgCalls += 1
                return real.files(input)
              },
            })
          }),
        ).pipe(Layer.provide(Ripgrep.defaultLayer)),
      ),
      Layer.provide(AppFileSystem.defaultLayer),
      Layer.provide(Git.defaultLayer),
    )

    const runtime = ManagedRuntime.make(spyLayer)
    try {
      await runtime.runPromise(provideInstance(dir.path)(File.Service.use((s) => s.init())))
      await Bun.sleep(30)
      expect(rgCalls).toBe(0)

      const found = await runtime.runPromise(
        provideInstance(dir.path)(File.Service.use((s) => s.search({ query: "alpha", type: "file" }))),
      )
      expect(rgCalls).toBe(1)
      expect(found).toContain("alpha.ts")
    } finally {
      await runtime.dispose()
    }
  })

  test("ShareNext skips Bus subscriptions when unconfigured and attaches lazily on ShareNext.create", async () => {
    await resetDatabase()
    await using dir = await tmpdir()

    let subscribeCalls = 0
    const spyBus = Layer.effect(
      Bus.Service,
      Effect.gen(function* () {
        const real = yield* Bus.Service
        return Bus.Service.of({
          ...real,
          subscribe: (def) => {
            subscribeCalls += 1
            return real.subscribe(def)
          },
        })
      }),
    ).pipe(Layer.provide(Bus.layer))

    const mockHttp = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((req) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            req,
            new Response(JSON.stringify({ id: "shr_1", url: "https://share.test/1", secret: "sec_1" }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          ),
        ),
      ),
    )

    const shareLayer = ShareNext.layer.pipe(
      Layer.provide(spyBus),
      Layer.provide(Account.layer.pipe(Layer.provide(AccountRepo.layer), Layer.provide(mockHttp))),
      Layer.provide(Config.defaultLayer),
      Layer.provide(mockHttp),
      Layer.provide(Provider.defaultLayer),
      Layer.provide(Session.defaultLayer),
    )

    const runtime = ManagedRuntime.make(Layer.mergeAll(shareLayer, Session.defaultLayer, NodeFileSystem.layer, CrossSpawnSpawner.defaultLayer))
    try {
      await runtime.runPromise(
        provideInstance(dir.path)(
          Effect.gen(function* () {
            const share = yield* ShareNext.Service
            const session = yield* Session.Service
            yield* share.init()
            expect(subscribeCalls).toBe(0)

            const info = yield* session.create({ title: "lazy-share" })
            yield* share.create(info.id)
            expect(subscribeCalls).toBe(5)
          }),
        ),
      )
    } finally {
      await runtime.dispose()
    }
  })

  test("Bus wildcard capacity is bounded at 1024 and drops oldest when stalled", async () => {
    await using dir = await tmpdir()
    const runtime = ManagedRuntime.make(Bus.layer)
    try {
      const received: number[] = []
      let release: (() => void) | undefined
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })

      const { BusEvent } = await import("@/bus/bus-event")
      const { Schema } = await import("effect")
      const Ping = BusEvent.define("test.p2.batch2.ping", Schema.Struct({ n: Schema.Number }))

      await runtime.runPromise(
        provideInstance(dir.path)(
          Effect.gen(function* () {
            const bus = yield* Bus.Service
            yield* bus.subscribeAllCallback((evt) => {
              if (evt.type !== Ping.type) return
              received.push(evt.properties.n)
              if (received.length === 1) return gate
            })
            yield* Effect.sleep(20)
            for (let i = 1; i <= 1_400; i++) {
              yield* bus.publish(Ping, { n: i })
            }
            release!()
            yield* Effect.sleep(200)
          }),
        ),
      )

      expect(received[0]).toBe(1)
      expect(received).toContain(1_400)
      expect(received.length).toBeLessThanOrEqual(1_100)
    } finally {
      await runtime.dispose()
    }
  })

  test("BrowserRuntime cleans session contexts on removal hooks and closes idle browsers", async () => {
    await using dir = await tmpdir()
    const prevTimeout = process.env.CHIMERA_BROWSER_IDLE_TIMEOUT_MS
    process.env.CHIMERA_BROWSER_IDLE_TIMEOUT_MS = "80"

    let closedContexts = 0
    let closedBrowsers = 0
    const fakeDriver: BrowserRuntime.Driver = {
      launch: async () => ({
        newContext: async () => ({
          newPage: async () => ({
            goto: async () => {},
            url: () => "https://example.test",
            title: async () => "Test",
            close: async () => {},
            screenshot: async () => new Uint8Array([1]),
            locator: () => ({ click: async () => {}, fill: async () => {} }),
            evaluate: async <A>() => [] as unknown as A,
          }),
          close: async () => {
            closedContexts += 1
          },
        }),
        close: async () => {
          closedBrowsers += 1
        },
      }),
      connectOverCDP: async () => {
        throw new Error("unused")
      },
      pid: () => null,
      onDisconnected: () => {},
    }

    const layer = BrowserRuntime.layerWith(fakeDriver).pipe(
      Layer.provide(BrowserArtifact.defaultLayer),
      Layer.provide(NodeFileSystem.layer),
      Layer.provide(Config.defaultLayer),
    )

    const runtime = ManagedRuntime.make(layer)
    try {
      await runtime.runPromise(
        provideInstance(dir.path)(
          Effect.gen(function* () {
            const br = yield* BrowserRuntime.Service
            yield* br.open({ sessionID: "ses_test_browser" })
            expect((yield* br.tabs("ses_test_browser")).length).toBe(1)

            yield* Effect.promise(() => runSessionRemoveHooks("ses_test_browser"))
            expect(closedContexts).toBe(1)
            expect(yield* br.tabs("ses_test_browser")).toEqual([])

            yield* Effect.sleep(220)
            expect(closedBrowsers).toBe(1)
          }),
        ),
      )
    } finally {
      if (prevTimeout === undefined) delete process.env.CHIMERA_BROWSER_IDLE_TIMEOUT_MS
      else process.env.CHIMERA_BROWSER_IDLE_TIMEOUT_MS = prevTimeout
      await runtime.dispose()
    }
  })

  test(
    "OrchestrateRuntime warm worker pool reuses clean workers across cwds and discards dirty workers",
    async () => {
      const dirA = await fs.mkdtemp(path.join(os.tmpdir(), "chimera-orch-a-"))
      const dirB = await fs.mkdtemp(path.join(os.tmpdir(), "chimera-orch-b-"))
      const realA = await fs.realpath(dirA)
      const realB = await fs.realpath(dirB)

      const runtime = ManagedRuntime.make(OrchestrateRuntime.defaultLayer)
      try {
        const runCode = (cwd: string, code: string) =>
          runtime.runPromise(
            Effect.gen(function* () {
              const svc = yield* OrchestrateRuntime.Service
              const spec = yield* svc.resolve({ cwd, code, timeoutMs: 10_000 })
              return yield* svc.run(spec)
            }),
          )

        const r1 = await runCode(dirA, "return { pid: process.pid, cwd: process.cwd() }")
        expect(r1.error).toBeUndefined()
        const v1 = r1.value as { pid: number; cwd: string }
        expect(v1.cwd).toBe(realA)

        const r2 = await runCode(dirB, "return { pid: process.pid, cwd: process.cwd() }")
        expect(r2.error).toBeUndefined()
        const v2 = r2.value as { pid: number; cwd: string }
        expect(v2.pid).toBe(v1.pid)
        expect(v2.cwd).toBe(realB)

        // Exception discards dirty worker
        const rErr = await runCode(dirA, "throw new Error('dirty')")
        expect(rErr.error?.kind).toBe("exception")

        const r3 = await runCode(dirA, "return { pid: process.pid, cwd: process.cwd() }")
        expect(r3.error).toBeUndefined()
        const v3 = r3.value as { pid: number; cwd: string }
        expect(v3.pid).not.toBe(v2.pid)

        // Global mutation discards dirty worker
        const rGlobal = await runCode(dirA, "globalThis.__leaked = 123; return { pid: process.pid }")
        expect(rGlobal.error).toBeUndefined()
        const vGlobal = rGlobal.value as { pid: number }
        expect(vGlobal.pid).toBe(v3.pid)

        const r4 = await runCode(dirA, "return { pid: process.pid }")
        expect(r4.error).toBeUndefined()
        const v4 = r4.value as { pid: number }
        expect(v4.pid).not.toBe(v3.pid)

        // Process listener addition discards dirty worker
        const rListener = await runCode(dirA, "process.on('warning', () => {}); return { pid: process.pid }")
        expect(rListener.error).toBeUndefined()
        const vListener = rListener.value as { pid: number }
        expect(vListener.pid).toBe(v4.pid)

        const r5 = await runCode(dirA, "return { pid: process.pid }")
        expect(r5.error).toBeUndefined()
        const v5 = r5.value as { pid: number }
        expect(v5.pid).not.toBe(v4.pid)
      } finally {
        await runtime.dispose()
        await fs.rm(dirA, { recursive: true, force: true })
        await fs.rm(dirB, { recursive: true, force: true })
      }
    },
    60_000,
  )

  test("LSP and MCP idle timeout helpers parse overrides and LSP sweeps idle clients", async () => {
    const prevLsp = process.env.CHIMERA_LSP_IDLE_TIMEOUT_MS
    const prevMcp = process.env.CHIMERA_MCP_IDLE_TIMEOUT_MS
    let shutdownCalls = 0
    const spawnSpy = spyOn(LSPServer.Typescript, "spawn").mockResolvedValue({
      process: {
        exited: Promise.resolve(0),
        stop: async () => {},
      },
    } as never)
    const createSpy = spyOn(LSPClient, "create").mockImplementation(async (input) => ({
      serverID: input.serverID,
      root: input.root,
      createdAt: Date.now(),
      connection: {} as never,
      notify: { open: async () => 1 },
      diagnostics: new Map(),
      waitForDiagnostics: async () => true,
      documentVersion: () => 1,
      shutdown: async () => {
        shutdownCalls += 1
      },
    }))

    await using dir = await tmpdir({ config: { lsp: true } })
    await fs.writeFile(path.join(dir.path, "bun.lock"), "{}\n")
    await fs.writeFile(path.join(dir.path, "a.ts"), "export const x = 1\n")
    const runtime = ManagedRuntime.make(Layer.mergeAll(LSP.defaultLayer, CrossSpawnSpawner.defaultLayer))
    try {
      expect(LSP.lspIdleTimeoutMs()).toBe(10 * 60_000)
      expect(MCP.mcpIdleTimeoutMs()).toBe(15 * 60_000)

      process.env.CHIMERA_LSP_IDLE_TIMEOUT_MS = "60"
      process.env.CHIMERA_MCP_IDLE_TIMEOUT_MS = "0"
      expect(LSP.lspIdleTimeoutMs()).toBe(60)
      expect(MCP.mcpIdleTimeoutMs()).toBe(0)

      await runtime.runPromise(
        provideInstance(dir.path)(
          Effect.gen(function* () {
            const lsp = yield* LSP.Service
            const touched = yield* lsp.touchFile(path.join(dir.path, "a.ts"))
            expect(touched).toBe(true)
            expect((yield* lsp.status()).length).toBe(1)
            yield* Effect.sleep(220)
            expect(shutdownCalls).toBe(1)
            expect((yield* lsp.status()).length).toBe(0)
          }),
        ),
      )
    } finally {
      spawnSpy.mockRestore()
      createSpy.mockRestore()
      if (prevLsp === undefined) delete process.env.CHIMERA_LSP_IDLE_TIMEOUT_MS
      else process.env.CHIMERA_LSP_IDLE_TIMEOUT_MS = prevLsp
      if (prevMcp === undefined) delete process.env.CHIMERA_MCP_IDLE_TIMEOUT_MS
      else process.env.CHIMERA_MCP_IDLE_TIMEOUT_MS = prevMcp
      await runtime.dispose()
    }
  })
})
